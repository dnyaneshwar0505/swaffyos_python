document.addEventListener("DOMContentLoaded", () => {
  const opSelect = document.getElementById("inv-action-select");
  const whSelect = document.getElementById("inv-warehouse-select");
  const prodSelect = document.getElementById("inv-product-select");
  const serialSelect = document.getElementById("inv-serial-ids");
  const toWhWrap = document.getElementById("inv-to-wh-wrap");
  const serialTextWrap = document.getElementById("inv-serial-text-wrap");
  const serialPickWrap = document.getElementById("inv-serial-pick-wrap");

  if (!opSelect || !whSelect || !prodSelect) return;

  async function refreshSerialOptions() {
    const action = opSelect.value;
    const isInbound = action === "opening_stock" || action === "adjust_in";
    const isDamagedPick = action === "recover_damaged" || action === "write_off" || action === "request_recovery";
    const needsPick = action === "adjust_out" || action === "direct_transfer" || action === "mark_damaged" || isDamagedPick;

    if (toWhWrap) toWhWrap.style.display = action === "direct_transfer" ? "flex" : "none";
    if (serialTextWrap) serialTextWrap.style.display = isInbound ? "flex" : "none";
    if (serialPickWrap) serialPickWrap.style.display = needsPick ? "flex" : "none";

    if (!needsPick || !serialSelect) return;
    const whId = whSelect.value;
    const prodId = prodSelect.value;
    if (!whId || !prodId) return;

    const endpoint = isDamagedPick
      ? `/api/inventory/damage/damaged-serials/?warehouseId=${encodeURIComponent(whId)}&productId=${encodeURIComponent(prodId)}`
      : `/api/inventory/available-serials/?warehouseId=${encodeURIComponent(whId)}&productId=${encodeURIComponent(prodId)}`;

    try {
      const res = await fetch(endpoint);
      if (!res.ok) return;
      const data = await res.json();
      serialSelect.innerHTML = (data.serials || [])
        .map((s) => `<option value="${s.id}">${s.serial_number} (${s.status})</option>`)
        .join("");
    } catch {
      // Ignore transient error
    }
  }

  opSelect.addEventListener("change", refreshSerialOptions);
  whSelect.addEventListener("change", refreshSerialOptions);
  prodSelect.addEventListener("change", refreshSerialOptions);
  refreshSerialOptions();
});
