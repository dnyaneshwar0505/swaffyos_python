document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("solar-calculator-form");
  if (!form) return;

  const segSelect = document.getElementById("calc-segment");
  const stateSelect = document.getElementById("calc-state");
  const cityInput = document.getElementById("calc-city");
  const billNoInput = document.getElementById("calc-bill-no");
  const discomSelect = document.getElementById("calc-discom");
  const wrapCustomDiscom = document.getElementById("wrap-custom-discom");
  const tariffSelect = document.getElementById("calc-tariff");
  const tariffBadge = document.getElementById("tariff-verify-badge");
  const modeSelect = document.getElementById("calc-input-mode");
  const resFields = document.getElementById("res-only-fields");
  const comFields = document.getElementById("com-only-fields");
  const wrapBill = document.getElementById("wrap-bill");
  const wrapMkwh = document.getElementById("wrap-mkwh");
  const wrapAkwh = document.getElementById("wrap-akwh");

  let tariffsByDiscomCache = {};
  let userPickedDiscom = false;
  let initialTariffsList = tariffSelect
    ? Array.from(tariffSelect.options).map((o) => ({
        code: o.value,
        label: o.textContent,
        segment: o.dataset.seg || "ANY",
        verified: o.dataset.verified === "1",
      }))
    : [];

  function toggleCustomDiscom() {
    if (wrapCustomDiscom && discomSelect) {
      wrapCustomDiscom.style.display = discomSelect.value === "other_state_discom" ? "block" : "none";
    }
  }

  function updateTariffBadge(selectedOpt) {
    if (!tariffBadge) return;
    const isVerified = selectedOpt && selectedOpt.dataset.verified === "1";
    tariffBadge.textContent = isVerified ? "Verified SERC Order" : "Estimate / Bill Override";
    tariffBadge.className = `badge ${isVerified ? "bg-success-subtle text-success" : "bg-warning-subtle text-warning-emphasis"}`;
  }

  function renderTariffOptions(preferredCode = null) {
    if (!tariffSelect) return;
    const seg = segSelect ? segSelect.value : "residential";
    const dcode = discomSelect ? discomSelect.value : "";
    const pool = (tariffsByDiscomCache[dcode] && tariffsByDiscomCache[dcode].length)
      ? tariffsByDiscomCache[dcode]
      : initialTariffsList;
    const filtered = pool.filter((t) => t.code === "custom_flat" || t.segment === seg || t.segment === "ANY");
    const list = filtered.length ? filtered : pool;
    const prevVal = preferredCode || tariffSelect.value;

    tariffSelect.innerHTML = "";
    list.forEach((t) => {
      const opt = document.createElement("option");
      opt.value = t.code;
      opt.textContent = t.label;
      opt.dataset.seg = t.segment || "ANY";
      opt.dataset.verified = t.verified ? "1" : "0";
      tariffSelect.appendChild(opt);
    });

    const exact = Array.from(tariffSelect.options).find((o) => o.value === prevVal && (o.dataset.seg === seg || o.value === "custom_flat"));
    const firstVerifiedSeg = Array.from(tariffSelect.options).find((o) => o.value !== "custom_flat" && o.dataset.seg === seg);
    if (exact) {
      tariffSelect.value = exact.value;
    } else if (firstVerifiedSeg) {
      tariffSelect.value = firstVerifiedSeg.value;
    } else {
      const customOpt = Array.from(tariffSelect.options).find((o) => o.value === "custom_flat");
      if (customOpt) tariffSelect.value = customOpt.value;
    }
    updateTariffBadge(tariffSelect.selectedOptions[0]);
  }

  async function refreshDiscomsAndTariffs({ preserveDiscom = false } = {}) {
    if (!stateSelect || !discomSelect) return;
    const params = new URLSearchParams({
      state: stateSelect.value || "",
      city: cityInput ? cityInput.value.trim() : "",
      bill_no: billNoInput ? billNoInput.value.trim() : "",
      discom: preserveDiscom ? (discomSelect.value || "") : "",
    });
    try {
      const resp = await fetch(`/api/calculator/discoms?${params.toString()}`);
      if (!resp.ok) return;
      const data = await resp.json();
      tariffsByDiscomCache = data.tariffsByDiscom || {};
      const prevDiscom = discomSelect.value;
      discomSelect.innerHTML = "";
      (data.discoms || []).forEach((d) => {
        const opt = document.createElement("option");
        opt.value = d.code;
        opt.textContent = d.name + (d.verifiedTariffs ? "" : " (Custom Rate / Estimate)");
        opt.dataset.verified = d.verifiedTariffs ? "1" : "0";
        discomSelect.appendChild(opt);
      });
      if (preserveDiscom && Array.from(discomSelect.options).some((o) => o.value === prevDiscom)) {
        discomSelect.value = prevDiscom;
      } else if (data.detectedDiscom && Array.from(discomSelect.options).some((o) => o.value === data.detectedDiscom)) {
        discomSelect.value = data.detectedDiscom;
      }
      toggleCustomDiscom();
      renderTariffOptions();
    } catch {}
  }

  function toggleSegmentFields() {
    const seg = segSelect ? segSelect.value : "residential";
    const isRes = seg === "residential";
    if (resFields) resFields.style.display = isRes ? "block" : "none";
    if (comFields) comFields.style.display = isRes ? "none" : "block";
    if (modeSelect) {
      const m = modeSelect.value;
      if (wrapBill) wrapBill.style.display = m === "bill" ? "block" : "none";
      if (wrapMkwh) wrapMkwh.style.display = m === "kwh" ? "block" : "none";
      if (wrapAkwh) wrapAkwh.style.display = m === "annual_kwh" ? "block" : "none";
    }
  }

  function formatInr(n) {
    return "₹" + Math.round(Number(n || 0)).toLocaleString("en-IN");
  }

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
          { label: "Cumulative Net Solar Savings (₹)", data: solarSav, borderColor: "#0f766e", backgroundColor: "rgba(15,118,110,0.12)", fill: true, tension: 0.25 },
          { label: "Grid Bill Without Solar (₹)", data: gridSpend, borderColor: "#d97706", borderDash: [5, 4], fill: false, tension: 0.25 },
        ],
      },
      options: { responsive: true, plugins: { legend: { position: "bottom" } } },
    });
  }
  if (initDataEl) {
    try { renderChart(JSON.parse(initDataEl.textContent || "[]")); } catch {}
  }

  function numOrNull(val) {
    if (val === null || val === undefined || String(val).trim() === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  let timer = null;
  async function runPreview() {
    const fd = new FormData(form);
    const payload = {
      segment: fd.get("segment") || "residential",
      stateCode: fd.get("stateCode") || "",
      cityName: fd.get("cityName") || "",
      districtName: fd.get("districtName") || "",
      discomCode: fd.get("discomCode") || "",
      customDiscomName: fd.get("customDiscomName") || "",
      billConsumerNumber: fd.get("billConsumerNumber") || "",
      tariffCategory: fd.get("tariffCategory") || "",
      locationKey: fd.get("locationKey") || "",
      tiltOrientation: fd.get("tiltOrientation") || "south_optimal",
      roofType: fd.get("roofType") || "rcc_flat",
      settlementMode: fd.get("settlementMode") || "net_metering",
      inputMode: fd.get("inputMode") || "bill",
      monthlyBillInr: numOrNull(fd.get("monthlyBillInr")),
      monthlyConsumptionKwh: numOrNull(fd.get("monthlyConsumptionKwh")),
      annualConsumptionKwh: numOrNull(fd.get("annualConsumptionKwh")),
      manualCapacityKw: numOrNull(fd.get("manualCapacityKw")),
      availableRoofAreaSqft: numOrNull(fd.get("availableRoofAreaSqft")),
      sanctionedLoadKw: numOrNull(fd.get("sanctionedLoadKw")),
      contractDemandOrSanctionedLoadKw: numOrNull(fd.get("contractDemandOrSanctionedLoadKw")),
      panelWattageW: numOrNull(fd.get("panelWattageW")),
      inverterCapacityKw: numOrNull(fd.get("inverterCapacityKw")),
      shadingLossPct: numOrNull(fd.get("shadingLossPct")),
      selfConsumptionRatioPct: numOrNull(fd.get("selfConsumptionRatioPct")),
      energyTariffPerKwh: numOrNull(fd.get("energyTariffPerKwh")),
      exportTariffPerKwh: numOrNull(fd.get("exportTariffPerKwh")),
      discountInr: numOrNull(fd.get("discountInr")),
      dealerMarginPct: numOrNull(fd.get("dealerMarginPct")),
      gstRatePct: numOrNull(fd.get("gstRatePct")),
      omCostPerKwYearInr: numOrNull(fd.get("omCostPerKwYearInr")),
      tariffEscalationPct: numOrNull(fd.get("tariffEscalationPct")),
      applyPmSuryaGharSubsidy: form.querySelector("[name=applyPmSuryaGharSubsidy]")?.checked ?? false,
      isRwaCommonArea: form.querySelector("[name=isRwaCommonArea]")?.checked ?? false,
      includeInverterReplacement: form.querySelector("[name=includeInverterReplacement]")?.checked ?? false,
    };

    const errBox = document.getElementById("out-validation-errors");
    try {
      const resp = await fetch("/api/calculator/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": (window.SwaffyUI && window.SwaffyUI.getCsrfToken()) || "" },
        body: JSON.stringify(payload),
      });
      const data = await resp.json();
      if (!resp.ok) {
        if (errBox) {
          errBox.innerHTML = `<div class="alert alert-danger py-2 small mb-3">${(data.errors || ["Invalid inputs."]).join("<br>")}</div>`;
        }
        return;
      }
      if (errBox) errBox.innerHTML = "";

      const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      set("out-kw", `${data.sizing.actualDcCapacityKwp} kWp`);
      set("out-panels", `${data.sizing.estimatedPanelCount} × ${Math.round(data.sizing.panelWattageW)}W • ${data.sizing.estimatedInverterKw} kW AC (DC/AC ${data.sizing.dcToAcRatio})`);
      set("out-gross", formatInr(data.financials.grossCostInr));
      set("out-subsidy", formatInr(data.financials.subsidyInr));
      set("out-net", formatInr(data.financials.netCostInr));
      set("out-payback", data.financials.paybackYears !== null ? `${data.financials.paybackYears} yrs` : "N/A");
      set("out-roi", data.financials.annualizedRoi25YrPct !== null ? `${data.financials.annualizedRoi25YrPct}%` : "N/A");
      set("out-y1", `${data.generation.dailyGenerationYear1Kwh} kWh/day • ${data.generation.annualGenerationYear1Kwh.toLocaleString("en-IN")} kWh/yr`);
      set("out-25yr", formatInr(data.financials.twentyFiveYearSavingsInr));

      set("bd-usage", `${data.consumption.estimatedMonthlyConsumptionKwh} kWh`);
      set("bd-cur-bill", formatInr(data.consumption.monthlyBillInr));
      set("bd-post-bill", formatInr(data.consumption.postSolarBillMonthlyInr));
      set("bd-fixed-rem", formatInr(data.consumption.nonOffsettableChargesMonthlyInr));
      set("bd-gross-sav", formatInr(data.financials.year1GrossBillSavingsInr));
      set("bd-om", formatInr(data.financials.annualOmCostInr));
      set("bd-net-sav", formatInr(data.financials.year1AnnualSavingsInr));
      set("bd-energy-split", `${Math.round(data.generation.year1SelfConsumedOrOffsetKwh)} / ${Math.round(data.generation.year1ExportedOrSurplusKwh)} / ${Math.round(data.generation.year1NetGridImportKwh)}`);

      const cb = data.costBreakdown || {};
      set("cost-pv-inv", formatInr((cb.panelsCostInr || 0) + (cb.inverterCostInr || 0)));
      set("cost-bos", formatInr((cb.structureCostInr || 0) + (cb.bosCablesProtectionCostInr || 0)));
      set("cost-inst", formatInr((cb.installationTransportCostInr || 0) + (cb.otherExpensesInr || 0) + (cb.dealerMarginInr || 0)));
      set("cost-disc", formatInr(cb.discountInr || 0));
      set("cost-taxable", formatInr(cb.taxableAmountInr || 0));
      set("cost-gst-pct", cb.gstRatePct ?? 8.9);
      set("cost-gst", formatInr(cb.gstAmountInr || 0));
      set("cost-final", formatInr(cb.finalQuotationPriceInr || 0));
      set("bd-roof-info", `${data.sizing.requiredRoofAreaSqft} sqft (Max: ${data.sizing.roofMaxCapacityKw !== null ? data.sizing.roofMaxCapacityKw + " kW" : "Unbounded"})`);

      set("disc-discom", `${data.assumptions.stateName || "India"} • ${data.assumptions.discomName || ""}${data.assumptions.sercName ? " (" + data.assumptions.sercName + ")" : ""}`);
      set("disc-tariff", data.assumptions.tariffSourceNote || "");
      set("disc-net-metering", data.assumptions.netMeteringNote || "");
      set("disc-yield", data.assumptions.assumptionsDisclosure || "");
      set("disc-subsidy", data.assumptions.subsidyDisclaimer || "");
      if (tariffSelect && tariffSelect.selectedOptions[0]) {
        tariffSelect.selectedOptions[0].dataset.verified = data.assumptions.tariffVerified ? "1" : "0";
        updateTariffBadge(tariffSelect.selectedOptions[0]);
      }

      renderChart(data.timeline);

      const warnBox = document.getElementById("out-warnings");
      if (warnBox) {
        warnBox.innerHTML = (data.warnings || [])
          .map((w) => `<div class="alert alert-${w.severity === "warning" ? "warning" : "info"} py-2 small mb-2">${w.message}</div>`)
          .join("");
      }
    } catch {}
  }

  if (segSelect) {
    segSelect.addEventListener("change", () => {
      toggleSegmentFields();
      renderTariffOptions();
    });
  }
  if (stateSelect) {
    stateSelect.addEventListener("change", async () => {
      userPickedDiscom = false;
      await refreshDiscomsAndTariffs({ preserveDiscom: false });
      runPreview();
    });
  }
  if (discomSelect) {
    discomSelect.addEventListener("change", () => {
      userPickedDiscom = true;
      toggleCustomDiscom();
      renderTariffOptions();
      runPreview();
    });
  }
  if (tariffSelect) {
    tariffSelect.addEventListener("change", () => {
      updateTariffBadge(tariffSelect.selectedOptions[0]);
    });
  }
  let cityTimer = null;
  [cityInput, billNoInput].forEach((el) => {
    if (!el) return;
    el.addEventListener("input", () => {
      if (userPickedDiscom) return;
      clearTimeout(cityTimer);
      cityTimer = setTimeout(async () => {
        await refreshDiscomsAndTariffs({ preserveDiscom: false });
        runPreview();
      }, 320);
    });
  });

  form.addEventListener("input", (e) => {
    if (e.target === cityInput || e.target === billNoInput) return;
    toggleSegmentFields();
    clearTimeout(timer);
    timer = setTimeout(runPreview, 250);
  });
  form.addEventListener("change", (e) => {
    if (e.target === stateSelect || e.target === discomSelect) return;
    toggleSegmentFields();
    clearTimeout(timer);
    timer = setTimeout(runPreview, 120);
  });
  toggleCustomDiscom();
  renderTariffOptions(tariffSelect ? tariffSelect.value : null);
  toggleSegmentFields();
  refreshDiscomsAndTariffs({ preserveDiscom: true });
});
