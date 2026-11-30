/**
 * GitDrop Multi-User Real-Time Live Text Sync Client
 * --------------------------------------------------
 * Assigns each open device a numbered marker (1, 2, 3, ...) and keeps
 * every user's live text in its own slot so simultaneous typing NEVER overwrites.
 */
(function (root) {
  function getSessionClientId() {
    let id = sessionStorage.getItem("gitdrop_live_client_id");
    if (!id) {
      id =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `client_${Date.now()}_${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem("gitdrop_live_client_id", id);
    }
    return id;
  }

  function createLiveSync({ apiBase, onSlotsChange, onUserNum, onStatus }) {
    const clientId = getSessionClientId();
    const slotsMap = new Map(); // userNum -> { userNum, clientId, text, version, size, updatedAt, typing }
    const typingTimers = new Map(); // userNum -> timeoutId

    let myUserNum = null;
    let connectedCount = 1;
    let closed = false;
    let eventSource = null;
    let socket = null;
    let reconnectTimer = null;
    let pollTimer = null;

    function setStatus(state, detail = {}) {
      if (typeof onStatus === "function") {
        onStatus(state, { clients: connectedCount, yourUserNum: myUserNum, ...detail });
      }
    }

    function emitSlots() {
      if (typeof onSlotsChange === "function") {
        const list = Array.from(slotsMap.values()).sort((a, b) => a.userNum - b.userNum);
        onSlotsChange(list, myUserNum);
      }
    }

    function markTyping(userNum) {
      const slot = slotsMap.get(userNum);
      if (!slot) return;
      slot.typing = true;
      if (typingTimers.has(userNum)) clearTimeout(typingTimers.get(userNum));
      typingTimers.set(
        userNum,
        setTimeout(() => {
          const cur = slotsMap.get(userNum);
          if (cur) {
            cur.typing = false;
            emitSlots();
          }
          typingTimers.delete(userNum);
        }, 1600)
      );
    }

    async function applySlot(rawSlot, isInitial) {
      if (!rawSlot || typeof rawSlot.userNum !== "number") return;
      const existing = slotsMap.get(rawSlot.userNum);
      if (existing && rawSlot.version <= existing.version) return;

      const isSelf = rawSlot.userNum === myUserNum || rawSlot.clientId === clientId;

      let text = typeof rawSlot.text === "string" ? rawSlot.text : existing ? existing.text : "";
      if (rawSlot.fetchRaw && !isSelf) {
        setStatus("syncing", { size: rawSlot.size, updatedAt: rawSlot.updatedAt });
        try {
          const res = await fetch(`${apiBase}/api/live/raw?user=${encodeURIComponent(rawSlot.userNum)}`, {
            cache: "no-store"
          });
          if (res.ok) text = await res.text();
        } catch (err) {
          setStatus("error", { message: err.message });
          return;
        }
      }

      const nextSlot = {
        userNum: rawSlot.userNum,
        clientId: rawSlot.clientId,
        text: isSelf && existing ? existing.text : text,
        version: rawSlot.version,
        size: rawSlot.size || new Blob([text]).size,
        updatedAt: rawSlot.updatedAt,
        typing: false
      };

      slotsMap.set(rawSlot.userNum, nextSlot);

      if (!isInitial && !isSelf) {
        markTyping(rawSlot.userNum);
      }

      emitSlots();
      setStatus("connected", { updatedAt: rawSlot.updatedAt, size: nextSlot.size });
    }

    async function handleInit(payload) {
      if (typeof payload.yourUserNum === "number") {
        myUserNum = payload.yourUserNum;
        if (typeof onUserNum === "function") onUserNum(myUserNum);
      }
      if (typeof payload.clients === "number") {
        connectedCount = payload.clients;
      }
      if (Array.isArray(payload.slots)) {
        for (const s of payload.slots) {
          await applySlot(s, true);
        }
      }
      emitSlots();
      setStatus("connected");
    }

    function handlePresence(payload) {
      if (typeof payload.clients === "number") {
        connectedCount = payload.clients;
        setStatus("connected");
      }
    }

    function connectLocalSSE() {
      if (closed) return;
      setStatus("connecting");
      eventSource = new EventSource(`${apiBase}/api/live/stream?clientId=${encodeURIComponent(clientId)}`);

      eventSource.onopen = () => setStatus("connected");

      eventSource.addEventListener("init", (e) => {
        try {
          handleInit(JSON.parse(e.data));
        } catch (_) {}
      });

      eventSource.addEventListener("slot", (e) => {
        try {
          const data = JSON.parse(e.data);
          if (typeof data.clients === "number") connectedCount = data.clients;
          applySlot(data.slot, false);
        } catch (_) {}
      });

      eventSource.addEventListener("presence", (e) => {
        try {
          handlePresence(JSON.parse(e.data));
        } catch (_) {}
      });

      eventSource.onerror = () => setStatus("reconnecting");
    }

    function connectWorkerWS() {
      if (closed) return;
      setStatus("connecting");
      const wsBase = apiBase.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
      try {
        socket = new WebSocket(`${wsBase}/api/live/ws?clientId=${encodeURIComponent(clientId)}`);
      } catch (_) {
        startFallbackPolling();
        return;
      }

      socket.onopen = () => {
        stopFallbackPolling();
        setStatus("connected");
      };

      socket.onmessage = (e) => {
        try {
          const data = JSON.parse(e.data);
          if (data.type === "init") {
            handleInit(data);
          } else if (data.type === "slot") {
            if (typeof data.clients === "number") connectedCount = data.clients;
            applySlot(data.slot, false);
          } else if (data.type === "presence") {
            handlePresence(data);
          }
        } catch (_) {}
      };

      socket.onclose = () => {
        if (closed) return;
        setStatus("reconnecting");
        reconnectTimer = setTimeout(connectWorkerWS, 2000);
      };

      socket.onerror = () => {
        try {
          socket.close();
        } catch (_) {}
      };
    }

    function startFallbackPolling() {
      if (pollTimer || closed) return;
      pollTimer = setInterval(async () => {
        try {
          const res = await fetch(`${apiBase}/api/live?clientId=${encodeURIComponent(clientId)}`, {
            cache: "no-store"
          });
          if (res.ok) {
            const data = await res.json();
            if (typeof data.yourUserNum === "number" && myUserNum === null) {
              myUserNum = data.yourUserNum;
              if (typeof onUserNum === "function") onUserNum(myUserNum);
            }
            if (typeof data.clients === "number") connectedCount = data.clients;
            if (Array.isArray(data.slots)) {
              for (const s of data.slots) await applySlot(s, false);
            }
          }
        } catch (_) {}
      }, 1500);
    }

    function stopFallbackPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function push(text) {
      if (apiBase === null) {
        throw new Error("Live Sync requires WORKER_URL in js/config.js or `node server.js` locally.");
      }
      const str = String(text || "");
      if (new Blob([str]).size > 4 * 1024 * 1024) {
        throw new Error("Live Sync supports up to 4 MB per update.");
      }
      const res = await fetch(`${apiBase}/api/live`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Client-Id": clientId
        },
        body: str
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (typeof data.userNum === "number") {
        if (myUserNum !== data.userNum) {
          myUserNum = data.userNum;
          if (typeof onUserNum === "function") onUserNum(myUserNum);
        }
        slotsMap.set(data.userNum, {
          userNum: data.userNum,
          clientId,
          text: str,
          version: data.version || 1,
          size: data.size || new Blob([str]).size,
          updatedAt: data.updatedAt,
          typing: false
        });
      }
      if (typeof data.clients === "number") connectedCount = data.clients;
      emitSlots();
      setStatus("connected", { updatedAt: data.updatedAt, size: data.size });
      return data;
    }

    function getCombinedText() {
      const nonEmpty = Array.from(slotsMap.values())
        .filter((s) => s.text && s.text.length > 0)
        .sort((a, b) => a.userNum - b.userNum);
      if (nonEmpty.length === 0) return "";
      if (nonEmpty.length === 1) return nonEmpty[0].text;
      return nonEmpty.map((s) => `[${s.userNum}]\n${s.text}`).join("\n\n");
    }

    function start() {
      if (apiBase === null) {
        setStatus("unconfigured");
        return;
      }
      if (apiBase === "") {
        connectLocalSSE();
      } else {
        connectWorkerWS();
      }
    }

    function destroy() {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      for (const t of typingTimers.values()) clearTimeout(t);
      stopFallbackPolling();
      if (eventSource) eventSource.close();
      if (socket) socket.close();
    }

    return {
      start,
      push,
      destroy,
      getCombinedText,
      getUserNum: () => myUserNum,
      clientId
    };
  }

  root.GitDropLiveSync = { createLiveSync };
})(window);
