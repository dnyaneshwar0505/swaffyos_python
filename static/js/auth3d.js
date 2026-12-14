/* SwaffyOS 3D Glass Auth Micro-Interactions (Tilt, Glare, Clear Input, Caps Lock, Password Toggle) */
(() => {
  const prefersReduced =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // 1. Password Visibility Toggle
  document.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-toggle-password]");
    if (!btn) return;
    const input = document.getElementById(btn.getAttribute("data-toggle-password"));
    if (!input) return;
    const reveal = input.type === "password";
    input.type = reveal ? "text" : "password";
    const icon = btn.querySelector("i");
    if (icon) icon.className = reveal ? "bi bi-eye-slash" : "bi bi-eye";
    btn.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
  });

  // 2. Inline Clear Input Button
  document.addEventListener("click", (evt) => {
    const clr = evt.target.closest("[data-clear-input]");
    if (!clr) return;
    const target = document.getElementById(clr.getAttribute("data-clear-input"));
    if (!target) return;
    target.value = "";
    target.focus();
    clr.classList.add("d-none");
  });

  document.querySelectorAll("[data-clear-target]").forEach((inp) => {
    const clr = document.querySelector(`[data-clear-input="${inp.id}"]`);
    if (!clr) return;
    const sync = () => clr.classList.toggle("d-none", !inp.value);
    sync();
    inp.addEventListener("input", sync);
  });

  // 3. Live Caps Lock Warning Pill
  const pwInput = document.getElementById("loginPassword");
  const capsPill = document.getElementById("capsLockWarning");
  if (pwInput && capsPill) {
    const checkCaps = (e) => {
      if (typeof e.getModifierState === "function") {
        capsPill.classList.toggle("d-none", !e.getModifierState("CapsLock"));
      }
    };
    pwInput.addEventListener("keydown", checkCaps);
    pwInput.addEventListener("keyup", checkCaps);
    pwInput.addEventListener("blur", () => capsPill.classList.add("d-none"));
  }

  // 4. Login Submit Loading Spinner State
  const loginForm = document.getElementById("loginForm");
  const loginSubmitBtn = document.getElementById("loginSubmitBtn");
  if (loginForm && loginSubmitBtn) {
    loginForm.addEventListener("submit", () => {
      const spin = loginSubmitBtn.querySelector(".spinner-border");
      if (spin) spin.classList.remove("d-none");
      loginSubmitBtn.disabled = true;
    });
  }

  // 5. Smooth 3D Pointer Tilt & Specular Glare (login card only; keep orbital hub rock-solid for instant clicks)
  const stage = document.getElementById("swaffyAuthStage");
  const hasTiltCard = Boolean(document.querySelector(".login-glass-card"));
  if (stage && hasTiltCard && !prefersReduced) {
    let targetRx = 0;
    let targetRy = 0;
    let curRx = 0;
    let curRy = 0;
    let rafTilt = null;

    const tickTilt = () => {
      curRx += (targetRx - curRx) * 0.12;
      curRy += (targetRy - curRy) * 0.12;
      stage.style.setProperty("--rx", curRx.toFixed(4));
      stage.style.setProperty("--ry", curRy.toFixed(4));
      if (Math.abs(targetRx - curRx) > 0.002 || Math.abs(targetRy - curRy) > 0.002) {
        rafTilt = requestAnimationFrame(tickTilt);
      } else {
        rafTilt = null;
      }
    };

    stage.addEventListener("pointermove", (e) => {
      const rect = stage.getBoundingClientRect();
      const nx = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 2 - 1;
      const ny = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 2 - 1;
      targetRx = Math.max(-1, Math.min(1, nx));
      targetRy = Math.max(-1, Math.min(1, ny));
      stage.style.setProperty("--gx", (((nx + 1) * 0.5) * 100).toFixed(1));
      stage.style.setProperty("--gy", (((ny + 1) * 0.5) * 100).toFixed(1));
      if (!rafTilt) rafTilt = requestAnimationFrame(tickTilt);
    });

    stage.addEventListener("pointerleave", () => {
      targetRx = 0;
      targetRy = 0;
      if (!rafTilt) rafTilt = requestAnimationFrame(tickTilt);
    });
  }
})();
