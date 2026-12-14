/* SwaffyOS Client Security Core: RBAC Guard, Global Fetch Interceptor, Read-Only DOM Locking */
(() => {
  const bootstrapEl = document.getElementById("swaffyAuthBootstrap");
  let initialAuth = null;
  if (bootstrapEl) {
    try {
      initialAuth = JSON.parse(bootstrapEl.textContent || "null");
    } catch {
      initialAuth = null;
    }
  }

  const state = {
    auth: initialAuth,
    readOnlyObserver: null,
  };

  function getCookie(name) {
    const m = document.cookie.match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
    return m ? decodeURIComponent(m[1]) : "";
  }

  function showSecurityToast(msg, variant = "danger") {
    const container = document.getElementById("ws-toast-container");
    if (!container || typeof bootstrap === "undefined") return;
    const el = document.createElement("div");
    el.className = `toast align-items-center text-bg-${variant} border-0`;
    el.setAttribute("role", "alert");
    el.innerHTML =
      `<div class="d-flex"><div class="toast-body small fw-semibold"></div>` +
      `<button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button></div>`;
    el.querySelector(".toast-body").textContent = msg;
    container.appendChild(el);
    const t = new bootstrap.Toast(el, { delay: 4000 });
    t.show();
    el.addEventListener("hidden.bs.toast", () => el.remove());
  }

  const AuthGuard = {
    getState() {
      return state.auth;
    },

    getPortals() {
      return (state.auth && state.auth.portals) || {};
    },

    canAccessPortal(portalKey) {
      const p = this.getPortals()[portalKey];
      return Boolean(p && p.accessible);
    },

    canAccessPage(portalKey, pageKey) {
      const p = this.getPortals()[portalKey];
      if (!p || !p.accessible) return false;
      if (!pageKey || !p.pages || !p.pages[pageKey]) return true;
      return Boolean(p.pages[pageKey].canRead);
    },

    isPageReadOnly(portalKey, pageKey) {
      const p = this.getPortals()[portalKey];
      if (!p || !p.pages || !p.pages[pageKey]) {
        return Boolean(state.auth && state.auth.isReadOnly);
      }
      return Boolean(p.pages[pageKey].readOnly);
    },

    getFirstAccessiblePage(portalKey) {
      const p = this.getPortals()[portalKey];
      if (!p) return "/select-portal";
      if (p.pages) {
        for (const k of Object.keys(p.pages)) {
          if (p.pages[k].canRead) return p.pages[k].href;
        }
      }
      return p.defaultHref || "/select-portal";
    },

    autoEnforcePageSecurity() {
      if (!state.auth) return true;
      const path = window.location.pathname || "/";
      const exempt = [
        "/select-portal",
        "/select-portal.html",
        "/portals/403",
        "/portals/403.html",
        "/profile",
        "/onboarding",
        "/login",
        "/signup",
      ];
      if (exempt.some((x) => path.startsWith(x))) return true;
      const portal = state.auth.currentPortal;
      const page = state.auth.currentPage;
      if (portal && page && !this.canAccessPage(portal, page)) {
        window.location.replace("/portals/403");
        return false;
      }
      return true;
    },

    enforceReadOnlyMode() {
      if (!state.auth) return;
      const portal = state.auth.currentPortal;
      const page = state.auth.currentPage;
      const readOnly = this.isPageReadOnly(portal, page);
      if (!readOnly) return;

      const mainEl = document.querySelector("main");
      if (!mainEl) return;

      if (!document.getElementById("swaffyReadOnlyBanner")) {
        const banner = document.createElement("div");
        banner.id = "swaffyReadOnlyBanner";
        banner.className =
          "alert alert-warning d-flex align-items-center justify-content-between py-2 px-3 mb-3 border-warning shadow-sm d-print-none";
        banner.innerHTML =
          '<div class="d-flex align-items-center gap-2 small">' +
          '<i class="bi bi-eye-fill text-warning-emphasis"></i>' +
          '<strong>Read-Only Mode</strong>' +
          '<span class="text-muted">Your account has view-only permissions on this page. Mutating actions are disabled.</span>' +
          "</div>" +
          '<span class="badge text-bg-warning text-uppercase" style="font-size:0.65rem;letter-spacing:0.06em;">VIEW ONLY</span>';
        mainEl.prepend(banner);
      }

      const MUTATE_VERBS = /\b(add|create|new|import|approve|reject|pay|delete|remove|save|submit|generate|record|void|issue|transfer|convert|update|edit|post|mark)\b/i;
      const SAFE_VERBS = /\b(view|detail|details|history|search|filter|export|print|download|preview|scan|lookup|close|cancel|reset)\b/i;

      const lockDom = (root) => {
        root.querySelectorAll("form").forEach((form) => {
          const method = (form.getAttribute("method") || "get").toLowerCase();
          const action = form.getAttribute("action") || "";
          if (method === "get" || action.includes("/logout") || action.includes("/workspace/switch")) return;
          form.querySelectorAll("input, select, textarea, button[type='submit'], button:not([type])").forEach((ctrl) => {
            if (ctrl.closest("#globalSearchModal") || ctrl.closest("#quickPortalWidget")) return;
            ctrl.disabled = true;
          });
        });

        root.querySelectorAll("button, a.btn").forEach((el) => {
          if (el.closest("#globalSearchModal") || el.closest("#quickPortalWidget") || el.closest("header")) return;
          if (el.hasAttribute("data-bs-dismiss")) return;
          const label = ((el.textContent || "") + " " + (el.getAttribute("title") || "")).trim();
          if (SAFE_VERBS.test(label) && !MUTATE_VERBS.test(label)) return;
          if (MUTATE_VERBS.test(label) || el.classList.contains("btn-primary") || el.classList.contains("btn-danger")) {
            el.classList.add("d-none");
          }
        });
      };

      lockDom(mainEl);
      if (!state.readOnlyObserver) {
        state.readOnlyObserver = new MutationObserver(() => lockDom(mainEl));
        state.readOnlyObserver.observe(mainEl, { childList: true, subtree: true });
      }
    },

    async syncUserProfile() {
      if (!state.auth) return;
      try {
        const res = await window.fetch("/api/auth/me", { credentials: "include" });
        if (res.status === 401) {
          window.location.replace("/login?logout=true");
          return;
        }
        if (!res.ok) return;
        const data = await res.json();
        if (data && data.portals && state.auth) {
          state.auth.portals = data.portals;
          if (data.user) {
            state.auth.role = data.user.role || state.auth.role;
            state.auth.isSuperAdmin = Boolean(data.user.isSuperAdmin);
          }
          if (this.autoEnforcePageSecurity()) {
            this.enforceReadOnlyMode();
            if (window.SidebarManager) window.SidebarManager.filterUnauthorizedLinks();
          }
        }
      } catch {
        // Ignore transient network failures
      }
    },
  };

  // Global Fetch Interceptor
  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input && input.url ? input.url : "";
    const isSameOriginApi = url.startsWith("/api/") || url.startsWith(window.location.origin + "/api/");
    const method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();

    if (isSameOriginApi) {
      init = { ...init, credentials: "include" };
      const headers = new Headers(init.headers || {});
      const csrf = getCookie("csrf_access_token");
      if (csrf && !headers.has("X-CSRF-TOKEN") && method !== "GET" && method !== "HEAD") {
        headers.set("X-CSRF-TOKEN", csrf);
      }
      init.headers = headers;

      const isMutating = ["POST", "PUT", "PATCH", "DELETE"].includes(method);
      const isExemptApi =
        url.includes("/api/auth/") || url.includes("/api/notifications/") || url.includes("/api/search");
      if (
        isMutating &&
        !isExemptApi &&
        state.auth &&
        AuthGuard.isPageReadOnly(state.auth.currentPortal, state.auth.currentPage)
      ) {
        showSecurityToast("403 Read-Only Mode: Mutations are blocked on this page.", "warning");
        return new Response(JSON.stringify({ error: "Read-Only mode enforced." }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
    }

    const resp = await nativeFetch(input, init);
    if (isSameOriginApi && !url.includes("/api/auth/login") && (resp.status === 401 || resp.status === 422)) {
      window.location.replace("/login?logout=true");
    }
    return resp;
  };

  window.AuthGuard = AuthGuard;

  document.addEventListener("DOMContentLoaded", () => {
    if (AuthGuard.autoEnforcePageSecurity()) {
      AuthGuard.enforceReadOnlyMode();
      const p = window.location.pathname || "/";
      if (p !== "/select-portal" && p !== "/select-portal.html") {
        setTimeout(() => AuthGuard.syncUserProfile(), 120);
      }
    }
  });
})();
