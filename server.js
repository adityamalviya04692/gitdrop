/**
 * Zero-dependency local server for GitDrop (Upload + Vault + Multi-User Real-Time Live Sync).
 * Run: `node server.js`
 *   - Upload Portal : http://localhost:3000/
 *   - Live Text Sync: http://localhost:3000/live.html
 *   - File Vault    : http://localhost:3000/vault.html
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { sanitizeFilename } = require("./js/classifier.js");

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const ROOT = fs.realpathSync(__dirname);
const UPLOADS_DIR = path.join(ROOT, "uploads");
const LIVE_FILE = path.join(UPLOADS_DIR, "live", "live-clip.txt");
const INLINE_SSE_LIMIT = 512 * 1024;
const CLIENT_TTL_MS = 180000; // 3-minute grace for backgrounded/switched tabs; explicit tab close removes immediately
const MAX_UPLOAD_BODY_BYTES = 36 * 1024 * 1024;
const MAX_LIVE_BODY_BYTES = 4 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 64 * 1024;

const ALLOWED_STATIC_HTML = new Set(["/index.html", "/vault.html", "/live.html", "/login.html"]);
const ALLOWED_STATIC_DIRS = ["/css/", "/js/", "/uploads/"];
const ACTIVE_UPLOAD_EXTS = new Set([".html", ".htm", ".xhtml", ".svg", ".xml", ".js", ".mjs"]);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8"
};

// Multi-user real-time live sync state
const clientToUserNum = new Map(); // clientId -> userNum
const clientLastSeen = new Map(); // clientId -> epoch ms
const userNames = new Map(); // userNum -> custom display name
const slots = new Map(); // userNum -> { userNum, clientId, text, version, updatedAt }
const sseClients = new Map(); // res -> { clientId, userNum }

function sanitizeDisplayName(raw) {
  return String(raw || "").replace(/[\r\n\t]/g, " ").trim().slice(0, 32);
}

function getDisplayName(userNum) {
  return userNames.get(userNum) || `User ${userNum}`;
}

function getUserNamesObject() {
  const obj = {};
  for (const [num, name] of userNames.entries()) {
    if (name) obj[num] = name;
  }
  return obj;
}

function pruneExpiredClients() {
  const now = Date.now();
  let changed = false;
  const connectedCids = new Set(Array.from(sseClients.values()).map((i) => i.clientId));
  for (const [cid, ts] of Array.from(clientLastSeen.entries())) {
    if (connectedCids.has(cid)) continue;
    if (now - ts > CLIENT_TTL_MS) {
      const uNum = clientToUserNum.get(cid);
      clientLastSeen.delete(cid);
      clientToUserNum.delete(cid);
      if (uNum != null) {
        const stillHeld = Array.from(sseClients.values()).some((i) => i.userNum === uNum);
        if (!stillHeld) {
          slots.delete(uNum);
          userNames.delete(uNum);
        }
      }
      changed = true;
    }
  }
  return changed;
}

function getActiveUserNums() {
  pruneExpiredClients();
  const active = new Set();
  for (const info of sseClients.values()) {
    active.add(info.userNum);
  }
  for (const [cid] of clientLastSeen.entries()) {
    if (clientToUserNum.has(cid)) {
      active.add(clientToUserNum.get(cid));
    }
  }
  return active;
}

setInterval(() => {
  if (pruneExpiredClients()) {
    const remaining = getActiveUsersList();
    broadcastSSE("presence", {
      clients: remaining.length,
      activeUsers: remaining,
      userNames: getUserNamesObject(),
      slots: getAllSerializedSlots()
    });
  }
}, 15000);

function assignUserNum(clientId) {
  const now = Date.now();
  if (clientId) clientLastSeen.set(clientId, now);
  if (clientId && clientToUserNum.has(clientId)) {
    return clientToUserNum.get(clientId);
  }
  const taken = getActiveUserNums();
  for (const [num, slot] of slots.entries()) {
    if (slot.text && slot.text.length > 0) taken.add(num);
  }
  let candidate = 1;
  while (taken.has(candidate)) candidate++;
  if (clientId) clientToUserNum.set(clientId, candidate);
  return candidate;
}

function serializeSlot(slot) {
  const size = Buffer.byteLength(slot.text || "", "utf8");
  const base = {
    userNum: slot.userNum,
    name: getDisplayName(slot.userNum),
    clientId: slot.clientId,
    version: slot.version,
    size,
    updatedAt: slot.updatedAt
  };
  if (size <= INLINE_SSE_LIMIT) {
    return { ...base, text: slot.text || "", fetchRaw: false };
  }
  return { ...base, fetchRaw: true };
}

function getAllSerializedSlots() {
  return Array.from(slots.values())
    .sort((a, b) => a.userNum - b.userNum)
    .map(serializeSlot);
}

function getActiveUsersList() {
  return Array.from(getActiveUserNums()).sort((a, b) => a - b);
}

function getCombinedText() {
  const nonEmpty = Array.from(slots.values())
    .filter((s) => s.text && s.text.length > 0)
    .sort((a, b) => a.userNum - b.userNum);
  if (nonEmpty.length === 0) return "";
  if (nonEmpty.length === 1) return nonEmpty[0].text;
  return nonEmpty
    .map((s) => {
      const custom = userNames.get(s.userNum);
      const header = custom ? `[${s.userNum} · ${custom}]` : `[${s.userNum}]`;
      return `${header}\n${s.text}`;
    })
    .join("\n\n");
}

function broadcastSSE(eventName, payload) {
  const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients.keys()) {
    try {
      res.write(msg);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(obj));
}

function readRequestBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.destroy();
        const err = new Error("Payload too large");
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function walkUploads(dir, relBase = "") {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".gitkeep" || entry.name === ".DS_Store") continue;
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkUploads(full, rel));
    } else {
      const stat = fs.statSync(full);
      const parts = rel.split("/");
      const name = parts.pop();
      const folder = parts.join("/") || "root";
      const repoPath = `uploads/${rel}`;
      out.push({
        name,
        path: repoPath,
        folder,
        size: stat.size,
        updatedAt: stat.mtimeMs,
        downloadUrl: `/${repoPath.split("/").map(encodeURIComponent).join("/")}`
      });
    }
  }
  return out;
}

function sanitizeFolder(folder) {
  const parts = String(folder || "other/misc")
    .split("/")
    .map((p) => p.replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase())
    .filter(Boolean);
  return parts.length > 0 ? parts.join("/") : "other/misc";
}

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const iface of list || []) {
      if (iface.family === "IPv4" && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  } catch (_) {
    return sendJson(res, 400, { error: "Malformed request URL" });
  }

  if (url.pathname === "/api/auth/session" && req.method === "GET") {
    return sendJson(res, 200, { ok: true, local: true, authenticated: true, username: "local" });
  }
  if (url.pathname === "/health" && req.method === "GET") {
    return sendJson(res, 200, { status: "ok", local: true });
  }

  // --- Multi-User Real-Time Live Text Sync Endpoints ---
  if (url.pathname === "/api/live/stream" && req.method === "GET") {
    const clientId = url.searchParams.get("clientId") || `anon_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const tabId = url.searchParams.get("tabId") || `tab_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const userNum = assignUserNum(clientId);
    const initName = sanitizeDisplayName(url.searchParams.get("name"));
    if (initName) userNames.set(userNum, initName);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    res.write(": connected\n\n");
    sseClients.set(res, { clientId, tabId, userNum });

    const activeUsers = getActiveUsersList();
    const namesObj = getUserNamesObject();
    res.write(
      `event: init\ndata: ${JSON.stringify({
        yourUserNum: userNum,
        clients: activeUsers.length,
        activeUsers,
        userNames: namesObj,
        slots: getAllSerializedSlots()
      })}\n\n`
    );

    broadcastSSE("presence", { clients: activeUsers.length, activeUsers, userNames: namesObj });

    const keepAlive = setInterval(() => {
      clientLastSeen.set(clientId, Date.now());
      try {
        res.write(": ping\n\n");
      } catch (_) {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
      if (clientToUserNum.has(clientId)) {
        clientLastSeen.set(clientId, Date.now());
      }
      const remaining = getActiveUsersList();
      broadcastSSE("presence", {
        clients: remaining.length,
        activeUsers: remaining,
        userNames: getUserNamesObject(),
        slots: getAllSerializedSlots()
      });
    });
    return;
  }

  if (url.pathname === "/api/live/name" && req.method === "POST") {
    readRequestBody(req, MAX_JSON_BODY_BYTES)
      .then((buf) => {
        const body = buf.length ? JSON.parse(buf.toString("utf8")) : {};
        const clientId = req.headers["x-client-id"] ? String(req.headers["x-client-id"]) : `anon_${Date.now()}`;
        const userNum = assignUserNum(clientId);
        const cleanName = sanitizeDisplayName(body.name);
        if (cleanName) {
          userNames.set(userNum, cleanName);
        } else {
          userNames.delete(userNum);
        }
        const activeUsers = getActiveUsersList();
        const namesObj = getUserNamesObject();
        broadcastSSE("presence", { clients: activeUsers.length, activeUsers, userNames: namesObj });
        return sendJson(res, 200, {
          ok: true,
          userNum,
          name: getDisplayName(userNum),
          userNames: namesObj,
          activeUsers,
          clients: activeUsers.length
        });
      })
      .catch((err) => sendJson(res, err.statusCode || 400, { error: err.message }));
    return;
  }

  if (url.pathname === "/api/live/ping" && req.method === "POST") {
    const clientId = url.searchParams.get("clientId") || (req.headers["x-client-id"] ? String(req.headers["x-client-id"]) : null);
    if (clientId) {
      const userNum = assignUserNum(clientId);
      const initName = sanitizeDisplayName(url.searchParams.get("name"));
      if (initName) userNames.set(userNum, initName);
    }
    return sendJson(res, 200, { ok: true, activeUsers: getActiveUsersList() });
  }

  if (url.pathname === "/api/live/leave" && req.method === "POST") {
    const clientId = url.searchParams.get("clientId") || (req.headers["x-client-id"] ? String(req.headers["x-client-id"]) : null);
    const tabId = url.searchParams.get("tabId") || (req.headers["x-tab-id"] ? String(req.headers["x-tab-id"]) : null);
    if (clientId) {
      const uNum = clientToUserNum.get(clientId);
      for (const [r, info] of sseClients.entries()) {
        if (info.clientId === clientId && (!tabId || info.tabId === tabId)) {
          sseClients.delete(r);
        }
      }
      const stillOnline = Array.from(sseClients.values()).some((info) => info.clientId === clientId);
      if (!stillOnline) {
        clientLastSeen.delete(clientId);
        clientToUserNum.delete(clientId);
        if (uNum != null) {
          slots.delete(uNum);
          userNames.delete(uNum);
          fs.mkdirSync(path.dirname(LIVE_FILE), { recursive: true });
          fs.writeFile(LIVE_FILE, getCombinedText(), "utf8", () => {});
        }
      }
      const remaining = getActiveUsersList();
      broadcastSSE("presence", {
        clients: remaining.length,
        activeUsers: remaining,
        userNames: getUserNamesObject(),
        slots: getAllSerializedSlots()
      });
    }
    return sendJson(res, 200, { ok: true });
  }

  if (url.pathname === "/api/live" && req.method === "GET") {
    const clientId = url.searchParams.get("clientId") || null;
    const yourUserNum = clientId ? assignUserNum(clientId) : null;
    const initName = sanitizeDisplayName(url.searchParams.get("name"));
    if (yourUserNum && initName) userNames.set(yourUserNum, initName);
    const activeUsers = getActiveUsersList();
    return sendJson(res, 200, {
      yourUserNum,
      clients: activeUsers.length,
      activeUsers,
      userNames: getUserNamesObject(),
      slots: getAllSerializedSlots()
    });
  }

  if (url.pathname === "/api/live/raw" && req.method === "GET") {
    const userParam = url.searchParams.get("user");
    let text = "";
    if (userParam) {
      const slot = slots.get(Number(userParam));
      text = slot ? slot.text : "";
    } else {
      text = getCombinedText();
    }
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store"
    });
    return res.end(text);
  }

  if (url.pathname === "/api/live" && req.method === "POST") {
    readRequestBody(req, MAX_LIVE_BODY_BYTES)
      .then((buf) => {
        const text = buf.toString("utf8");
        const clientId = req.headers["x-client-id"] ? String(req.headers["x-client-id"]) : `anon_${Date.now()}`;
        const userNum = assignUserNum(clientId);
        const prev = slots.get(userNum);
        const nextSlot = {
          userNum,
          clientId,
          text,
          version: (prev ? prev.version : 0) + 1,
          updatedAt: new Date().toISOString()
        };
        slots.set(userNum, nextSlot);

        fs.mkdirSync(path.dirname(LIVE_FILE), { recursive: true });
        fs.writeFile(LIVE_FILE, getCombinedText(), "utf8", () => {});

        const senderTabId = req.headers["x-tab-id"] ? String(req.headers["x-tab-id"]) : null;
        const serialized = { ...serializeSlot(nextSlot), senderTabId };
        const activeUsers = getActiveUsersList();
        const namesObj = getUserNamesObject();
        broadcastSSE("slot", {
          slot: serialized,
          clients: activeUsers.length,
          activeUsers,
          userNames: namesObj
        });

        return sendJson(res, 200, {
          ok: true,
          userNum,
          version: nextSlot.version,
          size: serialized.size,
          updatedAt: nextSlot.updatedAt,
          clients: activeUsers.length,
          activeUsers,
          userNames: namesObj
        });
      })
      .catch((err) => sendJson(res, err.statusCode || 500, { error: err.message }));
    return;
  }

  // --- Vault & Upload Endpoints ---
  if (url.pathname === "/api/files" && req.method === "GET") {
    return sendJson(res, 200, { files: walkUploads(UPLOADS_DIR) });
  }

  if (url.pathname === "/api/files" && req.method === "DELETE") {
    readRequestBody(req, MAX_JSON_BODY_BYTES)
      .then((buf) => {
        const body = buf.length ? JSON.parse(buf.toString("utf8")) : {};
        const targetRel = String(body.path || url.searchParams.get("path") || "").replace(/^\/+/, "");
        if (!targetRel.startsWith("uploads/") || targetRel.endsWith("/.gitkeep")) {
          return sendJson(res, 400, { error: "Invalid file path" });
        }
        const safeAbs = path.normalize(path.join(ROOT, targetRel));
        if (!safeAbs.startsWith(UPLOADS_DIR + path.sep)) {
          return sendJson(res, 403, { error: "Path outside uploads directory" });
        }
        if (!fs.existsSync(safeAbs) || fs.statSync(safeAbs).isDirectory()) {
          return sendJson(res, 404, { error: "File not found" });
        }
        const relativeRealPath = path.relative(fs.realpathSync(UPLOADS_DIR), fs.realpathSync(safeAbs));
        if (relativeRealPath.split(path.sep)[0] === ".." || path.isAbsolute(relativeRealPath)) {
          return sendJson(res, 403, { error: "Path outside uploads directory" });
        }
        fs.unlinkSync(safeAbs);

        let dir = path.dirname(safeAbs);
        while (dir.startsWith(UPLOADS_DIR + path.sep)) {
          if (fs.readdirSync(dir).length === 0) {
            fs.rmdirSync(dir);
            dir = path.dirname(dir);
          } else {
            break;
          }
        }

        return sendJson(res, 200, { ok: true, deleted: targetRel });
      })
      .catch((err) => sendJson(res, err.statusCode || 400, { error: err.message }));
    return;
  }

  if (url.pathname === "/api/upload" && req.method === "POST") {
    readRequestBody(req, MAX_UPLOAD_BODY_BYTES)
      .then((buf) => {
        const body = JSON.parse(buf.toString("utf8"));
        if (!body.filename || !body.contentBase64) {
          return sendJson(res, 400, { error: "Missing filename or contentBase64" });
        }
        const folder = sanitizeFolder(body.folder);
        const safeName = sanitizeFilename(body.filename);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const destDir = path.join(UPLOADS_DIR, ...folder.split("/"));
        fs.mkdirSync(destDir, { recursive: true });
        const finalName = `${stamp}_${safeName}`;
        const destPath = path.join(destDir, finalName);
        fs.writeFileSync(destPath, Buffer.from(body.contentBase64, "base64"));

        const relPath = `uploads/${folder}/${finalName}`;
        return sendJson(res, 200, {
          ok: true,
          path: relPath,
          folder,
          downloadUrl: `/${relPath.split("/").map(encodeURIComponent).join("/")}`
        });
      })
      .catch((err) => sendJson(res, err.statusCode || 500, { error: err.message }));
    return;
  }

  // Static file serving with strict allowlist and traversal protection
  let reqPath;
  try {
    reqPath = decodeURIComponent(url.pathname);
  } catch (_) {
    res.writeHead(400, { "Content-Type": "text/plain" });
    return res.end("Bad Request");
  }
  if (reqPath === "/") reqPath = "/index.html";
  if (reqPath === "/live") reqPath = "/live.html";

  const isAllowedPath =
    ALLOWED_STATIC_HTML.has(reqPath) ||
    ALLOWED_STATIC_DIRS.some((prefix) => reqPath.startsWith(prefix));
  const hasDotSegment = reqPath
    .split("/")
    .filter(Boolean)
    .some((seg) => seg === "." || seg === ".." || seg.startsWith("."));

  if (!isAllowedPath || hasDotSegment) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    return res.end("Forbidden");
  }

  const candidateAbs = path.normalize(path.join(ROOT, reqPath));
  if (!candidateAbs.startsWith(ROOT + path.sep) || !fs.existsSync(candidateAbs)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not Found");
  }
  const safeAbs = fs.realpathSync(candidateAbs);
  if (!safeAbs.startsWith(ROOT + path.sep) || fs.statSync(safeAbs).isDirectory()) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    return res.end("Forbidden");
  }

  const ext = path.extname(safeAbs).toLowerCase();
  const isUploadedAsset = reqPath.startsWith("/uploads/");
  const headers = {
    "Content-Type": isUploadedAsset && ACTIVE_UPLOAD_EXTS.has(ext)
      ? "application/octet-stream"
      : (MIME[ext] || "application/octet-stream"),
    "X-Content-Type-Options": "nosniff"
  };
  if (isUploadedAsset && ACTIVE_UPLOAD_EXTS.has(ext)) {
    headers["Content-Disposition"] = `attachment; filename="${path.basename(safeAbs).replace(/["\r\n\\]/g, "_")}"`;
  }
  res.writeHead(200, headers);
  fs.createReadStream(safeAbs).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`GitDrop local server running (${HOST}:${PORT}):`);
  console.log(`  Upload Portal : http://localhost:${PORT}/`);
  console.log(`  Live Sync Pad : http://localhost:${PORT}/live.html`);
  console.log(`  File Vault    : http://localhost:${PORT}/vault.html`);
  if (HOST === "0.0.0.0") {
    const ips = getLanIps();
    if (ips.length) {
      console.log(`  Other devices on same Wi-Fi:`);
      for (const ip of ips) {
        console.log(`    http://${ip}:${PORT}/  (or /live.html)`);
      }
    }
  }
});
