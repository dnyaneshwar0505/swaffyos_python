/**
 * Multi-step SaaS Initial Company Setup Wizard (/onboarding)
 * Enforces mandatory company identity fields in Step 1, allows skipping Step 2 (Logo) & Step 3 (Tax/Bank),
 * and previews uploaded brand logos live just like Instagram profile onboarding.
 */
document.addEventListener("DOMContentLoaded", () => {
  "use strict";

  const form = document.getElementById("onboardingWizardForm");
  if (!form) return;

  const $ = (id) => document.getElementById(id);
  const steps = [$("obStep1"), $("obStep2"), $("obStep3")];
  const labels = [$("obLbl1"), $("obLbl2"), $("obLbl3")];
  let currentStep = 0;

  function goToStep(idx) {
    currentStep = idx;
    steps.forEach((s, i) => {
      if (s) s.classList.toggle("d-none", i !== idx);
    });
    labels.forEach((lbl, i) => {
      if (!lbl) return;
      lbl.classList.toggle("text-primary", i === idx);
      lbl.classList.toggle("text-success", i < idx);
      lbl.classList.toggle("text-muted", i > idx);
    });
    const pct = idx === 0 ? "33%" : idx === 1 ? "66%" : "100%";
    if ($("obProgressBar")) $("obProgressBar").style.width = pct;
    if ($("obStepCounter")) $("obStepCounter").textContent = `Step ${idx + 1} of 3`;

    // Sync initials & defaults into Steps 2/3
    const cname = ($("obCompanyName")?.value || "SC").trim();
    const parts = cname.split(/\s+/).filter(Boolean);
    const initials = parts.length >= 2 ? (parts[0][0] + parts[1][0]).toUpperCase() : cname.slice(0, 2).toUpperCase();
    if ($("obAvatarInitials") && initials) $("obAvatarInitials").textContent = initials;
    if ($("obLegalName") && !$("obLegalName").value.trim() && cname) {
      $("obLegalName").placeholder = cname;
    }
  }

  function validateStep1() {
    const requiredIds = ["obCompanyName", "obContactEmail", "obContactPhone", "obFullName"];
    for (const id of requiredIds) {
      const el = $(id);
      if (el && !el.reportValidity()) return false;
    }
    return true;
  }

  $("btnObStep1Next")?.addEventListener("click", () => {
    if (validateStep1()) goToStep(1);
  });

  $("btnObStep2Back")?.addEventListener("click", () => goToStep(0));
  $("btnObStep2Next")?.addEventListener("click", () => goToStep(2));
  $("btnObStep2Skip")?.addEventListener("click", () => {
    if ($("obLogoFile")) $("obLogoFile").value = "";
    if ($("obLogoPreviewImg")) $("obLogoPreviewImg").classList.add("d-none");
    if ($("obAvatarInitials")) $("obAvatarInitials").classList.remove("d-none");
    if ($("btnObClearLogo")) $("btnObClearLogo").classList.add("d-none");
    if ($("obLogoFileName")) $("obLogoFileName").textContent = "Skipped (upload later in settings)";
    goToStep(2);
  });

  $("btnObStep3Back")?.addEventListener("click", () => goToStep(1));
  $("btnObStep3Skip")?.addEventListener("click", () => {
    // Clear optional Step 3 text inputs so skipped invalid partial values cannot block launch
    ["gstin", "pan", "registered_address", "pin_code", "bank_name", "account_number", "ifsc", "upi_vpa", "signatory_name"].forEach((nm) => {
      const el = form.querySelector(`[name="${nm}"]`);
      if (el) el.value = "";
    });
    if (validateStep1()) {
      form.requestSubmit ? form.requestSubmit() : form.submit();
    } else {
      goToStep(0);
    }
  });

  // Instagram-style live circular logo preview
  const logoInp = $("obLogoFile");
  const logoImg = $("obLogoPreviewImg");
  const initialsEl = $("obAvatarInitials");
  const clearBtn = $("btnObClearLogo");
  const fileNameEl = $("obLogoFileName");

  logoInp?.addEventListener("change", () => {
    const f = logoInp.files && logoInp.files[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      if (logoImg) {
        logoImg.src = ev.target.result;
        logoImg.classList.remove("d-none");
      }
      if (initialsEl) initialsEl.classList.add("d-none");
      if (clearBtn) clearBtn.classList.remove("d-none");
      if (fileNameEl) fileNameEl.textContent = f.name;
    };
    reader.readAsDataURL(f);
  });

  clearBtn?.addEventListener("click", () => {
    if (logoInp) logoInp.value = "";
    if (logoImg) logoImg.classList.add("d-none");
    if (initialsEl) initialsEl.classList.remove("d-none");
    clearBtn.classList.add("d-none");
    if (fileNameEl) fileNameEl.textContent = "No file selected";
  });

  // Accent swatches live ring sync
  const accentInp = $("obAccentColor");
  const syncRing = (hex) => {
    if ($("obAvatarCircle")) $("obAvatarCircle").style.setProperty("border-color", hex, "important");
  };
  accentInp?.addEventListener("input", () => syncRing(accentInp.value));
  document.querySelectorAll(".ob-swatch").forEach((b) => {
    b.addEventListener("click", () => {
      if (accentInp) accentInp.value = b.dataset.color;
      syncRing(b.dataset.color);
    });
  });

  goToStep(0);
});
