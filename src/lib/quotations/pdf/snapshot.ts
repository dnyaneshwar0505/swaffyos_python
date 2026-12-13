import "server-only";
import crypto from "node:crypto";
import {
  hasForbiddenSnapshotKey,
  inrToPaise,
  paiseToInr,
  sanitizeJsonSnapshot,
} from "@/lib/quotations/engine";
import {
  extractSubsidyEligibilityConfirmed,
  parsePaymentMilestonesSnapshot,
  type PreviewMilestoneRow,
} from "@/lib/quotations/presentation";
import type {
  Json,
  QuotationChargeCategory,
  QuotationSegment,
  QuotationStatus,
  QuotationTaxMode,
  Tables,
} from "@/types/database";

export const QUOTATION_PDF_TEMPLATE_VERSION = "v1" as const;

export const ELIGIBLE_OFFICIAL_PDF_STATUSES: readonly QuotationStatus[] = [
  "approved",
  "sent",
  "accepted",
  "rejected",
  "expired",
  "converted",
] as const;

export function isEligibleForOfficialPdf(status: QuotationStatus): boolean {
  return ELIGIBLE_OFFICIAL_PDF_STATUSES.includes(status);
}

export type PdfDocumentState =
  | "approved_pre_issue"
  | "issued"
  | "accepted"
  | "rejected"
  | "expired"
  | "converted";

export interface PdfCompanySnapshot {
  legalName: string;
  gstin: string | null;
  registeredAddress: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  logoUrl: string | null;
  primaryColor: string;
  signatoryName: string | null;
  signatoryDesignation: string | null;
}

export interface PdfCustomerSnapshot {
  name: string;
  contactPerson: string | null;
  commercialBusinessName: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  gstin: string | null;
}

export interface PdfSystemSnapshot {
  systemCapacityKw: number | null;
  panelSummary: string | null;
  inverterSummary: string | null;
  estimatedMonthlyGenerationKwh: number | null;
  estimatedAnnualGenerationKwh: number | null;
  siteAddress: string | null;
  roofType: string | null;
  availableRoofAreaSqft: number | null;
  discomName: string | null;
  sanctionedLoadKw: number | null;
  indicativePaybackYears: number | null;
  indicativeAnnualSavingsInr: number | null;
}

export interface PdfLineItemSnapshot {
  displayOrder: number;
  itemSource: string;
  productName: string;
  sku: string | null;
  category: string | null;
  brand: string | null;
  modelNumber: string | null;
  description: string | null;
  unitOfMeasure: string;
  specificationHighlights: Array<{ key: string; value: string }>;
  quantity: number;
  unitSellingPriceInr: number;
  discountPct: number;
  discountAmountInr: number;
  lineSubtotalInr: number;
  taxRatePct: number;
  taxAmountInr: number;
  lineTotalInr: number;
}

export interface PdfCustomChargeSnapshot {
  displayOrder: number;
  chargeCategory: QuotationChargeCategory;
  name: string;
  description: string | null;
  unit: string;
  quantity: number;
  unitPriceInr: number;
  discountPct: number;
  discountAmountInr: number;
  subtotalInr: number;
  taxRatePct: number;
  taxAmountInr: number;
  totalInr: number;
}

export interface PdfFinancialsSnapshot {
  currencyCode: string;
  taxMode: QuotationTaxMode;
  subtotalInr: number;
  discountInr: number;
  taxableAmountInr: number;
  cgstInr: number;
  sgstInr: number;
  igstInr: number;
  totalTaxInr: number;
  grandTotalInr: number;
  advanceAmountInr: number;
  balanceAmountInr: number;
}

export interface PdfSubsidySnapshot {
  applicable: boolean;
  schemeName: string | null;
  indicativeSubsidyInr: number;
  epcInvoiceTotalInr: number;
  indicativeNetCustomerOutlayInr: number;
  eligibilityConfirmed: boolean;
  disclaimer: string;
}

export interface OfficialQuotationPdfSnapshot {
  templateVersion: typeof QUOTATION_PDF_TEMPLATE_VERSION;
  documentState: PdfDocumentState;
  quotationNumber: string;
  baseQuotationNumber: string;
  revisionNumber: number;
  segment: QuotationSegment;
  title: string;
  issueDate: string | null;
  validUntil: string | null;
  company: PdfCompanySnapshot;
  customer: PdfCustomerSnapshot;
  system: PdfSystemSnapshot;
  lineItems: PdfLineItemSnapshot[];
  customCharges: PdfCustomChargeSnapshot[];
  financials: PdfFinancialsSnapshot;
  subsidy: PdfSubsidySnapshot;
  paymentMilestones: PreviewMilestoneRow[];
  customerNotes: string | null;
  termsAndConditions: string | null;
  footerText: string | null;
}

const DEFAULT_PDF_ACCENT = "#B45309";
const HEX_COLOR_REGEX = /^#[0-9A-Fa-f]{6}$/;

export function sanitizePdfText(value: string): string {
  // Strip control characters except tab/newline/CR so user text renders safely.
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

function cleanOptionalText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sanitizePdfText(value).trim();
  return cleaned.length > 0 ? cleaned : null;
}

function cleanFiniteNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return value;
}

function normalizeCurrencyNumber(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error("Invalid non-negative currency value in quotation snapshot.");
  }
  return paiseToInr(inrToPaise(value));
}

function normalizeQuantityNumber(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Invalid line quantity in quotation snapshot.");
  }
  return Math.round((value + Number.EPSILON) * 1000) / 1000;
}

function normalizePctNumber(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error("Invalid percentage in quotation snapshot.");
  }
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function asObjectRecord(raw: Json | null | undefined): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

function extractSpecificationHighlights(
  rawSpecs: Json | null | undefined
): Array<{ key: string; value: string }> {
  const sanitized = sanitizeJsonSnapshot(rawSpecs ?? {});
  const obj = asObjectRecord(sanitized);
  const entries: Array<{ key: string; value: string }> = [];

  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val === null || val === undefined) continue;
    let formattedVal: string | null = null;
    if (typeof val === "string") {
      formattedVal = cleanOptionalText(val);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      formattedVal = String(val);
    } else if (typeof val === "boolean") {
      formattedVal = val ? "Yes" : "No";
    }
    if (!formattedVal) continue;
    const label = sanitizePdfText(key.replace(/_/g, " ").trim());
    if (!label) continue;
    entries.push({ key: label, value: formattedVal });
    if (entries.length >= 4) break;
  }

  return entries;
}

/**
 * Deterministic ordering matching PostgreSQL `ORDER BY display_order ASC, id ASC`
 * (unsigned 128-bit UUID bytes === canonical lowercase hex ASCII / COLLATE "C").
 */
function compareQuotationChildrenByDisplayOrder(
  a: { display_order: number; id: string },
  b: { display_order: number; id: string }
): number {
  if (a.display_order !== b.display_order) {
    return a.display_order - b.display_order;
  }
  const aId = a.id.toLowerCase();
  const bId = b.id.toLowerCase();
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

function resolveDocumentState(status: QuotationStatus): PdfDocumentState {
  if (status === "approved") return "approved_pre_issue";
  if (status === "accepted") return "accepted";
  if (status === "rejected") return "rejected";
  if (status === "expired") return "expired";
  if (status === "converted") return "converted";
  return "issued";
}

function assertNoForbiddenSnapshotFields(quotation: Tables<"quotations">): void {
  const jsonColumns: Array<[string, Json]> = [
    ["customer_snapshot", quotation.customer_snapshot],
    ["company_snapshot", quotation.company_snapshot],
    ["technical_assumptions_snapshot", quotation.technical_assumptions_snapshot],
    ["calculator_snapshot", quotation.calculator_snapshot],
    ["site_survey_snapshot", quotation.site_survey_snapshot],
    ["subsidy_snapshot", quotation.subsidy_snapshot],
    ["payment_milestones_snapshot", quotation.payment_milestones_snapshot],
  ];

  for (const [col, payload] of jsonColumns) {
    if (hasForbiddenSnapshotKey(payload)) {
      throw new Error(
        `Quotation ${col} contains forbidden confidential fields and cannot be rendered into a PDF.`
      );
    }
  }
}

/**
 * Builds the strictly allowlisted, immutable PDF rendering snapshot solely from
 * the frozen `quotations`, `quotation_line_items`, and `quotation_custom_charges`
 * database records. Never queries live company settings, current product costs,
 * or confidential banking/PAN tables.
 */
export function buildOfficialPdfSnapshotPayload(params: {
  quotation: Tables<"quotations">;
  lineItems: ReadonlyArray<Tables<"quotation_line_items">>;
  customCharges: ReadonlyArray<Tables<"quotation_custom_charges">>;
}): OfficialQuotationPdfSnapshot {
  const { quotation, lineItems, customCharges } = params;

  if (!isEligibleForOfficialPdf(quotation.status)) {
    throw new Error(
      "Official quotation PDFs can only be generated after quotation approval."
    );
  }

  if (quotation.currency_code !== "INR") {
    throw new Error(
      `Unsupported quotation currency "${quotation.currency_code}". Only INR is supported for official PDFs.`
    );
  }

  assertNoForbiddenSnapshotFields(quotation);

  const companyJson = asObjectRecord(sanitizeJsonSnapshot(quotation.company_snapshot));
  const customerJson = asObjectRecord(sanitizeJsonSnapshot(quotation.customer_snapshot));
  const surveyJson = asObjectRecord(sanitizeJsonSnapshot(quotation.site_survey_snapshot));
  const calcJson = asObjectRecord(sanitizeJsonSnapshot(quotation.calculator_snapshot));
  const calcOutputs = asObjectRecord((calcJson.outputs ?? null) as Json);
  const subsidyJson = asObjectRecord(sanitizeJsonSnapshot(quotation.subsidy_snapshot));

  const primaryColorRaw = cleanOptionalText(quotation.company_primary_color);
  const primaryColor =
    primaryColorRaw && HEX_COLOR_REGEX.test(primaryColorRaw)
      ? primaryColorRaw.toUpperCase()
      : DEFAULT_PDF_ACCENT;

  const legalName = cleanOptionalText(quotation.company_legal_name);
  if (!legalName) {
    throw new Error("Quotation snapshot is missing company legal name.");
  }

  const customerName = cleanOptionalText(quotation.customer_name);
  if (!customerName) {
    throw new Error("Quotation snapshot is missing customer name.");
  }

  const sortedItems = [...lineItems].sort(compareQuotationChildrenByDisplayOrder);

  const sortedCharges = [...customCharges].sort(
    compareQuotationChildrenByDisplayOrder
  );

  if (sortedItems.length + sortedCharges.length === 0) {
    throw new Error(
      "Cannot generate official PDF for a quotation with no line items or custom charges."
    );
  }

  for (const item of sortedItems) {
    if (hasForbiddenSnapshotKey(item.specifications)) {
      throw new Error(
        `Line item "${item.product_name}" specifications contain forbidden confidential keys.`
      );
    }
  }

  const normalizedItems: PdfLineItemSnapshot[] = sortedItems.map((item) => ({
    displayOrder: item.display_order,
    itemSource: item.item_source,
    productName: cleanOptionalText(item.product_name) ?? "Solar Equipment",
    sku: cleanOptionalText(item.sku),
    category: cleanOptionalText(item.category),
    brand: cleanOptionalText(item.brand),
    modelNumber: cleanOptionalText(item.model_number),
    description: cleanOptionalText(item.description),
    unitOfMeasure: cleanOptionalText(item.unit_of_measure) ?? "unit",
    specificationHighlights: extractSpecificationHighlights(item.specifications),
    quantity: normalizeQuantityNumber(item.quantity),
    unitSellingPriceInr: normalizeCurrencyNumber(item.unit_selling_price_inr),
    discountPct: normalizePctNumber(item.discount_pct),
    discountAmountInr: normalizeCurrencyNumber(item.discount_amount_inr),
    lineSubtotalInr: normalizeCurrencyNumber(item.line_subtotal_inr),
    taxRatePct: normalizePctNumber(item.tax_rate_pct),
    taxAmountInr: normalizeCurrencyNumber(item.tax_amount_inr),
    lineTotalInr: normalizeCurrencyNumber(item.line_total_inr),
  }));

  const normalizedCharges: PdfCustomChargeSnapshot[] = sortedCharges.map(
    (charge) => ({
      displayOrder: charge.display_order,
      chargeCategory: charge.charge_category,
      name: cleanOptionalText(charge.name) ?? "Service Charge",
      description: cleanOptionalText(charge.description),
      unit: cleanOptionalText(charge.unit) ?? "lot",
      quantity: normalizeQuantityNumber(charge.quantity),
      unitPriceInr: normalizeCurrencyNumber(charge.unit_price_inr),
      discountPct: normalizePctNumber(charge.discount_pct),
      discountAmountInr: normalizeCurrencyNumber(charge.discount_amount_inr),
      subtotalInr: normalizeCurrencyNumber(charge.subtotal_inr),
      taxRatePct: normalizePctNumber(charge.tax_rate_pct),
      taxAmountInr: normalizeCurrencyNumber(charge.tax_amount_inr),
      totalInr: normalizeCurrencyNumber(charge.total_inr),
    })
  );

  const grandTotalInr = normalizeCurrencyNumber(quotation.grand_total_inr);
  const financials: PdfFinancialsSnapshot = {
    currencyCode: quotation.currency_code,
    taxMode: quotation.tax_mode,
    subtotalInr: normalizeCurrencyNumber(quotation.subtotal_inr),
    discountInr: normalizeCurrencyNumber(quotation.discount_inr),
    taxableAmountInr: normalizeCurrencyNumber(quotation.taxable_amount_inr),
    cgstInr: normalizeCurrencyNumber(quotation.cgst_inr),
    sgstInr: normalizeCurrencyNumber(quotation.sgst_inr),
    igstInr: normalizeCurrencyNumber(quotation.igst_inr),
    totalTaxInr: normalizeCurrencyNumber(quotation.total_tax_inr),
    grandTotalInr,
    advanceAmountInr: normalizeCurrencyNumber(quotation.advance_amount_inr),
    balanceAmountInr: normalizeCurrencyNumber(quotation.balance_amount_inr),
  };

  let subsidy: PdfSubsidySnapshot;
  if (quotation.segment === "commercial") {
    subsidy = {
      applicable: false,
      schemeName: null,
      indicativeSubsidyInr: 0,
      epcInvoiceTotalInr: grandTotalInr,
      indicativeNetCustomerOutlayInr: grandTotalInr,
      eligibilityConfirmed: false,
      disclaimer:
        "PM Surya Ghar residential subsidy does not apply to commercial solar quotations.",
    };
  } else {
    const indicativeSubsidyInr = normalizeCurrencyNumber(
      quotation.indicative_subsidy_inr
    );
    const eligibilityConfirmed = extractSubsidyEligibilityConfirmed(
      quotation.subsidy_snapshot
    );
    const grandPaise = inrToPaise(grandTotalInr);
    const subsidyPaise = inrToPaise(indicativeSubsidyInr);
    const netOutlayPaise =
      grandPaise > subsidyPaise ? grandPaise - subsidyPaise : 0n;

    subsidy = {
      applicable: indicativeSubsidyInr > 0,
      schemeName:
        cleanOptionalText(subsidyJson.scheme_name) ??
        (indicativeSubsidyInr > 0
          ? "PM Surya Ghar Muft Bijli Yojana (Indicative)"
          : null),
      indicativeSubsidyInr,
      epcInvoiceTotalInr: grandTotalInr,
      indicativeNetCustomerOutlayInr: paiseToInr(netOutlayPaise),
      eligibilityConfirmed,
      disclaimer:
        cleanOptionalText(subsidyJson.disclaimer) ??
        (eligibilityConfirmed
          ? "Subsidy remains subject to final DISCOM & government portal disbursement; GST invoice total reflects full EPC contract value."
          : "Indicative estimate only (eligibility not yet verified). Not deducted from taxable EPC invoice total."),
    };
  }

  const paymentMilestones = parsePaymentMilestonesSnapshot(
    quotation.payment_milestones_snapshot,
    grandTotalInr
  ).map((m) => ({
    label: sanitizePdfText(m.label),
    percentage: normalizePctNumber(m.percentage),
    amountInr: normalizeCurrencyNumber(m.amountInr),
  }));

  const customerAddress = cleanOptionalText(quotation.customer_address);
  const customerCity = cleanOptionalText(quotation.customer_city);
  const customerState = cleanOptionalText(quotation.customer_state);
  const customerFullAddress = [customerAddress, customerCity, customerState]
    .filter(Boolean)
    .join(", ");
  const rawSiteAddress = cleanOptionalText(surveyJson.site_address);
  const distinctSiteAddress =
    rawSiteAddress &&
    rawSiteAddress.toLowerCase() !== (customerAddress ?? "").toLowerCase() &&
    rawSiteAddress.toLowerCase() !== customerFullAddress.toLowerCase()
      ? rawSiteAddress
      : null;

  return {
    templateVersion: QUOTATION_PDF_TEMPLATE_VERSION,
    documentState: resolveDocumentState(quotation.status),
    quotationNumber: sanitizePdfText(quotation.quotation_number),
    baseQuotationNumber: sanitizePdfText(quotation.base_quotation_number),
    revisionNumber: quotation.revision_number,
    segment: quotation.segment,
    title: cleanOptionalText(quotation.title) ?? quotation.quotation_number,
    issueDate: cleanOptionalText(quotation.issue_date),
    validUntil: cleanOptionalText(quotation.valid_until),
    company: {
      legalName,
      gstin: cleanOptionalText(quotation.company_gstin),
      registeredAddress: cleanOptionalText(quotation.company_registered_address),
      city: cleanOptionalText(companyJson.city),
      state: cleanOptionalText(companyJson.state),
      pinCode: cleanOptionalText(companyJson.pin_code),
      contactEmail: cleanOptionalText(quotation.company_contact_email),
      contactPhone: cleanOptionalText(quotation.company_contact_phone),
      logoUrl: cleanOptionalText(quotation.company_logo_url),
      primaryColor,
      signatoryName: cleanOptionalText(quotation.company_signatory_name),
      signatoryDesignation: cleanOptionalText(
        quotation.company_signatory_designation
      ),
    },
    customer: {
      name: customerName,
      contactPerson: cleanOptionalText(quotation.customer_contact_person),
      commercialBusinessName: cleanOptionalText(
        customerJson.commercial_business_name
      ),
      phone: cleanOptionalText(quotation.customer_phone),
      email: cleanOptionalText(quotation.customer_email),
      address: customerAddress,
      city: customerCity,
      state: customerState,
      gstin: cleanOptionalText(quotation.customer_gstin),
    },
    system: {
      systemCapacityKw: cleanFiniteNumber(quotation.system_capacity_kw),
      panelSummary: cleanOptionalText(quotation.panel_summary),
      inverterSummary: cleanOptionalText(quotation.inverter_summary),
      estimatedMonthlyGenerationKwh: cleanFiniteNumber(
        quotation.estimated_monthly_generation_kwh
      ),
      estimatedAnnualGenerationKwh: cleanFiniteNumber(
        quotation.estimated_annual_generation_kwh
      ),
      siteAddress: distinctSiteAddress,
      roofType: cleanOptionalText(surveyJson.roof_type),
      availableRoofAreaSqft: cleanFiniteNumber(surveyJson.available_roof_area_sqft),
      discomName: cleanOptionalText(surveyJson.discom_name),
      sanctionedLoadKw: cleanFiniteNumber(surveyJson.sanctioned_load_kw),
      indicativePaybackYears: cleanFiniteNumber(calcOutputs.paybackYears),
      indicativeAnnualSavingsInr: cleanFiniteNumber(
        calcOutputs.estimatedAnnualSavingsInr
      ),
    },
    lineItems: normalizedItems,
    customCharges: normalizedCharges,
    financials,
    subsidy,
    paymentMilestones,
    customerNotes: cleanOptionalText(quotation.customer_notes),
    termsAndConditions: cleanOptionalText(quotation.terms_and_conditions),
    footerText: cleanOptionalText(quotation.footer_text),
  };
}

/**
 * Deterministic recursive canonical JSON serialization: sorts all object keys
 * lexicographically, preserves array element order, and omits `undefined`.
 */
export function canonicalizeJsonValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Cannot canonicalize non-finite numeric value.");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJsonValue(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort();
    const parts = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeJsonValue(record[k])}`
    );
    return `{${parts.join(",")}}`;
  }
  throw new Error(`Unsupported value type in canonical snapshot: ${typeof value}`);
}

export function computeCanonicalPdfSnapshotHash(
  snapshot: OfficialQuotationPdfSnapshot
): string {
  const canonical = canonicalizeJsonValue(snapshot);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function computeSha256Hex(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}
