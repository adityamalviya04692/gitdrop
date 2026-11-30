/**
 * GitDrop Cloudflare Worker + LiveClipRoom Durable Object
 * -------------------------------------------------------
 * 1. Receives anonymous file uploads from GitHub Pages -> commits to GitHub repo
 * 2. Lists & deletes files in the GitHub repo
 * 3. Real-time cross-device Live Text Sync via WebSockets (LiveClipRoom Durable Object)
 *    supporting arbitrarily large text without refreshing the page.
 */

const INLINE_WS_LIMIT = 512 * 1024; // Send inline up to 512 KB; larger payloads trigger instant raw HTTP fetch

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Client-Id"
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

/**
 * Durable Object: Real-Time Live Clipboard Room
 * Holds the latest text (of any size, chunked across storage keys) and
 * broadcasts instant updates over WebSockets to all connected devices.
 */
export class LiveClipRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = new Set();
    this.text = "";
    this.version = 0;
    this.updatedAt = null;
    this.senderId = null;
    this.ready = state.blockConcurrencyWhile(() => this.ensureLoaded());
  }

  async ensureLoaded() {
    const meta = await this.state.storage.get("meta");
    if (meta) {
      this.version = meta.version || 0;
      this.updatedAt = meta.updatedAt || null;
      this.senderId = meta.senderId || null;
      const chunkCount = meta.chunks || 0;
      if (chunkCount > 0) {
        const parts = [];
        for (let i = 0; i < chunkCount; i++) {
          const c = await this.state.storage.get(`chunk_${i}`);
          if (typeof c === "string") parts.push(c);
        }
        this.text = parts.join("");
      }
    }
  }

  async persistText(text) {
    const CHUNK_CHARS = 60000;
    const prevMeta = (await this.state.storage.get("meta")) || { chunks: 0 };
    const newChunks = [];
    for (let i = 0; i < text.length; i += CHUNK_CHARS) {
      newChunks.push(text.slice(i, i + CHUNK_CHARS));
    }
    const writes = {
      meta: {
        version: this.version,
        updatedAt: this.updatedAt,
        senderId: this.senderId,
        chunks: newChunks.length
      }
    };
    for (let i = 0; i < newChunks.length; i++) {
      writes[`chunk_${i}`] = newChunks[i];
    }
    await this.state.storage.put(writes);

    if (prevMeta.chunks > newChunks.length) {
      const toDelete = [];
      for (let i = newChunks.length; i < prevMeta.chunks; i++) {
        toDelete.push(`chunk_${i}`);
      }
      if (toDelete.length) await this.state.storage.delete(toDelete);
    }
  }

  buildEvent() {
    const size = new TextEncoder().encode(this.text).byteLength;
    const base = {
      version: this.version,
      size,
      updatedAt: this.updatedAt,
      senderId: this.senderId,
      clients: this.sockets.size
    };
    if (size <= INLINE_WS_LIMIT) {
      return { ...base, text: this.text, fetchRaw: false };
    }
    return { ...base, fetchRaw: true };
  }

  broadcast(payload) {
    const msg = JSON.stringify(payload);
    for (const ws of this.sockets) {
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
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sockets.add(server);
      server.send(JSON.stringify(this.buildEvent()));

      server.addEventListener("close", () => this.sockets.delete(server));
      server.addEventListener("error", () => this.sockets.delete(server));

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === "/api/live" && request.method === "GET") {
      return jsonResponse(this.buildEvent(), 200, this.env);
    }

    if (url.pathname === "/api/live/raw" && request.method === "GET") {
      return new Response(this.text, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Live-Version": String(this.version),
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
      const senderId = request.headers.get("X-Client-Id") || null;
      return this.state.blockConcurrencyWhile(async () => {
        this.text = text;
        this.version += 1;
        this.updatedAt = new Date().toISOString();
        this.senderId = senderId;

        const evt = this.buildEvent();
        await this.persistText(text);
        this.broadcast(evt);


        return jsonResponse(
          {
            ok: true,
            version: this.version,
            size: evt.size,
            updatedAt: this.updatedAt,
            clients: this.sockets.size
          },
          200,
          this.env
        );
      });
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
