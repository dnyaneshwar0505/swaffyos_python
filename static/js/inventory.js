document.addEventListener("DOMContentLoaded", () => {
  const opSelect = document.getElementById("inv-action-select");
  const whSelect = document.getElementById("inv-warehouse-select");
  const prodSelect = document.getElementById("inv-product-select");
  const serialSelect = document.getElementById("inv-serial-ids");
  const toWhWrap = document.getElementById("inv-to-wh-wrap");
  const supplierWrap = document.getElementById("inv-supplier-wrap");
  const projectWrap = document.getElementById("inv-project-wrap");
  const recoveryWrap = document.getElementById("inv-recovery-wrap");
  const serialTextWrap = document.getElementById("inv-serial-text-wrap");
  const serialPickWrap = document.getElementById("inv-serial-pick-wrap");
  const openingBadge = document.getElementById("inv-opening-eligibility");
  const submitBtn = document.getElementById("inv-submit-btn");

  if (!whSelect || !prodSelect) return;

  async function refreshSerialOptions() {
    const action = opSelect ? opSelect.value : "direct_transfer";
    const isInbound = action === "opening_stock" || action === "adjust_in" || action === "grn_receipt";
    const isDamagedPick =
      action === "recover_damaged" ||
      action === "write_off" ||
      action === "request_recovery" ||
      action === "supplier_return_damaged";
    const isIssuedPick = action === "project_return_good" || action === "project_return_damaged";
    const needsPick =
      action === "adjust_out" ||
      action === "direct_transfer" ||
      action === "mark_damaged" ||
      action === "project_issue" ||
      action === "supplier_return" ||
      isDamagedPick ||
      isIssuedPick;

    if (toWhWrap) toWhWrap.style.display = action === "direct_transfer" ? "block" : "none";
    if (supplierWrap) {
      supplierWrap.style.display =
        action === "grn_receipt" || action === "supplier_return" || action === "supplier_return_damaged"
          ? "block"
          : "none";
    }
    if (projectWrap) {
      projectWrap.style.display =
        action === "project_issue" || action === "project_return_good" || action === "project_return_damaged"
          ? "block"
          : "none";
    }
    if (recoveryWrap) {
      recoveryWrap.style.display = action === "request_recovery" ? "block" : "none";
    }
    if (serialTextWrap) serialTextWrap.style.display = isInbound ? "block" : "none";
    if (serialPickWrap) serialPickWrap.style.display = needsPick ? "block" : "none";

    const whId = whSelect.value;
    const prodId = prodSelect.value;

    if (openingBadge && submitBtn) {
      if (action === "opening_stock" && whId && prodId) {
        try {
          const er = await fetch(
            `/api/inventory/opening-stock-eligibility?warehouseId=${encodeURIComponent(whId)}&productId=${encodeURIComponent(prodId)}`
          );
          if (er.ok) {
            const ed = await er.json();
            openingBadge.style.display = "block";
            if (ed.eligible) {
              openingBadge.className = "small text-success mb-2";
              openingBadge.textContent = "Opening stock eligible (no prior movements).";
              submitBtn.disabled = false;
            } else {
              openingBadge.className = "small text-danger mb-2";
              openingBadge.textContent = "Opening stock blocked: movements already exist for this SKU & warehouse.";
              submitBtn.disabled = true;
            }
          }
        } catch {}
      } else {
        openingBadge.style.display = "none";
        submitBtn.disabled = false;
      }
    }

    if (!needsPick || !serialSelect || !whId || !prodId) return;

    let endpoint = `/api/inventory/available-serials?warehouseId=${encodeURIComponent(whId)}&productId=${encodeURIComponent(prodId)}`;
    if (isDamagedPick) {
      endpoint = `/api/inventory/damage/damaged-serials?warehouseId=${encodeURIComponent(whId)}&productId=${encodeURIComponent(prodId)}`;
    } else if (isIssuedPick) {
      endpoint = `/api/inventory/issued-serials?productId=${encodeURIComponent(prodId)}`;
    }

    try {
      const res = await fetch(endpoint);
      if (!res.ok) return;
      const data = await res.json();
      serialSelect.textContent = "";
      for (const s of data.serials || []) {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = `${s.serial_number} (${s.status})`;
        serialSelect.appendChild(opt);
      }
    } catch {}
  }

  if (opSelect) opSelect.addEventListener("change", refreshSerialOptions);
  whSelect.addEventListener("change", refreshSerialOptions);
  prodSelect.addEventListener("change", refreshSerialOptions);
  refreshSerialOptions();
});
