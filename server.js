/**
 * Zero-dependency local test server for GitDrop.
 * Run: `node server.js`
 *   - Upload Portal: http://localhost:3000/
 *   - File Vault:    http://localhost:3000/vault.html
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const { sanitizeFilename } = require("./js/classifier.js");

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const UPLOADS_DIR = path.join(ROOT, "uploads");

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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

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

        // Prune empty parent folders inside uploads/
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
  const safeAbs = path.normalize(path.join(ROOT, reqPath));
  if (!safeAbs.startsWith(ROOT) || !fs.existsSync(safeAbs) || fs.statSync(safeAbs).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    return res.end("Not Found");
  }

  const ext = path.extname(safeAbs).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(safeAbs).pipe(res);
});

server.listen(PORT, () => {
  console.log(`GitDrop local server running:`);
  console.log(`  Upload Portal : http://localhost:${PORT}/`);
  console.log(`  File Vault    : http://localhost:${PORT}/vault.html`);
});
