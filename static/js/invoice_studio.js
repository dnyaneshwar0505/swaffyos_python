/**
 * Invoice & Billing Studio Controller
 * Handles Ledger view (#secLedgerView), Side-by-Side Live WYSIWYG Studio (#secStudioView),
 * Branding Presets Modal, Record Payment Modal, Share Notice Modal, and Audit Log.
 */
document.addEventListener("DOMContentLoaded", () => {
  "use strict";

  const bootEl = document.getElementById("studioBootstrapJson");
  if (!bootEl) return;
  const BOOT = JSON.parse(bootEl.textContent || "{}");

  const secLedger = document.getElementById("secLedgerView");
  const secStudio = document.getElementById("secStudioView");
  const previewEl = document.getElementById("studioA4Preview");
  const ledgerTbody = document.getElementById("ledgerTbody");
  const stLineItemsTbody = document.getElementById("stLineItemsTbody");

  const TDS_RATES = { none: 0, "194J_10": 10, "194J_2": 2, "194C_1": 1, "194C_2": 2 };
  const STATUS_BADGE = {
    paid: "success",
    issued: "primary",
    partially_paid: "warning",
    overdue: "danger",
    draft: "secondary",
    void: "dark",
  };

  let state = {
    invoices: BOOT.invoices || [],
    kpis: BOOT.kpis || {},
    presets: BOOT.presets || [],
    letterheadConfig: BOOT.letterheadConfig || {},
    customers: BOOT.customers || [],
    editingId: null,
    paidAmountInr: 0,
    zoom: 0.70,
    stationery: null,
    lineItems: [{ description: "Solar PV Turnkey EPC & Commissioning", qty: 1, rate: 100000, amount: 100000 }],
  };

  function csrfHeaders(extra) {
    return Object.assign(
      {
        "Content-Type": "application/json",
        "X-CSRF-TOKEN": window.SwaffyUI.getCsrfToken(),
      },
      extra || {}
    );
  }

  function showToast(msg, kind) {
    const container = document.getElementById("ws-toast-container");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast align-items-center text-bg-${kind || "dark"} border-0 show`;
    el.setAttribute("role", "alert");
    const wrap = document.createElement("div");
    wrap.className = "d-flex";
    const body = document.createElement("div");
    body.className = "toast-body small";
    body.textContent = msg;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-close btn-close-white me-2 m-auto";
    btn.addEventListener("click", () => el.remove());
    wrap.appendChild(body);
    wrap.appendChild(btn);
    el.appendChild(wrap);
    container.appendChild(el);
    setTimeout(() => el.remove(), 4000);
  }

  function todayIso() {
    const d = new Date();
    return d.toISOString().slice(0, 10);
  }

  function addDaysIso(days) {
    const d = new Date();
    d.setDate(d.getDate() + days);
    return d.toISOString().slice(0, 10);
  }

  function getDefaultPreset() {
    return state.presets.find((p) => p.is_default) || state.presets[0] || state.letterheadConfig;
  }

  function toggleView(mode) {
    if (mode === "studio") {
      secLedger.classList.add("d-none");
      secStudio.classList.remove("d-none");
    } else {
      secStudio.classList.add("d-none");
      secLedger.classList.remove("d-none");
    }
  }

  // -------------------------------------------------------------------------
  // LEDGER VIEW RENDERING & FILTERS
  // -------------------------------------------------------------------------
  function renderKpis(kpis) {
    const f = window.SwaffyUI.formatInr;
    document.getElementById("kpiMonthInvoiced").textContent = `\u20B9${f(kpis.month_invoiced || 0)}`;
    document.getElementById("kpiMonthCount").textContent = `${kpis.month_count || 0} docs`;
    document.getElementById("kpiCollected").textContent = `\u20B9${f(kpis.collections_realized || 0)}`;
    document.getElementById("kpiReceivables").textContent = `\u20B9${f(kpis.outstanding_receivables || 0)}`;
    document.getElementById("kpiOverdueCount").textContent = `${kpis.overdue_count || 0}`;
  }

  function makeBtn(iconCls, title, cls, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `btn ${cls} btn-sm py-0 px-1`;
    b.title = title;
    const i = document.createElement("i");
    i.className = `bi ${iconCls}`;
    b.appendChild(i);
    b.addEventListener("click", onClick);
    return b;
  }

  function renderLedgerRows(items) {
    ledgerTbody.textContent = "";
    const f = window.SwaffyUI.formatInr;
    if (!items.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 12;
      td.className = "text-center text-muted py-4 small";
      td.textContent = "No documents match your active filters.";
      tr.appendChild(td);
      ledgerTbody.appendChild(tr);
      return;
    }

    items.forEach((inv, idx) => {
      const tr = document.createElement("tr");
      const cs = inv.client_snapshot || {};

      const cIdx = document.createElement("td");
      cIdx.className = "text-muted font-mono";
      cIdx.textContent = String(idx + 1);

      const cNum = document.createElement("td");
      const aNum = document.createElement("a");
      aNum.href = `/invoices/${inv.id}`;
      aNum.className = "fw-semibold font-mono text-decoration-none";
      aNum.textContent = inv.invoice_number;
      cNum.appendChild(aNum);

      const cClient = document.createElement("td");
      const nm = document.createElement("div");
      nm.className = "fw-semibold";
      nm.textContent = inv.client_name;
      const ph = document.createElement("div");
      ph.className = "text-muted font-mono";
      ph.style.fontSize = "0.70rem";
      ph.textContent = `${cs.phone || "-"}${cs.gstin ? " | " + cs.gstin : ""}`;
      cClient.appendChild(nm);
      cClient.appendChild(ph);

      const cScope = document.createElement("td");
      cScope.className = "text-truncate";
      cScope.style.maxWidth = "200px";
      cScope.textContent = inv.milestone_label;

      const cType = document.createElement("td");
      const tb = document.createElement("span");
      tb.className = "badge text-bg-light border text-uppercase";
      tb.style.fontSize = "0.64rem";
      tb.textContent = inv.doc_type;
      cType.appendChild(tb);

      const cDate = document.createElement("td");
      cDate.className = "font-mono";
      cDate.style.fontSize = "0.74rem";
      cDate.textContent = `${inv.issue_date || "-"} / ${inv.due_date || "-"}`;

      const cTax = document.createElement("td");
      cTax.className = "text-end font-mono";
      cTax.textContent = `${f(inv.subtotal_inr)} + ${f(inv.total_tax_inr)}`;

      const cTotal = document.createElement("td");
      cTotal.className = "text-end font-mono fw-semibold";
      cTotal.textContent = `\u20B9${f(inv.total_amount_inr)}`;

      const cPaid = document.createElement("td");
      cPaid.className = "text-end font-mono text-success";
      cPaid.textContent = `\u20B9${f(inv.paid_amount_inr || 0)}`;

      const cBal = document.createElement("td");
      cBal.className = "text-end font-mono fw-bold";
      cBal.textContent = `\u20B9${f(inv.balance_due_inr)}`;

      const cStat = document.createElement("td");
      const sb = document.createElement("span");
      sb.className = `badge text-bg-${STATUS_BADGE[inv.status] || "secondary"} text-uppercase`;
      sb.style.fontSize = "0.64rem";
      sb.textContent = inv.status.replace(/_/g, " ");
      cStat.appendChild(sb);

      const cAct = document.createElement("td");
      cAct.className = "text-end text-nowrap";
      const grp = document.createElement("div");
      grp.className = "btn-group btn-group-sm";

      grp.appendChild(makeBtn("bi-pencil-square", "Open in Studio", "btn-outline-primary", () => openInvoiceInStudio(inv.id)));
      const aPdf = document.createElement("a");
      aPdf.href = `/api/finance/invoices/${inv.id}/pdf`;
      aPdf.target = "_blank";
      aPdf.className = "btn btn-outline-dark btn-sm py-0 px-1";
      aPdf.title = "Download Vector PDF";
      const iPdf = document.createElement("i");
      iPdf.className = "bi bi-file-earmark-pdf";
      aPdf.appendChild(iPdf);
      grp.appendChild(aPdf);

      if (BOOT.canPay && inv.status !== "paid" && inv.status !== "void") {
        grp.appendChild(makeBtn("bi-cash-coin", "Record Payment", "btn-outline-success", () => openPaymentModal(inv)));
      }
      grp.appendChild(makeBtn("bi-share", "Share Notice / WhatsApp", "btn-outline-secondary", () => openShareModal(inv)));
      if (BOOT.canInvoice && inv.status !== "void" && Number(inv.paid_amount_inr || 0) === 0) {
        grp.appendChild(makeBtn("bi-slash-circle", "Void Document", "btn-outline-warning", () => voidInvoiceFromLedger(inv)));
      }
      if (BOOT.canInvoice) {
        grp.appendChild(makeBtn("bi-trash", "Delete", "btn-outline-danger", () => deleteInvoiceFromLedger(inv)));
      }
      cAct.appendChild(grp);

      tr.append(cIdx, cNum, cClient, cScope, cType, cDate, cTax, cTotal, cPaid, cBal, cStat, cAct);
      ledgerTbody.appendChild(tr);
    });
  }

  async function refreshLedgerFromServer() {
    const params = new URLSearchParams({
      search: document.getElementById("fltSearch").value.trim(),
      doc_type: document.getElementById("fltDocType").value,
      status: document.getElementById("fltStatus").value,
      client_category: document.getElementById("fltCategory").value,
    });
    const res = await fetch(`/api/finance/invoices?${params.toString()}`);
    if (!res.ok) return;
    const data = await res.json();
    state.invoices = data.invoices || [];
    state.kpis = data.kpis || {};
    renderKpis(state.kpis);
    renderLedgerRows(state.invoices);

    const exportBtn = document.getElementById("btnExportCsv");
    if (exportBtn) {
      params.set("export", "csv");
      exportBtn.href = `/api/finance/invoices?${params.toString()}`;
    }
  }

  // Filter toolbar bindings
  ["fltSearch", "fltDocType", "fltStatus", "fltCategory"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener(id === "fltSearch" ? "input" : "change", () => refreshLedgerFromServer());
  });

  document.getElementById("btnResetFilters")?.addEventListener("click", () => {
    document.getElementById("fltSearch").value = "";
    document.getElementById("fltDocType").value = "all";
    document.getElementById("fltStatus").value = "all";
    document.getElementById("fltCategory").value = "all";
    refreshLedgerFromServer();
  });

  document.querySelectorAll("[data-hub-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-hub-filter]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("fltDocType").value = btn.dataset.hubFilter || "all";
      refreshLedgerFromServer();
    });
  });

  // -------------------------------------------------------------------------
  // STUDIO WYSIWYG EDITOR & REAL-TIME PREVIEW
  // -------------------------------------------------------------------------
  function renderPresetDropdown(selectedId) {
    const sel = document.getElementById("stPresetSelect");
    sel.textContent = "";
    state.presets.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.preset_name + (p.is_default ? " (Default)" : "");
      sel.appendChild(opt);
    });
    if (selectedId && state.presets.some((p) => p.id === selectedId)) {
      sel.value = selectedId;
    } else if (state.presets.length) {
      const def = getDefaultPreset();
      sel.value = def.id || state.presets[0].id;
    }
  }

  function applyStationeryToForm(st) {
    state.stationery = Object.assign({}, state.letterheadConfig, st || {});
    document.getElementById("stBankName").value = state.stationery.bank_name || "";
    document.getElementById("stAccountNumber").value = state.stationery.account_number || "";
    document.getElementById("stIfsc").value = state.stationery.ifsc || "";
    document.getElementById("stAccountType").value = state.stationery.account_type || "Current";
    document.getElementById("stUpiVpa").value = state.stationery.upi_vpa || "";

    document.getElementById("stLegalName").value = state.stationery.legal_name || "";
    document.getElementById("stCin").value = state.stationery.cin || "";
    document.getElementById("stIssuerGstin").value = state.stationery.gstin || "";
    document.getElementById("stIssuerAddress").value = state.stationery.address || "";
    document.getElementById("stIssuerPhone").value = state.stationery.phone || "";
    document.getElementById("stIssuerWebsite").value = state.stationery.website || "";
    document.getElementById("stIssuerEmail").value = state.stationery.email || "";
    document.getElementById("stFooterTagline").value = state.stationery.footer_tagline || "";

    const thumbLogo = document.getElementById("stPresetThumbLogo");
    if (state.stationery.logo_url) {
      thumbLogo.src = state.stationery.logo_url;
      thumbLogo.classList.remove("d-none");
    } else {
      thumbLogo.classList.add("d-none");
    }
    document.getElementById("stPresetThumbBrand").textContent = state.stationery.brand_name || "-";
    document.getElementById("stPresetThumbGstin").textContent = `GSTIN: ${state.stationery.gstin || "-"}`;
    document.getElementById("stPresetThumbWm").textContent = state.stationery.watermark_enabled ? "WM ON" : "WM OFF";
  }

  function collectStationeryOverrides() {
    return Object.assign({}, state.stationery || getDefaultPreset(), {
      bank_name: document.getElementById("stBankName").value.trim(),
      account_number: document.getElementById("stAccountNumber").value.trim(),
      ifsc: document.getElementById("stIfsc").value.trim().toUpperCase(),
      account_type: document.getElementById("stAccountType").value,
      upi_vpa: document.getElementById("stUpiVpa").value.trim(),
      legal_name: document.getElementById("stLegalName").value.trim(),
      cin: document.getElementById("stCin").value.trim().toUpperCase(),
      gstin: document.getElementById("stIssuerGstin").value.trim().toUpperCase(),
      address: document.getElementById("stIssuerAddress").value.trim(),
      phone: document.getElementById("stIssuerPhone").value.trim(),
      website: document.getElementById("stIssuerWebsite").value.trim(),
      email: document.getElementById("stIssuerEmail").value.trim(),
      footer_tagline: document.getElementById("stFooterTagline").value.trim(),
    });
  }

  function renderLineItemsEditor() {
    stLineItemsTbody.textContent = "";
    state.lineItems.forEach((it, idx) => {
      const tr = document.createElement("tr");
      const tdDesc = document.createElement("td");
      const inpDesc = document.createElement("input");
      inpDesc.type = "text";
      inpDesc.className = "form-control form-control-sm";
      inpDesc.value = it.description || "";
      inpDesc.placeholder = "Solar module, inverter, or service milestone";
      inpDesc.addEventListener("input", () => {
        state.lineItems[idx].description = inpDesc.value;
        syncLivePreview();
      });
      tdDesc.appendChild(inpDesc);

      const tdHsn = document.createElement("td");
      const inpHsn = document.createElement("input");
      inpHsn.type = "text";
      inpHsn.className = "form-control form-control-sm font-mono";
      inpHsn.value = it.hsn_code || "85414011";
      inpHsn.placeholder = "HSN";
      inpHsn.addEventListener("input", () => {
        state.lineItems[idx].hsn_code = inpHsn.value.trim();
        syncLivePreview();
      });
      tdHsn.appendChild(inpHsn);

      const tdQty = document.createElement("td");
      const inpQty = document.createElement("input");
      inpQty.type = "number";
      inpQty.step = "0.01";
      inpQty.min = "0";
      inpQty.className = "form-control form-control-sm text-end font-mono";
      inpQty.value = it.qty != null ? it.qty : 1;
      tdQty.appendChild(inpQty);

      const tdRate = document.createElement("td");
      const inpRate = document.createElement("input");
      inpRate.type = "number";
      inpRate.step = "0.01";
      inpRate.min = "0";
      inpRate.className = "form-control form-control-sm text-end font-mono";
      inpRate.value = it.rate != null ? it.rate : 0;
      tdRate.appendChild(inpRate);

      const tdAmt = document.createElement("td");
      tdAmt.className = "text-end font-mono fw-semibold";
      const amtVal = (Number(inpQty.value || 0) * Number(inpRate.value || 0));
      state.lineItems[idx].amount = Math.round(amtVal * 100) / 100;
      tdAmt.textContent = `\u20B9${window.SwaffyUI.formatInr(state.lineItems[idx].amount)}`;

      const updateRowAmt = () => {
        const q = Math.max(0, Number(inpQty.value || 0));
        const r = Math.max(0, Number(inpRate.value || 0));
        state.lineItems[idx].qty = q;
        state.lineItems[idx].rate = r;
        state.lineItems[idx].amount = Math.round(q * r * 100) / 100;
        tdAmt.textContent = `\u20B9${window.SwaffyUI.formatInr(state.lineItems[idx].amount)}`;
        syncLivePreview();
      };
      inpQty.addEventListener("input", updateRowAmt);
      inpRate.addEventListener("input", updateRowAmt);

      const tdDel = document.createElement("td");
      tdDel.className = "text-end";
      if (state.lineItems.length > 1) {
        const delBtn = makeBtn("bi-x-lg", "Remove item", "btn-outline-danger", () => {
          state.lineItems.splice(idx, 1);
          renderLineItemsEditor();
          syncLivePreview();
        });
        tdDel.appendChild(delBtn);
      }

      tr.append(tdDesc, tdHsn, tdQty, tdRate, tdAmt, tdDel);
      stLineItemsTbody.appendChild(tr);
    });
  }

  function buildStudioPayload(desiredStatus) {
    const st = collectStationeryOverrides();
    const subtotal = state.lineItems.reduce((acc, it) => acc + (Number(it.qty || 0) * Number(it.rate || 0)), 0);
    const discPct = Math.min(100, Math.max(0, Number(document.getElementById("stDiscountPct").value || 0)));
    const discAmt = Math.round(subtotal * (discPct / 100) * 100) / 100;
    const taxable = Math.max(0, subtotal - discAmt);

    const pos = document.getElementById("stPlaceOfSupply").value || "27-MH";
    const lutExport = document.getElementById("stLutExport").checked;
    const gstRate = (lutExport || pos.startsWith("96-")) ? 0 : Number(document.getElementById("stGstRate").value || 0);
    const taxTotal = Math.round(taxable * (gstRate / 100) * 100) / 100;
    const issCode = (st.state_code || "27-MH").slice(0, 2);
    const posCode = pos.slice(0, 2);
    const taxMode = issCode === posCode ? "intra_state_cgst_sgst" : "inter_state_igst";
    const cgst = taxMode === "intra_state_cgst_sgst" ? Math.round((taxTotal / 2) * 100) / 100 : 0;
    const sgst = taxMode === "intra_state_cgst_sgst" ? Math.round((taxTotal - cgst) * 100) / 100 : 0;
    const igst = taxMode === "inter_state_igst" ? taxTotal : 0;

    const tdsSection = document.getElementById("stTdsSection").value || "none";
    const tdsPct = TDS_RATES[tdsSection] || 0;
    const tdsAmt = Math.round(taxable * (tdsPct / 100) * 100) / 100;
    const totalAmt = Math.max(0, Math.round((taxable + taxTotal - tdsAmt) * 100) / 100);
    const balDue = Math.max(0, Math.round((totalAmt - state.paidAmountInr) * 100) / 100);

    const catEl = document.querySelector('input[name="stClientCategory"]:checked');
    const docType = document.getElementById("stDocType").value || "invoice";

    return {
      invoice_number: document.getElementById("stBadgeNumber").textContent,
      doc_type: docType,
      status: desiredStatus || (state.editingId ? undefined : "draft"),
      client_category: catEl ? catEl.value : "direct",
      customer_id: document.getElementById("stCustomerSelect").value || null,
      place_of_supply: pos,
      issue_date: document.getElementById("stIssueDate").value || todayIso(),
      due_date: document.getElementById("stDueDate").value || null,
      payment_terms: document.getElementById("stPaymentTerms").value || "Due on Receipt",
      discount_pct: discPct,
      discount_amount_inr: discAmt,
      gst_rate_pct: gstRate,
      tax_mode: taxMode,
      cgst_inr: cgst,
      sgst_inr: sgst,
      igst_inr: igst,
      total_tax_inr: taxTotal,
      tds_section: tdsSection,
      tds_amount_inr: tdsAmt,
      lut_export: lutExport,
      subtotal_inr: Math.round(subtotal * 100) / 100,
      total_amount_inr: totalAmt,
      paid_amount_inr: state.paidAmountInr,
      balance_due_inr: balDue,
      notes: document.getElementById("stNotes").value.trim(),
      branding_preset_id: document.getElementById("stPresetSelect").value || null,
      line_items: state.lineItems,
      client_snapshot: {
        name: document.getElementById("stClientName").value.trim(),
        phone: document.getElementById("stClientPhone").value.trim(),
        email: document.getElementById("stClientEmail").value.trim(),
        gstin: document.getElementById("stClientGstin").value.trim().toUpperCase(),
        address: document.getElementById("stClientAddress").value.trim(),
        place_of_supply: pos,
      },
      stationery_snapshot: st,
    };
  }

  function syncLivePreview() {
    const doc = buildStudioPayload();
    doc.status = document.getElementById("stBadgeStatus").textContent.toLowerCase();
    doc.amount_in_words = window.SwaffyLetterhead.amountInWordsInr(doc.total_amount_inr);
    window.SwaffyLetterhead.render(previewEl, doc, doc.stationery_snapshot, { preprinted: false });
  }

  function resetStudioForm() {
    state.editingId = null;
    state.paidAmountInr = 0;
    const def = getDefaultPreset();
    renderPresetDropdown(def.id);
    applyStationeryToForm(def);

    document.getElementById("stBadgeNumber").textContent = "NEW-2026-AUTO";
    document.getElementById("stBadgeStatus").textContent = "DRAFT";
    document.getElementById("stCustomerSelect").value = "";
    document.getElementById("cat_direct").checked = true;
    document.getElementById("stClientName").value = "";
    document.getElementById("stClientPhone").value = "";
    document.getElementById("stClientEmail").value = "";
    document.getElementById("stClientGstin").value = "";
    document.getElementById("stClientAddress").value = "";
    document.getElementById("stPlaceOfSupply").value = def.state_code || "27-MH";
    document.getElementById("stDocType").value = "invoice";
    document.getElementById("stIssueDate").value = todayIso();
    document.getElementById("stDueDate").value = addDaysIso(15);
    document.getElementById("stPaymentTerms").value = "Net 15";
    document.getElementById("stDiscountPct").value = "0";
    document.getElementById("stGstRate").value = "12";
    document.getElementById("stTdsSection").value = "none";
    document.getElementById("stLutExport").checked = false;
    document.getElementById("stNotes").value = "";
    state.lineItems = [{ description: "Solar PV System Supply & Installation", hsn_code: "85414011", uom: "Nos", qty: 1, rate: 100000, amount: 100000 }];
    renderLineItemsEditor();
    syncLivePreview();
  }

  async function openInvoiceInStudio(invId) {
    const res = await fetch(`/api/finance/invoices/${invId}`);
    if (!res.ok) {
      showToast("Failed to load invoice details.", "danger");
      return;
    }
    const data = await res.json();
    const inv = data.invoice;
    state.editingId = inv.id;
    state.paidAmountInr = Number(inv.paid_amount_inr || 0);

    renderPresetDropdown(inv.branding_preset_id);
    applyStationeryToForm(inv.stationery_snapshot || getDefaultPreset());

    const cs = inv.client_snapshot || {};
    document.getElementById("stBadgeNumber").textContent = inv.invoice_number;
    document.getElementById("stBadgeStatus").textContent = (inv.status || "issued").toUpperCase();
    document.getElementById("stCustomerSelect").value = inv.customer_id || "";
    const catRadio = document.getElementById(`cat_${inv.client_category || "direct"}`);
    if (catRadio) catRadio.checked = true;
    document.getElementById("stClientName").value = cs.name || inv.client_name || "";
    document.getElementById("stClientPhone").value = cs.phone || "";
    document.getElementById("stClientEmail").value = cs.email || "";
    document.getElementById("stClientGstin").value = cs.gstin || "";
    document.getElementById("stClientAddress").value = cs.address || "";
    document.getElementById("stPlaceOfSupply").value = inv.place_of_supply || "27-MH";
    document.getElementById("stDocType").value = inv.doc_type || "invoice";
    document.getElementById("stIssueDate").value = inv.issue_date || todayIso();
    document.getElementById("stDueDate").value = inv.due_date || "";
    document.getElementById("stPaymentTerms").value = inv.payment_terms || "Due on Receipt";
    document.getElementById("stDiscountPct").value = String(inv.discount_pct || 0);
    document.getElementById("stGstRate").value = String(Math.round(inv.gst_rate_pct || 0));
    document.getElementById("stTdsSection").value = inv.tds_section || "none";
    document.getElementById("stLutExport").checked = Boolean(inv.lut_export);
    document.getElementById("stNotes").value = inv.notes || "";
    state.lineItems = (inv.line_items || []).map((it) => Object.assign({}, it));
    if (!state.lineItems.length) {
      state.lineItems = [{ description: inv.milestone_label || "Item", qty: 1, rate: inv.subtotal_inr || 0, amount: inv.subtotal_inr || 0 }];
    }
    renderLineItemsEditor();
    syncLivePreview();
    toggleView("studio");
  }

  async function saveStudioInvoice(targetStatus, openPdfAfter) {
    const payload = buildStudioPayload(targetStatus);
    const url = state.editingId ? `/api/finance/invoices/${state.editingId}` : "/api/finance/invoices";
    const method = state.editingId ? "PUT" : "POST";
    const res = await fetch(url, { method, headers: csrfHeaders(), body: JSON.stringify(payload) });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || "Could not save document.", "danger");
      return;
    }
    const saved = json.invoice;
    state.editingId = saved.id;
    document.getElementById("stBadgeNumber").textContent = saved.invoice_number;
    document.getElementById("stBadgeStatus").textContent = (saved.status || "issued").toUpperCase();
    await refreshLedgerFromServer();
    syncLivePreview();
    showToast(`${saved.invoice_number} saved.`, "success");
    if (openPdfAfter) {
      window.open(`/api/finance/invoices/${saved.id}/pdf`, "_blank");
    }
  }

  // Event listeners for Studio buttons & live inputs
  document.getElementById("btnCreateInvoice")?.addEventListener("click", () => {
    resetStudioForm();
    toggleView("studio");
  });
  document.getElementById("btnBackToLedger")?.addEventListener("click", () => toggleView("ledger"));
  document.getElementById("btnStudioReset")?.addEventListener("click", () => resetStudioForm());
  document.getElementById("btnStudioSaveDraft")?.addEventListener("click", () => saveStudioInvoice("draft", false));
  document.getElementById("btnStudioIssueOfficial")?.addEventListener("click", () => saveStudioInvoice("issued", true));
  document.getElementById("btnStudioPrintPdf")?.addEventListener("click", () => {
    if (state.editingId) {
      window.open(`/api/finance/invoices/${state.editingId}/pdf`, "_blank");
    } else {
      window.print();
    }
  });

  document.getElementById("btnAddLineItem")?.addEventListener("click", () => {
    state.lineItems.push({ description: "", hsn_code: "85414011", uom: "Nos", qty: 1, rate: 0, amount: 0 });
    renderLineItemsEditor();
    syncLivePreview();
  });

  document.getElementById("stCatalogQuickPick")?.addEventListener("change", (evt) => {
    const pid = evt.target.value;
    if (!pid) return;
    const prod = (BOOT.products || []).find((p) => p.id === pid);
    if (prod) {
      state.lineItems.push({
        company_product_id: prod.id,
        description: prod.name,
        hsn_code: prod.hsn_code || "85414011",
        uom: prod.uom || "Nos",
        qty: 1,
        rate: Number(prod.sale_price_inr || 0),
        amount: Number(prod.sale_price_inr || 0),
      });
      renderLineItemsEditor();
      syncLivePreview();
    }
    evt.target.value = "";
  });

  document.getElementById("stCustomerSelect")?.addEventListener("change", (evt) => {
    const cid = evt.target.value;
    const cust = state.customers.find((c) => c.id === cid);
    if (!cust) return;
    document.getElementById("stClientName").value = cust.name || "";
    document.getElementById("stClientPhone").value = cust.phone || "";
    document.getElementById("stClientEmail").value = cust.email || "";
    document.getElementById("stClientGstin").value = cust.gstin || "";
    document.getElementById("stClientAddress").value = cust.address || "";
    syncLivePreview();
  });

  document.getElementById("stPresetSelect")?.addEventListener("change", (evt) => {
    const p = state.presets.find((x) => x.id === evt.target.value);
    if (p) {
      applyStationeryToForm(p);
      syncLivePreview();
    }
  });

  // Live preview bind on every input inside #secStudioView form pane
  secStudio?.querySelector(".studio-form-pane")?.addEventListener("input", syncLivePreview);
  secStudio?.querySelector(".studio-form-pane")?.addEventListener("change", syncLivePreview);

  // Zoom toolbar
  document.getElementById("stZoomGroup")?.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-zoom]");
    if (!btn) return;
    state.zoom = Number(btn.dataset.zoom || 0.70);
    previewEl.style.transform = `scale(${state.zoom})`;
    document.querySelectorAll("#stZoomGroup [data-zoom]").forEach((b) => {
      b.classList.remove("active", "btn-dark");
      b.classList.add("btn-light");
    });
    btn.classList.add("active", "btn-dark");
    btn.classList.remove("btn-light");
  });

  // Stationery overrides quick actions
  document.getElementById("btnStationeryFactoryReset")?.addEventListener("click", () => {
    applyStationeryToForm(state.letterheadConfig);
    syncLivePreview();
  });
  document.getElementById("btnSaveStationeryDefault")?.addEventListener("click", async () => {
    const st = collectStationeryOverrides();
    const res = await fetch("/api/system/letterhead-config", {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(st),
    });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || "Requires Workspace Admin permission.", "danger");
      return;
    }
    state.letterheadConfig = json.config;
    showToast("Saved letterhead defaults for future invoices.", "success");
  });

  // -------------------------------------------------------------------------
  // MODAL 1: BRANDING PRESETS CRUD & FILE UPLOAD
  // -------------------------------------------------------------------------
  const presetModal = new bootstrap.Modal(document.getElementById("brandingPresetModal"));

  function openPresetModal(preset) {
    const p = preset || getDefaultPreset();
    document.getElementById("pmPresetId").value = preset ? preset.id : "";
    document.getElementById("presetModalTitle").textContent = preset ? `Edit Preset: ${preset.preset_name}` : "New Company Branding Preset";
    document.getElementById("pmPresetName").value = preset ? preset.preset_name : "";
    document.getElementById("pmIsDefault").checked = Boolean(preset && preset.is_default);
    document.getElementById("pmBrandName").value = p.brand_name || "";
    document.getElementById("pmLegalName").value = p.legal_name || "";
    document.getElementById("pmTagline").value = p.tagline || "";
    document.getElementById("pmGstin").value = p.gstin || "";
    document.getElementById("pmCin").value = p.cin || "";
    document.getElementById("pmAccentColor").value = p.accent_color || "#fc012e";
    document.getElementById("pmSecondaryColor").value = p.secondary_color || "#1b2432";
    document.getElementById("pmStateCode").value = p.state_code || "27-MH";
    document.getElementById("pmAddress").value = p.address || "";
    document.getElementById("pmPhone").value = p.phone || "";
    document.getElementById("pmWebsite").value = p.website || "";
    document.getElementById("pmEmail").value = p.email || "";
    document.getElementById("pmLogoUrl").value = p.logo_url || "";
    document.getElementById("pmWatermarkUrl").value = p.watermark_url || "";
    document.getElementById("pmBankName").value = p.bank_name || "";
    document.getElementById("pmAccountNumber").value = p.account_number || "";
    document.getElementById("pmIfsc").value = p.ifsc || "";
    document.getElementById("pmUpiVpa").value = p.upi_vpa || "";
    document.getElementById("pmSignatoryName").value = p.signatory_name || "";
    document.getElementById("pmFooterTagline").value = p.footer_tagline || "";
    presetModal.show();
  }

  async function uploadPresetAsset(fileInput, kind, targetInputId) {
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
      showToast(json.error || "Upload failed.", "danger");
      return;
    }
    document.getElementById(targetInputId).value = json.url;
    showToast("Image uploaded.", "success");
  }

  document.getElementById("pmLogoFile")?.addEventListener("change", (e) => uploadPresetAsset(e.target, "logo", "pmLogoUrl"));
  document.getElementById("pmWatermarkFile")?.addEventListener("change", (e) => uploadPresetAsset(e.target, "watermark", "pmWatermarkUrl"));

  document.getElementById("btnNewPreset")?.addEventListener("click", () => openPresetModal(null));
  document.getElementById("btnEditPreset")?.addEventListener("click", () => {
    const id = document.getElementById("stPresetSelect").value;
    const found = state.presets.find((p) => p.id === id);
    if (found) openPresetModal(found);
  });

  document.getElementById("btnSavePresetModal")?.addEventListener("click", async () => {
    const pid = document.getElementById("pmPresetId").value;
    const body = {
      preset_name: document.getElementById("pmPresetName").value.trim(),
      is_default: document.getElementById("pmIsDefault").checked,
      brand_name: document.getElementById("pmBrandName").value.trim(),
      legal_name: document.getElementById("pmLegalName").value.trim(),
      tagline: document.getElementById("pmTagline").value.trim(),
      gstin: document.getElementById("pmGstin").value.trim().toUpperCase(),
      cin: document.getElementById("pmCin").value.trim().toUpperCase(),
      accent_color: document.getElementById("pmAccentColor").value,
      secondary_color: document.getElementById("pmSecondaryColor").value,
      state_code: document.getElementById("pmStateCode").value,
      address: document.getElementById("pmAddress").value.trim(),
      phone: document.getElementById("pmPhone").value.trim(),
      website: document.getElementById("pmWebsite").value.trim(),
      email: document.getElementById("pmEmail").value.trim(),
      logo_url: document.getElementById("pmLogoUrl").value.trim(),
      watermark_url: document.getElementById("pmWatermarkUrl").value.trim(),
      bank_name: document.getElementById("pmBankName").value.trim(),
      account_number: document.getElementById("pmAccountNumber").value.trim(),
      ifsc: document.getElementById("pmIfsc").value.trim().toUpperCase(),
      upi_vpa: document.getElementById("pmUpiVpa").value.trim(),
      signatory_name: document.getElementById("pmSignatoryName").value.trim(),
      footer_tagline: document.getElementById("pmFooterTagline").value.trim(),
    };
    const url = pid ? `/api/finance/branding-presets/${pid}` : "/api/finance/branding-presets";
    const res = await fetch(url, { method: pid ? "PUT" : "POST", headers: csrfHeaders(), body: JSON.stringify(body) });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || "Could not save preset.", "danger");
      return;
    }
    const listRes = await fetch("/api/finance/branding-presets");
    if (listRes.ok) {
      state.presets = (await listRes.json()).presets || [];
    }
    renderPresetDropdown(json.preset.id);
    applyStationeryToForm(json.preset);
    syncLivePreview();
    presetModal.hide();
    showToast("Branding preset saved.", "success");
  });

  document.getElementById("btnSetDefaultPreset")?.addEventListener("click", async () => {
    const id = document.getElementById("stPresetSelect").value;
    if (!id) return;
    const res = await fetch(`/api/finance/branding-presets/${id}/default`, { method: "POST", headers: csrfHeaders(), body: "{}" });
    if (res.ok) {
      state.presets = (await (await fetch("/api/finance/branding-presets")).json()).presets || [];
      renderPresetDropdown(id);
      showToast("Default preset updated.", "success");
    }
  });

  document.getElementById("btnDeletePreset")?.addEventListener("click", async () => {
    const id = document.getElementById("stPresetSelect").value;
    if (!id) return;
    const res = await fetch(`/api/finance/branding-presets/${id}`, { method: "DELETE", headers: csrfHeaders() });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || "Cannot delete preset.", "danger");
      return;
    }
    state.presets = (await (await fetch("/api/finance/branding-presets")).json()).presets || [];
    const def = getDefaultPreset();
    renderPresetDropdown(def.id);
    applyStationeryToForm(def);
    syncLivePreview();
    showToast("Preset deleted.", "info");
  });

  // -------------------------------------------------------------------------
  // MODAL 2: RECORD PAYMENT
  // -------------------------------------------------------------------------
  const paymentModal = new bootstrap.Modal(document.getElementById("recordPaymentModal"));

  function openPaymentModal(inv) {
    document.getElementById("payInvId").value = inv.id;
    document.getElementById("payModalInvNo").textContent = inv.invoice_number;
    document.getElementById("payAmount").value = String(inv.balance_due_inr || inv.total_amount_inr || 0);
    document.getElementById("payDate").value = todayIso();
    document.getElementById("payRef").value = "";
    document.getElementById("payNotes").value = "";
    const tdsEl = document.getElementById("payTdsDeducted");
    if (tdsEl) tdsEl.value = "0";
    paymentModal.show();
  }

  document.getElementById("btnSubmitPaymentModal")?.addEventListener("click", async () => {
    const invId = document.getElementById("payInvId").value;
    const bankEl = document.getElementById("payBankAccountId");
    const tdsEl = document.getElementById("payTdsDeducted");
    const res = await fetch(`/api/finance/invoices/${invId}/payments`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        amount_inr: document.getElementById("payAmount").value,
        payment_date: document.getElementById("payDate").value,
        payment_mode: document.getElementById("payMode").value,
        bank_account_id: bankEl ? bankEl.value : "",
        tds_deducted_inr: tdsEl ? tdsEl.value : "0",
        reference_no: document.getElementById("payRef").value,
        notes: document.getElementById("payNotes").value,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      showToast(json.error || "Payment failed.", "danger");
      return;
    }
    paymentModal.hide();
    await refreshLedgerFromServer();
    showToast(`Receipt ${json.receipt.receipt_number} recorded.`, "success");
  });

  // -------------------------------------------------------------------------
  // MODAL 3: SHARE NOTICE / WHATSAPP
  // -------------------------------------------------------------------------
  const shareModal = new bootstrap.Modal(document.getElementById("shareNoticeModal"));

  function openShareModal(inv) {
    const f = window.SwaffyUI.formatInr;
    const cs = inv.client_snapshot || {};
    const st = inv.stationery_snapshot || state.letterheadConfig || {};
    const msg = [
      `Dear ${inv.client_name},`,
      `Greetings from ${st.legal_name || st.brand_name || "Our Team"}.`,
      `${inv.doc_type_title || "Invoice"} #${inv.invoice_number} for ${inv.milestone_label}`,
      `Total Amount: INR ${f(inv.total_amount_inr)} | Balance Due: INR ${f(inv.balance_due_inr)}`,
      inv.due_date ? `Due Date: ${inv.due_date}` : "",
      st.upi_vpa ? `Pay via UPI: ${st.upi_vpa}` : "",
      `Download Official PDF: ${window.location.origin}/api/finance/invoices/${inv.id}/pdf`,
    ].filter(Boolean).join("\n");

    document.getElementById("shareNoticeText").value = msg;
    const digits = String(cs.phone || "").replace(/\D+/g, "");
    const phoneParam = digits.length === 10 ? `91${digits}` : digits;
    document.getElementById("btnShareWhatsapp").href = `https://wa.me/${phoneParam}?text=${encodeURIComponent(msg)}`;
    shareModal.show();
  }

  async function voidInvoiceFromLedger(inv) {
    if (!window.confirm(`Void document ${inv.invoice_number}? This reverses its GL entry and cannot be undone.`)) return;
    const res = await fetch(`/api/finance/invoices/${inv.id}/void`, { method: "POST", headers: csrfHeaders(), body: "{}" });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      await refreshLedgerFromServer();
      showToast(`${inv.invoice_number} voided.`, "warning");
    } else {
      showToast(json.error || "Cannot void document.", "danger");
    }
  }

  async function deleteInvoiceFromLedger(inv) {
    if (!window.confirm(`Delete document ${inv.invoice_number}?`)) return;
    const res = await fetch(`/api/finance/invoices/${inv.id}`, { method: "DELETE", headers: csrfHeaders() });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      await refreshLedgerFromServer();
      showToast(`${inv.invoice_number} deleted.`, "info");
    } else {
      showToast(json.error || "Cannot delete document.", "danger");
    }
  }

  // -------------------------------------------------------------------------
  // MODAL 4: AUDIT TRAIL
  // -------------------------------------------------------------------------
  const auditModal = new bootstrap.Modal(document.getElementById("auditTrailModal"));
  document.getElementById("btnOpenAuditModal")?.addEventListener("click", async () => {
    const tbody = document.getElementById("auditTrailTbody");
    tbody.textContent = "";
    const res = await fetch("/api/finance/audit-logs");
    if (res.ok) {
      const logs = (await res.json()).logs || [];
      logs.forEach((l) => {
        const tr = document.createElement("tr");
        const c1 = document.createElement("td");
        c1.className = "font-mono text-muted";
        c1.textContent = (l.created_at || "").slice(0, 19).replace("T", " ");
        const c2 = document.createElement("td");
        c2.textContent = l.actor_email || "-";
        const c3 = document.createElement("td");
        const b = document.createElement("span");
        b.className = "badge text-bg-secondary text-uppercase";
        b.textContent = l.action;
        c3.appendChild(b);
        const c4 = document.createElement("td");
        c4.textContent = l.summary;
        tr.append(c1, c2, c3, c4);
        tbody.appendChild(tr);
      });
    }
    auditModal.show();
  });

  // Initial Boot
  renderKpis(state.kpis);
  renderLedgerRows(state.invoices);
  if (BOOT.editInvoiceId) {
    openInvoiceInStudio(BOOT.editInvoiceId);
  } else if (BOOT.initialMode === "studio") {
    resetStudioForm();
    toggleView("studio");
  }
});

