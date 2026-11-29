/**
 * GitDrop Cloudflare Worker
 * -------------------------
 * Receives anonymous file uploads from your GitHub Pages site and commits them
 * directly into your GitHub repository under `uploads/<format-folder>/`.
 *
 * Required Wrangler Secrets / Vars:
 *   - GITHUB_TOKEN  (secret: Fine-grained PAT with Contents: Read & Write on target repo)
 *   - GITHUB_OWNER  (var in wrangler.toml)
 *   - GITHUB_REPO   (var in wrangler.toml)
 *   - GITHUB_BRANCH (var in wrangler.toml, default: "main")
 *   - ALLOWED_ORIGIN (var in wrangler.toml, e.g. "https://username.github.io" or "*")
 */

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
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
