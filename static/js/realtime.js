function getCookie(name) {
  const match = document.cookie.match(new RegExp("(^| )" + name + "=([^;]+)"));
  return match ? decodeURIComponent(match[2]) : "";
}

document.addEventListener("DOMContentLoaded", () => {
  // Connect Socket.IO client for real-time workspace updates when inside workspace
  if (typeof io !== "undefined" && document.getElementById("workspace-sidebar")) {
    const badge = document.getElementById("ws-live-badge");
    const toastContainer = document.getElementById("ws-toast-container");
    const socket = io({ withCredentials: true });

    socket.on("connect", () => {
      if (badge) {
        badge.className = "badge text-bg-success";
        badge.innerHTML = '<i class="bi bi-broadcast me-1"></i>Live';
      }
    });

    socket.on("disconnect", () => {
      if (badge) {
        badge.className = "badge text-bg-secondary";
        badge.textContent = "Offline";
      }
    });

    socket.on("workspace_event", (evt) => {
      if (!toastContainer || typeof bootstrap === "undefined") return;
      const el = document.createElement("div");
      el.className = "toast align-items-center text-bg-dark border-0";
      el.setAttribute("role", "alert");

      const row = document.createElement("div");
      row.className = "d-flex";
      const body = document.createElement("div");
      body.className = "toast-body";
      const strong = document.createElement("strong");
      strong.textContent = evt.title || "Update";
      body.appendChild(strong);
      if (evt.detail) {
        const sub = document.createElement("div");
        sub.className = "small text-light opacity-75";
        sub.textContent = evt.detail;
        body.appendChild(sub);
      }
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "btn-close btn-close-white me-2 m-auto";
      closeBtn.setAttribute("data-bs-dismiss", "toast");
      row.appendChild(body);
      row.appendChild(closeBtn);
      el.appendChild(row);
      toastContainer.appendChild(el);
      const toast = new bootstrap.Toast(el, { delay: 4500 });
      toast.show();
      el.addEventListener("hidden.bs.toast", () => el.remove());
    });
  }
});
