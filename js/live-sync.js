/**
 * GitDrop Multi-User Real-Time Live Text Sync Client
 * --------------------------------------------------
 * - Device-scoped clientId (localStorage): multiple tabs on the SAME device share
 *   one user number & name, while different devices get different user numbers (1, 2, 3...).
 * - Tab-scoped tabId: keeps multiple tabs on the same device synced together and ensures
 *   closing one tab only removes the user when the LAST tab on that device closes.
 */
(function (root) {
  function generateId(prefix) {
    return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
  }

  function getDeviceClientId() {
    let id = localStorage.getItem("gitdrop_live_device_id");
    if (!id) {
      id = generateId("dev");
      localStorage.setItem("gitdrop_live_device_id", id);
    }
    return id;
  }

  function getSavedName() {
    return (localStorage.getItem("gitdrop_display_name") || "").trim().slice(0, 32);
  }

  function createLiveSync({ apiBase, onSlotsChange, onSelfText, onUserNum, onStatus }) {
    const clientId = getDeviceClientId();
    const tabId = generateId("tab");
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

      const isSelfUser = rawSlot.userNum === myUserNum || rawSlot.clientId === clientId;
      const isSameTab = rawSlot.senderTabId && rawSlot.senderTabId === tabId;

      let text = typeof rawSlot.text === "string" ? rawSlot.text : existing ? existing.text : "";
      if (rawSlot.fetchRaw && !isSameTab) {
        setStatus("syncing", { size: rawSlot.size, updatedAt: rawSlot.updatedAt });
        try {
          const auth = root.GitDropAuth;
          const res = await fetch(`${apiBase}/api/live/raw?user=${encodeURIComponent(rawSlot.userNum)}`, {
            cache: "no-store",
            headers: auth ? auth.authHeaders() : {}
          });
          if (auth && auth.handleUnauthorized(res)) return;
          if (res.ok) text = await res.text();
        } catch (err) {
          setStatus("error", { message: err.message });
          return;
        }
      }

      const finalText = isSameTab && existing ? existing.text : text;
      const nextSlot = {
        userNum: rawSlot.userNum,
        clientId: rawSlot.clientId,
        text: finalText,
        version: rawSlot.version,
        size: rawSlot.size || new Blob([finalText]).size,
        updatedAt: rawSlot.updatedAt,
        typing: false
      };

      slotsMap.set(rawSlot.userNum, nextSlot);

      // If another tab on the SAME device updated our text, mirror it into this tab's editor
      if (isSelfUser && !isSameTab && !isInitial && typeof onSelfText === "function") {
        onSelfText(finalText, rawSlot);
      }

      if (!isInitial && !isSelfUser) {
        markTyping(rawSlot.userNum);
      }

      emitSlots();
      setStatus("connected", { updatedAt: rawSlot.updatedAt, size: nextSlot.size });
    }

    function pruneInactiveSlots(activeList) {
      if (!Array.isArray(activeList)) return;
      const activeSet = new Set(activeList);
      for (const num of Array.from(slotsMap.keys())) {
        if (num !== myUserNum && !activeSet.has(num)) {
          slotsMap.delete(num);
        }
      }
    }

    async function handleInit(payload) {
      if (payload.userNames) mergeUserNames(payload.userNames);
      if (typeof payload.yourUserNum === "number") {
        myUserNum = payload.yourUserNum;
        if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
      }
      if (Array.isArray(payload.activeUsers)) {
        activeUsers = payload.activeUsers;
        pruneInactiveSlots(activeUsers);
      }
      if (typeof payload.clients === "number") connectedCount = payload.clients;
      if (Array.isArray(payload.slots)) {
        for (const s of payload.slots) {
          await applySlot(s, true);
        }
      }
      emitSlots();
      setStatus("connected");
    }

    async function handlePresence(payload) {
      if (payload.userNames) mergeUserNames(payload.userNames);
      if (Array.isArray(payload.activeUsers)) {
        activeUsers = payload.activeUsers;
        pruneInactiveSlots(activeUsers);
      }
      if (typeof payload.clients === "number") connectedCount = payload.clients;
      if (Array.isArray(payload.slots)) {
        for (const s of payload.slots) await applySlot(s, true);
      }
      if (myUserNum != null && typeof onUserNum === "function") {
        onUserNum(myUserNum, getDisplayName(myUserNum));
      }
      emitSlots();
      setStatus("connected");
    }

    function buildQuery() {
      const saved = getSavedName();
      const params = new URLSearchParams({ clientId, tabId });
      if (saved) params.set("name", saved);
      return params.toString();
    }

    function connectLocalSSE() {
      if (closed) return;
      if (eventSource) {
        try { eventSource.close(); } catch (_) {}
      }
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
      const token = root.GitDropAuth ? root.GitDropAuth.getToken() : "";
      const subprotocols = token ? ["gitdrop-auth", `bearer.${token}`] : undefined;
      try {
        socket = subprotocols
          ? new WebSocket(`${wsBase}/api/live/ws?${buildQuery()}`, subprotocols)
          : new WebSocket(`${wsBase}/api/live/ws?${buildQuery()}`);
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
        const auth = root.GitDropAuth;
        const res = await fetch(`${apiBase}/api/live?${buildQuery()}`, {
          cache: "no-store",
          headers: auth ? auth.authHeaders() : {}
        });
        if (auth && auth.handleUnauthorized(res)) return;
        if (!res.ok) return;
        const data = await res.json();
        if (data.userNames) mergeUserNames(data.userNames);
        if (typeof data.yourUserNum === "number" && myUserNum !== data.yourUserNum) {
          myUserNum = data.yourUserNum;
          if (typeof onUserNum === "function") onUserNum(myUserNum, getDisplayName(myUserNum));
        }
        if (Array.isArray(data.activeUsers)) {
          activeUsers = data.activeUsers;
          pruneInactiveSlots(activeUsers);
        }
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
      const auth = root.GitDropAuth;
      const res = await fetch(`${apiBase}/api/live/name`, {
        method: "POST",
        headers: auth ? auth.authHeaders({
          "Content-Type": "application/json",
          "X-Client-Id": clientId,
          "X-Tab-Id": tabId
        }) : {
          "Content-Type": "application/json",
          "X-Client-Id": clientId,
          "X-Tab-Id": tabId
        },
        body: JSON.stringify({ name: clean })
      });
      if (auth && auth.handleUnauthorized(res)) throw new Error("Session expired.");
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
      const auth = root.GitDropAuth;
      const res = await fetch(`${apiBase}/api/live`, {
        method: "POST",
        headers: auth ? auth.authHeaders({
          "Content-Type": "text/plain; charset=utf-8",
          "X-Client-Id": clientId,
          "X-Tab-Id": tabId
        }) : {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Client-Id": clientId,
          "X-Tab-Id": tabId
        },
        body: str
      });
      if (auth && auth.handleUnauthorized(res)) throw new Error("Session expired.");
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

    let heartbeatTimer = null;

    function notifyLeave(e) {
      if (apiBase === null) return;
      if (e && e.persisted) return;
      try {
        const auth = root.GitDropAuth;
        const leaveUrl = `${apiBase}/api/live/leave?clientId=${encodeURIComponent(clientId)}&tabId=${encodeURIComponent(tabId)}`;
        if (auth && auth.getToken()) {
          fetch(leaveUrl, {
            method: "POST",
            keepalive: true,
            headers: auth.authHeaders()
          }).catch(() => {});
        } else if (navigator.sendBeacon) {
          navigator.sendBeacon(leaveUrl);
        }
      } catch (_) {}
    }

    function sendHeartbeat() {
      if (apiBase === null || closed) return;
      const auth = root.GitDropAuth;
      fetch(`${apiBase}/api/live/ping?${buildQuery()}`, {
        method: "POST",
        keepalive: true,
        headers: auth ? auth.authHeaders() : {}
      }).catch(() => {});
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "visible" && !closed) {
        sendHeartbeat();
        if (apiBase === "") {
          if (!eventSource || eventSource.readyState === EventSource.CLOSED) {
            connectLocalSSE();
          }
        } else if (apiBase) {
          if (!socket || socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) {
            connectWorkerWS();
          }
        }
      }
    }

    function start() {
      if (apiBase === null) {
        setStatus("unconfigured");
        return;
      }
      window.addEventListener("pagehide", notifyLeave);
      window.addEventListener("beforeunload", notifyLeave);
      document.addEventListener("visibilitychange", handleVisibilityChange);
      heartbeatTimer = setInterval(sendHeartbeat, 25000);
      if (apiBase === "") {
        connectLocalSSE();
      } else {
        connectWorkerWS();
      }
    }

    function destroy() {
      closed = true;
      window.removeEventListener("pagehide", notifyLeave);
      window.removeEventListener("beforeunload", notifyLeave);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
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
      clientId,
      tabId
    };
  }

  root.GitDropLiveSync = { createLiveSync };
})(window);
