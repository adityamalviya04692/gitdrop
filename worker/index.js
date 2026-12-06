/**
 * GitDrop Cloudflare Worker + Multi-User LiveClipRoom Durable Object
 * ------------------------------------------------------------------
 * 1. Authenticates dashboard sessions using server-side credentials + HMAC tokens
 * 2. Receives authenticated uploads -> commits to private GitHub vault repo
 * 3. Lists, proxies, & deletes files in the private GitHub vault repo
 * 4. Multi-user real-time Live Text Sync via authenticated WebSockets
 */

const INLINE_WS_LIMIT = 512 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_BASE64_LEN = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 16;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;

const ACTIVE_EXTS = new Set(["html", "htm", "xhtml", "svg", "xml", "js", "mjs"]);
const SAFE_MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  json: "application/json; charset=utf-8",
  yaml: "text/plain; charset=utf-8",
  yml: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8"
};

function isAllowedOriginValue(origin, env) {
  if (!origin) return true;
  if (env.ALLOWED_ORIGIN && origin === env.ALLOWED_ORIGIN) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function resolveCorsOrigin(request, env) {
  const origin = request ? request.headers.get("Origin") : null;
  if (!origin) return env.ALLOWED_ORIGIN || "";
  return isAllowedOriginValue(origin, env) ? origin : "";
}

function corsHeaders(env, request) {
  const allowOrigin = resolveCorsOrigin(request, env);
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Id, X-Tab-Id",
    Vary: "Origin"
  };
  if (allowOrigin) {
    headers["Access-Control-Allow-Origin"] = allowOrigin;
  }
  return headers;
}

function jsonResponse(data, status, env, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders(env, request)
    }
  });
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  const padded = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const mod = padded.length % 4;
  const full = mod ? padded + "=".repeat(4 - mod) : padded;
  const binary = atob(full);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function hexToBytes(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function sha256Bytes(str) {
  const data = new TextEncoder().encode(String(str || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return new Uint8Array(digest);
}

async function safeEqualStrings(a, b) {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function verifyPbkdf2Password(password, storedHash) {
  const parts = String(storedHash || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > 100000) {
    return false;
  }
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  if (!salt || !expected || expected.length !== 32) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(password || "")),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    expected.length * 8
  );
  return crypto.subtle.timingSafeEqual(new Uint8Array(bits), expected);
}

async function importSessionHmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function signSessionToken(username, env) {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + SESSION_TTL_SECONDS;
  const payloadBytes = new TextEncoder().encode(
    JSON.stringify({ u: username, iat: nowSec, exp: expSec })
  );
  const payloadB64 = toBase64Url(payloadBytes);
  const key = await importSessionHmacKey(env.AUTH_SESSION_SECRET);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return { token: `${payloadB64}.${sigB64}`, expiresAt: expSec * 1000 };
}

async function verifySessionToken(token, env) {
  if (!token || !env.AUTH_SESSION_SECRET || !env.AUTH_USERNAME) return null;
  const parts = String(token).split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const key = await importSessionHmacKey(env.AUTH_SESSION_SECRET);
    const sigBytes = fromBase64Url(parts[1]);
    const validSig = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(parts[0])
    );
    if (!validSig) return null;

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
    if (!payload || typeof payload.u !== "string" || typeof payload.exp !== "number") {
      return null;
    }
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if (!(await safeEqualStrings(payload.u, env.AUTH_USERNAME))) return null;
    return payload;
  } catch (_) {
    return null;
  }
}

function extractAuth(request, url, allowQueryFallback = false) {
  const authHeader = request.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    return { token: authHeader.slice(7).trim(), wsProtocol: null };
  }
  const wsProtoHeader = request.headers.get("Sec-WebSocket-Protocol") || "";
  if (wsProtoHeader) {
    const protocols = wsProtoHeader.split(",").map((p) => p.trim()).filter(Boolean);
    const bearerProto = protocols.find((p) => p.startsWith("bearer."));
    if (bearerProto) {
      return {
        token: bearerProto.slice(7),
        wsProtocol: protocols.includes("gitdrop-auth") ? "gitdrop-auth" : bearerProto
      };
    }
  }
  if (allowQueryFallback && url) {
    const qToken = url.searchParams.get("token");
    if (qToken) return { token: qToken, wsProtocol: null };
  }
  return { token: "", wsProtocol: null };
}

function sanitizeSegment(str) {
  return String(str || "")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 120) || "file";
}

function sanitizeFolder(folder) {
  const parts = String(folder || "other/misc")
    .split("/")
    .map((p) => p.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? parts.join("/") : "other/misc";
}

function encodePath(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function isValidUploadPath(targetPath, uploadRoot) {
  if (!targetPath.startsWith(`${uploadRoot}/`) || targetPath.endsWith("/.gitkeep")) {
    return false;
  }
  const segments = targetPath.split("/");
  return !segments.some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\"));
}

function resolveDownloadHeaders(targetPath) {
  const filename = targetPath.split("/").pop() || "download";
  const ext = filename.includes(".") ? filename.split(".").pop().toLowerCase() : "";
  const isActive = ACTIVE_EXTS.has(ext);
  const contentType = isActive
    ? "application/octet-stream"
    : (SAFE_MIME[ext] || "application/octet-stream");
  const cleanName = filename.replace(/["\r\n\\]/g, "_");
  const headers = {
    "Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store"
  };
  if (isActive) {
    headers["Content-Disposition"] = `attachment; filename="${cleanName}"`;
  }
  return headers;
}

export class LiveClipRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = new Map(); // ws -> { clientId, userNum }
    this.clientToUserNum = new Map(); // clientId -> userNum
    this.clientLastSeen = new Map(); // clientId -> epoch ms
    this.userNames = new Map(); // userNum -> custom display name
    this.slots = new Map(); // userNum -> { userNum, clientId, text, version, updatedAt }
    this.loginFailures = new Map(); // ip -> { count, resetAt }
    this.persistChain = Promise.resolve();
    this.ready = state.blockConcurrencyWhile(() => this.ensureLoaded());
  }

  handleRateLimit(url, request) {
    const now = Date.now();
    for (const [key, entry] of this.loginFailures.entries()) {
      if (now >= entry.resetAt) this.loginFailures.delete(key);
    }
    const ip = url.searchParams.get("ip") || "unknown";
    const action = url.searchParams.get("action") || "check";
    const existing = this.loginFailures.get(ip);
    const current = existing && now < existing.resetAt
      ? existing
      : { count: 0, resetAt: now + LOGIN_RATE_WINDOW_MS };

    if (action === "reset") {
      this.loginFailures.delete(ip);
      return jsonResponse({ blocked: false }, 200, this.env, request);
    }
    if (action === "fail") {
      current.count += 1;
      this.loginFailures.set(ip, current);
    }
    const blocked = current.count >= LOGIN_MAX_FAILURES;
    const retryAfterSec = blocked ? Math.max(1, Math.ceil((current.resetAt - now) / 1000)) : 0;
    return jsonResponse({ blocked, retryAfterSec }, 200, this.env, request);
  }

  sanitizeDisplayName(raw) {
    return String(raw || "").replace(/[\r\n\t]/g, " ").trim().slice(0, 32);
  }

  getDisplayName(userNum) {
    return this.userNames.get(userNum) || `User ${userNum}`;
  }

  getUserNamesObject() {
    const obj = {};
    for (const [num, name] of this.userNames.entries()) {
      if (name) obj[num] = name;
    }
    return obj;
  }

  async ensureLoaded() {
    const savedNames = await this.state.storage.get("user_names");
    if (savedNames && typeof savedNames === "object") {
      for (const [k, v] of Object.entries(savedNames)) {
        const clean = this.sanitizeDisplayName(v);
        if (clean) this.userNames.set(Number(k), clean);
      }
    }
    const index = await this.state.storage.get("slots_index");
    if (Array.isArray(index)) {
      for (const meta of index) {
        const parts = [];
        for (let i = 0; i < (meta.chunks || 0); i++) {
          const c = await this.state.storage.get(`slot_${meta.userNum}_chunk_${i}`);
          if (typeof c === "string") parts.push(c);
        }
        const text = parts.join("");
        this.slots.set(meta.userNum, {
          userNum: meta.userNum,
          clientId: meta.clientId || null,
          text,
          version: meta.version || 1,
          updatedAt: meta.updatedAt || null
        });
      }
    }
  }

  pruneExpiredClients() {
    const now = Date.now();
    const connectedCids = new Set(Array.from(this.sockets.values()).map((i) => i.clientId));
    for (const [cid, ts] of Array.from(this.clientLastSeen.entries())) {
      if (connectedCids.has(cid)) continue;
      if (now - ts > 180000) {
        const uNum = this.clientToUserNum.get(cid);
        this.clientLastSeen.delete(cid);
        this.clientToUserNum.delete(cid);
        if (uNum != null) {
          const stillHeld = Array.from(this.sockets.values()).some((i) => i.userNum === uNum);
          if (!stillHeld) {
            this.slots.delete(uNum);
            this.userNames.delete(uNum);
            this.state.waitUntil(this.state.storage.put("user_names", this.getUserNamesObject()));
            this.state.waitUntil(this.persistSlot({ userNum: uNum, clientId: cid, text: "", version: 0, updatedAt: null }));
          }
        }
      }
    }
  }

  getActiveUserNums() {
    this.pruneExpiredClients();
    const active = new Set();
    for (const info of this.sockets.values()) active.add(info.userNum);
    for (const [cid] of this.clientLastSeen.entries()) {
      if (this.clientToUserNum.has(cid)) {
        active.add(this.clientToUserNum.get(cid));
      }
    }
    return active;
  }

  getActiveUsersList() {
    return Array.from(this.getActiveUserNums()).sort((a, b) => a - b);
  }

  assignUserNum(clientId) {
    if (clientId) this.clientLastSeen.set(clientId, Date.now());
    if (clientId && this.clientToUserNum.has(clientId)) {
      return this.clientToUserNum.get(clientId);
    }
    const taken = this.getActiveUserNums();
    for (const [num, slot] of this.slots.entries()) {
      if (slot.text && slot.text.length > 0) taken.add(num);
    }
    let candidate = 1;
    while (taken.has(candidate)) candidate++;
    if (clientId) this.clientToUserNum.set(clientId, candidate);
    return candidate;
  }

  serializeSlot(slot) {
    const size = new TextEncoder().encode(slot.text || "").byteLength;
    const base = {
      userNum: slot.userNum,
      name: this.getDisplayName(slot.userNum),
      clientId: slot.clientId,
      version: slot.version,
      size,
      updatedAt: slot.updatedAt
    };
    if (size <= INLINE_WS_LIMIT) {
      return { ...base, text: slot.text || "", fetchRaw: false };
    }
    return { ...base, fetchRaw: true };
  }

  getAllSerializedSlots() {
    return Array.from(this.slots.values())
      .sort((a, b) => a.userNum - b.userNum)
      .map((s) => this.serializeSlot(s));
  }

  getCombinedText() {
    const nonEmpty = Array.from(this.slots.values())
      .filter((s) => s.text && s.text.length > 0)
      .sort((a, b) => a.userNum - b.userNum);
    if (nonEmpty.length === 0) return "";
    if (nonEmpty.length === 1) return nonEmpty[0].text;
    return nonEmpty
      .map((s) => {
        const custom = this.userNames.get(s.userNum);
        const header = custom ? `[${s.userNum} · ${custom}]` : `[${s.userNum}]`;
        return `${header}\n${s.text}`;
      })
      .join("\n\n");
  }

  async persistSlot(slot) {
    const CHUNK_CHARS = 60000;
    const prevIndex = (await this.state.storage.get("slots_index")) || [];
    const prevMeta = prevIndex.find((m) => m.userNum === slot.userNum);
    const prevChunks = prevMeta ? prevMeta.chunks || 0 : 0;

    const newChunks = [];
    for (let i = 0; i < slot.text.length; i += CHUNK_CHARS) {
      newChunks.push(slot.text.slice(i, i + CHUNK_CHARS));
    }

    const nextIndex = prevIndex.filter((m) => m.userNum !== slot.userNum);
    if (slot.text.length > 0) {
      nextIndex.push({
        userNum: slot.userNum,
        clientId: slot.clientId,
        version: slot.version,
        updatedAt: slot.updatedAt,
        chunks: newChunks.length
      });
    }

    const writes = { slots_index: nextIndex };
    for (let i = 0; i < newChunks.length; i++) {
      writes[`slot_${slot.userNum}_chunk_${i}`] = newChunks[i];
    }
    await this.state.storage.put(writes);

    if (prevChunks > newChunks.length) {
      const toDelete = [];
      for (let i = newChunks.length; i < prevChunks; i++) {
        toDelete.push(`slot_${slot.userNum}_chunk_${i}`);
      }
      if (toDelete.length) await this.state.storage.delete(toDelete);
    }
  }

  broadcast(payload) {
    const msg = JSON.stringify(payload);
    for (const ws of this.sockets.keys()) {
      try {
        ws.send(msg);
      } catch (_) {
        this.sockets.delete(ws);
      }
    }
  }

  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);

    if (url.pathname === "/internal/login-limit" && request.method === "POST") {
      return this.handleRateLimit(url, request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(this.env, request) });
    }

    if (url.pathname === "/api/live/ws" && request.headers.get("Upgrade") === "websocket") {
      const wsProtocol = request.headers.get("X-GitDrop-Ws-Protocol") || "";
      const clientId = url.searchParams.get("clientId") || `anon_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const tabId = url.searchParams.get("tabId") || `tab_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      const userNum = this.assignUserNum(clientId);
      const initName = this.sanitizeDisplayName(url.searchParams.get("name"));
      if (initName) {
        this.userNames.set(userNum, initName);
        this.state.waitUntil(this.state.storage.put("user_names", this.getUserNamesObject()));
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sockets.set(server, { clientId, tabId, userNum });

      const activeUsers = this.getActiveUsersList();
      const namesObj = this.getUserNamesObject();
      server.send(
        JSON.stringify({
          type: "init",
          yourUserNum: userNum,
          clients: activeUsers.length,
          activeUsers,
          userNames: namesObj,
          slots: this.getAllSerializedSlots()
        })
      );

      this.broadcast({ type: "presence", clients: activeUsers.length, activeUsers, userNames: namesObj });

      server.addEventListener("close", () => {
        this.sockets.delete(server);
        if (this.clientToUserNum.has(clientId)) {
          this.clientLastSeen.set(clientId, Date.now());
        }
        const remaining = this.getActiveUsersList();
        this.broadcast({
          type: "presence",
          clients: remaining.length,
          activeUsers: remaining,
          userNames: this.getUserNamesObject(),
          slots: this.getAllSerializedSlots()
        });
      });
      server.addEventListener("error", () => {
        this.sockets.delete(server);
      });

      return new Response(null, {
        status: 101,
        webSocket: client,
        headers: wsProtocol ? { "Sec-WebSocket-Protocol": wsProtocol } : undefined
      });
    }

    if (url.pathname === "/api/live/name" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const clientId = request.headers.get("X-Client-Id") || `anon_${Date.now()}`;
      const userNum = this.assignUserNum(clientId);
      const cleanName = this.sanitizeDisplayName(body.name);
      if (cleanName) {
        this.userNames.set(userNum, cleanName);
      } else {
        this.userNames.delete(userNum);
      }
      const activeUsers = this.getActiveUsersList();
      const namesObj = this.getUserNamesObject();
      this.broadcast({ type: "presence", clients: activeUsers.length, activeUsers, userNames: namesObj });
      this.state.waitUntil(this.state.storage.put("user_names", namesObj));
      return jsonResponse(
        {
          ok: true,
          userNum,
          name: this.getDisplayName(userNum),
          userNames: namesObj,
          activeUsers,
          clients: activeUsers.length
        },
        200,
        this.env,
        request
      );
    }

    if (url.pathname === "/api/live/ping" && request.method === "POST") {
      const clientId = url.searchParams.get("clientId") || request.headers.get("X-Client-Id") || null;
      if (clientId) {
        const userNum = this.assignUserNum(clientId);
        const initName = this.sanitizeDisplayName(url.searchParams.get("name"));
        if (initName) {
          this.userNames.set(userNum, initName);
          this.state.waitUntil(this.state.storage.put("user_names", this.getUserNamesObject()));
        }
      }
      return jsonResponse({ ok: true, activeUsers: this.getActiveUsersList() }, 200, this.env, request);
    }

    if (url.pathname === "/api/live/leave" && request.method === "POST") {
      const clientId = url.searchParams.get("clientId") || request.headers.get("X-Client-Id") || null;
      const tabId = url.searchParams.get("tabId") || request.headers.get("X-Tab-Id") || null;
      if (clientId) {
        const uNum = this.clientToUserNum.get(clientId);
        for (const [ws, info] of this.sockets.entries()) {
          if (info.clientId === clientId && (!tabId || info.tabId === tabId)) {
            this.sockets.delete(ws);
          }
        }
        const stillOnline = Array.from(this.sockets.values()).some((info) => info.clientId === clientId);
        if (!stillOnline) {
          this.clientLastSeen.delete(clientId);
          this.clientToUserNum.delete(clientId);
          if (uNum != null) {
            this.slots.delete(uNum);
            this.userNames.delete(uNum);
            this.state.waitUntil(this.state.storage.put("user_names", this.getUserNamesObject()));
            this.state.waitUntil(this.persistSlot({ userNum: uNum, clientId, text: "", version: 0, updatedAt: null }));
          }
        }
        const remaining = this.getActiveUsersList();
        this.broadcast({
          type: "presence",
          clients: remaining.length,
          activeUsers: remaining,
          userNames: this.getUserNamesObject(),
          slots: this.getAllSerializedSlots()
        });
      }
      return jsonResponse({ ok: true }, 200, this.env, request);
    }

    if (url.pathname === "/api/live" && request.method === "GET") {
      const clientId = url.searchParams.get("clientId") || null;
      const yourUserNum = clientId ? this.assignUserNum(clientId) : null;
      const initName = this.sanitizeDisplayName(url.searchParams.get("name"));
      if (yourUserNum && initName) {
        this.userNames.set(yourUserNum, initName);
        this.state.waitUntil(this.state.storage.put("user_names", this.getUserNamesObject()));
      }
      const activeUsers = this.getActiveUsersList();
      return jsonResponse(
        {
          yourUserNum,
          clients: activeUsers.length,
          activeUsers,
          userNames: this.getUserNamesObject(),
          slots: this.getAllSerializedSlots()
        },
        200,
        this.env,
        request
      );
    }

    if (url.pathname === "/api/live/raw" && request.method === "GET") {
      const userParam = url.searchParams.get("user");
      let text = "";
      if (userParam) {
        const slot = this.slots.get(Number(userParam));
        text = slot ? slot.text : "";
      } else {
        text = this.getCombinedText();
      }
      return new Response(text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          ...corsHeaders(this.env, request)
        }
      });
    }

    if (url.pathname === "/api/live" && request.method === "POST") {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 4 * 1024 * 1024) {
        return jsonResponse({ error: "Live Sync supports up to 4 MB per update." }, 413, this.env, request);
      }
      const text = new TextDecoder().decode(bytes);
      const clientId = request.headers.get("X-Client-Id") || `anon_${Date.now()}`;
      const userNum = this.assignUserNum(clientId);
      const prev = this.slots.get(userNum);
      const nextSlot = {
        userNum,
        clientId,
        text,
        version: (prev ? prev.version : 0) + 1,
        updatedAt: new Date().toISOString()
      };
      this.slots.set(userNum, nextSlot);

      const senderTabId = request.headers.get("X-Tab-Id") || null;
      const serialized = { ...this.serializeSlot(nextSlot), senderTabId };
      const activeUsers = this.getActiveUsersList();
      const namesObj = this.getUserNamesObject();
      this.broadcast({
        type: "slot",
        slot: serialized,
        clients: activeUsers.length,
        activeUsers,
        userNames: namesObj
      });
      this.persistChain = this.persistChain.then(() => this.persistSlot(nextSlot)).catch(() => {});
      this.state.waitUntil(this.persistChain);

      return jsonResponse(
        {
          ok: true,
          userNum,
          version: nextSlot.version,
          size: serialized.size,
          updatedAt: nextSlot.updatedAt,
          clients: activeUsers.length,
          activeUsers,
          userNames: namesObj
        },
        200,
        this.env,
        request
      );
    }

    return jsonResponse({ error: "Not found" }, 404, this.env, request);
  }
}

async function checkLoginRateLimit(env, ip, action) {
  if (!env.LIVE_ROOM) return { blocked: false, retryAfterSec: 0 };
  try {
    const id = env.LIVE_ROOM.idFromName("global-live-pad");
    const stub = env.LIVE_ROOM.get(id);
    const res = await stub.fetch(
      `https://internal/internal/login-limit?action=${encodeURIComponent(action)}&ip=${encodeURIComponent(ip)}`,
      { method: "POST" }
    );
    return await res.json();
  } catch (_) {
    return { blocked: false, retryAfterSec: 0 };
  }
}

async function handleLogin(request, env) {
  if (!env.AUTH_USERNAME || !env.AUTH_PASSWORD_HASH || !env.AUTH_SESSION_SECRET) {
    return jsonResponse({ error: "Worker authentication secrets are not configured." }, 500, env, request);
  }

  const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
  const rate = await checkLoginRateLimit(env, clientIp, "check");
  if (rate.blocked) {
    const res = jsonResponse(
      { error: `Too many failed sign-in attempts. Try again in ${rate.retryAfterSec}s.` },
      429,
      env,
      request
    );
    res.headers.set("Retry-After", String(rate.retryAfterSec || 60));
    return res;
  }

  const body = await request.json().catch(() => null);
  const username = typeof body?.username === "string" ? body.username.trim() : "";
  const password = typeof body?.password === "string" ? body.password : "";
  if (!username || !password) {
    return jsonResponse({ error: "Username and password are required." }, 400, env, request);
  }

  const [userOk, passOk] = await Promise.all([
    safeEqualStrings(username, env.AUTH_USERNAME),
    verifyPbkdf2Password(password, env.AUTH_PASSWORD_HASH)
  ]);

  if (!userOk || !passOk) {
    await checkLoginRateLimit(env, clientIp, "fail");
    return jsonResponse({ error: "Invalid username or password." }, 401, env, request);
  }

  await checkLoginRateLimit(env, clientIp, "reset");
  const session = await signSessionToken(env.AUTH_USERNAME, env);
  return jsonResponse(
    {
      ok: true,
      token: session.token,
      username: env.AUTH_USERNAME,
      expiresAt: session.expiresAt
    },
    200,
    env,
    request
  );
}

async function handleUpload(request, env, url) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GITHUB_TOKEN, GITHUB_OWNER, or GITHUB_REPO." }, 500, env, request);
  }

  const body = await request.json().catch(() => null);
  if (!body || !body.filename || !body.contentBase64) {
    return jsonResponse({ error: "Missing filename or contentBase64." }, 400, env, request);
  }
  if (typeof body.contentBase64 !== "string" || body.contentBase64.length > MAX_BASE64_LEN) {
    return jsonResponse({ error: "File exceeds the 25 MB upload limit." }, 413, env, request);
  }

  const branch = env.GITHUB_BRANCH || "main";
  const uploadRoot = env.UPLOAD_ROOT || "uploads";
  const folder = sanitizeFolder(body.folder);
  const safeName = sanitizeSegment(body.filename);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const targetPath = `${uploadRoot}/${folder}/${stamp}_${safeName}`;

  const commitMessage = body.note
    ? `Upload ${safeName} (${folder}) — ${String(body.note).slice(0, 120)}`
    : `Upload ${safeName} (${folder})`;

  const ghUrl = `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/contents/${encodePath(targetPath)}`;

  const ghRes = await fetch(ghUrl, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "GitDrop-Worker/1.0",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: commitMessage,
      content: body.contentBase64,
      branch
    })
  });

  const ghData = await ghRes.json().catch(() => ({}));
  if (!ghRes.ok) {
    return jsonResponse(
      { error: ghData.message || `GitHub API error (${ghRes.status})` },
      ghRes.status,
      env,
      request
    );
  }

  const proxyUrl = `${url.origin}/api/file?path=${encodeURIComponent(targetPath)}`;
  return jsonResponse(
    {
      ok: true,
      path: targetPath,
      folder,
      downloadUrl: proxyUrl,
      githubUrl: ghData.content?.html_url || `https://github.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/blob/${branch}/${encodePath(targetPath)}`
    },
    200,
    env,
    request
  );
}

async function handleListFiles(request, env, url) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GitHub configuration." }, 500, env, request);
  }

  const branch = env.GITHUB_BRANCH || "main";
  const uploadRoot = env.UPLOAD_ROOT || "uploads";
  const treeUrl = `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/git/trees/${encodeURIComponent(branch)}?recursive=1`;

  const ghRes = await fetch(treeUrl, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "GitDrop-Worker/1.0"
    }
  });

  const data = await ghRes.json().catch(() => ({}));
  if (!ghRes.ok) {
    return jsonResponse({ error: data.message || `GitHub API error (${ghRes.status})` }, ghRes.status, env, request);
  }

  const prefix = `${uploadRoot}/`;
  const files = (data.tree || [])
    .filter((item) => item.type === "blob" && item.path.startsWith(prefix) && !item.path.endsWith("/.gitkeep"))
    .map((item) => {
      const rel = item.path.slice(prefix.length);
      const parts = rel.split("/");
      const name = parts.pop();
      const folder = parts.join("/") || "root";
      return {
        name,
        path: item.path,
        folder,
        sha: item.sha,
        size: item.size || 0,
        downloadUrl: `${url.origin}/api/file?path=${encodeURIComponent(item.path)}`,
        githubUrl: `https://github.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/blob/${branch}/${encodePath(item.path)}`
      };
    });

  return jsonResponse(
    {
      repoFullName: `${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
      repoUrl: `https://github.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}`,
      files
    },
    200,
    env,
    request
  );
}

async function handleGetFile(request, env, url) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GitHub configuration." }, 500, env, request);
  }

  const uploadRoot = env.UPLOAD_ROOT || "uploads";
  const branch = env.GITHUB_BRANCH || "main";
  const targetPath = String(url.searchParams.get("path") || "").replace(/^\/+/, "");
  if (!isValidUploadPath(targetPath, uploadRoot)) {
    return jsonResponse({ error: "Invalid file path." }, 400, env, request);
  }

  const repoBase = `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}`;
  const rawHeaders = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github.raw",
    "User-Agent": "GitDrop-Worker/1.0"
  };

  let ghRes = await fetch(`${repoBase}/contents/${encodePath(targetPath)}?ref=${encodeURIComponent(branch)}`, {
    headers: rawHeaders
  });

  // Contents API raw returns 403 for blobs >1 MB; resolve the blob SHA via parent directory listing
  if (ghRes.status === 403) {
    const parentDir = targetPath.split("/").slice(0, -1).join("/");
    const dirRes = await fetch(`${repoBase}/contents/${encodePath(parentDir)}?ref=${encodeURIComponent(branch)}`, {
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "GitDrop-Worker/1.0"
      }
    });
    const dirItems = await dirRes.json().catch(() => null);
    const match = Array.isArray(dirItems) ? dirItems.find((item) => item.path === targetPath && item.sha) : null;
    if (match) {
      ghRes = await fetch(`${repoBase}/git/blobs/${encodeURIComponent(match.sha)}`, { headers: rawHeaders });
    }
  }

  if (!ghRes.ok) {
    return jsonResponse({ error: `Could not read file from GitHub (${ghRes.status}).` }, ghRes.status, env, request);
  }

  return new Response(ghRes.body, {
    status: 200,
    headers: {
      ...resolveDownloadHeaders(targetPath),
      ...corsHeaders(env, request)
    }
  });
}

async function handleDeleteFile(request, env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GitHub configuration." }, 500, env, request);
  }

  const body = await request.json().catch(() => null);
  const uploadRoot = env.UPLOAD_ROOT || "uploads";
  const branch = env.GITHUB_BRANCH || "main";
  const targetPath = String(body?.path || "").replace(/^\/+/, "");

  if (!isValidUploadPath(targetPath, uploadRoot)) {
    return jsonResponse({ error: "Invalid file path." }, 400, env, request);
  }

  const ghUrl = `https://api.github.com/repos/${encodeURIComponent(env.GITHUB_OWNER)}/${encodeURIComponent(env.GITHUB_REPO)}/contents/${encodePath(targetPath)}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_TOKEN}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "GitDrop-Worker/1.0",
    "Content-Type": "application/json"
  };

  let sha = body?.sha;
  if (!sha) {
    const metaRes = await fetch(`${ghUrl}?ref=${encodeURIComponent(branch)}`, { headers });
    const metaData = await metaRes.json().catch(() => ({}));
    if (!metaRes.ok || !metaData.sha) {
      return jsonResponse({ error: metaData.message || "Could not locate file SHA on GitHub." }, metaRes.ok ? 404 : metaRes.status, env, request);
    }
    sha = metaData.sha;
  }

  const filename = targetPath.split("/").pop();
  const delRes = await fetch(ghUrl, {
    method: "DELETE",
    headers,
    body: JSON.stringify({
      message: `Delete ${filename}`,
      sha,
      branch
    })
  });

  const delData = await delRes.json().catch(() => ({}));
  if (!delRes.ok) {
    return jsonResponse({ error: delData.message || `GitHub API error (${delRes.status})` }, delRes.status, env, request);
  }

  return jsonResponse({ ok: true, deleted: targetPath }, 200, env, request);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    if (origin && !isAllowedOriginValue(origin, env)) {
      return jsonResponse({ error: "Origin not allowed." }, 403, env, request);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env, request) });
    }

    const url = new URL(request.url);

    if (url.pathname.startsWith("/internal/")) {
      return jsonResponse({ error: "Not found" }, 404, env, request);
    }
    if (url.pathname === "/health") {
      return jsonResponse({ status: "ok" }, 200, env, request);
    }
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      return handleLogin(request, env);
    }
    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      return jsonResponse({ ok: true }, 200, env, request);
    }

    const allowQueryFallback =
      url.pathname === "/api/live/ws" ||
      url.pathname === "/api/live/leave" ||
      url.pathname === "/api/file";
    const { token, wsProtocol } = extractAuth(request, url, allowQueryFallback);
    const session = await verifySessionToken(token, env);
    if (!session) {
      return jsonResponse({ error: "Authentication required." }, 401, env, request);
    }

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      return jsonResponse(
        { ok: true, authenticated: true, username: session.u, expiresAt: session.exp * 1000 },
        200,
        env,
        request
      );
    }

    if (url.pathname.startsWith("/api/live")) {
      if (!env.LIVE_ROOM) {
        return jsonResponse({ error: "LIVE_ROOM Durable Object binding is not configured in wrangler.toml." }, 500, env, request);
      }
      const id = env.LIVE_ROOM.idFromName("global-live-pad");
      const stub = env.LIVE_ROOM.get(id);
      if (wsProtocol) {
        const forwarded = new Request(request, {
          headers: new Headers([
            ...Array.from(request.headers.entries()),
            ["X-GitDrop-Ws-Protocol", wsProtocol]
          ])
        });
        return stub.fetch(forwarded);
      }
      return stub.fetch(request);
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      return handleUpload(request, env, url);
    }
    if (url.pathname === "/api/files" && request.method === "GET") {
      return handleListFiles(request, env, url);
    }
    if (url.pathname === "/api/files" && request.method === "DELETE") {
      return handleDeleteFile(request, env);
    }
    if (url.pathname === "/api/file" && request.method === "GET") {
      return handleGetFile(request, env, url);
    }

    return jsonResponse({ error: "Not found" }, 404, env, request);
  }
};
