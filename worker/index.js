/**
 * GitDrop Cloudflare Worker + Multi-User LiveClipRoom Durable Object
 * ------------------------------------------------------------------
 * 1. Receives anonymous file uploads from GitHub Pages -> commits to GitHub repo
 * 2. Lists & deletes files in the GitHub repo
 * 3. Multi-user real-time Live Text Sync via WebSockets:
 *    Each connected device gets a numbered marker (1, 2, 3, ...), can set a custom
 *    display name (e.g. "Aditya") synced live across all devices, and has its own
 *    live slot so simultaneous typing never overwrites.
 */

const INLINE_WS_LIMIT = 512 * 1024;

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Client-Id, X-Tab-Id"
  };
}

function jsonResponse(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(env)
    }
  });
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

export class LiveClipRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = new Map(); // ws -> { clientId, userNum }
    this.clientToUserNum = new Map(); // clientId -> userNum
    this.clientLastSeen = new Map(); // clientId -> epoch ms
    this.userNames = new Map(); // userNum -> custom display name
    this.slots = new Map(); // userNum -> { userNum, clientId, text, version, updatedAt }
    this.persistChain = Promise.resolve();
    this.ready = state.blockConcurrencyWhile(() => this.ensureLoaded());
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

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(this.env) });
    }

    if (url.pathname === "/api/live/ws" && request.headers.get("Upgrade") === "websocket") {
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

      return new Response(null, { status: 101, webSocket: client });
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
        this.env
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
      return jsonResponse({ ok: true, activeUsers: this.getActiveUsersList() }, 200, this.env);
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
      return jsonResponse({ ok: true }, 200, this.env);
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
        this.env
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
          ...corsHeaders(this.env)
        }
      });
    }

    if (url.pathname === "/api/live" && request.method === "POST") {
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength > 4 * 1024 * 1024) {
        return jsonResponse({ error: "Live Sync supports up to 4 MB per update." }, 413, this.env);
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
        this.env
      );
    }

    return jsonResponse({ error: "Not found" }, 404, this.env);
  }
}

async function handleUpload(request, env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GITHUB_TOKEN, GITHUB_OWNER, or GITHUB_REPO." }, 500, env);
  }

  const body = await request.json().catch(() => null);
  if (!body || !body.filename || !body.contentBase64) {
    return jsonResponse({ error: "Missing filename or contentBase64." }, 400, env);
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
      env
    );
  }

  const rawUrl = `https://raw.githubusercontent.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/${branch}/${encodePath(targetPath)}`;
  return jsonResponse(
    {
      ok: true,
      path: targetPath,
      folder,
      downloadUrl: ghData.content?.download_url || rawUrl,
      githubUrl: ghData.content?.html_url || `https://github.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/blob/${branch}/${encodePath(targetPath)}`
    },
    200,
    env
  );
}

async function handleListFiles(env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GitHub configuration." }, 500, env);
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
    return jsonResponse({ error: data.message || `GitHub API error (${ghRes.status})` }, ghRes.status, env);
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
        downloadUrl: `https://raw.githubusercontent.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/${branch}/${encodePath(item.path)}`,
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
    env
  );
}

async function handleDeleteFile(request, env) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_OWNER || !env.GITHUB_REPO) {
    return jsonResponse({ error: "Worker is missing GitHub configuration." }, 500, env);
  }

  const body = await request.json().catch(() => null);
  const uploadRoot = env.UPLOAD_ROOT || "uploads";
  const branch = env.GITHUB_BRANCH || "main";
  const targetPath = String(body?.path || "").replace(/^\/+/, "");

  if (!targetPath.startsWith(`${uploadRoot}/`) || targetPath.split("/").some((segment) => !segment || segment === "." || segment === ".." || segment.includes("\\")) || targetPath.endsWith("/.gitkeep")) {
    return jsonResponse({ error: "Invalid file path." }, 400, env);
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
      return jsonResponse({ error: metaData.message || "Could not locate file SHA on GitHub." }, metaRes.ok ? 404 : metaRes.status, env);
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
    return jsonResponse({ error: delData.message || `GitHub API error (${delRes.status})` }, delRes.status, env);
  }

  return jsonResponse({ ok: true, deleted: targetPath }, 200, env);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const url = new URL(request.url);

    if (url.pathname.startsWith("/api/live")) {
      if (!env.LIVE_ROOM) {
        return jsonResponse({ error: "LIVE_ROOM Durable Object binding is not configured in wrangler.toml." }, 500, env);
      }
      const id = env.LIVE_ROOM.idFromName("global-live-pad");
      const stub = env.LIVE_ROOM.get(id);
      return stub.fetch(request);
    }

    if (url.pathname === "/api/upload" && request.method === "POST") {
      return handleUpload(request, env);
    }
    if (url.pathname === "/api/files" && request.method === "GET") {
      return handleListFiles(env);
    }
    if (url.pathname === "/api/files" && request.method === "DELETE") {
      return handleDeleteFile(request, env);
    }
    if (url.pathname === "/health") {
      return jsonResponse({ status: "ok" }, 200, env);
    }

    return jsonResponse({ error: "Not found" }, 404, env);
  }
};
