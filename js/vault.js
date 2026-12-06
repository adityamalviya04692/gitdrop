(function () {
  const baseCfg = window.GITDROP_CONFIG || {};
  const { classifyFile, formatBytes } = window.GitDropClassifier;

  const isLocal =
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1" ||
    location.hostname === "" ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(location.hostname) ||
    location.hostname.endsWith(".local");

  const folderListEl = document.getElementById("folderList");
  const filesTbody = document.getElementById("filesTbody");
  const emptyState = document.getElementById("emptyState");
  const searchInput = document.getElementById("searchInput");
  const totalFilesBadge = document.getElementById("totalFilesBadge");
  const vaultModeChip = document.getElementById("vaultModeChip");
  const vaultBanner = document.getElementById("vaultBanner");
  const repoSubtitle = document.getElementById("repoSubtitle");
  const openGithubFolderLink = document.getElementById("openGithubFolderLink");

  const settingsDrawer = document.getElementById("settingsDrawer");
  const toggleSettingsBtn = document.getElementById("toggleSettingsBtn");
  const refreshBtn = document.getElementById("refreshBtn");
  const saveSettingsBtn = document.getElementById("saveSettingsBtn");
  const resetSettingsBtn = document.getElementById("resetSettingsBtn");

  const cfgOwner = document.getElementById("cfgOwner");
  const cfgRepo = document.getElementById("cfgRepo");
  const cfgBranch = document.getElementById("cfgBranch");
  const cfgWorker = document.getElementById("cfgWorker");

  const previewModal = document.getElementById("previewModal");
  const previewTitle = document.getElementById("previewTitle");
  const previewPath = document.getElementById("previewPath");
  const previewBody = document.getElementById("previewBody");
  const previewDownloadBtn = document.getElementById("previewDownloadBtn");
  const previewDeleteBtn = document.getElementById("previewDeleteBtn");
  const closeModalBtn = document.getElementById("closeModalBtn");

  let allFiles = [];
  let activeFolder = "__ALL__";
  let activePreviewPath = null;
  let activePreviewBlobUrl = null;

  function getSettings() {
    return {
      owner: localStorage.getItem("gitdrop_owner") || baseCfg.GITHUB_OWNER || "",
      repo: localStorage.getItem("gitdrop_repo") || baseCfg.GITHUB_REPO || "",
      branch: localStorage.getItem("gitdrop_branch") || baseCfg.GITHUB_BRANCH || "main",
      root: baseCfg.UPLOAD_ROOT || "uploads",
      worker: (localStorage.getItem("gitdrop_worker_url") || baseCfg.WORKER_URL || "")
        .trim()
        .replace(/\/+$/, "")
    };
  }

  function populateSettingsForm() {
    const s = getSettings();
    cfgOwner.value = s.owner;
    cfgRepo.value = s.repo;
    cfgBranch.value = s.branch;
    cfgWorker.value = s.worker;
  }

  function showBanner(type, text) {
    vaultBanner.className = `status-banner show ${type}`;
    vaultBanner.textContent = text;
  }

  function hideBanner() {
    vaultBanner.className = "status-banner";
  }

  function getDeleteEndpoint() {
    const s = getSettings();
    if (isLocal && location.protocol.startsWith("http") && !s.worker) {
      return "/api/files";
    }
    if (s.worker) {
      return `${s.worker}/api/files`;
    }
    return null;
  }

  async function loadFiles() {
    hideBanner();
    const s = getSettings();

    // 1. Local dev server mode
    if (isLocal && location.protocol.startsWith("http") && !s.worker) {
      vaultModeChip.textContent = "Local Server Mode";
      vaultModeChip.style.color = "#a7f3d0";
      repoSubtitle.textContent = `Browsing local folder: ./${s.root}/`;
      openGithubFolderLink.style.display = "none";
      try {
        const res = await fetch("/api/files");
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        allFiles = data.files || [];
        render();
        return;
      } catch (err) {
        showBanner("error", `Could not read local server files: ${err.message}`);
        return;
      }
    }

    // 2. Worker API mode (works for both public AND private GitHub repos)
    if (s.worker) {
      vaultModeChip.textContent = "Worker + Private Vault";
      vaultModeChip.style.color = "#93c5fd";
      try {
        const auth = window.GitDropAuth;
        const res = await fetch(`${s.worker}/api/files`, {
          headers: auth ? auth.authHeaders() : {}
        });
        if (auth && auth.handleUnauthorized(res)) {
          return;
        }
        if (res.ok) {
          const data = await res.json();
          allFiles = data.files || [];
          if (data.repoUrl) {
            repoSubtitle.textContent = `Connected to GitHub bucket: ${data.repoFullName}/${s.root}/`;
            openGithubFolderLink.href = `${data.repoUrl}/tree/${s.branch}/${s.root}`;
            openGithubFolderLink.style.display = "inline-flex";
          }
          render();
          return;
        }
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || `Worker returned HTTP ${res.status}`);
      } catch (err) {
        showBanner("error", `Could not load private vault files: ${err.message}`);
        allFiles = [];
        render();
        return;
      }
    }

    // 3. Direct GitHub Public Trees API (zero auth required for public repos)
    if (!s.owner || !s.repo || s.owner === "YOUR_GITHUB_USERNAME") {
      vaultModeChip.textContent = "Not Configured";
      vaultModeChip.style.color = "#fde68a";
      showBanner(
        "warn",
        "Set your GITHUB_OWNER and GITHUB_REPO in js/config.js (or click Settings above) to browse your GitHub bucket."
      );
      allFiles = [];
      render();
      return;
    }

    vaultModeChip.textContent = `${s.owner}/${s.repo}`;
    vaultModeChip.style.color = "#93c5fd";
    repoSubtitle.textContent = `GitHub bucket path: ${s.owner}/${s.repo}/${s.root}/`;
    openGithubFolderLink.href = `https://github.com/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/tree/${encodeURIComponent(s.branch)}/${encodeURIComponent(s.root)}`;
    openGithubFolderLink.style.display = "inline-flex";

    try {
      const apiUrl = `https://api.github.com/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/git/trees/${encodeURIComponent(s.branch)}?recursive=1`;
      const res = await fetch(apiUrl, { headers: { Accept: "application/vnd.github+json" } });
      if (!res.ok) {
        throw new Error(`GitHub API returned ${res.status}. If the repo is private, configure WORKER_URL.`);
      }
      const data = await res.json();
      const prefix = `${s.root}/`;
      allFiles = (data.tree || [])
        .filter((item) => item.type === "blob" && item.path.startsWith(prefix) && !item.path.endsWith("/.gitkeep"))
        .map((item) => {
          const rel = item.path.slice(prefix.length);
          const parts = rel.split("/");
          const name = parts.pop();
          const folder = parts.join("/") || "root";
          const rawUrl = `https://raw.githubusercontent.com/${s.owner}/${s.repo}/${s.branch}/${item.path
            .split("/")
            .map(encodeURIComponent)
            .join("/")}`;
          return {
            name,
            path: item.path,
            folder,
            sha: item.sha,
            size: item.size || 0,
            downloadUrl: rawUrl,
            githubUrl: `https://github.com/${s.owner}/${s.repo}/blob/${s.branch}/${item.path}`
          };
        });
      render();
    } catch (err) {
      showBanner("error", err.message);
      allFiles = [];
      render();
    }
  }

  function render() {
    totalFilesBadge.textContent = String(allFiles.length);

    // Build folder counts
    const counts = new Map();
    for (const f of allFiles) {
      counts.set(f.folder, (counts.get(f.folder) || 0) + 1);
    }
    const sortedFolders = Array.from(counts.keys()).sort();

    if (activeFolder !== "__ALL__" && !counts.has(activeFolder)) {
      activeFolder = "__ALL__";
    }

    folderListEl.innerHTML = "";
    const allBtn = makeFolderBtn("__ALL__", "All Uploads", allFiles.length);
    folderListEl.appendChild(allBtn);

    for (const folder of sortedFolders) {
      folderListEl.appendChild(makeFolderBtn(folder, folder, counts.get(folder)));
    }

    renderTable();
  }

  function makeFolderBtn(key, label, count) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `folder-btn ${activeFolder === key ? "active" : ""}`;
    btn.innerHTML = `
      <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${key === "__ALL__" ? "📁" : "📂"} ${escapeHtml(label)}</span>
      <span class="folder-count">${count}</span>
    `;
    btn.addEventListener("click", () => {
      activeFolder = key;
      render();
    });
    return btn;
  }

  function getFileTimestamp(file) {
    if (file.updatedAt) {
      const n = typeof file.updatedAt === "number" ? file.updatedAt : Date.parse(file.updatedAt);
      if (Number.isFinite(n)) return n;
    }
    // Parse YYYY-MM-DDTHH-MM-SS prefix added on upload (works in GitHub Trees & Worker modes)
    const m = String(file.name || "").match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
    if (m) {
      const parsed = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function renderTable() {
    const q = searchInput.value.trim().toLowerCase();
    const filtered = allFiles
      .filter((f) => {
        if (activeFolder !== "__ALL__" && f.folder !== activeFolder) return false;
        if (q && !f.name.toLowerCase().includes(q) && !f.path.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        const diff = getFileTimestamp(b) - getFileTimestamp(a);
        if (diff !== 0) return diff;
        return String(b.name || "").localeCompare(String(a.name || ""));
      });

    filesTbody.innerHTML = "";
    if (filtered.length === 0) {
      emptyState.style.display = "block";
      return;
    }
    emptyState.style.display = "none";

    for (const f of filtered) {
      const meta = classifyFile(f.name);
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>
          <div style="display:flex; align-items:center; gap:8px;">
            <span>${meta.icon}</span>
            <span style="font-weight:500; word-break:break-word;">${escapeHtml(f.name)}</span>
          </div>
        </td>
        <td><span class="folder-tag">${escapeHtml(f.folder)}</span></td>
        <td style="font-family:var(--mono); color:var(--text-muted);">${formatBytes(f.size)}</td>
        <td style="text-align:right; white-space:nowrap;">
          <button class="btn btn-secondary btn-sm" type="button" data-preview="${escapeAttr(f.path)}">Preview</button>
          <a class="btn btn-primary btn-sm" href="${escapeAttr(f.downloadUrl)}" download="${escapeAttr(f.name)}">Download</a>
          <button class="btn btn-danger btn-sm" type="button" data-delete="${escapeAttr(f.path)}">Delete</button>
        </td>
      `;
      filesTbody.appendChild(tr);
    }
  }

  async function downloadFile(event) {
    const link = event.target.closest("a[download]");
    if (!link || !link.href || link.getAttribute("href") === "#") return;
    if (new URL(link.href, location.href).origin === location.origin && !link.href.includes("/api/file")) return;

    event.preventDefault();
    try {
      if (window.GitDropAuth) {
        await window.GitDropAuth.downloadAuthorizedUrl(link.href, link.download);
      } else {
        const response = await fetch(link.href);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const objectUrl = URL.createObjectURL(await response.blob());
        const download = document.createElement("a");
        download.href = objectUrl;
        download.download = link.download;
        download.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
    } catch (error) {
      showBanner("error", `Could not download ${link.download}: ${error.message}`);
    }
  }

  async function deleteFile(filePath, triggerBtn) {
    const file = allFiles.find((f) => f.path === filePath);
    if (!file) return;

    const endpoint = getDeleteEndpoint();
    if (!endpoint) {
      showBanner(
        "warn",
        "Deleting files from GitHub requires WORKER_URL to be configured in js/config.js (or Settings)."
      );
      return;
    }

    const confirmed = window.confirm(`Delete "${file.name}"?\n\nPath: ${file.path}`);
    if (!confirmed) return;

    hideBanner();
    if (triggerBtn) {
      triggerBtn.disabled = true;
      triggerBtn.textContent = "Deleting…";
    }

    try {
      const auth = window.GitDropAuth;
      const res = await fetch(endpoint, {
        method: "DELETE",
        headers: auth ? auth.authHeaders({ "Content-Type": "application/json" }) : { "Content-Type": "application/json" },
        body: JSON.stringify({ path: file.path, sha: file.sha })
      });
      if (auth && auth.handleUnauthorized(res)) {
        throw new Error("Session expired. Please sign in again.");
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }

      allFiles = allFiles.filter((f) => f.path !== file.path);
      if (activePreviewPath === file.path) {
        closePreview();
      }
      render();
      showBanner("success", `Deleted ${file.name} (${file.path}).`);
    } catch (err) {
      showBanner("error", `Failed to delete ${file.name}: ${err.message}`);
      if (triggerBtn) {
        triggerBtn.disabled = false;
        triggerBtn.textContent = "Delete";
      }
    }
  }

  async function openPreview(filePath) {
    const file = allFiles.find((f) => f.path === filePath);
    if (!file) return;

    activePreviewPath = file.path;
    previewDeleteBtn.disabled = false;
    previewDeleteBtn.textContent = "Delete";
    previewTitle.textContent = file.name;
    previewPath.textContent = file.path;
    previewDownloadBtn.href = file.downloadUrl;
    previewDownloadBtn.setAttribute("download", file.name);
    previewBody.innerHTML = `<div class="empty-state">Loading preview…</div>`;
    previewModal.classList.add("open");

    const ext = (file.name.split(".").pop() || "").toLowerCase();
    const imageExts = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"];
    const auth = window.GitDropAuth;

    if (imageExts.includes(ext)) {
      if (ext === "svg") {
        previewBody.innerHTML = `<div class="empty-state">SVG preview blocked for safety. Click Download to view locally.</div>`;
        return;
      }
      try {
        const res = await fetch(file.downloadUrl, { headers: auth ? auth.authHeaders() : {} });
        if (auth && auth.handleUnauthorized(res)) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (activePreviewBlobUrl) URL.revokeObjectURL(activePreviewBlobUrl);
        activePreviewBlobUrl = URL.createObjectURL(await res.blob());
        const img = document.createElement("img");
        img.className = "preview-img";
        img.src = activePreviewBlobUrl;
        img.alt = file.name;
        previewBody.innerHTML = "";
        previewBody.appendChild(img);
      } catch (err) {
        previewBody.innerHTML = `<div class="empty-state">Preview unavailable: ${escapeHtml(err.message)}</div>`;
      }
      return;
    }

    if (file.size > 512 * 1024) {
      previewBody.innerHTML = `<div class="empty-state">File is ${formatBytes(file.size)}. Use the Download button above to view it locally.</div>`;
      return;
    }

    try {
      const res = await fetch(file.downloadUrl, { headers: auth ? auth.authHeaders() : {} });
      if (auth && auth.handleUnauthorized(res)) return;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = await res.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let isBinary = false;
      for (let i = 0; i < Math.min(bytes.length, 1024); i++) {
        if (bytes[i] === 0) {
          isBinary = true;
          break;
        }
      }
      if (isBinary) {
        previewBody.innerHTML = `<div class="empty-state">Binary file (${formatBytes(file.size)}). Click Download to save it.</div>`;
        return;
      }
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      const pre = document.createElement("pre");
      pre.className = "preview-code";
      pre.textContent = text;
      previewBody.innerHTML = "";
      previewBody.appendChild(pre);
    } catch (err) {
      previewBody.innerHTML = `<div class="empty-state">Preview unavailable: ${escapeHtml(err.message)}</div>`;
    }
  }

  function closePreview() {
    activePreviewPath = null;
    if (activePreviewBlobUrl) {
      URL.revokeObjectURL(activePreviewBlobUrl);
      activePreviewBlobUrl = null;
    }
    previewDeleteBtn.disabled = false;
    previewDeleteBtn.textContent = "Delete";
    previewModal.classList.remove("open");
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/'/g, "&#39;");
  }

  // Events
  searchInput.addEventListener("input", renderTable);
  refreshBtn.addEventListener("click", loadFiles);
  toggleSettingsBtn.addEventListener("click", () => {
    settingsDrawer.classList.toggle("open");
  });

  saveSettingsBtn.addEventListener("click", () => {
    localStorage.setItem("gitdrop_owner", cfgOwner.value.trim());
    localStorage.setItem("gitdrop_repo", cfgRepo.value.trim());
    localStorage.setItem("gitdrop_branch", cfgBranch.value.trim() || "main");
    localStorage.setItem("gitdrop_worker_url", cfgWorker.value.trim());
    settingsDrawer.classList.remove("open");
    loadFiles();
  });

  resetSettingsBtn.addEventListener("click", () => {
    localStorage.removeItem("gitdrop_owner");
    localStorage.removeItem("gitdrop_repo");
    localStorage.removeItem("gitdrop_branch");
    localStorage.removeItem("gitdrop_worker_url");
    populateSettingsForm();
    loadFiles();
  });

  filesTbody.addEventListener("click", (e) => {
    const previewTarget = e.target.getAttribute("data-preview");
    if (previewTarget) {
      openPreview(previewTarget);
      return;
    }
    const deleteTarget = e.target.getAttribute("data-delete");
    if (deleteTarget) {
      deleteFile(deleteTarget, e.target);
    }
  });

  filesTbody.addEventListener("click", downloadFile);
  previewDownloadBtn.addEventListener("click", downloadFile);
  previewDeleteBtn.addEventListener("click", () => {
    if (activePreviewPath) {
      deleteFile(activePreviewPath, previewDeleteBtn);
    }
  });

  closeModalBtn.addEventListener("click", closePreview);
  previewModal.addEventListener("click", (e) => {
    if (e.target === previewModal) closePreview();
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closePreview();
  });

  populateSettingsForm();
  (window.GitDropAuth ? window.GitDropAuth.ready() : Promise.resolve({ authenticated: true }))
    .then((session) => {
      const s = getSettings();
      if (session && session.authenticated === false && s.worker) return;
      loadFiles();
    });
})();
