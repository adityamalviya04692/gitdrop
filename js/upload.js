(function () {
  const cfg = window.GITDROP_CONFIG || {};
  const { classifyFile, formatBytes } = window.GitDropClassifier;

  const isLocal =
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1" ||
    location.hostname === "";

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
  const clearTextBtn = document.getElementById("clearTextBtn");
  const saveTextBtn = document.getElementById("saveTextBtn");
  const textSaveResult = document.getElementById("textSaveResult");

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
        "Set WORKER_URL in js/config.js (see README.md) to enable anonymous uploads to your GitHub repo, or run `node server.js` to test locally."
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
    textCharCount.textContent = val.length
      ? `${val.length.toLocaleString()} characters (${formatBytes(bytes)})`
      : "0 characters";
    const empty = val.trim().length === 0;
    pasteTextInput.readOnly = isSavingText;
    textFilenameInput.readOnly = isSavingText;
    clearTextBtn.disabled = empty || isSavingText;
    saveTextBtn.disabled = empty || isSavingText;
  }

  function resolveTextFilename() {
    const raw = textFilenameInput.value.trim();
    if (!raw) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      return `pasted-text-${stamp}-${crypto.randomUUID().slice(0, 8)}.txt`;
    }
    // Append .txt automatically if the user didn't include a file extension
    return raw.includes(".") ? raw : `${raw}.txt`;
  }

  async function savePastedText(autoTriggered = false) {
    if (isSavingText) return;
    const content = pasteTextInput.value;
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
      showBanner("warn", `Pasted text exceeds the ${cfg.MAX_FILE_SIZE_MB || 25} MB limit.`);
      return;
    }

    const info = classifyFile(filename);
    isSavingText = true;
    saveTextBtn.textContent = autoTriggered ? "Auto-saving…" : "Saving…";
    updateTextControls();
    hideBanner();

    try {
      const contentBase64 = await fileToBase64(textFile);
      const resp = await fetch(`${apiBase}/api/upload`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filename,
          folder: info.folder,
          contentBase64,
          size: textFile.size,
          batchId: new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19),
          note: "Saved from Quick Paste Text",
          isScreenshot: false
        })
      });

      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data.error || `HTTP ${resp.status}`);
      }

      appendResultTo(textSaveResult, true, filename, data.path, data.downloadUrl);
      showBanner(
        "success",
        `${autoTriggered ? "Auto-saved" : "Saved"} text as ${data.path}.`
      );
      pasteTextInput.value = "";
      textFilenameInput.value = "";
    } catch (err) {
      appendResultTo(textSaveResult, false, filename, err.message, null);
      showBanner("error", `Could not save pasted text: ${err.message}`);
    } finally {
      isSavingText = false;
      saveTextBtn.textContent = "Save as Text File";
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
      await new Promise((resolve) => setTimeout(resolve, 120));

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

      const previousCount = queuedImages.length;
      addFiles([capturedFile], true);
      if (queuedImages.length > previousCount) {
        showBanner("success", `Captured screenshot (${width}×${height}) and added to upload queue.`);
      }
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
        const contentBase64 = await fileToBase64(file);
        const resp = await fetch(`${apiBase}/api/upload`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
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
          ${downloadUrl ? `<a class="btn btn-secondary btn-sm" href="${escapeAttr(downloadUrl)}" target="_blank" rel="noopener">Download</a>` : ""}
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

  pasteTextInput.addEventListener("input", updateTextControls);
  pasteTextInput.addEventListener("paste", () => {
    setTimeout(() => {
      updateTextControls();
      if (autoSaveTextToggle.checked && pasteTextInput.value.trim()) {
        savePastedText(true);
      }
    }, 50);
  });
  saveTextBtn.addEventListener("click", () => savePastedText(false));
  clearTextBtn.addEventListener("click", () => {
    pasteTextInput.value = "";
    textFilenameInput.value = "";
    updateTextControls();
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

  clearAllBtn.addEventListener("click", clearQueues);
  uploadBtn.addEventListener("click", uploadAll);

  updateModeChip();
  renderQueues();
  updateTextControls();
})();
