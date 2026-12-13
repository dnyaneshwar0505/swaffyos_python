/* Swaffy Solar OS — Offline 3D Heliosphere Particle Canvas & Pointer Tilt */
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
    if (icon) {
      icon.className = reveal ? "bi bi-eye-slash" : "bi bi-eye";
    }
    btn.setAttribute("aria-label", reveal ? "Hide password" : "Show password");
  });

  // 2. Smooth 3D Pointer Tilt for Stage & Glass Auth Card
  const stage = document.getElementById("swaffyAuthStage");
  if (stage && !prefersReduced) {
    let targetRx = 0;
    let targetRy = 0;
    let curRx = 0;
    let curRy = 0;
    let rafTilt = null;

    const tickTilt = () => {
      curRx += (targetRx - curRx) * 0.1;
      curRy += (targetRy - curRy) * 0.1;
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

  // 3. Pure 3D Projected Solar Flux Orbit Canvas
  const canvas = document.getElementById("swaffy3dCanvas");
  if (!canvas || !canvas.getContext) return;
  const ctx = canvas.getContext("2d");
  let w = 0;
  let h = 0;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  const resize = () => {
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  resize();
  window.addEventListener("resize", resize);

  const pts = [];
  const count = 64;
  for (let i = 0; i < count; i++) {
    const phi = Math.acos(1 - (2 * (i + 0.5)) / count);
    const theta = Math.PI * (1 + Math.sqrt(5)) * i;
    const radius = 210 + (i % 5) * 34;
    pts.push({
      x: radius * Math.sin(phi) * Math.cos(theta),
      y: radius * Math.sin(phi) * Math.sin(theta),
      z: radius * Math.cos(phi),
      size: 1.4 + (i % 3) * 0.75,
      cyan: i % 3 !== 0,
    });
  }

  let angleY = 0;
  let angleX = 0.28;
  let mouseShiftX = 0;
  let mouseShiftY = 0;

  window.addEventListener("pointermove", (e) => {
    mouseShiftX = ((e.clientX / Math.max(1, w)) - 0.5) * 0.45;
    mouseShiftY = ((e.clientY / Math.max(1, h)) - 0.5) * 0.35;
  });

  const drawFrame = () => {
    ctx.clearRect(0, 0, w, h);
    if (!prefersReduced) {
      angleY += 0.0028;
    }
    const ay = angleY + mouseShiftX;
    const ax = angleX + mouseShiftY;
    const cosY = Math.cos(ay);
    const sinY = Math.sin(ay);
    const cosX = Math.cos(ax);
    const sinX = Math.sin(ax);
    const cx = w * (w >= 992 ? 0.31 : 0.5);
    const cy = h * 0.48;
    const focal = 620;

    const projected = [];
    for (const p of pts) {
      const x1 = p.x * cosY - p.z * sinY;
      const z1 = p.z * cosY + p.x * sinY;
      const y2 = p.y * cosX - z1 * sinX;
      const z2 = z1 * cosX + p.y * sinX;
      const scale = focal / (focal + z2 + 320);
      projected.push({
        sx: cx + x1 * scale,
        sy: cy + y2 * scale,
        scale,
        z: z2,
        size: p.size,
        cyan: p.cyan,
      });
    }

    for (let i = 0; i < projected.length; i++) {
      const a = projected[i];
      for (let j = i + 1; j < projected.length; j++) {
        const b = projected[j];
        const dx = a.sx - b.sx;
        const dy = a.sy - b.sy;
        const d2 = dx * dx + dy * dy;
        if (d2 < 10500) {
          const alpha = (1 - d2 / 10500) * 0.22 * Math.min(a.scale, b.scale);
          ctx.strokeStyle = `rgba(56, 189, 248, ${alpha.toFixed(3)})`;
          ctx.lineWidth = 0.85;
          ctx.beginPath();
          ctx.moveTo(a.sx, a.sy);
          ctx.lineTo(b.sx, b.sy);
          ctx.stroke();
        }
      }
    }

    for (const p of projected) {
      const alpha = Math.max(0.18, Math.min(0.92, p.scale * 0.85));
      ctx.fillStyle = p.cyan
        ? `rgba(56, 189, 248, ${alpha.toFixed(3)})`
        : `rgba(147, 197, 253, ${alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.sx, p.sy, Math.max(1, p.size * p.scale * 1.25), 0, Math.PI * 2);
      ctx.fill();
    }

    if (!prefersReduced) {
      requestAnimationFrame(drawFrame);
    }
  };

  drawFrame();
})();
