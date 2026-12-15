/* SwaffyOS Solar Gyroscopic Constellation Hub (/select-portal) */
(() => {
  const hub = document.getElementById("orbitalHub");
  const svgEl = document.getElementById("orbitalSvg");
  const nodesLayer = document.getElementById("nodesLayer");
  const spokesLayer = document.getElementById("orbitalSpokes");
  const ringDots = document.getElementById("ringDots");
  const hubCenter = document.getElementById("hubCenter");
  const hubCenterLogo = document.getElementById("hubCenterLogo");
  const hubCenterGlyph = document.getElementById("hubCenterGlyph");
  const hubCenterTitle = document.getElementById("hubCenterTitle");
  const hubCenterSub = document.getElementById("hubCenterSub");

  const briefCard = document.getElementById("spBriefCard");
  const briefTitle = document.getElementById("spBriefTitle");
  const briefBadge = document.getElementById("spBriefBadge");
  const briefDesc = document.getElementById("spBriefDesc");
  const briefChips = document.getElementById("spBriefChips");
  const dataEl = document.getElementById("orbitalPortalsData");

  if (!hub || !nodesLayer || !dataEl) return;

  let portals = [];
  try {
    portals = JSON.parse(dataEl.textContent || "[]");
  } catch {
    portals = [];
  }

  let activeFilter = "all";

  const defaults = {
    title: hubCenterTitle ? hubCenterTitle.textContent : "",
    sub: hubCenterSub ? hubCenterSub.textContent : "CONSTELLATION HUB",
    accent: getComputedStyle(document.documentElement).getPropertyValue("--brand-accent").trim() || "#0085fe",
    briefTitle: briefTitle ? briefTitle.textContent : "",
    briefBadge: briefBadge ? briefBadge.textContent : "",
    briefDesc: briefDesc ? briefDesc.textContent : "",
    briefChips: briefChips ? briefChips.innerHTML : "",
  };

  function getAccessiblePages(p) {
    if (!p || !p.pages) return [];
    return Object.values(p.pages).filter((pg) => pg && pg.canRead && !pg.hidden);
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function previewPortal(p) {
    const accent = p.color || defaults.accent;
    const accPages = getAccessiblePages(p);

    if (hubCenter) {
      hubCenter.style.setProperty("--hub-accent", accent);
      if (hubCenterLogo) hubCenterLogo.classList.add("d-none");
      if (hubCenterGlyph) {
        hubCenterGlyph.className = `bi ${p.icon || "bi-grid-fill"}`;
        hubCenterGlyph.classList.remove("d-none");
      }
      if (hubCenterTitle) hubCenterTitle.textContent = p.label || "";
      if (hubCenterSub) hubCenterSub.textContent = p.accessible ? (p.subtitle || "AUTHORIZED") : "RESTRICTED";
    }

    if (briefCard) {
      briefCard.style.setProperty("--hub-accent", accent);
      if (briefTitle) briefTitle.textContent = p.label || "";
      if (briefBadge) briefBadge.textContent = p.accessible ? `${accPages.length || 1} Workspaces` : "Restricted";
      if (briefDesc) {
        briefDesc.textContent = p.accessible
          ? (p.description || "Open portal workspace.")
          : "Access restricted by Tenant RBAC policy.";
      }
      if (briefChips) {
        if (p.accessible && accPages.length) {
          const items = accPages.slice(0, 6).map((pg) => `<span class="sp-chip">${escapeHtml(pg.label)}</span>`).join("");
          const extra = accPages.length > 6 ? `<span class="sp-chip">+${accPages.length - 6} more</span>` : "";
          briefChips.innerHTML = items + extra;
        } else {
          briefChips.innerHTML = '<span class="sp-chip text-danger"><i class="bi bi-lock-fill"></i>No read access</span>';
        }
      }
    }

    if (spokesLayer) {
      spokesLayer.querySelectorAll(".sp-spoke-line").forEach((ln) => {
        ln.classList.toggle("is-active", ln.getAttribute("data-portal-key") === p.key);
      });
    }
  }

  function resetPreview() {
    if (hubCenter) {
      hubCenter.style.setProperty("--hub-accent", defaults.accent);
      if (hubCenterLogo) hubCenterLogo.classList.remove("d-none");
      if (hubCenterGlyph) hubCenterGlyph.classList.add("d-none");
      if (hubCenterTitle) hubCenterTitle.textContent = defaults.title;
      if (hubCenterSub) hubCenterSub.textContent = defaults.sub;
    }
    if (briefCard) {
      briefCard.style.setProperty("--hub-accent", defaults.accent);
      if (briefTitle) briefTitle.textContent = defaults.briefTitle;
      if (briefBadge) briefBadge.textContent = defaults.briefBadge;
      if (briefDesc) briefDesc.textContent = defaults.briefDesc;
      if (briefChips) briefChips.innerHTML = defaults.briefChips;
    }
    if (spokesLayer) {
      spokesLayer.querySelectorAll(".sp-spoke-line").forEach((ln) => ln.classList.remove("is-active"));
    }
  }

  function layoutConstellation() {
    if (!portals.length) return;
    const style = getComputedStyle(hub);
    const hubW = parseFloat(style.getPropertyValue("--hub-w")) || hub.clientWidth || 720;
    const hubH = parseFloat(style.getPropertyValue("--hub-h")) || hub.clientHeight || 540;
    const rx = parseFloat(style.getPropertyValue("--rx")) || 266;
    const ry = parseFloat(style.getPropertyValue("--ry")) || 204;
    const cx = hubW / 2;
    const cy = hubH / 2;

    if (svgEl) svgEl.setAttribute("viewBox", `0 0 ${hubW} ${hubH}`);

    const outerRing = document.getElementById("orbitalOuterRing");
    if (outerRing) {
      outerRing.setAttribute("cx", String(cx));
      outerRing.setAttribute("cy", String(cy));
      outerRing.setAttribute("rx", String(rx + 18));
      outerRing.setAttribute("ry", String(ry + 18));
    }
    const ringCircle = document.getElementById("orbitalDashedCircle");
    if (ringCircle) {
      ringCircle.setAttribute("cx", String(cx));
      ringCircle.setAttribute("cy", String(cy));
      ringCircle.setAttribute("rx", String(rx));
      ringCircle.setAttribute("ry", String(ry));
    }
    if (svgEl) {
      svgEl.querySelectorAll(".sp-arc-spin circle, .sp-arc-spin-rev circle").forEach((c) => {
        c.setAttribute("cx", String(cx));
        c.setAttribute("cy", String(cy));
      });
    }

    nodesLayer.innerHTML = "";
    if (spokesLayer) spokesLayer.innerHTML = "";
    if (ringDots) ringDots.innerHTML = "";

    const total = portals.length;
    portals.forEach((p, idx) => {
      const angleDeg = (360 / total) * idx;
      const rad = (angleDeg * Math.PI) / 180;
      const x = rx * Math.sin(rad);
      const y = -ry * Math.cos(rad);
      const pColor = p.color || "#0085fe";
      const accPages = getAccessiblePages(p);

      // Spoke laser conduit connecting core to node
      if (spokesLayer) {
        const spoke = document.createElementNS("http://www.w3.org/2000/svg", "line");
        spoke.setAttribute("x1", cx.toFixed(1));
        spoke.setAttribute("y1", cy.toFixed(1));
        spoke.setAttribute("x2", (cx + x).toFixed(1));
        spoke.setAttribute("y2", (cy + y).toFixed(1));
        spoke.setAttribute("stroke", pColor);
        spoke.setAttribute("stroke-opacity", p.accessible ? "0.24" : "0.08");
        spoke.setAttribute("stroke-width", "1.3");
        spoke.setAttribute("stroke-dasharray", p.accessible ? "none" : "4 4");
        spoke.setAttribute("class", "sp-spoke-line");
        spoke.setAttribute("data-portal-key", p.key);
        spokesLayer.appendChild(spoke);
      }

      // Beacon dot along elliptical track midway between nodes
      if (ringDots && total > 1) {
        const midRad = (((360 / total) * (idx + 0.5)) * Math.PI) / 180;
        const bx = cx + rx * Math.sin(midRad);
        const by = cy - ry * Math.cos(midRad);
        const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
        dot.setAttribute("cx", bx.toFixed(1));
        dot.setAttribute("cy", by.toFixed(1));
        dot.setAttribute("r", "3.5");
        dot.setAttribute("fill", pColor);
        dot.setAttribute("opacity", "0.75");
        ringDots.appendChild(dot);
      }

      const el = document.createElement(p.accessible ? "a" : "button");
      if (p.accessible) {
        el.href = p.defaultHref || "/";
      } else {
        el.type = "button";
      }
      const dimmed = activeFilter === "accessible" && !p.accessible;
      el.className = "orbital-node" + (p.accessible ? "" : " locked") + (dimmed ? " dimmed" : "");
      el.style.setProperty("--node-color", pColor);
      el.style.setProperty("--nx", `${x.toFixed(1)}px`);
      el.style.setProperty("--ny", `${y.toFixed(1)}px`);
      el.setAttribute("data-portal-key", p.key);
      el.setAttribute("data-shortcut-index", String(idx + 1));

      const subText = p.accessible ? `${accPages.length || 1} views` : "Restricted";
      const lockBadge = p.accessible ? "" : '<i class="bi bi-lock-fill ms-auto text-muted" style="font-size:0.72rem;"></i>';

      el.innerHTML =
        `<span class="sp-node-badge"><i class="bi ${p.icon || "bi-grid"}"></i></span>` +
        `<span class="sp-node-meta">` +
        `  <span class="node-label">${escapeHtml(p.label)}</span>` +
        `  <span class="sp-node-count">${subText}</span>` +
        `</span>` +
        lockBadge;

      el.addEventListener("mouseenter", () => previewPortal(p));
      el.addEventListener("focus", () => previewPortal(p));
      el.addEventListener("mouseleave", resetPreview);

      if (!p.accessible) {
        el.addEventListener("click", (evt) => {
          evt.preventDefault();
          el.classList.remove("shake-node");
          void el.offsetWidth;
          el.classList.add("shake-node");
          previewPortal(p);
        });
      }

      nodesLayer.appendChild(el);
    });
  }

  document.querySelectorAll("[data-sp-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-sp-filter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeFilter = btn.getAttribute("data-sp-filter") || "all";
      layoutConstellation();
    });
  });

  document.addEventListener("keydown", (evt) => {
    const num = Number(evt.key);
    if (num >= 1 && num <= 9) {
      const target = nodesLayer.querySelector(`[data-shortcut-index="${num}"]`);
      if (target && target.tagName === "A") {
        window.location.href = target.href;
      } else if (target) {
        target.click();
      }
    }
  });

  layoutConstellation();
  window.addEventListener("resize", layoutConstellation);
})();
