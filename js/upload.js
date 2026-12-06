(function () {
  const cfg = window.GITDROP_CONFIG || {};
  const { classifyFile, formatBytes } = window.GitDropClassifier;
  const { createLiveSync } = window.GitDropLiveSync;

  const isLocal =
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1" ||
    location.hostname === "" ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(location.hostname) ||
    location.hostname.endsWith(".local");

  const fileDropzone = document.getElementById("fileDropzone");
  const fileInput = document.getElementById("fileInput");
  const browseFilesBtn = document.getElementById("browseFilesBtn");
  const fileQueueEl = document.getElementById("fileQueue");

  const imageDropzone = document.getElementById("imageDropzone");
  const imageInput = document.getElementById("imageInput");
  const browseImagesBtn = document.getElementById("browseImagesBtn");
  const captureTabBtn = document.getElementById("captureTabBtn");
  const captureAppBtn = document.getElementById("captureAppBtn");
  const imageQueueEl = document.getElementById("imageQueue");

  const textFilenameInput = document.getElementById("textFilenameInput");
  const pasteTextInput = document.getElementById("pasteTextInput");
  const autoSaveTextToggle = document.getElementById("autoSaveTextToggle");
  const textCharCount = document.getElementById("textCharCount");
  const copyLiveTextBtn = document.getElementById("copyLiveTextBtn");
  const downloadLiveTextBtn = document.getElementById("downloadLiveTextBtn");
  const clearTextBtn = document.getElementById("clearTextBtn");
  const saveTextBtn = document.getElementById("saveTextBtn");
  const textSaveResult = document.getElementById("textSaveResult");
  const liveStatusDot = document.getElementById("liveStatusDot");
  const liveStatusText = document.getElementById("liveStatusText");
  const livePeersFeed = document.getElementById("livePeersFeed");
  const activeUsersBar = document.getElementById("activeUsersBar");
  const yourUserMarker = document.getElementById("yourUserMarker");
  const yourUserLabel = document.getElementById("yourUserLabel");
  const yourNameInput = document.getElementById("yourNameInput");

  const noteInput = document.getElementById("noteInput");
  const queueSummary = document.getElementById("queueSummary");
  const uploadBtn = document.getElementById("uploadBtn");
  const clearAllBtn = document.getElementById("clearAllBtn");
  const statusBanner = document.getElementById("statusBanner");
  const progressWrap = document.getElementById("progressWrap");
  const progressBar = document.getElementById("progressBar");
  const uploadResults = document.getElementById("uploadResults");
  const modeChip = document.getElementById("modeChip");

  const maxBytes = (cfg.MAX_FILE_SIZE_MB || 25) * 1024 * 1024;
  let queuedFiles = [];
  let queuedImages = [];
  let isSavingText = false;
  let syncDebounceTimer = null;
  let nameDebounceTimer = null;
  let liveSync = null;
  let latestSlots = [];
  let latestUserNames = {};
  let myUserNum = null;
  let initializedSelfText = false;

  function colorClassForUser(num) {
    return `user-c${((Math.max(1, num || 1) - 1) % 6) + 1}`;
  }

  function displayNameFor(num, namesMap) {
    const map = namesMap || latestUserNames || {};
    return map[num] || `User ${num}`;
  }

  function getApiBase() {
    const savedWorker = localStorage.getItem("gitdrop_worker_url") || "";
    const configured = (savedWorker || cfg.WORKER_URL || "").trim().replace(/\/+$/, "");
    if (configured) return configured;
    if (isLocal && location.protocol.startsWith("http")) return "";
    return null;
  }

  function updateModeChip() {
    const apiBase = getApiBase();
    if (apiBase === "") {
      modeChip.textContent = "Local Server Mode";
      modeChip.style.color = "#a7f3d0";
    } else if (apiBase) {
      modeChip.textContent = "GitHub Live Mode";
      modeChip.style.color = "#93c5fd";
    } else {
      modeChip.textContent = "Setup Required";
      modeChip.style.color = "#fde68a";
      showBanner(
        "warn",
        "Set WORKER_URL in js/config.js (see README.md) to enable live sync & anonymous uploads on GitHub Pages, or run `node server.js` locally."
      );
    }
  }

  function showBanner(type, text) {
    statusBanner.className = `status-banner show ${type}`;
    statusBanner.textContent = text;
  }

  function hideBanner() {
    statusBanner.className = "status-banner";
  }

  function setLiveBadge(state, detail = {}) {
    liveStatusDot.className = `live-dot ${state}`;
    if (state === "connected") {
      const timeStr = detail.updatedAt
        ? ` · ${new Date(detail.updatedAt).toLocaleTimeString()}`
        : "";
      const peers = detail.clients ? ` · ${detail.clients} connected` : "";
      liveStatusText.textContent = `Live${peers}${timeStr}`;
    } else if (state === "syncing") {
      liveStatusText.textContent = detail.size
        ? `Receiving ${formatBytes(detail.size)}…`
        : "Syncing…";
    } else if (state === "pushing") {
      liveStatusText.textContent = "Syncing…";
    } else if (state === "reconnecting") {
      liveStatusText.textContent = "Reconnecting…";
    } else if (state === "unconfigured") {
      liveStatusText.textContent = "Offline (set WORKER_URL)";
      yourUserMarker.textContent = "!";
      yourUserLabel.textContent = "Not connected — set WORKER_URL or run node server.js";
    } else if (state === "error") {
      liveStatusText.textContent = "Sync error";
    } else {
      liveStatusText.textContent = "Connecting…";
    }
  }

  function updateYourMarker(num, displayName) {
    myUserNum = num;
    const label = displayName || displayNameFor(num);
    yourUserMarker.textContent = String(num);
    yourUserMarker.className = `user-marker ${colorClassForUser(num)}`;
    yourUserLabel.textContent = `${label} (You)`;
    updateTextControls();
  }

  function renderActiveUsers(activeUsers, currentUserNum, userNames) {
    if (!activeUsersBar) return;
    if (!activeUsers || activeUsers.length === 0) {
      activeUsersBar.innerHTML = `<span class="file-sub">Waiting for live connection…</span>`;
      return;
    }
    activeUsersBar.innerHTML = `<span class="file-sub">Online:</span>`;
    for (const num of activeUsers) {
      const pill = document.createElement("span");
      pill.className = "presence-pill";
      const name = displayNameFor(num, userNames);
      const text = num === currentUserNum ? `${name} (You)` : name;
      pill.innerHTML = `<span class="user-marker ${colorClassForUser(num)}" style="min-width:18px;height:18px;font-size:0.7rem;padding:0 5px;">${num}</span><span>${escapeHtml(text)}</span>`;
      activeUsersBar.appendChild(pill);
    }
  }

  function renderPeerSlots(slots, currentUserNum, activeUsers, userNames) {
    latestSlots = slots || [];
    if (userNames) latestUserNames = userNames;
    renderActiveUsers(activeUsers, currentUserNum, latestUserNames);
    if (currentUserNum != null) {
      yourUserLabel.textContent = `${displayNameFor(currentUserNum, latestUserNames)} (You)`;
    }

    if (!initializedSelfText && currentUserNum != null) {
      const mine = latestSlots.find((s) => s.userNum === currentUserNum);
      if (mine && mine.text && !pasteTextInput.value) {
        pasteTextInput.value = mine.text;
      }
      initializedSelfText = true;
    }

    const activeSet = Array.isArray(activeUsers) ? new Set(activeUsers) : null;
    const others = latestSlots.filter(
      (s) =>
        s.userNum !== currentUserNum &&
        s.text &&
        s.text.length > 0 &&
        (!activeSet || activeSet.has(s.userNum))
    );

    livePeersFeed.innerHTML = "";
    for (const peer of others) {
      const row = document.createElement("div");
      row.className = "unified-row";
      const timeStr = peer.updatedAt ? new Date(peer.updatedAt).toLocaleTimeString() : "";
      const peerName = peer.name || displayNameFor(peer.userNum, latestUserNames);
      row.innerHTML = `
        <span class="user-marker ${colorClassForUser(peer.userNum)}">${peer.userNum}</span>
        <div class="unified-row-content">
          <div class="unified-row-meta">
            <div style="display:flex; align-items:center; gap:8px;">
              <strong style="color:var(--text);">${escapeHtml(peerName)}</strong>
              ${peer.typing ? `<span class="typing-pill">typing…</span>` : ""}
              <span class="file-sub">${formatBytes(peer.size || 0)}${timeStr ? ` · ${escapeHtml(timeStr)}` : ""}</span>
            </div>
            <button class="btn btn-secondary btn-sm" style="padding:2px 8px; font-size:0.74rem;" type="button" data-copy-peer="${peer.userNum}">Copy [${peer.userNum}]</button>
          </div>
          <div class="unified-peer-text"></div>
        </div>
      `;
      row.querySelector(".unified-peer-text").textContent = peer.text;
      livePeersFeed.appendChild(row);
    }

    updateTextControls();
  }

  function initLiveSync() {
    const apiBase = getApiBase();
    liveSync = createLiveSync({
      apiBase,
      onUserNum(num, displayName) {
        updateYourMarker(num, displayName);
      },
      onSelfText(text) {
        pasteTextInput.value = text;
        updateTextControls();
      },
      onSlotsChange(slots, currentUserNum, activeUsers, userNames) {
        renderPeerSlots(slots, currentUserNum, activeUsers, userNames);
      },
      onStatus(state, detail) {
        setLiveBadge(state, detail);
      }
    });
    if (yourNameInput) {
      yourNameInput.value = liveSync.getSavedName();
    }
    liveSync.start();
  }

  async function pushLiveTextNow() {
    if (!liveSync) return;
    const text = pasteTextInput.value;
    setLiveBadge("pushing");
    try {
      await liveSync.push(text);
    } catch (err) {
      setLiveBadge("error");
      showBanner("error", `Live sync failed: ${err.message}`);
    }
  }

  function scheduleLivePush(delayMs = 120) {
    if (syncDebounceTimer) clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null;
      pushLiveTextNow();
    }, delayMs);
  }

  function getExportText() {
    if (liveSync) {
      const combined = liveSync.getCombinedText();
      if (combined) return combined;
    }
    return pasteTextInput.value;
  }

  function addFiles(fileList, isScreenshot) {
    const incoming = Array.from(fileList || []);
    let skipped = 0;

    for (const file of incoming) {
      if (file.size > maxBytes) {
        skipped++;
        continue;
      }
      if (isScreenshot) {
        if (!file.type.startsWith("image/")) continue;
        queuedImages.push({
          id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`,
          file,
          previewUrl: URL.createObjectURL(file)
        });
      } else {
        queuedFiles.push({
          id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`,
          file
        });
      }
    }

    if (skipped > 0) {
      showBanner("warn", `${skipped} file(s) exceeded the ${cfg.MAX_FILE_SIZE_MB || 25} MB per-file limit and were skipped.`);
    }

    renderQueues();
  }

  function renderQueues() {
    fileQueueEl.innerHTML = "";
    for (const item of queuedFiles) {
      const info = classifyFile(item.file.name);
      const row = document.createElement("div");
      row.className = "file-row";
      row.innerHTML = `
        <div class="file-row-left">
          <span class="file-icon">${info.icon}</span>
          <div class="file-meta">
            <div class="file-name">${escapeHtml(item.file.name)}</div>
            <div class="file-sub">${formatBytes(item.file.size)} · <span class="folder-tag">${escapeHtml(cfg.UPLOAD_ROOT || "uploads")}/${escapeHtml(info.folder)}/</span></div>
          </div>
        </div>
        <button class="btn btn-ghost btn-sm" type="button" data-remove-file="${item.id}" title="Remove">✕</button>
      `;
      fileQueueEl.appendChild(row);
    }

    imageQueueEl.innerHTML = "";
    for (const item of queuedImages) {
      const card = document.createElement("div");
      card.className = "thumb-item";
      card.innerHTML = `
        <img src="${item.previewUrl}" alt="${escapeHtml(item.file.name)}" />
        <div class="thumb-caption">${escapeHtml(item.file.name)}</div>
        <button class="thumb-remove" type="button" data-remove-img="${item.id}" title="Remove">✕</button>
      `;
      imageQueueEl.appendChild(card);
    }

    const totalCount = queuedFiles.length + queuedImages.length;
    const totalSize =
      queuedFiles.reduce((s, x) => s + x.file.size, 0) +
      queuedImages.reduce((s, x) => s + x.file.size, 0);

    if (totalCount === 0) {
      queueSummary.textContent = "No files selected yet";
      uploadBtn.disabled = true;
      clearAllBtn.disabled = true;
    } else {
      queueSummary.textContent = `${totalCount} item(s) ready (${formatBytes(totalSize)})`;
      uploadBtn.disabled = false;
      clearAllBtn.disabled = false;
    }
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || "");
        const idx = result.indexOf(",");
        resolve(idx >= 0 ? result.slice(idx + 1) : result);
      };
      reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
      reader.readAsDataURL(file);
    });
  }

  function updateTextControls() {
    const val = pasteTextInput.value;
    const bytes = new Blob([val]).size;
    const lines = val.length ? val.split("\n").length : 0;
    const tag = myUserNum ? `[${myUserNum}] ` : "";
    textCharCount.textContent = val.length
      ? `${tag}${val.length.toLocaleString()} chars · ${lines.toLocaleString()} lines (${formatBytes(bytes)})`
      : `${tag}0 characters · 0 lines`;
    const hasAnyText = getExportText().length > 0;
    copyLiveTextBtn.disabled = !hasAnyText;
    downloadLiveTextBtn.disabled = !hasAnyText;
    clearTextBtn.disabled = val.length === 0 || isSavingText;
    saveTextBtn.disabled = !hasAnyText || isSavingText;
  }

  function resolveTextFilename() {
    const raw = textFilenameInput.value.trim();
    if (!raw) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return `pasted-text-${stamp}.txt`;
    }
    return raw.includes(".") ? raw : `${raw}.txt`;
  }

  async function savePastedText(autoTriggered = false) {
    if (isSavingText) return;
    const content = autoTriggered ? pasteTextInput.value : getExportText();
    if (!content.trim()) return;

    const apiBase = getApiBase();
    if (apiBase === null) {
      showBanner(
        "error",
        "Upload endpoint not configured yet. Set WORKER_URL in js/config.js (or run `node server.js` locally)."
      );
      return;
    }

    const filename = resolveTextFilename();
    const textFile = new File([content], filename, { type: "text/plain;charset=utf-8" });
    if (textFile.size > maxBytes) {
      showBanner("warn", `Text exceeds the ${cfg.MAX_FILE_SIZE_MB || 25} MB Vault file limit (Live Sync still works!).`);
      return;
    }

    const info = classifyFile(filename);
    isSavingText = true;
    saveTextBtn.textContent = autoTriggered ? "Auto-saving…" : "Saving…";
    updateTextControls();

    try {
      const auth = window.GitDropAuth;
      const contentBase64 = await fileToBase64(textFile);
      const resp = await fetch(`${apiBase}/api/upload`, {
        method: "POST",
        headers: auth ? auth.authHeaders({ "Content-Type": "application/json" }) : { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename,
          folder: info.folder,
          contentBase64,
          size: textFile.size,
          batchId: new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19),
          note: "Saved from Live Cross-Device Text Sync",
          isScreenshot: false
        })
      });

      if (auth && auth.handleUnauthorized(resp)) {
        throw new Error("Session expired. Please sign in again.");
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }

      appendResultTo(textSaveResult, true, filename, data.path, data.downloadUrl);
      showBanner("success", `${autoTriggered ? "Auto-saved" : "Saved"} snapshot to Vault: ${data.path}`);
    } catch (err) {
      appendResultTo(textSaveResult, false, filename, err.message, null);
      showBanner("error", `Could not save text to Vault: ${err.message}`);
    } finally {
      isSavingText = false;
      saveTextBtn.textContent = "Save to Vault";
      updateTextControls();
    }
  }

  async function captureScreen(mode, triggerBtn) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
      showBanner(
        "error",
        "Screen capture requires Chrome/Edge/Firefox on HTTPS (GitHub Pages) or localhost."
      );
      return;
    }

    const originalLabel = triggerBtn.textContent;
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Selecting…";
    hideBanner();

    let stream = null;
    try {
      const displaySurface = mode === "tab" ? "browser" : "window";
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          displaySurface,
          cursor: "always"
        },
        audio: false,
        preferCurrentTab: false
      });

      const video = document.createElement("video");
      video.srcObject = stream;
      video.muted = true;
      video.playsInline = true;

      await new Promise((resolve, reject) => {
        video.onloadedmetadata = () => resolve();
        video.onerror = () => reject(new Error("Could not read capture stream."));
      });

      await video.play();
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 120)));

      const width = video.videoWidth;
      const height = video.videoHeight;
      if (!width || !height) {
        throw new Error("Captured frame had zero dimensions.");
      }

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, width, height);

      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encoding failed."))), "image/png");
      });

      const track = stream.getVideoTracks()[0];
      const settings = track && track.getSettings ? track.getSettings() : {};
      const surfaceTag = settings.displaySurface || (mode === "tab" ? "tab" : "app");
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const filename = `${surfaceTag}-capture-${stamp}.png`;
      const capturedFile = new File([blob], filename, { type: "image/png" });

      addFiles([capturedFile], true);
      showBanner("success", `Captured screenshot (${width}×${height}) and added to upload queue.`);
    } catch (err) {
      if (err && (err.name === "NotAllowedError" || err.name === "AbortError")) {
        // User cancelled the picker
      } else {
        showBanner("error", `Screenshot capture failed: ${err.message || err}`);
      }
    } finally {
      if (stream) {
        for (const t of stream.getTracks()) t.stop();
      }
      triggerBtn.disabled = false;
      triggerBtn.textContent = originalLabel;
    }
  }

  async function uploadAll() {
    const apiBase = getApiBase();
    if (apiBase === null) {
      showBanner(
        "error",
        "Upload endpoint not configured yet. Deploy worker/index.js and set WORKER_URL in js/config.js (or test locally with `node server.js`)."
      );
      return;
    }

    const allItems = [
      ...queuedFiles.map((x) => ({ file: x.file, isScreenshot: false })),
      ...queuedImages.map((x) => ({ file: x.file, isScreenshot: true }))
    ];
    if (allItems.length === 0) return;

    const note = noteInput.value.trim();
    const batchId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

    hideBanner();
    uploadResults.innerHTML = "";
    progressWrap.classList.add("show");
    progressBar.style.width = "0%";
    uploadBtn.disabled = true;
    clearAllBtn.disabled = true;

    let succeeded = 0;
    let failed = 0;

    for (let i = 0; i < allItems.length; i++) {
      const { file, isScreenshot } = allItems[i];
      const info = classifyFile(file.name, { isScreenshot });
      try {
        const auth = window.GitDropAuth;
        const contentBase64 = await fileToBase64(file);
        const resp = await fetch(`${apiBase}/api/upload`, {
          method: "POST",
          headers: auth ? auth.authHeaders({ "Content-Type": "application/json" }) : { "Content-Type": "application/json" },
          body: JSON.stringify({
            filename: file.name,
            folder: info.folder,
            contentBase64,
            size: file.size,
            batchId,
            note: i === 0 ? note : "",
            isScreenshot
          })
        });

        if (auth && auth.handleUnauthorized(resp)) {
          throw new Error("Session expired. Please sign in again.");
        }
        const data = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          throw new Error(data.error || `HTTP ${resp.status}`);
        }

        succeeded++;
        appendResultTo(uploadResults, true, file.name, data.path, data.downloadUrl);
      } catch (err) {
        failed++;
        appendResultTo(uploadResults, false, file.name, err.message, null);
      }

      progressBar.style.width = `${Math.round(((i + 1) / allItems.length) * 100)}%`;
    }

    if (failed === 0) {
      showBanner("success", `Uploaded ${succeeded} file(s) successfully into their format folders. View them in the File Vault.`);
      clearQueues();
    } else {
      showBanner("warn", `Uploaded ${succeeded} file(s), ${failed} failed. Check details below.`);
      uploadBtn.disabled = false;
      clearAllBtn.disabled = false;
    }
  }

  function appendResultTo(container, ok, filename, detail, downloadUrl) {
    const el = document.createElement("div");
    el.className = "result-item";
    if (ok) {
      el.innerHTML = `
        <div>
          <div style="font-size:0.86rem; font-weight:600;">✓ ${escapeHtml(filename)}</div>
          <div class="result-path">${escapeHtml(detail)}</div>
        </div>
        <div style="display:flex; gap:6px;">
          ${downloadUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeAttr(downloadUrl)}" download="${escapeAttr(filename)}" data-auth-download="1">Download</a>` : ""}
          <a class="btn btn-secondary btn-sm" href="vault.html">Open Vault</a>
        </div>
      `;
    } else {
      el.innerHTML = `
        <div>
          <div style="font-size:0.86rem; font-weight:600; color:#fca5a5;">✕ ${escapeHtml(filename)}</div>
          <div class="file-sub" style="color:#fecaca;">${escapeHtml(detail)}</div>
        </div>
      `;
    }
    container.prepend(el);
  }

  function clearQueues() {
    for (const img of queuedImages) URL.revokeObjectURL(img.previewUrl);
    queuedFiles = [];
    queuedImages = [];
    noteInput.value = "";
    fileInput.value = "";
    imageInput.value = "";
    renderQueues();
  }

  function wireDropzone(zone, input, isScreenshot) {
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        input.click();
      }
    });
    zone.addEventListener("dragover", (e) => {
      e.preventDefault();
      zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
      e.preventDefault();
      zone.classList.remove("dragover");
      addFiles(e.dataTransfer.files, isScreenshot);
    });
    input.addEventListener("change", () => {
      addFiles(input.files, isScreenshot);
      input.value = "";
    });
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

  // Event listeners
  wireDropzone(fileDropzone, fileInput, false);
  wireDropzone(imageDropzone, imageInput, true);

  browseFilesBtn.addEventListener("click", () => fileInput.click());
  browseImagesBtn.addEventListener("click", () => imageInput.click());
  captureTabBtn.addEventListener("click", () => captureScreen("tab", captureTabBtn));
  captureAppBtn.addEventListener("click", () => captureScreen("app", captureAppBtn));

  // Live display name rename -> syncs across all devices
  if (yourNameInput) {
    const syncNameNow = () => {
      if (!liveSync) return;
      liveSync.setName(yourNameInput.value).catch(() => {});
    };
    yourNameInput.addEventListener("input", () => {
      if (nameDebounceTimer) clearTimeout(nameDebounceTimer);
      nameDebounceTimer = setTimeout(syncNameNow, 300);
    });
    yourNameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (nameDebounceTimer) clearTimeout(nameDebounceTimer);
        syncNameNow();
        pasteTextInput.focus();
      }
    });
    yourNameInput.addEventListener("blur", () => {
      if (nameDebounceTimer) clearTimeout(nameDebounceTimer);
      syncNameNow();
    });
  }

  // Multi-user Live Cross-Device Text Sync events
  pasteTextInput.addEventListener("input", () => {
    updateTextControls();
    scheduleLivePush(120);
  });

  pasteTextInput.addEventListener("paste", () => {
    setTimeout(() => {
      updateTextControls();
      if (syncDebounceTimer) {
        clearTimeout(syncDebounceTimer);
        syncDebounceTimer = null;
      }
      pushLiveTextNow();
      if (autoSaveTextToggle.checked && pasteTextInput.value.trim()) {
        savePastedText(true);
      }
    }, 20);
  });

  livePeersFeed.addEventListener("click", async (e) => {
    const numStr = e.target.getAttribute("data-copy-peer");
    if (!numStr) return;
    const peer = latestSlots.find((s) => s.userNum === Number(numStr));
    if (!peer || !peer.text) return;
    try {
      await navigator.clipboard.writeText(peer.text);
      const orig = e.target.textContent;
      e.target.textContent = "Copied!";
      setTimeout(() => (e.target.textContent = orig), 1200);
    } catch (_) {}
  });

  copyLiveTextBtn.addEventListener("click", async () => {
    const text = getExportText();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      const orig = copyLiveTextBtn.textContent;
      copyLiveTextBtn.textContent = "Copied!";
      setTimeout(() => (copyLiveTextBtn.textContent = orig), 1200);
    } catch (_) {
      pasteTextInput.select();
      document.execCommand("copy");
    }
  });

  downloadLiveTextBtn.addEventListener("click", () => {
    const text = getExportText();
    if (!text) return;
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = resolveTextFilename();
    a.click();
    URL.revokeObjectURL(url);
  });

  saveTextBtn.addEventListener("click", () => savePastedText(false));

  clearTextBtn.addEventListener("click", () => {
    pasteTextInput.value = "";
    textFilenameInput.value = "";
    updateTextControls();
    pushLiveTextNow();
  });

  fileQueueEl.addEventListener("click", (e) => {
    const id = e.target.getAttribute("data-remove-file");
    if (!id) return;
    queuedFiles = queuedFiles.filter((x) => x.id !== id);
    renderQueues();
  });

  imageQueueEl.addEventListener("click", (e) => {
    const id = e.target.getAttribute("data-remove-img");
    if (!id) return;
    const found = queuedImages.find((x) => x.id === id);
    if (found) URL.revokeObjectURL(found.previewUrl);
    queuedImages = queuedImages.filter((x) => x.id !== id);
    renderQueues();
  });

  // Clipboard paste support for codebase screenshots
  window.addEventListener("paste", (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    const pastedImages = [];
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        const blob = item.getAsFile();
        if (blob) {
          const ext = (item.type.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
          const named = new File([blob], `screenshot-${Date.now()}.${ext}`, { type: item.type });
          pastedImages.push(named);
        }
      }
    }
    if (pastedImages.length > 0) {
      addFiles(pastedImages, true);
    }
  });

  async function handleAuthorizedDownloadClick(e) {
    const link = e.target.closest("a[data-auth-download]");
    if (!link) return;
    if (new URL(link.href, location.href).origin === location.origin && !link.href.includes("/api/file")) {
      return;
    }
    e.preventDefault();
    try {
      if (window.GitDropAuth) {
        await window.GitDropAuth.downloadAuthorizedUrl(link.href, link.download);
      }
    } catch (err) {
      showBanner("error", `Could not download ${link.download}: ${err.message}`);
    }
  }

  textSaveResult.addEventListener("click", handleAuthorizedDownloadClick);
  uploadResults.addEventListener("click", handleAuthorizedDownloadClick);

  clearAllBtn.addEventListener("click", clearQueues);
  uploadBtn.addEventListener("click", uploadAll);

  updateModeChip();
  renderQueues();
  updateTextControls();
  (window.GitDropAuth ? window.GitDropAuth.ready() : Promise.resolve({ authenticated: true }))
    .then((session) => {
      if (session && session.authenticated === false && getApiBase()) return;
      initLiveSync();
    });
})();
