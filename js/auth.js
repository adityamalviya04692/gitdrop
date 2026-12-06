/**
 * GitDrop Client Session Authentication Helper
 * ---------------------------------------------
 * Manages persistent Worker session tokens in localStorage so the owner signs
 * in once per browser/device and uses Upload, Live Sync, and Vault seamlessly.
 */
(function (root) {
  const TOKEN_KEY = "gitdrop_auth_token";
  const USER_KEY = "gitdrop_auth_user";
  const ALLOWED_NEXT_PAGES = new Set(["index.html", "vault.html", "live.html", "live"]);

  let readyPromise = null;

  function isLocalHost() {
    return (
      location.hostname === "localhost" ||
      location.hostname === "127.0.0.1" ||
      location.hostname === "" ||
      /^(\d{1,3}\.){3}\d{1,3}$/.test(location.hostname) ||
      location.hostname.endsWith(".local")
    );
  }

  function getApiBase() {
    const cfg = root.GITDROP_CONFIG || {};
    const savedWorker = localStorage.getItem("gitdrop_worker_url") || "";
    const configured = (savedWorker || cfg.WORKER_URL || "").trim().replace(/\/+$/, "");
    if (configured) return configured;
    if (isLocalHost() && location.protocol.startsWith("http")) return "";
    return null;
  }

  function getToken() {
    return localStorage.getItem(TOKEN_KEY) || "";
  }

  function getUsername() {
    return localStorage.getItem(USER_KEY) || "";
  }

  function setSession(token, username) {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    if (username) localStorage.setItem(USER_KEY, username);
  }

  function clearSession() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  }

  function authHeaders(extra = {}) {
    const token = getToken();
    return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
  }

  function currentPageTarget() {
    const seg = location.pathname.split("/").pop() || "index.html";
    return ALLOWED_NEXT_PAGES.has(seg) ? seg : "index.html";
  }

  function sanitizeNextTarget(raw) {
    const clean = String(raw || "").split("?")[0].split("#")[0].replace(/^\/+/, "");
    return ALLOWED_NEXT_PAGES.has(clean) ? clean : "index.html";
  }

  function redirectToLogin() {
    const onLogin = (location.pathname.split("/").pop() || "") === "login.html";
    if (onLogin) return;
    const next = currentPageTarget();
    location.replace(`login.html?next=${encodeURIComponent(next)}`);
  }

  function handleUnauthorized(resp) {
    if (resp && resp.status === 401) {
      clearSession();
      redirectToLogin();
      return true;
    }
    return false;
  }

  function revealUi(sessionInfo) {
    document.body.classList.remove("auth-checking");
    const signOutBtn = document.getElementById("signOutBtn");
    if (signOutBtn) {
      if (sessionInfo && sessionInfo.authenticated && !sessionInfo.local) {
        signOutBtn.style.display = "inline-flex";
        signOutBtn.title = sessionInfo.username ? `Signed in as ${sessionInfo.username}` : "Sign out";
        if (!signOutBtn.dataset.bound) {
          signOutBtn.dataset.bound = "1";
          signOutBtn.addEventListener("click", logout);
        }
      } else {
        signOutBtn.style.display = "none";
      }
    }
  }

  function ready() {
    if (readyPromise) return readyPromise;
    readyPromise = (async () => {
      const apiBase = getApiBase();
      if (apiBase === null) {
        revealUi({ authenticated: false, local: false });
        return { authenticated: false, local: false };
      }

      const token = getToken();
      if (apiBase !== "" && !token) {
        redirectToLogin();
        return { authenticated: false, local: false };
      }

      try {
        const res = await fetch(`${apiBase}/api/auth/session`, {
          cache: "no-store",
          headers: authHeaders()
        });
        if (res.status === 401) {
          clearSession();
          redirectToLogin();
          return { authenticated: false, local: false };
        }
        if (res.ok) {
          const data = await res.json().catch(() => ({}));
          if (data.username && !data.local) {
            localStorage.setItem(USER_KEY, data.username);
          }
          const info = {
            authenticated: Boolean(data.authenticated),
            local: Boolean(data.local),
            username: data.username || ""
          };
          revealUi(info);
          return info;
        }
      } catch (_) {
        // Keep session alive if transient network issue occurs with a locally stored token
      }

      const fallback = {
        authenticated: Boolean(token) || apiBase === "",
        local: apiBase === "",
        username: getUsername()
      };
      revealUi(fallback);
      return fallback;
    })();
    return readyPromise;
  }

  async function login(username, password, workerOverride) {
    const trimmedWorker = String(workerOverride || "").trim().replace(/\/+$/, "");
    if (trimmedWorker) {
      localStorage.setItem("gitdrop_worker_url", trimmedWorker);
    }
    const apiBase = getApiBase();
    if (apiBase === null || apiBase === "") {
      throw new Error("Worker URL is not configured. Open settings or set js/config.js.");
    }

    const res = await fetch(`${apiBase}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Sign-in failed (HTTP ${res.status})`);
    }
    setSession(data.token, data.username);
    readyPromise = null;
    return data;
  }

  async function logout() {
    const apiBase = getApiBase();
    const token = getToken();
    if (apiBase && token) {
      fetch(`${apiBase}/api/auth/logout`, {
        method: "POST",
        headers: authHeaders()
      }).catch(() => {});
    }
    clearSession();
    location.replace("login.html");
  }

  async function downloadAuthorizedUrl(url, filename) {
    const res = await fetch(url, { headers: authHeaders() });
    if (handleUnauthorized(res)) {
      throw new Error("Session expired. Please sign in again.");
    }
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = filename || "download";
    a.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);
  }

  root.GitDropAuth = {
    getApiBase,
    getToken,
    getUsername,
    authHeaders,
    ready,
    login,
    logout,
    handleUnauthorized,
    sanitizeNextTarget,
    downloadAuthorizedUrl
  };
})(window);
