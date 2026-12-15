/**
 * Universal Letterhead Settings Studio Controller
 */
document.addEventListener("DOMContentLoaded", () => {
  "use strict";

  const bootEl = document.getElementById("letterheadStudioBootstrap");
  if (!bootEl) return;
  const BOOT = JSON.parse(bootEl.textContent || "{}");

  const simPaper = document.getElementById("simA4Paper");
  const formPane = document.getElementById("lhSettingsFormPane");

  let simState = {
    docType: "invoice",
    zoom: 0.75,
    orientation: "portrait",
    preprinted: false,
  };

  function csrfHeaders() {
    return {
      "Content-Type": "application/json",
      "X-CSRF-TOKEN": window.SwaffyUI.getCsrfToken(),
    };
  }

  function toast(msg, kind) {
    const container = document.getElementById("ws-toast-container");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast align-items-center text-bg-${kind || "dark"} border-0 show`;
    const wrap = document.createElement("div");
    wrap.className = "d-flex";
    const body = document.createElement("div");
    body.className = "toast-body small";
    body.textContent = msg;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-close btn-close-white me-2 m-auto";
    btn.addEventListener("click", () => el.remove());
    wrap.append(body, btn);
    el.appendChild(wrap);
    container.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function populateForm(cfg) {
    document.getElementById("lhLegalName").value = cfg.legal_name || "";
    document.getElementById("lhBrandName").value = cfg.brand_name || "";
    document.getElementById("lhStateCode").value = cfg.state_code || "27-MH";
    document.getElementById("lhTagline").value = cfg.tagline || "";
    document.getElementById("lhCin").value = cfg.cin || "";
    document.getElementById("lhGstin").value = cfg.gstin || "";
    document.getElementById("lhPan").value = cfg.pan || "";
    document.getElementById("lhAccentColor").value = cfg.accent_color || "#0085fe";
    document.getElementById("lhSecondaryColor").value = cfg.secondary_color || "#1b2432";

    document.getElementById("lhAddress").value = cfg.address || "";
    document.getElementById("lhPhone").value = cfg.phone || "";
    document.getElementById("lhSupportPhone").value = cfg.support_phone || "";
    document.getElementById("lhWebsite").value = cfg.website || "";
    document.getElementById("lhEmail").value = cfg.email || "";
    document.getElementById("lhFooterTagline").value = cfg.footer_tagline || "";

    document.getElementById("lhLogoUrl").value = cfg.logo_url || "";
    document.getElementById("lhWatermarkUrl").value = cfg.watermark_url || "";
    document.getElementById("lhWmEnabled").checked = cfg.watermark_enabled !== false;
    document.getElementById("lhWmOpacity").value = String(cfg.watermark_opacity || 0.08);
    document.getElementById("lhWmOpacityVal").textContent = String(cfg.watermark_opacity || 0.08);
    document.getElementById("lhWmDiam").value = String(cfg.watermark_diameter || 320);
    document.getElementById("lhWmDiamVal").textContent = `${cfg.watermark_diameter || 320}px`;

    document.getElementById("lhBankName").value = cfg.bank_name || "";
    document.getElementById("lhBankBranch").value = cfg.bank_branch || "";
    document.getElementById("lhBeneficiaryName").value = cfg.beneficiary_name || "";
    document.getElementById("lhAccountNumber").value = cfg.account_number || "";
    document.getElementById("lhIfsc").value = cfg.ifsc || "";
    document.getElementById("lhAccountType").value = cfg.account_type || "Current";
    document.getElementById("lhUpiVpa").value = cfg.upi_vpa || "";
    document.getElementById("lhSigName").value = cfg.signatory_name || "";
    document.getElementById("lhSigDesig").value = cfg.signatory_designation || "";
  }

  function collectFormConfig() {
    return {
      legal_name: document.getElementById("lhLegalName").value.trim(),
      brand_name: document.getElementById("lhBrandName").value.trim(),
      state_code: document.getElementById("lhStateCode").value,
      tagline: document.getElementById("lhTagline").value.trim(),
      cin: document.getElementById("lhCin").value.trim().toUpperCase(),
      gstin: document.getElementById("lhGstin").value.trim().toUpperCase(),
      pan: document.getElementById("lhPan").value.trim().toUpperCase(),
      accent_color: document.getElementById("lhAccentColor").value,
      secondary_color: document.getElementById("lhSecondaryColor").value,
      address: document.getElementById("lhAddress").value.trim(),
      phone: document.getElementById("lhPhone").value.trim(),
      support_phone: document.getElementById("lhSupportPhone").value.trim(),
      website: document.getElementById("lhWebsite").value.trim(),
      email: document.getElementById("lhEmail").value.trim(),
      footer_tagline: document.getElementById("lhFooterTagline").value.trim(),
      logo_url: document.getElementById("lhLogoUrl").value.trim(),
      watermark_url: document.getElementById("lhWatermarkUrl").value.trim(),
      watermark_enabled: document.getElementById("lhWmEnabled").checked,
      watermark_opacity: Number(document.getElementById("lhWmOpacity").value || 0.08),
      watermark_diameter: Number(document.getElementById("lhWmDiam").value || 320),
      bank_name: document.getElementById("lhBankName").value.trim(),
      bank_branch: document.getElementById("lhBankBranch").value.trim(),
      beneficiary_name: document.getElementById("lhBeneficiaryName").value.trim(),
      account_number: document.getElementById("lhAccountNumber").value.trim(),
      ifsc: document.getElementById("lhIfsc").value.trim().toUpperCase(),
      account_type: document.getElementById("lhAccountType").value,
      upi_vpa: document.getElementById("lhUpiVpa").value.trim(),
      signatory_name: document.getElementById("lhSigName").value.trim(),
      signatory_designation: document.getElementById("lhSigDesig").value.trim(),
    };
  }

  function renderSimulator() {
    const cfg = collectFormConfig();
    document.getElementById("lhWmOpacityVal").textContent = String(cfg.watermark_opacity);
    document.getElementById("lhWmDiamVal").textContent = `${cfg.watermark_diameter}px`;

    const sampleDoc = {
      invoice_number: simState.docType === "proforma" ? "PF-2026-0001" : simState.docType === "receipt" ? "RCPT-2026-0001" : "INV-2026-0001",
      doc_type: simState.docType,
      status: simState.docType === "receipt" ? "paid" : "issued",
      issue_date: new Date().toISOString().slice(0, 10),
      due_date: new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10),
      payment_terms: "Net 15",
      place_of_supply: cfg.state_code || "27-MH",
      client_name: "Meridian Infra Developers Pvt. Ltd.",
      client_snapshot: {
        name: "Meridian Infra Developers Pvt. Ltd.",
        gstin: "27AABCM9876K1Z8",
        address: "Level 7, Solaris Tower, BKC, Mumbai - 400051",
        phone: "+91 98200 11223",
        email: "accounts@meridianinfra.in",
      },
      line_items: [
        { description: "10 kWp On-Grid Solar PV Plant Turnkey Supply", qty: 1, rate: 420000, amount: 420000 },
        { description: "Elevated GI Structure, ACDB/DCDB & Net Metering I&C", qty: 1, rate: 65000, amount: 65000 },
      ],
      subtotal_inr: 485000,
      discount_pct: 0,
      discount_amount_inr: 0,
      gst_rate_pct: 12,
      tax_mode: "intra_state_cgst_sgst",
      cgst_inr: 29100,
      sgst_inr: 29100,
      igst_inr: 0,
      tds_section: "none",
      tds_amount_inr: 0,
      lut_export: false,
      total_amount_inr: 543200,
      paid_amount_inr: simState.docType === "receipt" ? 543200 : 0,
      balance_due_inr: simState.docType === "receipt" ? 0 : 543200,
      notes: "Sample document rendered with active Universal Letterhead settings.",
    };

    simPaper.style.transform = `scale(${simState.zoom})`;
    window.SwaffyLetterhead.render(simPaper, sampleDoc, cfg, {
      preprinted: simState.preprinted,
      landscape: simState.orientation === "landscape",
    });
  }

  // Bind live settings inputs
  formPane?.addEventListener("input", renderSimulator);
  formPane?.addEventListener("change", renderSimulator);

  // Quick accent swatches
  document.querySelectorAll(".lh-swatch").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.getElementById("lhAccentColor").value = btn.dataset.accent;
      document.getElementById("lhSecondaryColor").value = btn.dataset.secondary;
      renderSimulator();
    });
  });

  // Upload logo & watermark
  async function uploadAsset(fileInput, kind, targetId) {
    if (!fileInput.files || !fileInput.files[0]) return;
    const fd = new FormData();
    fd.append("kind", kind);
    fd.append("file", fileInput.files[0]);
    const res = await fetch("/api/finance/branding-presets/upload", {
      method: "POST",
      headers: { "X-CSRF-TOKEN": window.SwaffyUI.getCsrfToken() },
      body: fd,
    });
    const json = await res.json();
    if (!res.ok) {
      toast(json.error || "Upload failed.", "danger");
      return;
    }
    document.getElementById(targetId).value = json.url;
    renderSimulator();
    toast("Stationery image uploaded.", "success");
  }

  document.getElementById("lhLogoFile")?.addEventListener("change", (e) => uploadAsset(e.target, "logo", "lhLogoUrl"));
  document.getElementById("lhWatermarkFile")?.addEventListener("change", (e) => uploadAsset(e.target, "watermark", "lhWatermarkUrl"));
  document.getElementById("btnClearLogo")?.addEventListener("click", () => {
    document.getElementById("lhLogoUrl").value = "";
    renderSimulator();
  });

  // Save & Propagate
  document.getElementById("btnSavePropagateLetterhead")?.addEventListener("click", async () => {
    const payload = collectFormConfig();
    const res = await fetch("/api/system/letterhead-config", {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await res.json();
    if (!res.ok) {
      toast(json.error || "Failed to save letterhead.", "danger");
      return;
    }
    populateForm(json.config);
    renderSimulator();
    toast("Letterhead saved and propagated across workspace.", "success");
  });

  // Reset Defaults
  document.getElementById("btnResetLetterheadDefaults")?.addEventListener("click", async () => {
    const res = await fetch("/api/system/letterhead-config/reset", {
      method: "POST",
      headers: csrfHeaders(),
      body: "{}",
    });
    if (!res.ok) {
      toast("Reset failed.", "danger");
      return;
    }
    const json = await res.json();
    populateForm(json.config);
    renderSimulator();
    toast("Letterhead reset to workspace defaults.", "info");
  });

  // Simulator controls
  function bindPillGroup(groupId, onSelect) {
    document.getElementById(groupId)?.addEventListener("click", (evt) => {
      const btn = evt.target.closest("button");
      if (!btn) return;
      document.querySelectorAll(`#${groupId} button`).forEach((b) => {
        b.classList.remove("active", "btn-dark");
        b.classList.add("btn-light");
      });
      btn.classList.add("active", "btn-dark");
      btn.classList.remove("btn-light");
      onSelect(btn);
      renderSimulator();
    });
  }

  bindPillGroup("simDocTypePills", (b) => { simState.docType = b.dataset.simType || "invoice"; });
  bindPillGroup("simZoomPills", (b) => { simState.zoom = Number(b.dataset.zoom || 0.75); });
  bindPillGroup("simOrientPills", (b) => { simState.orientation = b.dataset.orient || "portrait"; });

  document.getElementById("simPreprintedToggle")?.addEventListener("change", (evt) => {
    simState.preprinted = evt.target.checked;
    renderSimulator();
  });

  // Download Vector PDF via backend (with html2pdf fallback)
  document.getElementById("btnSimDownloadPdf")?.addEventListener("click", async () => {
    try {
      const res = await fetch("/api/system/letterhead-config/preview-pdf", {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({
          config: collectFormConfig(),
          doc_type: simState.docType,
          preprinted: simState.preprinted,
          orientation: simState.orientation,
        }),
      });
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `letterhead_${simState.docType}_preview.pdf`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        return;
      }
    } catch {}
    if (window.html2pdf) {
      window.html2pdf().from(simPaper).set({ filename: `letterhead_${simState.docType}.pdf` }).save();
    } else {
      window.print();
    }
  });

  populateForm(BOOT.config || {});
  renderSimulator();
});

