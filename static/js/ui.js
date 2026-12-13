document.addEventListener("DOMContentLoaded", () => {
  // Confirmation modal for destructive forms
  const modalEl = document.getElementById("swaffyConfirmModal");
  if (modalEl && window.bootstrap) {
    const msgEl = document.getElementById("swaffyConfirmMsg");
    const okBtn = document.getElementById("swaffyConfirmOk");
    const modal = new bootstrap.Modal(modalEl);
    let pendingForm = null;

    document.addEventListener("submit", (evt) => {
      const form = evt.target;
      if (!form || form.dataset.confirmed === "1") return;
      const msg = form.dataset.confirm || (evt.submitter && evt.submitter.dataset.confirm);
      if (!msg) return;

      evt.preventDefault();
      pendingForm = form;
      if (msgEl) msgEl.textContent = msg;
      modal.show();
    });

    if (okBtn) {
      okBtn.addEventListener("click", () => {
        if (!pendingForm) return;
        pendingForm.dataset.confirmed = "1";
        const formToSubmit = pendingForm;
        pendingForm = null;
        modal.hide();
        formToSubmit.submit();
      });
    }
  }

  // Copy-to-clipboard buttons ([data-copy-target="elementId"])
  document.addEventListener("click", async (evt) => {
    const btn = evt.target.closest("[data-copy-target]");
    if (!btn) return;
    const target = document.getElementById(btn.dataset.copyTarget);
    if (!target) return;
    const text = target.value !== undefined ? target.value : target.textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text.trim());
      const orig = btn.textContent;
      btn.textContent = "Copied";
      setTimeout(() => {
        btn.textContent = orig;
      }, 1500);
    } catch { }
  });

  // Light / Dark Theme Toggle
  const rootEl = document.documentElement;
  const savedTheme = localStorage.getItem("swaffyTheme") || "light";
  rootEl.setAttribute("data-theme", savedTheme);
  const themeBtn = document.getElementById("themeToggleBtn");
  const themeIcon = document.getElementById("themeToggleIcon");
  const syncThemeIcon = (theme) => {
    if (!themeIcon) return;
    themeIcon.className = theme === "dark" ? "bi bi-sun" : "bi bi-moon-stars";
  };
  syncThemeIcon(savedTheme);
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const next = rootEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
      rootEl.setAttribute("data-theme", next);
      localStorage.setItem("swaffyTheme", next);
      syncThemeIcon(next);
    });
  }

  // Smart Accordion Sidebar + Icon-Only Collapse + Mobile Backdrop
  const sidebar = document.getElementById("workspace-sidebar");
  const collapseBtn = document.getElementById("sidebarCollapseBtn");
  const collapseIcon = document.getElementById("sidebarCollapseIcon");
  const backdrop = document.getElementById("sidebar-backdrop");
  const menuBtn = document.getElementById("mobile-menu-toggle");

  if (sidebar && collapseBtn) {
    const syncCollapse = (collapsed) => {
      sidebar.classList.toggle("collapsed", collapsed);
      if (collapseIcon) {
        collapseIcon.className = collapsed ? "bi bi-chevron-double-right" : "bi bi-chevron-double-left";
      }
    };
    syncCollapse(localStorage.getItem("swaffySidebarCollapsed") === "1");
    collapseBtn.addEventListener("click", () => {
      const next = !sidebar.classList.contains("collapsed");
      localStorage.setItem("swaffySidebarCollapsed", next ? "1" : "0");
      syncCollapse(next);
    });
  }

  if (sidebar && menuBtn) {
    menuBtn.addEventListener("click", () => {
      const willOpen = !sidebar.classList.contains("open");
      sidebar.classList.toggle("open", willOpen);
      if (backdrop) backdrop.classList.toggle("open", willOpen);
    });
    if (backdrop) {
      backdrop.addEventListener("click", () => {
        sidebar.classList.remove("open");
        backdrop.classList.remove("open");
      });
    }
  }

  document.querySelectorAll("[data-acc-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.getAttribute("data-acc-toggle");
      const panel = document.querySelector(`[data-acc-panel="${key}"]`);
      if (!panel) return;
      if (sidebar && sidebar.classList.contains("collapsed")) {
        sidebar.classList.remove("collapsed");
        localStorage.setItem("swaffySidebarCollapsed", "0");
        if (collapseIcon) collapseIcon.className = "bi bi-chevron-double-left";
      }
      const willOpen = !panel.classList.contains("is-open");
      // Collapse sibling panels so only 1 accordion stays open (clean, zero clutter)
      document.querySelectorAll("[data-acc-panel]").forEach((p) => p.classList.remove("is-open"));
      document.querySelectorAll("[data-acc-toggle]").forEach((b) => b.setAttribute("aria-expanded", "false"));
      if (willOpen) {
        panel.classList.add("is-open");
        btn.setAttribute("aria-expanded", "true");
      }
    });
  });

  // Global Ctrl+K Command Palette
  const searchModalEl = document.getElementById("globalSearchModal");
  const searchInput = document.getElementById("globalSearchInput");
  const searchOut = document.getElementById("globalSearchResults");
  const searchTrigger = document.getElementById("globalSearchTrigger");
  const navIndexEl = document.getElementById("swaffyNavIndex");

  if (searchModalEl && searchInput && searchOut && window.bootstrap) {
    const searchModal = new bootstrap.Modal(searchModalEl);
    let navItems = [];
    try {
      navItems = JSON.parse(navIndexEl ? navIndexEl.textContent : "[]");
    } catch { }

    let debounceTimer = null;
    const renderSearchResults = (query, liveRows) => {
      const q = (query || "").trim().toLowerCase();
      const matchedNav = navItems.filter((n) => !q || (n.title + " " + n.type).toLowerCase().includes(q)).slice(0, 8);
      const htmlParts = [];
      matchedNav.forEach((n) => {
        htmlParts.push(
          `<a href="${n.href}" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center py-2">` +
          `<span><i class="bi ${n.icon || 'bi-arrow-right'} me-2 text-primary"></i><strong>${n.title}</strong></span>` +
          `<span class="badge text-bg-light border">${n.type}</span></a>`
        );
      });
      (liveRows || []).forEach((r) => {
        htmlParts.push(
          `<a href="${r.href}" class="list-group-item list-group-item-action d-flex justify-content-between align-items-center py-2">` +
          `<div><strong>${r.title}</strong><div class="text-muted" style="font-size:0.75rem;">${r.subtitle || ""}</div></div>` +
          `<span class="badge text-bg-primary">${r.type}</span></a>`
        );
      });
      searchOut.innerHTML = htmlParts.join("") || '<div class="p-3 text-center text-muted">No matching pages or records.</div>';
    };

    const openSearch = () => {
      searchInput.value = "";
      renderSearchResults("", []);
      searchModal.show();
      setTimeout(() => searchInput.focus(), 120);
    };

    if (searchTrigger) searchTrigger.addEventListener("click", openSearch);
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openSearch();
      }
    });

    searchInput.addEventListener("input", () => {
      const q = searchInput.value.trim();
      renderSearchResults(q, []);
      clearTimeout(debounceTimer);
      if (q.length < 2) return;
      debounceTimer = setTimeout(async () => {
        try {
          const resp = await fetch("/api/search?q=" + encodeURIComponent(q), { headers: { Accept: "application/json" } });
          if (resp.ok) {
            const data = await resp.json();
            renderSearchResults(q, data.results || []);
          }
        } catch { }
      }, 180);
    });
  }
});

window.SwaffyUI = {
  getCsrfToken() {
    const m = document.cookie.match(/(?:^|;\s*)csrf_access_token=([^;]+)/);
    if (m) return decodeURIComponent(m[1]);
    const inp = document.querySelector('input[name="csrf_token"]');
    return inp ? inp.value : "";
  },
  formatInr(val) {
    const num = Number(val || 0);
    if (!Number.isFinite(num)) return "0.00";
    return new Intl.NumberFormat("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);
  },
};
