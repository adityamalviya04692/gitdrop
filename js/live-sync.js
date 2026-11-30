/**
 * GitDrop Multi-User Real-Time Live Text Sync Client
 * --------------------------------------------------
 * Assigns each open device/tab a unique numbered marker (1, 2, 3, ...),
 * syncs custom display names (e.g. "Aditya") live across all devices, and
 * keeps every user's live text synchronized with zero page refresh.
 */
(function (root) {
  function getTabClientId() {
    let id = sessionStorage.getItem("gitdrop_live_client_id");
    if (!id) {
      id =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `client_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
      sessionStorage.setItem("gitdrop_live_client_id", id);
    }
    return id;
  }

  function getSavedName() {
    return (localStorage.getItem("gitdrop_display_name") || "").trim().slice(0, 32);
  }

  function createLiveSync({ apiBase, onSlotsChange, onUserNum, onStatus }) {
    const clientId = getTabClientId();
    const slotsMap = new Map(); // userNum -> { userNum, clientId, text, version, size, updatedAt, typing }
    const typingTimers = new Map();

    let myUserNum = null;
    let connectedCount = 0;
    let activeUsers = [];
    let userNames = {};
    let closed = false;
    let eventSource = null;
    let socket = null;
    let reconnectTimer = null;
    let pollTimer = null;
    let wsFailures = 0;

    function getDisplayName(num) {
      return (userNames && userNames[num]) || `User ${num}`;
    }

    function mergeUserNames(incoming) {
      if (incoming && typeof incoming === "object") {
        userNames = { ...incoming };
      }
    }

    function setStatus(state, detail = {}) {
      if (typeof onStatus === "function") {
        onStatus(state, {
          clients: connectedCount,
          activeUsers,
          userNames,
          yourUserNum: myUserNum,
          ...detail
        });
      }
    }

    function emitSlots() {
      if (typeof onSlotsChange === "function") {
        const list = Array.from(slotsMap.values())
          .sort((a, b) => a.userNum - b.userNum)
          .map((s) => ({ ...s, name: getDisplayName(s.userNum) }));
        onSlotsChange(list, myUserNum, activeUsers, userNames);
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
      if (payload.userNames) mergeUserNames(payload.userNames);
      if (typeof payload.yourUserNum === "number") {
        myUserNum = payload.yourUserNum;
        if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
      }
      if (Array.isArray(payload.activeUsers)) activeUsers = payload.activeUsers;
      if (typeof payload.clients === "number") connectedCount = payload.clients;
      if (Array.isArray(payload.slots)) {
        for (const s of payload.slots) {
          await applySlot(s, true);
        }
      }
      emitSlots();
      setStatus("connected");
    }

    function handlePresence(payload) {
      if (payload.userNames) mergeUserNames(payload.userNames);
      if (Array.isArray(payload.activeUsers)) activeUsers = payload.activeUsers;
      if (typeof payload.clients === "number") connectedCount = payload.clients;
      if (myUserNum != null && typeof onUserNum === "function") {
        onUserNum(myUserNum, getDisplayName(myUserNum));
      }
      emitSlots();
      setStatus("connected");
    }

    function buildQuery() {
      const saved = getSavedName();
      const params = new URLSearchParams({ clientId });
      if (saved) params.set("name", saved);
      return params.toString();
    }

    function connectLocalSSE() {
      if (closed) return;
      setStatus("connecting");
      eventSource = new EventSource(`${apiBase}/api/live/stream?${buildQuery()}`);

      eventSource.onopen = () => {
        stopFallbackPolling();
        setStatus("connected");
      };

      eventSource.addEventListener("init", (e) => {
        try {
          handleInit(JSON.parse(e.data));
        } catch (_) {}
      });

      eventSource.addEventListener("slot", (e) => {
        try {
          const data = JSON.parse(e.data);
          if (data.userNames) mergeUserNames(data.userNames);
          if (Array.isArray(data.activeUsers)) activeUsers = data.activeUsers;
          if (typeof data.clients === "number") connectedCount = data.clients;
          applySlot(data.slot, false);
        } catch (_) {}
      });

      eventSource.addEventListener("presence", (e) => {
        try {
          handlePresence(JSON.parse(e.data));
        } catch (_) {}
      });

      eventSource.onerror = () => {
        setStatus("reconnecting");
        startFallbackPolling();
      };
    }

    function connectWorkerWS() {
      if (closed) return;
      setStatus("connecting");
      const wsBase = apiBase.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
      try {
        socket = new WebSocket(`${wsBase}/api/live/ws?${buildQuery()}`);
      } catch (_) {
        startFallbackPolling();
        return;
      }

      socket.onopen = () => {
        wsFailures = 0;
        stopFallbackPolling();
        setStatus("connected");
      };

      socket.onmessage = (e) => {
        try {
          const data = JSON.parse(e.data);
          if (data.type === "init") {
            handleInit(data);
          } else if (data.type === "slot") {
            if (data.userNames) mergeUserNames(data.userNames);
            if (Array.isArray(data.activeUsers)) activeUsers = data.activeUsers;
            if (typeof data.clients === "number") connectedCount = data.clients;
            applySlot(data.slot, false);
          } else if (data.type === "presence") {
            handlePresence(data);
          }
        } catch (_) {}
      };

      socket.onclose = () => {
        if (closed) return;
        wsFailures += 1;
        setStatus("reconnecting");
        if (wsFailures >= 2) startFallbackPolling();
        reconnectTimer = setTimeout(connectWorkerWS, Math.min(8000, 1500 * wsFailures));
      };

      socket.onerror = () => {
        try {
          socket.close();
        } catch (_) {}
      };
    }

    async function pollOnce() {
      try {
        const res = await fetch(`${apiBase}/api/live?${buildQuery()}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (data.userNames) mergeUserNames(data.userNames);
        if (typeof data.yourUserNum === "number" && myUserNum !== data.yourUserNum) {
          myUserNum = data.yourUserNum;
          if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
        }
        if (Array.isArray(data.activeUsers)) activeUsers = data.activeUsers;
        if (typeof data.clients === "number") connectedCount = data.clients;
        if (Array.isArray(data.slots)) {
          for (const s of data.slots) await applySlot(s, false);
        }
        emitSlots();
        setStatus("connected");
      } catch (_) {}
    }

    function startFallbackPolling() {
      if (pollTimer || closed) return;
      pollOnce();
      pollTimer = setInterval(pollOnce, 1000);
    }

    function stopFallbackPolling() {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function setName(rawName) {
      const clean = String(rawName || "").replace(/[\r\n\t]/g, " ").trim().slice(0, 32);
      if (clean) {
        localStorage.setItem("gitdrop_display_name", clean);
      } else {
        localStorage.removeItem("gitdrop_display_name");
      }
      if (apiBase === null) {
        if (myUserNum != null) {
          if (clean) userNames[myUserNum] = clean;
          else delete userNames[myUserNum];
          emitSlots();
        }
        return { ok: true, name: clean };
      }
      const res = await fetch(`${apiBase}/api/live/name`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Id": clientId
        },
        body: JSON.stringify({ name: clean })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (data.userNames) mergeUserNames(data.userNames);
      if (typeof data.userNum === "number") {
        myUserNum = data.userNum;
        if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
      }
      if (Array.isArray(data.activeUsers)) activeUsers = data.activeUsers;
      if (typeof data.clients === "number") connectedCount = data.clients;
      emitSlots();
      return data;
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
      if (data.userNames) mergeUserNames(data.userNames);
      if (typeof data.userNum === "number") {
        if (myUserNum !== data.userNum) {
          myUserNum = data.userNum;
          if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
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
      if (Array.isArray(data.activeUsers)) activeUsers = data.activeUsers;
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
      return nonEmpty
        .map((s) => {
          const custom = userNames[s.userNum];
          const header = custom ? `[${s.userNum} · ${custom}]` : `[${s.userNum}]`;
          return `${header}\n${s.text}`;
        })
        .join("\n\n");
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
      setName,
      destroy,
      getCombinedText,
      getDisplayName,
      getSavedName,
      getUserNum: () => myUserNum,
      clientId
    };
  }

  root.GitDropLiveSync = { createLiveSync };
})(window);
