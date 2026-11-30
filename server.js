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
const HOST = process.env.HOST || "0.0.0.0";
const ROOT = __dirname;
const UPLOADS_DIR = path.join(ROOT, "uploads");
const LIVE_FILE = path.join(UPLOADS_DIR, "live", "live-clip.txt");
const INLINE_SSE_LIMIT = 512 * 1024; // Push text inline up to 512 KB; larger payloads trigger instant raw fetch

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

// Multi-user real-time live sync state: each connected device gets a numbered marker (1, 2, 3, ...)
const clientToUserNum = new Map(); // clientId -> userNum
const slots = new Map(); // userNum -> { userNum, clientId, text, version, updatedAt }
const sseClients = new Map(); // res -> { clientId, userNum }

function assignUserNum(clientId) {
  if (clientId && clientToUserNum.has(clientId)) {
    return clientToUserNum.get(clientId);
  }
  // Find lowest available positive integer not currently used by an active client or non-empty slot
  const activeNums = new Set();
  for (const info of sseClients.values()) {
    activeNums.add(info.userNum);
  }
  for (const [num, slot] of slots.entries()) {
    if (slot.text && slot.text.length > 0) activeNums.add(num);
  }
  let candidate = 1;
  while (activeNums.has(candidate)) candidate++;
  if (clientId) clientToUserNum.set(clientId, candidate);
  return candidate;
}

function serializeSlot(slot) {
  const size = Buffer.byteLength(slot.text || "", "utf8");
  const base = {
    userNum: slot.userNum,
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

function getCombinedText() {
  const nonEmpty = Array.from(slots.values())
    .filter((s) => s.text && s.text.length > 0)
    .sort((a, b) => a.userNum - b.userNum);
  if (nonEmpty.length === 0) return "";
  if (nonEmpty.length === 1) return nonEmpty[0].text;
  return nonEmpty.map((s) => `[${s.userNum}]\n${s.text}`).join("\n\n");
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
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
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
  const url = new URL(req.url, `http://${req.headers.host}`);

  // --- Multi-User Real-Time Live Text Sync Endpoints ---
  if (url.pathname === "/api/live/stream" && req.method === "GET") {
    const clientId = url.searchParams.get("clientId") || `anon_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const userNum = assignUserNum(clientId);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive"
    });
    res.write(": connected\n\n");
    sseClients.set(res, { clientId, userNum });

    // Send initial assignment + all active user slots to this client
    res.write(
      `event: init\ndata: ${JSON.stringify({
        yourUserNum: userNum,
        clients: sseClients.size,
        slots: getAllSerializedSlots()
      })}\n\n`
    );

    // Notify everyone of updated connected count
    broadcastSSE("presence", { clients: sseClients.size });

    const keepAlive = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch (_) {
        clearInterval(keepAlive);
        sseClients.delete(res);
      }
    }, 20000);

    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
      broadcastSSE("presence", { clients: sseClients.size });
    });
    return;
  }

  if (url.pathname === "/api/live" && req.method === "GET") {
    const clientId = url.searchParams.get("clientId") || null;
    const yourUserNum = clientId ? assignUserNum(clientId) : null;
    return sendJson(res, 200, {
      yourUserNum,
      clients: sseClients.size,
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
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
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

        // Persist combined text snapshot asynchronously
        fs.mkdirSync(path.dirname(LIVE_FILE), { recursive: true });
        fs.writeFile(LIVE_FILE, getCombinedText(), "utf8", () => {});

        const serialized = serializeSlot(nextSlot);
        broadcastSSE("slot", {
          slot: serialized,
          clients: sseClients.size
        });

        return sendJson(res, 200, {
          ok: true,
          userNum,
          version: nextSlot.version,
          size: serialized.size,
          updatedAt: nextSlot.updatedAt,
          clients: sseClients.size
        });
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    });
    return;
  }

  // --- Vault & Upload Endpoints ---
  if (url.pathname === "/api/files" && req.method === "GET") {
    return sendJson(res, 200, { files: walkUploads(UPLOADS_DIR) });
  }

  if (url.pathname === "/api/files" && req.method === "DELETE") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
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
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    });
    return;
  }

  if (url.pathname === "/api/upload" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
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
      } catch (err) {
        return sendJson(res, 500, { error: err.message });
      }
    });
    return;
  }

  // Static file serving
  let reqPath = decodeURIComponent(url.pathname);
  if (reqPath === "/") reqPath = "/index.html";
  if (reqPath === "/live") reqPath = "/live.html";
  const safeAbs = path.normalize(path.join(ROOT, reqPath));
  if (!safeAbs.startsWith(ROOT) || !fs.existsSync(safeAbs) || fs.statSync(safeAbs).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not Found");
  }

  const ext = path.extname(safeAbs).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(safeAbs).pipe(res);
});

server.listen(PORT, HOST, () => {
  console.log(`GitDrop local server running:`);
  console.log(`  Upload Portal : http://localhost:${PORT}/`);
  console.log(`  Live Sync Pad : http://localhost:${PORT}/live.html`);
  console.log(`  File Vault    : http://localhost:${PORT}/vault.html`);
  const ips = getLanIps();
  if (ips.length) {
    console.log(`  Other devices on same Wi-Fi:`);
    for (const ip of ips) {
      console.log(`    http://${ip}:${PORT}/  (or /live.html)`);
    }
  }
});
