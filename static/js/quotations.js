document.addEventListener("DOMContentLoaded", () => {
  "use strict";

  // Product quick-fill into Line Item inputs
  const prodSelect = document.getElementById("quote-product-select");
  if (prodSelect) {
    prodSelect.addEventListener("change", () => {
      const opt = prodSelect.options[prodSelect.selectedIndex];
      if (!opt || !opt.value) return;
      const setVal = (id, attr) => {
        const el = document.getElementById(id);
        if (el && opt.dataset[attr] !== undefined) el.value = opt.dataset[attr];
      };
      setVal("quote-item-name", "name");
      setVal("quote-item-hsn", "hsn");
      setVal("quote-item-unit", "unit");
      setVal("quote-item-price", "price");
      setVal("quote-item-gst", "gst");
    });
  }

  // Branding preset selector in Quotation Studio Card 0
  const presetsJsonEl = document.getElementById("quoteStudioPresetsJson");
  const presetSel = document.getElementById("stQuotePresetSelect");
  const presetsList = presetsJsonEl ? JSON.parse(presetsJsonEl.textContent || "[]") : [];
  if (presetSel && presetsList.length) {
    presetSel.textContent = "";
    presetsList.forEach((p) => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.preset_name + (p.is_default ? " (Default)" : "");
      presetSel.appendChild(opt);
    });
    const def = presetsList.find((p) => p.is_default) || presetsList[0];
    if (def) presetSel.value = def.id;
  }

  // Live A4 Quotation Studio Preview synchronization
  const preview = document.getElementById("quote-live-preview");
  if (preview) {
    const $ = (id) => document.getElementById(id);
    const fmtInr = (num) => {
      const n = Number(num || 0);
      if (Number.isNaN(n)) return "\u20B90.00";
      return "\u20B9" + n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    const bindText = (inpId, outId, fallback = "") => {
      const inp = $(inpId);
      const out = $(outId);
      if (!inp || !out) return;
      inp.addEventListener("input", () => {
        out.textContent = inp.value.trim() || fallback;
      });
    };

    bindText("inp-comp-name", "lp-comp-name", "Solar EPC");
    bindText("inp-comp-name", "lp-sig-comp", "Solar EPC");
    bindText("inp-comp-name", "qThumbBrand", "Solar EPC");
    bindText("inp-q-title", "lp-q-title", "Solar Proposal");
    bindText("inp-q-cap", "lp-q-cap", "0");
    $("inp-q-cap")?.addEventListener("input", () => {
      const kw = parseFloat($("inp-q-cap").value || "0") || 0;
      if ($("lp-q-yield")) $("lp-q-yield").textContent = "~" + Math.round(kw * 1450).toLocaleString("en-IN") + " kWh/yr";
    });
    bindText("inp-cust-name", "lp-cust-name", "");

    const syncCompMeta = () => {
      const addr = ["inp-comp-addr", "inp-comp-city", "inp-comp-state", "inp-comp-pin"]
        .map((id) => ($(id) ? $(id).value.trim() : ""))
        .filter(Boolean)
        .join(", ");
      if ($("lp-comp-addr")) $("lp-comp-addr").textContent = addr;

      const meta = [];
      const gst = $("inp-comp-gstin")?.value.trim();
      const ph = $("inp-comp-phone")?.value.trim();
      const em = $("inp-comp-email")?.value.trim();
      if (gst) meta.push("GSTIN: " + gst);
      if (ph) meta.push(ph);
      if (em) meta.push(em);
      if ($("lp-comp-meta")) $("lp-comp-meta").textContent = meta.join(" | ");
      if ($("qThumbGstin")) $("qThumbGstin").textContent = "GSTIN: " + (gst || "-");

      const sigN = $("inp-sig-name")?.value.trim() || "";
      const sigD = $("inp-sig-desig")?.value.trim() || "";
      if ($("lp-sig-name")) $("lp-sig-name").textContent = sigN;
      if ($("lp-sig-desig")) $("lp-sig-desig").textContent = sigD;
      if ($("lp-sig-wrap")) $("lp-sig-wrap").style.display = sigN ? "flex" : "none";
    };
    ["inp-comp-addr", "inp-comp-city", "inp-comp-state", "inp-comp-pin", "inp-comp-gstin", "inp-comp-phone", "inp-comp-email", "inp-sig-name", "inp-sig-desig"].forEach((id) => {
      $(id)?.addEventListener("input", syncCompMeta);
    });

    const syncAccentColor = (hexVal) => {
      if ($("lp-accent-bar")) $("lp-accent-bar").style.backgroundColor = hexVal;
      if ($("lp-doc-tag")) $("lp-doc-tag").style.color = hexVal;
      if ($("lp-corner-accent")) $("lp-corner-accent").setAttribute("fill", hexVal);
      if ($("lp-footer-accent")) $("lp-footer-accent").setAttribute("fill", hexVal);
      if ($("qThumbAccent")) {
        $("qThumbAccent").style.backgroundColor = hexVal;
        $("qThumbAccent").textContent = hexVal;
      }
    };

    const colorInp = $("inp-primary-color");
    if (colorInp) {
      colorInp.addEventListener("input", () => syncAccentColor(colorInp.value));
    }

    const logoImg = $("lp-logo");
    const thumbImg = $("qThumbLogo");
    const logoFileInp = $("inp-logo-file");
    const logoUrlInp = $("inp-logo-url");
    const updateLogoUrl = (url) => {
      if (logoImg) {
        if (url) {
          logoImg.src = url;
          logoImg.style.display = "block";
        } else {
          logoImg.style.display = "none";
        }
      }
      if (thumbImg) {
        if (url) {
          thumbImg.src = url;
          thumbImg.classList.remove("d-none");
        } else {
          thumbImg.classList.add("d-none");
        }
      }
    };

    if (logoFileInp) {
      logoFileInp.addEventListener("change", () => {
        const file = logoFileInp.files && logoFileInp.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (ev) => updateLogoUrl(ev.target.result);
        reader.readAsDataURL(file);
      });
    }
    if (logoUrlInp) {
      logoUrlInp.addEventListener("input", () => {
        const u = logoUrlInp.value.trim();
        if (u.startsWith("https://") || u.startsWith("/static/")) {
          updateLogoUrl(u);
        } else if (!u) {
          updateLogoUrl("");
        }
      });
    }

    // Apply Preset button copies preset fields into Card 0 form & updates live preview
    document.getElementById("btnApplyQuotePreset")?.addEventListener("click", () => {
      if (!presetSel) return;
      const p = presetsList.find((x) => x.id === presetSel.value);
      if (!p) return;
      const setInp = (id, val) => {
        const el = $(id);
        if (el && val !== undefined && val !== null) el.value = val;
      };
      setInp("inp-comp-name", p.legal_name || p.brand_name || "");
      setInp("inp-comp-gstin", p.gstin || "");
      setInp("inp-comp-email", p.email || "");
      setInp("inp-comp-phone", p.phone || "");
      setInp("inp-comp-addr", p.address || "");
      setInp("inp-sig-name", p.signatory_name || "");
      setInp("inp-sig-desig", p.signatory_designation || "");
      if (p.logo_url) {
        setInp("inp-logo-url", p.logo_url);
        updateLogoUrl(p.logo_url);
      }
      if (p.accent_color) {
        setInp("inp-primary-color", p.accent_color);
        syncAccentColor(p.accent_color);
      }
      if ($("lp-comp-name")) $("lp-comp-name").textContent = p.legal_name || p.brand_name || "Solar EPC";
      if ($("lp-sig-comp")) $("lp-sig-comp").textContent = p.legal_name || p.brand_name || "Solar EPC";
      if ($("qThumbBrand")) $("qThumbBrand").textContent = p.legal_name || p.brand_name || "Solar EPC";
      syncCompMeta();
    });

    const syncCustMeta = () => {
      const parts = ["inp-cust-phone", "inp-cust-email", "inp-cust-addr"]
        .map((id) => ($(id) ? $(id).value.trim() : ""))
        .filter(Boolean);
      const gst = $("inp-cust-gstin")?.value.trim();
      if (gst) parts.push("GSTIN: " + gst);
      if ($("lp-cust-meta")) $("lp-cust-meta").textContent = parts.join(" | ");
    };
    ["inp-cust-phone", "inp-cust-email", "inp-cust-addr", "inp-cust-gstin"].forEach((id) => {
      $(id)?.addEventListener("input", syncCustMeta);
    });

    $("inp-q-valid")?.addEventListener("input", () => {
      const v = $("inp-q-valid").value.trim();
      if ($("lp-q-valid")) $("lp-q-valid").textContent = v;
      if ($("lp-q-valid-wrap")) $("lp-q-valid-wrap").style.display = v ? "block" : "none";
    });
    $("inp-q-notes")?.addEventListener("input", () => {
      const v = $("inp-q-notes").value;
      if ($("lp-q-notes")) $("lp-q-notes").textContent = v;
      if ($("lp-notes-wrap")) $("lp-notes-wrap").style.display = v.trim() ? "block" : "none";
    });
    $("inp-q-terms")?.addEventListener("input", () => {
      const v = $("inp-q-terms").value;
      if ($("lp-q-terms")) $("lp-q-terms").textContent = v;
      if ($("lp-terms-wrap")) $("lp-terms-wrap").style.display = v.trim() ? "block" : "none";
    });

    // Live commercial totals + Indian amount in words recalculation
    const baseSub = parseFloat(preview.dataset.subtotal || "0") || 0;
    const baseTax = parseFloat(preview.dataset.rawTax || "0") || 0;
    const syncTotals = () => {
      const discRaw = Math.max(0, parseFloat($("inp-q-discount")?.value || "0") || 0);
      const disc = Math.min(baseSub, discRaw);
      const taxable = Math.max(0, baseSub - disc);
      const ratio = baseSub > 0 ? taxable / baseSub : 1;
      const tax = baseTax * ratio;
      const grand = taxable + tax;
      const suby = Math.min(grand, Math.max(0, parseFloat($("inp-q-subsidy")?.value || "0") || 0));
      const net = Math.max(0, grand - suby);
      const taxMode = $("inp-q-taxmode")?.value || "intra_state_cgst_sgst";

      if ($("lp-fin-disc")) $("lp-fin-disc").textContent = fmtInr(disc);
      if (taxMode === "inter_state_igst") {
        if ($("lp-row-cgst")) $("lp-row-cgst").style.display = "none";
        if ($("lp-row-sgst")) $("lp-row-sgst").style.display = "none";
        if ($("lp-row-igst")) $("lp-row-igst").style.display = "";
        if ($("lp-fin-igst")) $("lp-fin-igst").textContent = fmtInr(tax);
      } else {
        if ($("lp-row-cgst")) $("lp-row-cgst").style.display = "";
        if ($("lp-row-sgst")) $("lp-row-sgst").style.display = "";
        if ($("lp-row-igst")) $("lp-row-igst").style.display = "none";
        const half = Math.round((tax / 2) * 100) / 100;
        if ($("lp-fin-cgst")) $("lp-fin-cgst").textContent = fmtInr(half);
        if ($("lp-fin-sgst")) $("lp-fin-sgst").textContent = fmtInr(tax - half);
      }
      if ($("lp-fin-grand")) $("lp-fin-grand").textContent = fmtInr(grand);
      if ($("lp-fin-suby")) $("lp-fin-suby").textContent = fmtInr(suby);
      if ($("lp-fin-net")) $("lp-fin-net").textContent = fmtInr(net);
      if ($("lp-amt-words") && window.SwaffyLetterhead) {
        $("lp-amt-words").textContent = window.SwaffyLetterhead.amountInWordsInr(net);
      }

      document.querySelectorAll(".lp-milestone-row").forEach((row) => {
        const pct = parseFloat(row.dataset.pct || "0") || 0;
        const amtEl = row.querySelector(".lp-milestone-amt");
        if (amtEl) amtEl.textContent = fmtInr((net * pct) / 100);
      });
    };
    ["inp-q-discount", "inp-q-subsidy", "inp-q-taxmode"].forEach((id) => {
      $(id)?.addEventListener("input", syncTotals);
      $(id)?.addEventListener("change", syncTotals);
    });

    // Zoom toolbar (60%, 70%, 85%, 100%) & Pre-Printed stationery toggle
    document.getElementById("qZoomGroup")?.addEventListener("click", (evt) => {
      const btn = evt.target.closest("[data-zoom]");
      if (!btn) return;
      const z = Number(btn.dataset.zoom || 0.70);
      preview.style.transform = `scale(${z})`;
      document.querySelectorAll("#qZoomGroup [data-zoom]").forEach((b) => {
        b.classList.remove("active", "btn-dark");
        b.classList.add("btn-light");
      });
      btn.classList.add("active", "btn-dark");
      btn.classList.remove("btn-light");
    });

    document.getElementById("qPreprintedToggle")?.addEventListener("change", (evt) => {
      const hide = evt.target.checked;
      if ($("lp-vector-header")) $("lp-vector-header").style.visibility = hide ? "hidden" : "visible";
      if ($("lp-vector-footer")) $("lp-vector-footer").style.visibility = hide ? "hidden" : "visible";
    });
  }

  // Public customer proposal response form
  const respForm = document.getElementById("public-proposal-response-form");
  if (respForm) {
    respForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const box = document.getElementById("public-response-status");
      const token = respForm.dataset.token;
      const payload = {
        responseType: respForm.querySelector("[name=responseType]").value,
        responderName: respForm.querySelector("[name=responderName]").value,
        responderComment: respForm.querySelector("[name=responderComment]").value,
      };
      try {
        const res = await fetch(`/api/public/proposals/${encodeURIComponent(token)}/respond`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await res.json();
        box.textContent = "";
        const div = document.createElement("div");
        if (!res.ok) {
          div.className = "alert alert-danger";
          div.textContent = data.error || "Could not submit response.";
          box.appendChild(div);
          return;
        }
        div.className = "alert alert-success";
        div.textContent = `Thank you! Your response (${data.responseType}) was recorded.`;
        box.appendChild(div);
        setTimeout(() => window.location.reload(), 900);
      } catch {
        box.textContent = "";
        const div = document.createElement("div");
        div.className = "alert alert-danger";
        div.textContent = "Network error. Please retry.";
        box.appendChild(div);
      }
    });
  }

  // NEW QUOTATION STUDIO (/quotations/new) Live WYSIWYG Preview & Line Items Editor
  const nqBootEl = document.getElementById("newQuoteStudioBootstrap");
  const nqPreview = document.getElementById("newQuoteLivePreview");
  const nqForm = document.getElementById("newQuoteStudioForm");
  if (nqBootEl && nqPreview && nqForm) {
    const $ = (id) => document.getElementById(id);
    const NQ_BOOT = JSON.parse(nqBootEl.textContent || "{}");
    const nqPresets = NQ_BOOT.presets || [];
    const nqLeads = NQ_BOOT.leads || [];
    let nqStationery = Object.assign({}, NQ_BOOT.letterheadConfig || {});
    let nqPreprinted = false;
    let nqItems = (Array.isArray(NQ_BOOT.prefillItems) && NQ_BOOT.prefillItems.length)
      ? NQ_BOOT.prefillItems
      : [{ item_name: "3 kW On-Grid Solar PV System Package", hsn_code: "85414300", unit_of_measure: "set", quantity: 1, unit_price_inr: 185000, gst_rate_pct: 8.9 }];

    const nqPresetSel = $("nqPresetSelect");
    if (nqPresetSel) {
      nqPresetSel.textContent = "";
      nqPresets.forEach((p) => {
        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = p.preset_name + (p.is_default ? " (Default)" : "");
        nqPresetSel.appendChild(opt);
      });
      const def = nqPresets.find((p) => p.is_default) || nqPresets[0];
      if (def) {
        nqPresetSel.value = def.id;
      }
    }

    const syncNqStationeryInputs = (st) => {
      if ($("nqLegalName")) $("nqLegalName").value = st.legal_name || "";
      if ($("nqGstin")) $("nqGstin").value = st.gstin || "";
      if ($("nqPhone")) $("nqPhone").value = st.phone || "";
      if ($("nqEmail")) $("nqEmail").value = st.email || "";
      if ($("nqAddress")) $("nqAddress").value = st.address || "";
      if ($("nqLogoUrl")) $("nqLogoUrl").value = st.logo_url || "";
      if ($("nqAccentColor")) $("nqAccentColor").value = st.accent_color || "#0085fe";
      if ($("nqThumbBrand")) $("nqThumbBrand").textContent = st.legal_name || st.brand_name || "-";
      if ($("nqThumbGstin")) $("nqThumbGstin").textContent = "GSTIN: " + (st.gstin || "-");
      if ($("nqThumbAccent")) {
        $("nqThumbAccent").textContent = st.accent_color || "#0085fe";
        $("nqThumbAccent").style.backgroundColor = st.accent_color || "#0085fe";
      }
      const tImg = $("nqThumbLogo");
      if (tImg) {
        if (st.logo_url) {
          tImg.src = st.logo_url;
          tImg.classList.remove("d-none");
        } else {
          tImg.classList.add("d-none");
        }
      }
    };
    syncNqStationeryInputs(nqStationery);

    const renderNqItemsEditor = () => {
      const tbody = $("nqItemsTbody");
      if (!tbody) return;
      tbody.textContent = "";
      nqItems.forEach((it, idx) => {
        const tr = document.createElement("tr");

        const tdName = document.createElement("td");
        const inName = document.createElement("input");
        inName.type = "text";
        inName.className = "form-control form-control-sm";
        inName.value = it.item_name || "";
        inName.addEventListener("input", () => {
          nqItems[idx].item_name = inName.value;
          renderNqPreview();
        });
        tdName.appendChild(inName);

        const tdQty = document.createElement("td");
        const inQty = document.createElement("input");
        inQty.type = "number";
        inQty.step = "0.01";
        inQty.min = "0";
        inQty.className = "form-control form-control-sm text-end font-mono";
        inQty.value = it.quantity != null ? it.quantity : 1;
        tdQty.appendChild(inQty);

        const tdRate = document.createElement("td");
        const inRate = document.createElement("input");
        inRate.type = "number";
        inRate.step = "0.01";
        inRate.min = "0";
        inRate.className = "form-control form-control-sm text-end font-mono";
        inRate.value = it.unit_price_inr != null ? it.unit_price_inr : 0;
        tdRate.appendChild(inRate);

        const tdGst = document.createElement("td");
        const inGst = document.createElement("input");
        inGst.type = "number";
        inGst.step = "0.01";
        inGst.min = "0";
        inGst.className = "form-control form-control-sm text-end font-mono";
        inGst.value = it.gst_rate_pct != null ? it.gst_rate_pct : 12;
        tdGst.appendChild(inGst);

        const tdTot = document.createElement("td");
        tdTot.className = "text-end font-mono fw-semibold";
        const updateRow = () => {
          nqItems[idx].quantity = Math.max(0, Number(inQty.value || 0));
          nqItems[idx].unit_price_inr = Math.max(0, Number(inRate.value || 0));
          nqItems[idx].gst_rate_pct = Math.max(0, Number(inGst.value || 0));
          const sub = nqItems[idx].quantity * nqItems[idx].unit_price_inr;
          const tot = sub * (1 + nqItems[idx].gst_rate_pct / 100);
          tdTot.textContent = "\u20B9" + window.SwaffyUI.formatInr(tot);
          renderNqPreview();
        };
        const initSub = Number(inQty.value || 0) * Number(inRate.value || 0);
        tdTot.textContent = "\u20B9" + window.SwaffyUI.formatInr(initSub * (1 + Number(inGst.value || 0) / 100));
        inQty.addEventListener("input", updateRow);
        inRate.addEventListener("input", updateRow);
        inGst.addEventListener("input", updateRow);

        const tdDel = document.createElement("td");
        tdDel.className = "text-end";
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn btn-outline-danger btn-sm py-0 px-1";
        const ic = document.createElement("i");
        ic.className = "bi bi-x";
        delBtn.appendChild(ic);
        delBtn.addEventListener("click", () => {
          nqItems.splice(idx, 1);
          renderNqItemsEditor();
          renderNqPreview();
        });
        tdDel.appendChild(delBtn);

        tr.append(tdName, tdQty, tdRate, tdGst, tdTot, tdDel);
        tbody.appendChild(tr);
      });
    };

    const renderNqPreview = () => {
      if (!window.SwaffyLetterhead) return;
      const st = Object.assign({}, nqStationery, {
        legal_name: $("nqLegalName")?.value.trim() || nqStationery.legal_name,
        gstin: $("nqGstin")?.value.trim().toUpperCase() || "",
        phone: $("nqPhone")?.value.trim() || "",
        email: $("nqEmail")?.value.trim() || "",
        address: $("nqAddress")?.value.trim() || "",
        logo_url: $("nqLogoUrl")?.value.trim() || nqStationery.logo_url || "",
        accent_color: $("nqAccentColor")?.value || "#0085fe",
      });

      const sub = nqItems.reduce((acc, it) => acc + Number(it.quantity || 0) * Number(it.unit_price_inr || 0), 0);
      const rawTax = nqItems.reduce((acc, it) => acc + (Number(it.quantity || 0) * Number(it.unit_price_inr || 0) * Number(it.gst_rate_pct || 0)) / 100, 0);
      const disc = Math.min(sub, Math.max(0, Number($("nqDiscount")?.value || 0)));
      const taxable = Math.max(0, sub - disc);
      const tax = sub > 0 ? rawTax * (taxable / sub) : 0;
      const grand = taxable + tax;
      const subsidy = Math.min(grand, Math.max(0, Number($("nqSubsidy")?.value || 0)));
      const net = Math.max(0, grand - subsidy);
      const taxMode = $("nqTaxMode")?.value || "intra_state_cgst_sgst";
      const cgst = taxMode === "inter_state_igst" ? 0 : Math.round((tax / 2) * 100) / 100;
      const sgst = taxMode === "inter_state_igst" ? 0 : Math.round((tax - cgst) * 100) / 100;
      const igst = taxMode === "inter_state_igst" ? tax : 0;

      const doc = {
        invoice_number: "NEW-QT-DRAFT",
        doc_type: "quote",
        status: "draft",
        issue_date: new Date().toISOString().slice(0, 10),
        due_date: $("nqValidUntil")?.value || "15 Days",
        proposal_title: $("nqTitle")?.value.trim() || "Solar Rooftop Proposal",
        capacity_kw: Number($("nqCap")?.value || 3),
        segment: $("nqSegment")?.value || "residential",
        place_of_supply: st.state_code || "27-MH",
        client_name: $("nqCustName")?.value.trim() || "Customer Name",
        client_snapshot: {
          name: $("nqCustName")?.value.trim() || "Customer Name",
          phone: $("nqCustPhone")?.value.trim() || "-",
          email: $("nqCustEmail")?.value.trim() || "",
          gstin: $("nqCustGstin")?.value.trim().toUpperCase() || "",
          address: $("nqCustAddr")?.value.trim() || "-",
        },
        line_items: nqItems.map((it) => ({
          description: it.item_name || "Equipment Item",
          qty: Number(it.quantity || 0),
          rate: Number(it.unit_price_inr || 0),
          gst_pct: Number(it.gst_rate_pct || 12),
          amount: Math.round(Number(it.quantity || 0) * Number(it.unit_price_inr || 0) * 100) / 100,
        })),
        subtotal_inr: sub,
        discount_amount_inr: disc,
        gst_rate_pct: taxable > 0 ? Math.round((tax / taxable) * 10000) / 100 : 12,
        tax_mode: taxMode,
        cgst_inr: cgst,
        sgst_inr: sgst,
        igst_inr: igst,
        grand_total_inr: grand,
        subsidy_inr: subsidy,
        net_payable_inr: net,
        total_amount_inr: net,
        notes_text: $("nqNotes")?.value.trim() || "",
        terms_text: $("nqTerms")?.value.trim() || "",
      };

      window.SwaffyLetterhead.render(nqPreview, doc, st, { preprinted: nqPreprinted });
    };

    nqPresetSel?.addEventListener("change", () => {
      const p = nqPresets.find((x) => x.id === nqPresetSel.value);
      if (!p) return;
      nqStationery = Object.assign({}, nqStationery, p);
      if ($("newQuoteBrandingEdited")) $("newQuoteBrandingEdited").value = "1";
      syncNqStationeryInputs(nqStationery);
      renderNqPreview();
    });

    ["nqLegalName", "nqGstin", "nqPhone", "nqEmail", "nqAddress", "nqLogoUrl", "nqAccentColor"].forEach((id) => {
      $(id)?.addEventListener("input", () => {
        if ($("newQuoteBrandingEdited")) $("newQuoteBrandingEdited").value = "1";
      });
    });

    $("nqLogoFile")?.addEventListener("change", () => {
      const f = $("nqLogoFile").files && $("nqLogoFile").files[0];
      if (!f) return;
      const r = new FileReader();
      r.onload = (ev) => {
        nqStationery.logo_url = ev.target.result;
        if ($("newQuoteBrandingEdited")) $("newQuoteBrandingEdited").value = "1";
        renderNqPreview();
      };
      r.readAsDataURL(f);
    });

    $("nqLeadSelect")?.addEventListener("change", () => {
      const l = nqLeads.find((x) => x.id === $("nqLeadSelect").value);
      if (!l) return;
      if ($("nqCustName")) $("nqCustName").value = l.name;
      if ($("nqCustPhone")) $("nqCustPhone").value = l.phone;
      if ($("nqCustEmail")) $("nqCustEmail").value = l.email;
      if ($("nqCustGstin")) $("nqCustGstin").value = l.gstin;
      if ($("nqCustAddr")) $("nqCustAddr").value = l.address;
      if ($("nqSegment")) $("nqSegment").value = l.segment || "residential";
      if ($("nqCap")) $("nqCap").value = l.capacity || "3.00";
      if ($("nqTitle") && !$("nqTitle").value.trim()) $("nqTitle").value = `${l.name} Solar Proposal`;
      renderNqPreview();
    });

    $("btnNqAddItem")?.addEventListener("click", () => {
      nqItems.push({ item_name: "", hsn_code: "", unit_of_measure: "piece", quantity: 1, unit_price_inr: 0, gst_rate_pct: 12 });
      renderNqItemsEditor();
      renderNqPreview();
    });

    $("nqCatalogQuickPick")?.addEventListener("change", () => {
      const sel = $("nqCatalogQuickPick");
      const opt = sel.options[sel.selectedIndex];
      if (!opt || !opt.value) return;
      nqItems.push({
        company_product_id: opt.value,
        item_name: opt.dataset.name || "Product",
        hsn_code: opt.dataset.hsn || "",
        unit_of_measure: opt.dataset.unit || "piece",
        quantity: 1,
        unit_price_inr: Number(opt.dataset.price || 0),
        gst_rate_pct: Number(opt.dataset.gst || 12),
      });
      sel.value = "";
      renderNqItemsEditor();
      renderNqPreview();
    });

    $("nqZoomGroup")?.addEventListener("click", (evt) => {
      const btn = evt.target.closest("[data-zoom]");
      if (!btn) return;
      nqPreview.style.transform = `scale(${Number(btn.dataset.zoom || 0.70)})`;
      document.querySelectorAll("#nqZoomGroup [data-zoom]").forEach((b) => {
        b.classList.remove("active", "btn-dark");
        b.classList.add("btn-light");
      });
      btn.classList.add("active", "btn-dark");
      btn.classList.remove("btn-light");
    });

    $("nqPreprintedToggle")?.addEventListener("change", (evt) => {
      nqPreprinted = evt.target.checked;
      renderNqPreview();
    });

    $("btnNqDownloadPdf")?.addEventListener("click", async () => {
      try {
        const res = await fetch("/api/quotations/preview-pdf", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-TOKEN": window.SwaffyUI.getCsrfToken(),
          },
          body: JSON.stringify({
            title: $("nqTitle")?.value.trim() || "Solar Rooftop Proposal",
            segment: $("nqSegment")?.value || "residential",
            tax_mode: $("nqTaxMode")?.value || "intra_state_cgst_sgst",
            system_capacity_kw: $("nqCap")?.value || "3.00",
            discount_inr: $("nqDiscount")?.value || "0",
            subsidy_inr: $("nqSubsidy")?.value || "0",
            valid_until: $("nqValidUntil")?.value || "",
            customer_name: $("nqCustName")?.value.trim() || "Customer",
            customer_phone: $("nqCustPhone")?.value.trim() || "",
            customer_email: $("nqCustEmail")?.value.trim() || "",
            customer_gstin: $("nqCustGstin")?.value.trim().toUpperCase() || "",
            customer_address: $("nqCustAddr")?.value.trim() || "",
            customer_notes: $("nqNotes")?.value || "",
            terms_and_conditions: $("nqTerms")?.value || "",
            legal_name: $("nqLegalName")?.value.trim() || "",
            gstin: $("nqGstin")?.value.trim().toUpperCase() || "",
            contact_phone: $("nqPhone")?.value.trim() || "",
            contact_email: $("nqEmail")?.value.trim() || "",
            address: $("nqAddress")?.value.trim() || "",
            logo_url: $("nqLogoUrl")?.value.trim() || nqStationery.logo_url || "",
            primary_color: $("nqAccentColor")?.value || "#0f766e",
            line_items: nqItems,
          }),
        });
        if (res.ok) {
          const blob = await res.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "quotation_preview.pdf";
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          return;
        }
      } catch {}
      window.print();
    });

    nqForm.addEventListener("input", renderNqPreview);
    nqForm.addEventListener("change", renderNqPreview);
    nqForm.addEventListener("submit", () => {
      if ($("newQuoteLineItemsJson")) {
        $("newQuoteLineItemsJson").value = JSON.stringify(nqItems);
      }
    });

    renderNqItemsEditor();
    renderNqPreview();
  }
});
