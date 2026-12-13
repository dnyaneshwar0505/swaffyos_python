document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("solar-calculator-form");
  if (!form) return;

  const segSelect = document.getElementById("calc-segment");
  const resFields = document.getElementById("res-only-fields");
  const comFields = document.getElementById("com-only-fields");

  function toggleSegmentFields() {
    const isCom = segSelect && segSelect.value === "commercial";
    if (resFields) resFields.style.display = isCom ? "none" : "block";
    if (comFields) comFields.style.display = isCom ? "block" : "none";
  }

  function formatInr(n) {
    return "₹" + Math.round(Number(n || 0)).toLocaleString("en-IN");
  }

  // Initialize 25-year savings Chart.js chart
  let savingsChart = null;
  const chartCanvas = document.getElementById("calculatorTimelineChart");
  const initDataEl = document.getElementById("initial-calc-timeline");
  function renderChart(timeline) {
    if (!chartCanvas || typeof Chart === "undefined" || !Array.isArray(timeline)) return;
    const labels = timeline.map((r) => `Yr ${r.year}`);
    const solarSav = timeline.map((r) => r.cumulativeSavingsInr);
    const gridSpend = timeline.map((r) => r.cumulativeGridEnergySpendWithoutSolarInr);
    if (savingsChart) {
      savingsChart.data.labels = labels;
      savingsChart.data.datasets[0].data = solarSav;
      savingsChart.data.datasets[1].data = gridSpend;
      savingsChart.update();
      return;
    }
    savingsChart = new Chart(chartCanvas, {
      type: "line",
      data: {
        labels,
        datasets: [
          { label: "Cumulative Solar Savings (₹)", data: solarSav, borderColor: "#0f766e", backgroundColor: "rgba(15,118,110,0.12)", fill: true, tension: 0.25 },
          { label: "Grid Bill Without Solar (₹)", data: gridSpend, borderColor: "#d97706", borderDash: [5, 4], fill: false, tension: 0.25 },
        ],
      },
      options: { responsive: true, plugins: { legend: { position: "bottom" } } },
    });
  }
  if (initDataEl) {
    try { renderChart(JSON.parse(initDataEl.textContent || "[]")); } catch {}
  }

  let timer = null;
  async function runPreview() {
    const fd = new FormData(form);
    const payload = {
      segment: fd.get("segment") || "residential",
      inputMode: fd.get("inputMode") || "bill",
      monthlyBillInr: fd.get("monthlyBillInr") ? Number(fd.get("monthlyBillInr")) : null,
      monthlyConsumptionKwh: fd.get("monthlyConsumptionKwh") ? Number(fd.get("monthlyConsumptionKwh")) : null,
      manualCapacityKw: fd.get("manualCapacityKw") ? Number(fd.get("manualCapacityKw")) : null,
      availableRoofAreaSqft: fd.get("availableRoofAreaSqft") ? Number(fd.get("availableRoofAreaSqft")) : null,
      sanctionedLoadKw: fd.get("sanctionedLoadKw") ? Number(fd.get("sanctionedLoadKw")) : null,
      contractDemandOrSanctionedLoadKw: fd.get("contractDemandOrSanctionedLoadKw") ? Number(fd.get("contractDemandOrSanctionedLoadKw")) : null,
      selfConsumptionRatioPct: fd.get("selfConsumptionRatioPct") ? Number(fd.get("selfConsumptionRatioPct")) : null,
      applyPmSuryaGharSubsidy: form.querySelector("[name=applyPmSuryaGharSubsidy]")?.checked ?? true,
    };

    try {
      const resp = await fetch("/api/calculator/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": (window.SwaffyUI && window.SwaffyUI.getCsrfToken()) || "" },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) return;
      const data = await resp.json();
      const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      set("out-kw", `${data.sizing.recommendedSystemKw} kW`);
      set("out-panels", `${data.sizing.estimatedPanelCount} panels (${data.sizing.estimatedInverterKw} kW inv)`);
      set("out-gross", formatInr(data.financials.grossCostInr));
      set("out-subsidy", formatInr(data.financials.subsidyInr));
      set("out-net", formatInr(data.financials.netCostInr));
      set("out-payback", data.financials.paybackYears !== null ? `${data.financials.paybackYears} yrs` : "N/A");
      set("out-y1", `${data.generation.annualGenerationYear1Kwh.toLocaleString("en-IN")} kWh / ${formatInr(data.financials.year1AnnualSavingsInr)}`);
      set("out-25yr", formatInr(data.financials.twentyFiveYearSavingsInr));
      renderChart(data.timeline);

      const warnBox = document.getElementById("out-warnings");
      if (warnBox) {
        warnBox.innerHTML = (data.warnings || [])
          .map((w) => `<div class="alert alert-${w.severity === "warning" ? "warning" : "info"} py-2 mb-2">${w.message}</div>`)
          .join("");
      }
    } catch {}
  }

  form.addEventListener("input", () => {
    toggleSegmentFields();
    clearTimeout(timer);
    timer = setTimeout(runPreview, 250);
  });
  toggleSegmentFields();
});
