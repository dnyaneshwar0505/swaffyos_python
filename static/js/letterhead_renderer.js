/**
 * Shared Official A4 Vector Letterhead HTML + SVG Renderer.
 * Renders clean non-overlapping Vector Header & Footer plus purpose-built layouts:
 *   - Billing / Tax Invoice / Proforma / Receipt / Credit Note
 *   - Solar Proposal / Quotation / Estimate (System KPIs, PREPARED FOR, Subsidy & Net Payable, Acceptance Signature)
 */
(function (global) {
  "use strict";

  const DOC_TITLES = {
    invoice: "TAX INVOICE",
    proforma: "PROFORMA INVOICE",
    receipt: "PAYMENT RECEIPT",
    credit_note: "CREDIT NOTE",
    estimate: "COST ESTIMATE",
    quote: "SOLAR PROPOSAL / QUOTATION",
  };

  function esc(val) {
    return String(val == null ? "" : val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function inr(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "0.00";
    return new Intl.NumberFormat("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(n);
  }

  function twoDigits(n) {
    const ones = [
      "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
      "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
      "Seventeen", "Eighteen", "Nineteen",
    ];
    const tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];
    if (n < 20) return ones[n] || "";
    return (tens[Math.floor(n / 10)] + (n % 10 ? " " + ones[n % 10] : "")).trim();
  }

  function threeDigits(n) {
    const ones = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"];
    if (n < 100) return twoDigits(n);
    const rem = n % 100;
    return ones[Math.floor(n / 100)] + " Hundred" + (rem ? " " + twoDigits(rem) : "");
  }

  function intToIndianWords(n) {
    if (n === 0) return "Zero";
    const parts = [];
    const crore = Math.floor(n / 10000000);
    let rem = n % 10000000;
    if (crore) parts.push(intToIndianWords(crore) + " Crore");
    const lakh = Math.floor(rem / 100000);
    rem = rem % 100000;
    if (lakh) parts.push(twoDigits(lakh) + " Lakh");
    const thousand = Math.floor(rem / 1000);
    rem = rem % 1000;
    if (thousand) parts.push(twoDigits(thousand) + " Thousand");
    if (rem) parts.push(threeDigits(rem));
    return parts.filter(Boolean).join(" ").trim();
  }

  function amountInWordsInr(amount) {
    const num = Math.abs(Number(amount || 0));
    const rounded = Math.round((Number.isFinite(num) ? num : 0) * 100);
    const rupees = Math.floor(rounded / 100);
    const paise = rounded % 100;
    const rw = intToIndianWords(rupees);
    if (paise > 0) return `${rw} Rupees and ${intToIndianWords(paise)} Paise Only`;
    return `${rw} Rupees Only`;
  }

  function buildHeaderAndFooter(st, accent, navy, preprinted) {
    const words = String(st.brand_name || st.legal_name || "Brand Studio").trim().split(/\s+/);
    const firstWord = words[0] || "BRAND";
    const restWords = words.slice(1).join(" ");
    const logoSrc = st.logo_url || "";

    const headerSvgHtml = preprinted
      ? `<div style="height: 112px;"></div>`
      : `
      <div style="position:relative; padding: 34px 34px 10px 34px;">
        <svg viewBox="0 0 320 26" width="280" height="24" style="position:absolute; top:0; right:0; pointer-events:none;" aria-hidden="true">
          <polygon points="46,0 320,0 320,26 84,26" fill="${esc(navy)}"></polygon>
          <polygon points="10,0 48,0 86,26 48,26" fill="${esc(accent)}"></polygon>
        </svg>

        <div style="display:flex; align-items:center; gap:16px; position:relative; z-index:2;">
          <div style="display:flex; align-items:center; gap:11px; flex:0 0 auto;">
            ${
              logoSrc
                ? `<img src="${esc(logoSrc)}" alt="Logo" style="width:50px;height:50px;object-fit:contain;border-radius:8px;border:1px solid #e2e8f0;background:#fff;padding:2px;" />`
                : `<div style="width:50px;height:50px;border-radius:8px;background:${esc(navy)};color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:1.05rem;border-bottom:3px solid ${esc(accent)};">${esc(firstWord.slice(0, 2).toUpperCase())}</div>`
            }
            <div>
              <div style="font-size:1.12rem;font-weight:800;line-height:1.1;letter-spacing:-0.01em;color:${esc(navy)};">
                ${esc(firstWord.toUpperCase())}${restWords ? ` <span style="color:${esc(accent)};">${esc(restWords.toUpperCase())}</span>` : ""}
              </div>
              <div style="font-size:0.53rem;letter-spacing:0.17em;text-transform:uppercase;color:#64748b;margin-top:3px;font-weight:600;">
                ${esc(st.tagline || "ENGINEERED ENERGY SYSTEMS")}
              </div>
            </div>
          </div>

          <div style="width:1px;height:44px;background:#cbd5e1;flex:0 0 1px;"></div>

          <div style="min-width:0;flex:1 1 auto;">
            <div style="font-size:0.78rem;font-weight:800;text-transform:uppercase;color:${esc(navy)};letter-spacing:0.02em;">
              ${esc(st.legal_name || "LEGAL ENTITY NAME")}
            </div>
            <div class="font-mono" style="font-size:0.64rem;color:#475569;margin-top:2px;">
              ${st.cin ? `CIN: <strong>${esc(st.cin)}</strong>` : ""}${st.cin && st.gstin ? " &nbsp;|&nbsp; " : ""}${st.gstin ? `GSTIN: <strong>${esc(st.gstin)}</strong>` : ""}
            </div>
            <div style="font-size:0.66rem;color:#475569;margin-top:2px;line-height:1.3;">
              <i class="bi bi-geo-alt-fill" style="color:${esc(accent)};"></i> ${esc(st.address || "-")}
            </div>
          </div>
        </div>

        <div style="display:flex;align-items:center;flex-wrap:wrap;gap:12px;margin-top:11px;padding-bottom:8px;border-bottom:3px solid ${esc(accent)};font-size:0.68rem;color:${esc(navy)};font-weight:600;">
          ${st.phone ? `<span><span style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;background:${esc(accent)};color:#fff;font-size:0.55rem;margin-right:4px;"><i class="bi bi-telephone-fill"></i></span>${esc(st.phone)}</span>` : ""}
          ${st.phone && st.website ? `<span style="color:#cbd5e1;">|</span>` : ""}
          ${st.website ? `<span><span style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;background:${esc(accent)};color:#fff;font-size:0.55rem;margin-right:4px;"><i class="bi bi-globe"></i></span>${esc(st.website)}</span>` : ""}
          ${(st.phone || st.website) && st.email ? `<span style="color:#cbd5e1;">|</span>` : ""}
          ${st.email ? `<span><span style="display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border-radius:50%;background:${esc(accent)};color:#fff;font-size:0.55rem;margin-right:4px;"><i class="bi bi-envelope-fill"></i></span>${esc(st.email)}</span>` : ""}
        </div>
      </div>`;

    const footerSvgHtml = preprinted
      ? `<div style="height:36px;"></div>`
      : `
      <div style="position:relative;height:36px;background:${esc(navy)};display:flex;align-items:center;justify-content:center;overflow:hidden;margin-top:auto;">
        <svg viewBox="0 0 260 36" width="220" height="36" style="position:absolute;right:0;top:0;" aria-hidden="true">
          <polygon points="44,0 260,0 260,36 0,36" fill="${esc(accent)}"></polygon>
        </svg>
        <div style="position:relative;z-index:2;color:#ffffff;font-size:0.64rem;font-weight:700;letter-spacing:0.2em;text-transform:uppercase;">
          ${esc(st.footer_tagline || "PEOPLE | NETWORKS | POSSIBILITIES")}
        </div>
      </div>`;

    return { headerSvgHtml, footerSvgHtml };
  }

  function renderQuotationProposalBody(doc, st, accent, navy) {
    const client = doc.client_snapshot || {};
    const items = Array.isArray(doc.line_items) && doc.line_items.length
      ? doc.line_items
      : [{ description: "Solar PV Equipment & Installation Package", qty: 1, rate: 0, gst_pct: 12, amount: 0 }];
    const milestones = Array.isArray(doc.payment_milestones) ? doc.payment_milestones : [];

    const docTitle = DOC_TITLES[doc.doc_type] || "SOLAR PROPOSAL / QUOTATION";
    const statusLabel = String(doc.status || "draft").replace(/_/g, " ").toUpperCase();
    const capKw = Number(doc.capacity_kw || 3);
    const estYield = Math.round(capKw * 1450).toLocaleString("en-IN");
    const segLabel = doc.segment === "commercial" ? "Commercial & Industrial" : "Residential Solar";
    const subsidy = Number(doc.subsidy_inr || 0);
    const grandTotal = Number(doc.grand_total_inr != null ? doc.grand_total_inr : doc.total_amount_inr || 0);
    const netPayable = Number(doc.net_payable_inr != null ? doc.net_payable_inr : Math.max(0, grandTotal - subsidy));
    const gstHalf = Number(doc.gst_rate_pct || 12) / 2;

    const taxRowsHtml = doc.tax_mode === "inter_state_igst"
      ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">IGST</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.igst_inr)}</td></tr>`
      : `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">CGST</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.cgst_inr)}</td></tr>
         <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">SGST</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.sgst_inr)}</td></tr>`;

    return `
      <div style="padding: 12px 34px 20px 34px; flex: 1 1 auto;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:10px;">
          <div style="font-size:1.22rem;font-weight:800;letter-spacing:0.02em;color:${esc(navy)};">${esc(docTitle)}</div>
          <div class="font-mono" style="font-size:0.92rem;font-weight:700;color:${esc(accent)};"># ${esc(doc.invoice_number || "QT-2026-DRAFT")}</div>
        </div>

        <!-- 4-Card Solar System Highlights Strip -->
        <div style="display:grid;grid-template-columns:repeat(4, 1fr);gap:8px;margin-bottom:12px;">
          <div style="border:1px solid #cbd5e1;border-top:3px solid ${esc(accent)};border-radius:5px;padding:6px 8px;background:#fff;">
            <div style="font-size:0.58rem;text-transform:uppercase;color:#64748b;font-weight:700;">System Size</div>
            <div class="font-mono" style="font-size:0.86rem;font-weight:800;color:${esc(navy)};">${esc(capKw.toFixed(2))} kW</div>
          </div>
          <div style="border:1px solid #cbd5e1;border-top:3px solid ${esc(navy)};border-radius:5px;padding:6px 8px;background:#fff;">
            <div style="font-size:0.58rem;text-transform:uppercase;color:#64748b;font-weight:700;">Est. Generation</div>
            <div class="font-mono" style="font-size:0.86rem;font-weight:800;color:${esc(navy)};">~${esc(estYield)} kWh/yr</div>
          </div>
          <div style="border:1px solid #cbd5e1;border-top:3px solid ${esc(navy)};border-radius:5px;padding:6px 8px;background:#fff;">
            <div style="font-size:0.58rem;text-transform:uppercase;color:#64748b;font-weight:700;">Segment</div>
            <div style="font-size:0.78rem;font-weight:700;color:${esc(navy)};">${esc(segLabel)}</div>
          </div>
          <div style="border:1px solid #cbd5e1;border-top:3px solid ${esc(accent)};border-radius:5px;padding:6px 8px;background:#fff;">
            <div style="font-size:0.58rem;text-transform:uppercase;color:#64748b;font-weight:700;">Valid Until</div>
            <div class="font-mono" style="font-size:0.80rem;font-weight:700;color:${esc(navy)};">${esc(doc.due_date || "15 Days")}</div>
          </div>
        </div>

        <!-- Prepared For | Proposal Details -->
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px;">
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;">
            <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:3px;">Prepared For</div>
            <div style="font-size:0.84rem;font-weight:700;color:${esc(navy)};">${esc(client.name || doc.client_name || "Prospective Customer")}</div>
            ${client.gstin ? `<div class="font-mono" style="font-size:0.67rem;color:#334155;">GSTIN: <strong>${esc(client.gstin)}</strong></div>` : ""}
            <div style="font-size:0.69rem;color:#475569;margin-top:2px;">${esc(client.address || "-")}</div>
            <div style="font-size:0.68rem;color:#475569;margin-top:2px;">Ph: ${esc(client.phone || "-")} ${client.email ? `| ${esc(client.email)}` : ""}</div>
          </div>
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;">
            <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:3px;">Proposal Details</div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.72rem;margin-bottom:2px;">
              <span>Proposal Title: <strong style="color:${esc(navy)};">${esc(doc.proposal_title || "Solar Proposal")}</strong></span>
              <span style="background:${esc(navy)};color:#fff;font-size:0.58rem;padding:1px 6px;border-radius:4px;font-weight:700;">${esc(statusLabel)}</span>
            </div>
            <div style="font-size:0.70rem;color:#334155;">Issued: <strong>${esc(doc.issue_date || "-")}</strong> &nbsp;|&nbsp; Tax: ${doc.tax_mode === "inter_state_igst" ? "IGST" : "CGST + SGST"}</div>
            <div style="font-size:0.70rem;color:#334155;margin-top:2px;">Offer Validity: <strong>${esc(doc.due_date || "15 days from issue")}</strong></div>
          </div>
        </div>

        <!-- 5-Column BOQ & Charges Table -->
        <table style="width:100%;border-collapse:collapse;margin-bottom:10px;">
          <thead>
            <tr style="background:${esc(navy)};color:#fff;">
              <th style="padding:6px 8px;font-size:0.66rem;text-transform:uppercase;letter-spacing:0.05em;text-align:left;">Equipment &amp; Installation Scope</th>
              <th style="padding:6px 8px;font-size:0.66rem;text-transform:uppercase;text-align:right;width:54px;">Qty</th>
              <th style="padding:6px 8px;font-size:0.66rem;text-transform:uppercase;text-align:right;width:96px;">Unit Rate</th>
              <th style="padding:6px 8px;font-size:0.66rem;text-transform:uppercase;text-align:right;width:52px;">GST</th>
              <th style="padding:6px 8px;font-size:0.66rem;text-transform:uppercase;text-align:right;width:106px;">Total</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map((it) => {
                const sub = Number(it.qty || 0) * Number(it.rate || 0);
                const gp = it.gst_pct != null ? Number(it.gst_pct) : Number(doc.gst_rate_pct || 12);
                const rowTot = it.line_total != null ? Number(it.line_total) : sub * (1 + gp / 100);
                return `
                  <tr>
                    <td style="padding:5px 8px;border:1px solid #cbd5e1;font-size:0.72rem;color:#1e293b;">${esc(it.description)}</td>
                    <td class="font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;font-size:0.72rem;text-align:right;">${esc(it.qty)}</td>
                    <td class="font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;font-size:0.72rem;text-align:right;">&#8377;${inr(it.rate)}</td>
                    <td class="font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;font-size:0.72rem;text-align:right;">${esc(gp)}%</td>
                    <td class="font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;font-size:0.72rem;text-align:right;font-weight:600;">&#8377;${inr(rowTot)}</td>
                  </tr>`;
              })
              .join("")}
          </tbody>
        </table>

        <!-- Payment Schedule / Milestones Left | Quotation Commercial Summary Right -->
        <div style="display:grid;grid-template-columns:1.1fr 0.9fr;gap:12px;margin-bottom:10px;align-items:stretch;">
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;font-size:0.69rem;color:#334155;line-height:1.45;">
            <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:4px;">Payment Schedule &amp; Milestones</div>
            ${
              milestones.length
                ? milestones
                    .map(
                      (m) =>
                        `<div style="display:flex;justify-content:space-between;padding:2px 0;border-bottom:1px dashed #e2e8f0;"><span>${esc(m.label)} (${esc(m.percentage)}%)</span><strong class="font-mono">&#8377;${inr((netPayable * Number(m.percentage || 0)) / 100)}</strong></div>`
                    )
                    .join("")
                : `<div>1. 30% Booking &amp; Design Approval</div>
                   <div>2. 60% Against Material Dispatch</div>
                   <div>3. 10% Commissioning &amp; Net Metering</div>`
            }
            ${
              st.bank_name
                ? `<div style="margin-top:6px;padding-top:5px;border-top:1px solid #cbd5e1;font-size:0.65rem;color:#475569;">
                     <strong>Bank:</strong> ${esc(st.bank_name)} | A/C: <span class="font-mono">${esc(st.account_number || "-")}</span> | IFSC: <span class="font-mono">${esc(st.ifsc || "-")}</span>
                   </div>`
                : ""
            }
          </div>

          <table style="width:100%;border-collapse:collapse;font-size:0.71rem;">
            <tbody>
              <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">Subtotal (Excl. GST)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.subtotal_inr)}</td></tr>
              ${Number(doc.discount_amount_inr || 0) > 0 ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">Special Discount</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">- &#8377;${inr(doc.discount_amount_inr)}</td></tr>` : ""}
              ${taxRowsHtml}
              <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;font-weight:700;">Grand Total (Incl. GST)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;font-weight:700;">&#8377;${inr(grandTotal)}</td></tr>
              ${subsidy > 0 ? `<tr style="background:#ecfdf5;color:#065f46;font-weight:600;"><td style="padding:4px 8px;border:1px solid #cbd5e1;">Indicative Subsidy (-)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">- &#8377;${inr(subsidy)}</td></tr>` : ""}
              <tr style="background:#f1f5f9;color:${esc(accent)};font-weight:800;border-left:3px solid ${esc(accent)};"><td style="padding:5px 8px;border:1px solid #cbd5e1;">Net Customer Payable</td><td class="text-end font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;">&#8377;${inr(netPayable)}</td></tr>
            </tbody>
          </table>
        </div>

        <div style="border:1px solid #cbd5e1;border-radius:6px;padding:6px 10px;background:#f8fafc;font-size:0.70rem;font-weight:700;color:${esc(navy)};margin-bottom:8px;">
          Net Investment in Words: <span style="font-weight:500;">${esc(amountInWordsInr(netPayable))}</span>
        </div>

        ${
          doc.notes_text || doc.terms_text
            ? `<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:8px;font-size:0.66rem;color:#475569;">
                 <div style="border:1px solid #e2e8f0;border-radius:5px;padding:6px 8px;background:#fff;">
                   <div style="font-weight:700;color:${esc(navy)};margin-bottom:2px;">Scope Notes</div>
                   <div style="white-space:pre-line;">${esc(doc.notes_text || "Includes supply, structure, DC/AC cabling & commissioning.")}</div>
                 </div>
                 <div style="border:1px solid #e2e8f0;border-radius:5px;padding:6px 8px;background:#fff;">
                   <div style="font-weight:700;color:${esc(navy)};margin-bottom:2px;">Terms &amp; Warranty</div>
                   <div style="white-space:pre-line;">${esc(doc.terms_text || "25-Year performance warranty on solar modules. Subject to site net-metering approval.")}</div>
                 </div>
               </div>`
            : ""
        }

        <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:20px;font-size:0.68rem;color:#64748b;">
          <div>
            <div style="font-weight:700;color:${esc(navy)};">Customer Acceptance</div>
            <div style="margin-top:16px;border-top:1px dashed #94a3b8;padding-top:2px;min-width:160px;">Signature &amp; Date</div>
          </div>
          <div style="text-align:right;color:${esc(navy)};">
            <div style="font-weight:700;">For ${esc(st.legal_name || "")}</div>
            <div style="margin-top:16px;font-weight:600;">${esc(st.signatory_name || "Authorized Signatory")}</div>
            <div style="font-size:0.62rem;color:#64748b;">${esc(st.signatory_designation || "Authorized Signatory")}</div>
          </div>
        </div>
      </div>`;
  }

  function renderInvoiceBody(doc, st, accent, navy) {
    const client = doc.client_snapshot || {};
    const items = Array.isArray(doc.line_items) && doc.line_items.length
      ? doc.line_items
      : [{ description: "Service / Equipment Scope", qty: 1, rate: 0, amount: 0 }];

    const docTitle = DOC_TITLES[doc.doc_type] || "TAX INVOICE";
    const statusLabel = String(doc.status || "draft").replace(/_/g, " ").toUpperCase();
    const gstHalf = Number(doc.gst_rate_pct || 0) / 2;

    const taxRowsHtml = doc.lut_export
      ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">GST (LUT Export 0%)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;0.00</td></tr>`
      : doc.tax_mode === "inter_state_igst"
      ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">IGST (${esc(doc.gst_rate_pct)}%)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.igst_inr)}</td></tr>`
      : `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">CGST (${esc(gstHalf)}%)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.cgst_inr)}</td></tr>
         <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">SGST (${esc(gstHalf)}%)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.sgst_inr)}</td></tr>`;

    const upiBal = Math.max(0, Number(doc.balance_due_inr != null ? doc.balance_due_inr : doc.total_amount_inr || 0)).toFixed(2);
    const upiQrUrl = st.upi_vpa && st.upi_vpa.includes("@")
      ? `/api/finance/upi-qr?pa=${encodeURIComponent(st.upi_vpa)}&pn=${encodeURIComponent(st.legal_name || st.brand_name || "Payee")}&am=${encodeURIComponent(upiBal)}&tn=${encodeURIComponent(doc.invoice_number || "INV")}`
      : "";

    return `
      <div style="padding: 12px 34px 20px 34px; flex: 1 1 auto;">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:12px;">
          <div style="font-size:1.30rem;font-weight:800;letter-spacing:0.03em;color:${esc(navy)};">${esc(docTitle)}</div>
          <div class="font-mono" style="font-size:0.95rem;font-weight:700;color:${esc(accent)};"># ${esc(doc.invoice_number || "INV-2026-0001")}</div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:14px;">
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;">
            <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:4px;">Billed To</div>
            <div style="font-size:0.84rem;font-weight:700;color:${esc(navy)};">${esc(client.name || doc.client_name || "Client Name")}</div>
            ${client.gstin ? `<div class="font-mono" style="font-size:0.68rem;color:#334155;">GSTIN: <strong>${esc(client.gstin)}</strong></div>` : ""}
            <div style="font-size:0.70rem;color:#475569;margin-top:2px;">${esc(client.address || "-")}</div>
            <div style="font-size:0.69rem;color:#475569;margin-top:2px;">Ph: ${esc(client.phone || "-")} ${client.email ? `| ${client.email}` : ""}</div>
          </div>
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;">
            <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:4px;">Billing Details</div>
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:0.73rem;margin-bottom:3px;">
              <span>Document #: <strong class="font-mono">${esc(doc.invoice_number || "INV-2026-0001")}</strong></span>
              <span style="background:${esc(navy)};color:#fff;font-size:0.58rem;padding:1px 6px;border-radius:4px;font-weight:700;">${esc(statusLabel)}</span>
            </div>
            <div style="font-size:0.71rem;color:#334155;">Issue Date: <strong>${esc(doc.issue_date || "-")}</strong> &nbsp;|&nbsp; Due: <strong>${esc(doc.due_date || "-")}</strong></div>
            <div style="font-size:0.71rem;color:#334155;margin-top:2px;">Terms: ${esc(doc.payment_terms || "Due on Receipt")}</div>
            <div style="font-size:0.71rem;color:#334155;margin-top:2px;">Place of Supply: ${esc(doc.place_of_supply || st.state_code || "27-MH")}</div>
          </div>
        </div>

        <table style="width:100%;border-collapse:collapse;margin-bottom:6px;">
          <thead>
            <tr style="background:${esc(navy)};color:#fff;">
              <th style="padding:6px 8px;font-size:0.68rem;text-transform:uppercase;letter-spacing:0.05em;text-align:left;">Description &amp; Service Scope</th>
              <th style="padding:6px 8px;font-size:0.68rem;text-transform:uppercase;letter-spacing:0.05em;text-align:right;width:64px;">Qty</th>
              <th style="padding:6px 8px;font-size:0.68rem;text-transform:uppercase;letter-spacing:0.05em;text-align:right;width:110px;">Rate</th>
              <th style="padding:6px 8px;font-size:0.68rem;text-transform:uppercase;letter-spacing:0.05em;text-align:right;width:120px;">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map(
                (it) => `
              <tr>
                <td style="padding:6px 8px;border:1px solid #cbd5e1;font-size:0.74rem;color:#1e293b;">${esc(it.description)}</td>
                <td class="font-mono" style="padding:6px 8px;border:1px solid #cbd5e1;font-size:0.74rem;text-align:right;">${esc(it.qty)}</td>
                <td class="font-mono" style="padding:6px 8px;border:1px solid #cbd5e1;font-size:0.74rem;text-align:right;">&#8377;${inr(it.rate)}</td>
                <td class="font-mono" style="padding:6px 8px;border:1px solid #cbd5e1;font-size:0.74rem;text-align:right;font-weight:600;">&#8377;${inr(it.amount)}</td>
              </tr>`
              )
              .join("")}
          </tbody>
        </table>
        <div style="font-size:0.64rem;color:#64748b;margin-bottom:12px;">
          ${doc.lut_export ? "Zero-rated export supply under LUT (0% IGST)." : "Line item rates are exclusive of applicable GST."}
        </div>

        <div style="display:grid;grid-template-columns:1.15fr 0.85fr;gap:12px;margin-bottom:12px;align-items:stretch;">
          <div style="border:1px solid #cbd5e1;border-radius:6px;padding:9px 11px;background:#f8fafc;display:flex;justify-content:space-between;gap:10px;">
            <div style="font-size:0.70rem;color:#334155;line-height:1.45;">
              <div style="font-size:0.62rem;font-weight:800;letter-spacing:0.08em;color:${esc(accent)};text-transform:uppercase;margin-bottom:4px;">Bank Transfer Particulars</div>
              <div>Bank: <strong>${esc(st.bank_name || "-")}</strong> ${st.bank_branch ? `(${esc(st.bank_branch)})` : ""}</div>
              <div>A/C No: <strong class="font-mono">${esc(st.account_number || "-")}</strong></div>
              <div>IFSC: <strong class="font-mono">${esc(st.ifsc || "-")}</strong> &nbsp;|&nbsp; ${esc(st.account_type || "Current")}</div>
              <div>Beneficiary: <strong>${esc(st.beneficiary_name || st.legal_name || "-")}</strong></div>
              ${st.upi_vpa ? `<div>UPI VPA: <strong class="font-mono">${esc(st.upi_vpa)}</strong></div>` : ""}
            </div>
            ${
              upiQrUrl
                ? `<div style="flex:0 0 auto;text-align:center;">
                    <img src="${esc(upiQrUrl)}" alt="UPI QR" style="width:74px;height:74px;border:1px solid #cbd5e1;border-radius:4px;background:#fff;padding:2px;" />
                    <div style="font-size:0.55rem;color:#64748b;font-weight:700;margin-top:2px;">SCAN TO PAY</div>
                  </div>`
                : ""
            }
          </div>

          <table style="width:100%;border-collapse:collapse;font-size:0.72rem;">
            <tbody>
              <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">Subtotal</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.subtotal_inr)}</td></tr>
              ${Number(doc.discount_amount_inr || 0) > 0 ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">Discount (${esc(doc.discount_pct)}%)</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">- &#8377;${inr(doc.discount_amount_inr)}</td></tr>` : ""}
              ${taxRowsHtml}
              ${Number(doc.tds_amount_inr || 0) > 0 ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">TDS (${esc(doc.tds_section)})</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">- &#8377;${inr(doc.tds_amount_inr)}</td></tr>` : ""}
              <tr><td style="padding:4px 8px;border:1px solid #cbd5e1;font-weight:700;">Total Value</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;font-weight:700;">&#8377;${inr(doc.total_amount_inr)}</td></tr>
              ${Number(doc.paid_amount_inr || 0) > 0 ? `<tr><td style="padding:4px 8px;border:1px solid #cbd5e1;">Paid</td><td class="text-end font-mono" style="padding:4px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.paid_amount_inr)}</td></tr>` : ""}
              <tr style="background:#f1f5f9;color:${esc(accent)};font-weight:800;border-left:3px solid ${esc(accent)};"><td style="padding:5px 8px;border:1px solid #cbd5e1;">Balance Due</td><td class="text-end font-mono" style="padding:5px 8px;border:1px solid #cbd5e1;">&#8377;${inr(doc.balance_due_inr != null ? doc.balance_due_inr : doc.total_amount_inr)}</td></tr>
            </tbody>
          </table>
        </div>

        <div style="border:1px solid #cbd5e1;border-radius:6px;padding:7px 11px;background:#f8fafc;font-size:0.72rem;font-weight:700;color:${esc(navy)};margin-bottom:10px;">
          Amount in Words: <span style="font-weight:500;">${esc(doc.amount_in_words || amountInWordsInr(doc.total_amount_inr))}</span>
        </div>

        ${doc.notes ? `<div style="font-size:0.69rem;color:#475569;margin-bottom:12px;"><strong>Remarks:</strong> ${esc(doc.notes)}</div>` : ""}

        <div style="display:flex;justify-content:space-between;align-items:flex-end;margin-top:26px;font-size:0.69rem;color:#64748b;">
          <div>Computer-generated document issued on official letterhead.</div>
          <div style="text-align:right;color:${esc(navy)};">
            <div style="font-weight:700;">For ${esc(st.legal_name || "")}</div>
            <div style="margin-top:18px;font-weight:600;">${esc(st.signatory_name || "Authorized Signatory")}</div>
            <div style="font-size:0.62rem;color:#64748b;">${esc(st.signatory_designation || "Signatory")}</div>
          </div>
        </div>
      </div>`;
  }

  function renderLetterheadDocument(targetEl, doc, stationery, opts) {
    if (!targetEl) return;
    const options = opts || {};
    const st = stationery || {};
    const accent = /^#[0-9a-fA-F]{6}$/.test(st.accent_color || "") ? st.accent_color : "#fc012e";
    const navy = /^#[0-9a-fA-F]{6}$/.test(st.secondary_color || "") ? st.secondary_color : "#1b2432";
    const preprinted = Boolean(options.preprinted);
    const landscape = Boolean(options.landscape);

    targetEl.classList.toggle("a4-landscape", landscape);

    const wmSrc = st.watermark_url || st.logo_url || "";
    const wmEnabled = st.watermark_enabled !== false;
    const wmOpacity = Math.min(0.30, Math.max(0.02, Number(st.watermark_opacity || 0.08)));
    const wmDiameter = Math.min(560, Math.max(140, Number(st.watermark_diameter || 320)));

    const { headerSvgHtml, footerSvgHtml } = buildHeaderAndFooter(st, accent, navy, preprinted);
    const isQuote = doc.doc_type === "quote" || doc.doc_type === "estimate";
    const bodyHtml = isQuote
      ? renderQuotationProposalBody(doc, st, accent, navy)
      : renderInvoiceBody(doc, st, accent, navy);

    targetEl.innerHTML = `
      ${wmEnabled && wmSrc ? `<img src="${esc(wmSrc)}" alt="" class="lh-watermark" style="width:${wmDiameter}px;height:${wmDiameter}px;opacity:${wmOpacity};" />` : ""}
      <div class="lh-content-layer">
        ${headerSvgHtml}
        ${bodyHtml}
        ${footerSvgHtml}
      </div>`;
  }

  global.SwaffyLetterhead = {
    render: renderLetterheadDocument,
    amountInWordsInr: amountInWordsInr,
    formatInr: inr,
    DOC_TITLES: DOC_TITLES,
  };
})(window);
