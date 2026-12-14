/* SwaffyOS Common UI Managers: ThemeManager, SidebarManager, QuickPortalWidget */
(() => {
  const THEME_KEY = "swaffyTheme";
  const SIDEBAR_KEY = "swaffySidebarCollapsed";
  const FAB_POS_KEY = "swaffyQuickFabPos";

  const ThemeManager = {
    get() {
      return document.documentElement.getAttribute("data-theme") || localStorage.getItem(THEME_KEY) || "light";
    },
    apply(theme) {
      const next = theme === "dark" ? "dark" : "light";
      document.documentElement.setAttribute("data-theme", next);
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {}
      this.syncUI(next);
    },
    syncUI(theme) {
      const icon = document.getElementById("themeToggleIcon");
      if (icon) icon.className = theme === "dark" ? "bi bi-sun" : "bi bi-moon-stars";
      const lightBtn = document.getElementById("themeLightBtn");
      const darkBtn = document.getElementById("themeDarkBtn");
      if (lightBtn && darkBtn) {
        lightBtn.classList.toggle("active", theme === "light");
        darkBtn.classList.toggle("active", theme === "dark");
      }
    },
    init() {
      this.syncUI(this.get());
      const toggleBtn = document.getElementById("themeToggleBtn");
      if (toggleBtn) {
        toggleBtn.addEventListener("click", () => {
          this.apply(this.get() === "dark" ? "light" : "dark");
        });
      }
      const lightBtn = document.getElementById("themeLightBtn");
      const darkBtn = document.getElementById("themeDarkBtn");
      if (lightBtn) lightBtn.addEventListener("click", () => this.apply("light"));
      if (darkBtn) darkBtn.addEventListener("click", () => this.apply("dark"));
    },
  };

  const SidebarManager = {
    filterUnauthorizedLinks() {
      const nav = document.getElementById("swaffyAccordionNav");
      if (!nav || !window.AuthGuard || !window.AuthGuard.getState()) return;
      const state = window.AuthGuard.getState();
      const portalKey = state.currentPortal;
      nav.querySelectorAll("a[data-portal-page]").forEach((link) => {
        const pgKey = link.getAttribute("data-portal-page");
        const allowed = window.AuthGuard.canAccessPage(portalKey, pgKey);
        link.classList.toggle("d-none", !allowed);
      });
      nav.querySelectorAll(".nav-group-block, .swaffy-acc-group").forEach((grp) => {
        const visibleLinks = grp.querySelectorAll("a.nav-link:not(.d-none)");
        grp.classList.toggle("d-none", visibleLinks.length === 0);
      });
    },
    init() {
      this.filterUnauthorizedLinks();
    },
  };

  const QuickPortalWidget = {
    init() {
      const widget = document.getElementById("quickPortalWidget");
      const trigger = document.getElementById("quickFabTrigger");
      const menu = document.getElementById("quickFabMenu");
      const tray = document.getElementById("fabNotificationTray");
      const notifBtn = document.getElementById("quickFabNotifBtn");
      const headerBellBtn = document.getElementById("headerNotifBtn");
      if (!widget || !trigger || !menu) return;

      const clampPos = (x, y) => {
        const w = widget.offsetWidth || 54;
        const h = widget.offsetHeight || 54;
        const minX = 16;
        const maxX = Math.max(minX, window.innerWidth - w - 16);
        const minY = 64; // clamp out of 54px topbar
        const maxY = Math.max(minY, window.innerHeight - h - 16);
        return {
          x: Math.min(maxX, Math.max(minX, x)),
          y: Math.min(maxY, Math.max(minY, y)),
        };
      };

      const applySavedPos = () => {
        try {
          const raw = localStorage.getItem(FAB_POS_KEY);
          if (!raw) return;
          const pos = JSON.parse(raw);
          if (typeof pos.x === "number" && typeof pos.y === "number") {
            const clamped = clampPos(pos.x, pos.y);
            widget.style.left = clamped.x + "px";
            widget.style.top = clamped.y + "px";
            widget.style.right = "auto";
            widget.style.bottom = "auto";
          }
        } catch {}
      };
      applySavedPos();

      let dragging = false;
      let moved = false;
      let startX = 0;
      let startY = 0;
      let origLeft = 0;
      let origTop = 0;

      trigger.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        dragging = true;
        moved = false;
        const rect = widget.getBoundingClientRect();
        startX = e.clientX;
        startY = e.clientY;
        origLeft = rect.left;
        origTop = rect.top;
        trigger.setPointerCapture(e.pointerId);
      });

      trigger.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.abs(dx) > 4 || Math.abs(dy) > 4) moved = true;
        if (!moved) return;
        const pos = clampPos(origLeft + dx, origTop + dy);
        widget.style.left = pos.x + "px";
        widget.style.top = pos.y + "px";
        widget.style.right = "auto";
        widget.style.bottom = "auto";
      });

      trigger.addEventListener("pointerup", (e) => {
        if (!dragging) return;
        dragging = false;
        try {
          trigger.releasePointerCapture(e.pointerId);
        } catch {}
        if (moved) {
          const rect = widget.getBoundingClientRect();
          try {
            localStorage.setItem(FAB_POS_KEY, JSON.stringify({ x: rect.left, y: rect.top }));
          } catch {}
        } else {
          widget.classList.toggle("is-open");
          if (tray && !widget.classList.contains("is-open")) tray.classList.add("d-none");
        }
      });

      trigger.addEventListener("dblclick", () => {
        try {
          localStorage.removeItem(FAB_POS_KEY);
        } catch {}
        widget.style.left = "";
        widget.style.top = "";
        widget.style.right = "24px";
        widget.style.bottom = "24px";
      });

      document.addEventListener("click", (e) => {
        if (!widget.contains(e.target) && e.target !== headerBellBtn && (!headerBellBtn || !headerBellBtn.contains(e.target))) {
          widget.classList.remove("is-open");
          if (tray) tray.classList.add("d-none");
        }
      });

      const loadNotifications = async () => {
        if (!tray) return;
        const listEl = document.getElementById("fabNotifList");
        const dotEl = document.getElementById("quickFabNotifDot");
        const headerBadge = document.getElementById("headerNotifBadge");
        try {
          const res = await fetch("/api/notifications");
          if (!res.ok) return;
          const data = await res.json();
          const unread = Number(data.unreadCount || 0);
          if (dotEl) dotEl.classList.toggle("d-none", unread === 0);
          if (headerBadge) {
            headerBadge.textContent = unread > 9 ? "9+" : String(unread);
            headerBadge.classList.toggle("d-none", unread === 0);
          }
          if (listEl) {
            const items = data.items || [];
            if (!items.length) {
              listEl.innerHTML = '<div class="text-muted small py-2 text-center">No notifications yet.</div>';
            } else {
              listEl.innerHTML = items
                .map(
                  (n) =>
                    `<a href="${n.href || "#"}" class="list-group-item list-group-item-action py-2 px-2 ${
                      n.isRead ? "opacity-75" : "fw-semibold"
                    }" data-notif-id="${n.id}">` +
                    `<div class="small text-truncate">${n.title}</div>` +
                    (n.message ? `<div class="text-muted text-truncate" style="font-size:0.72rem;">${n.message}</div>` : "") +
                    `</a>`
                )
                .join("");
            }
          }
        } catch {}
      };

      const toggleTray = () => {
        if (!tray) return;
        widget.classList.add("is-open");
        const willShow = tray.classList.contains("d-none");
        tray.classList.toggle("d-none", !willShow);
        if (willShow) loadNotifications();
      };

      if (notifBtn) notifBtn.addEventListener("click", toggleTray);
      if (headerBellBtn) headerBellBtn.addEventListener("click", toggleTray);

      const markAllBtn = document.getElementById("fabMarkAllReadBtn");
      if (markAllBtn) {
        markAllBtn.addEventListener("click", async () => {
          await fetch("/api/notifications/read", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          });
          loadNotifications();
        });
      }

      loadNotifications();
    },
  };

  window.ThemeManager = ThemeManager;
  window.SidebarManager = SidebarManager;
  window.QuickPortalWidget = QuickPortalWidget;

  document.addEventListener("DOMContentLoaded", () => {
    ThemeManager.init();
    SidebarManager.init();
    QuickPortalWidget.init();
  });
})();
