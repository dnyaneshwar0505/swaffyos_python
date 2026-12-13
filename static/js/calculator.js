document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("solar-calculator-form");
  if (!form) return;

  const csrf = document.querySelector("[name=csrfmiddlewaretoken]")?.value || "";
  const segSelect = document.getElementById("calc-segment");
  const resFields = document.getElementById("res-only-fields");
  const comFields = document.getElementById("com-only-fields");

  function toggleSegmentFields() {
    const isCom = segSelect && segSelect.value === "commercial";
    if (resFields) resFields.style.display = isCom ? "none" : "block";
    if (comFields) comFields.style.display = isCom ? "block" : "none";
  }

  function formatInr(n) {
    const val = Math.round(Number(n || 0));
    return "₹" + val.toLocaleString("en-IN");
  }

  let timer = null;
  async function runPreview() {
    const fd = new FormData(form);
    const payload = {
      segment: fd.get("segment") || "residential",
      inputMode: fd.get("inputMode") || "bill",
      monthlyBillInr: fd.get("monthlyBillInr") ? Number(fd.get("monthlyBillInr")) : null,
      monthlyConsumptionKwh: fd.get("monthlyConsumptionKwh") ? Number(fd.get("monthlyConsumptionKwh")) : null,
      energyTariffPerKwh: fd.get("energyTariffPerKwh") ? Number(fd.get("energyTariffPerKwh")) : null,
      manualCapacityKw: fd.get("manualCapacityKw") ? Number(fd.get("manualCapacityKw")) : null,
      availableRoofAreaSqft: fd.get("availableRoofAreaSqft") ? Number(fd.get("availableRoofAreaSqft")) : null,
      sanctionedLoadKw: fd.get("sanctionedLoadKw") ? Number(fd.get("sanctionedLoadKw")) : null,
      contractDemandOrSanctionedLoadKw: fd.get("contractDemandOrSanctionedLoadKw") ? Number(fd.get("contractDemandOrSanctionedLoadKw")) : null,
      selfConsumptionRatioPct: fd.get("selfConsumptionRatioPct") ? Number(fd.get("selfConsumptionRatioPct")) : null,
      applyPmSuryaGharSubsidy: form.querySelector("[name=applyPmSuryaGharSubsidy]")?.checked ?? true,
    };

    try {
      const resp = await fetch("/api/calculator/preview/", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRFToken": csrf },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) return;
      const data = await resp.json();
      const set = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
      };
      set("out-kw", `${data.sizing.recommendedSystemKw} kW`);
      set("out-panels", `${data.sizing.estimatedPanelCount} panels (${data.sizing.estimatedInverterKw} kW inv)`);
      set("out-gross", formatInr(data.financials.grossCostInr));
      set("out-subsidy", formatInr(data.financials.subsidyInr));
      set("out-net", formatInr(data.financials.netCostInr));
      set("out-payback", data.financials.paybackYears !== null ? `${data.financials.paybackYears} yrs` : "N/A");
      set("out-y1", `${data.generation.annualGenerationYear1Kwh.toLocaleString("en-IN")} kWh / ${formatInr(data.financials.year1AnnualSavingsInr)}`);
      set("out-25yr", formatInr(data.financials.twentyFiveYearSavingsInr));

      const warnBox = document.getElementById("out-warnings");
      if (warnBox) {
        warnBox.innerHTML = (data.warnings || [])
          .map((w) => `<div class="alert alert-${w.severity === "warning" ? "warning" : "info"}">${w.message}</div>`)
          .join("");
      }
    } catch {
      // Ignore transient network errors during typing
    }
  }

  form.addEventListener("input", () => {
    toggleSegmentFields();
    clearTimeout(timer);
    timer = setTimeout(runPreview, 250);
  });
  toggleSegmentFields();
});
