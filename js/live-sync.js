/**
 * GitDrop Real-Time Live Text Sync Client
 * ---------------------------------------
 * Syncs arbitrarily large pasted text instantaneously across devices with zero page refresh:
 * - Local Server Mode : Server-Sent Events (/api/live/stream) + POST/GET raw UTF-8
 * - Worker Live Mode  : WebSockets (wss://<worker>/api/live/ws) + POST/GET raw UTF-8
 * - Handles multi-MB text cleanly by fetching /api/live/raw when payload > 512 KB.
 */
(function (root) {
  function createLiveSync({ apiBase, onText, onStatus }) {
    const clientId =
      (typeof crypto !== "undefined" && crypto.randomUUID)
        ? crypto.randomUUID()
        : `client_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    let lastVersion = -1;
    let closed = false;
    let eventSource = null;
    let socket = null;
    let reconnectTimer = null;
    let pollTimer = null;

    function setStatus(state, detail) {
      if (typeof onStatus === "function") onStatus(state, detail);
    }

    async function handleIncomingEvent(evt) {
      if (!evt || typeof evt.version !== "number") return;
      if (evt.version <= lastVersion) return;

      // Skip overwriting our own textarea if we were the sender of this exact version
      const isSelf = evt.senderId && evt.senderId === clientId;
      lastVersion = evt.version;

      if (isSelf) {
        setStatus("connected", {
          updatedAt: evt.updatedAt,
          size: evt.size,
          clients: evt.clients,
          fromSelf: true
        });
        return;
      }

      let text = typeof evt.text === "string" ? evt.text : "";
      if (evt.fetchRaw) {
        setStatus("syncing", { size: evt.size, updatedAt: evt.updatedAt });
        try {
          const res = await fetch(`${apiBase}/api/live/raw`, { cache: "no-store" });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          text = await res.text();
          if (evt.version !== lastVersion) return;
        } catch (err) {
          setStatus("error", { message: err.message });
          return;
        }
      }

      if (typeof onText === "function") {
        onText(text, evt);
      }
      setStatus("connected", {
        updatedAt: evt.updatedAt,
        size: evt.size,
        clients: evt.clients,
        fromSelf: false
      });
    }

    function connectLocalSSE() {
      if (closed) return;
      setStatus("connecting");
      eventSource = new EventSource(`${apiBase}/api/live/stream`);

      eventSource.onopen = () => {
        setStatus("connected");
      };

      eventSource.addEventListener("live", (e) => {
        try {
          const data = JSON.parse(e.data);
          handleIncomingEvent(data);
        } catch (_) {
          // ignore malformed event
        }
      });

      eventSource.onerror = () => {
        setStatus("reconnecting");
        // EventSource auto-reconnects natively
      };
    }

    function connectWorkerWS() {
      if (closed) return;
      setStatus("connecting");
      const wsBase = apiBase.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
      try {
        socket = new WebSocket(`${wsBase}/api/live/ws`);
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
          handleIncomingEvent(data);
        } catch (_) {
          // ignore malformed frame
        }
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
          const res = await fetch(`${apiBase}/api/live`, { cache: "no-store" });
          if (res.ok) {
            const data = await res.json();
            handleIncomingEvent(data);
          }
        } catch (_) {}
      }, 2000);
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
      if (new Blob([text]).size > 4 * 1024 * 1024) {
        throw new Error("Live Sync supports up to 4 MB per update.");
      }
      const res = await fetch(`${apiBase}/api/live`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Client-Id": clientId
        },
        body: String(text || "")
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      if (typeof data.version === "number") {
        lastVersion = Math.max(lastVersion, data.version);
      }
      setStatus("connected", {
        updatedAt: data.updatedAt,
        size: data.size,
        clients: data.clients,
        fromSelf: true
      });
      return data;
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
      stopFallbackPolling();
      if (eventSource) eventSource.close();
      if (socket) socket.close();
    }

    return { start, push, destroy, clientId };
  }

  root.GitDropLiveSync = { createLiveSync };
})(window);
