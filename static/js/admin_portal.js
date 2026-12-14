/* SwaffyOS Admin Portal Interactions: Slide-Over Drawers & Minimal Rail */
(() => {
  const backdrop = document.getElementById("admDrawerBackdrop");

  const closeAllDrawers = () => {
    document.querySelectorAll(".adm-drawer.open").forEach((d) => d.classList.remove("open"));
    if (backdrop) backdrop.classList.remove("open");
  };

  const openDrawer = (id) => {
    closeAllDrawers();
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.add("open");
    if (backdrop) backdrop.classList.add("open");
  };

  const closeDrawer = (id) => {
    const el = document.getElementById(id);
    if (el) el.classList.remove("open");
    if (!document.querySelector(".adm-drawer.open") && backdrop) {
      backdrop.classList.remove("open");
    }
  };

  window.AdminDrawer = {
    open: openDrawer,
    close: closeDrawer,
    closeAll: closeAllDrawers,
  };

  document.addEventListener("click", (evt) => {
    const openBtn = evt.target.closest("[data-adm-drawer-open]");
    if (openBtn) {
      openDrawer(openBtn.getAttribute("data-adm-drawer-open"));
      return;
    }
    const closeBtn = evt.target.closest("[data-adm-drawer-close]");
    if (closeBtn) {
      const id = closeBtn.getAttribute("data-adm-drawer-close");
      if (id) closeDrawer(id);
      else closeAllDrawers();
    }
  });

  if (backdrop) {
    backdrop.addEventListener("click", closeAllDrawers);
  }

  document.addEventListener("keydown", (evt) => {
    if (evt.key === "Escape") closeAllDrawers();
  });
})();
