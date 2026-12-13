import type { CompanyRole } from "@/lib/permissions/roles";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import type {
  CompanyBusinessProfileView,
  PaymentMilestoneItem,
} from "@/schemas/quotationSettings";
import type {
  Json,
  LeadActivityType,
  ProductSegmentCompatibility,
  QuotationSegment,
  QuotationStatus,
  QuotationTaxMode,
  Tables,
} from "@/types/database";

/**
 * Mirrors Migration 0012 `private.jsonb_has_forbidden_key(jsonb)` so snapshots
 * constructed on the server never contain confidential purchase costs, margins,
 * PAN/banking credentials, or internal notes keys.
 */
const FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS = new Set([
  "purchasecost",
  "purchasecostinr",
  "purchaseprice",
  "costprice",
  "unitcost",
  "unitcostinr",
  "costperunit",
  "buyingprice",
  "suppliercost",
  "suppliercostinr",
  "supplierprice",
  "vendorcost",
  "profit",
  "profitpct",
  "profitinr",
  "margin",
  "marginpct",
  "netmargin",
  "netmarginpct",
  "grossmargin",
  "grossmarginpct",
  "grossmargininr",
  "markup",
  "markuppct",
  "grossprofit",
  "grossprofitinr",
  "grossprofitpct",
  "pan",
  "pannumber",
  "companypan",
  "companypannumber",
  "bankaccount",
  "bankaccountnumber",
  "accountnumber",
  "bankifsc",
  "bankifsccode",
  "companyifsc",
  "ifsc",
  "ifscode",
  "ifsccode",
  "bankaccountholdername",
  "bankname",
  "bankbranch",
  "internalnotes",
  "internalreviewnotes",
  "internalpricingnotes",
]);

export const MAX_CURRENCY_PAISE = 10_000_000_000_00n; // ₹1,000 Cr safeguard
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export function normalizeSnapshotKey(key: string): string {
  return key.toLowerCase().replace(/[\s_-]+/g, "");
}

export function hasForbiddenSnapshotKey(payload: unknown): boolean {
  if (payload === null || payload === undefined || typeof payload !== "object") {
    return false;
  }
  if (Array.isArray(payload)) {
    return payload.some((item) => hasForbiddenSnapshotKey(item));
  }
  for (const [key, value] of Object.entries(payload)) {
    if (
      FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS.has(normalizeSnapshotKey(key)) ||
      hasForbiddenSnapshotKey(value)
    ) {
      return true;
    }
  }
  return false;
}

export function sanitizeJsonSnapshot(payload: unknown): Json {
  if (
    payload === null ||
    typeof payload === "string" ||
    typeof payload === "boolean"
  ) {
    return payload;
  }
  if (typeof payload === "number") {
    return Number.isFinite(payload) ? payload : null;
  }
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeJsonSnapshot(item));
  }
  if (typeof payload === "object") {
    const out: Record<string, Json> = {};
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) continue;
      if (FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS.has(normalizeSnapshotKey(key))) {
        continue;
      }
      out[key] = sanitizeJsonSnapshot(value);
    }
    return out;
  }
  return null;
}

/**
 * Half-away-from-zero integer division matching PostgreSQL `numeric` `round(..., 2)`
 * for non-negative currency amounts.
 */
export function divRoundHalfUp(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive.");
  }
  if (numerator < 0n) {
    throw new Error("Currency numerator must be non-negative.");
  }
  return (numerator + denominator / 2n) / denominator;
}

/**
 * Signed half-away-from-zero integer division for values that may be negative
 * (such as gross profit, gross margin %, or markup %).
 */
export function signedDivRoundHalfUp(
  numerator: bigint,
  denominator: bigint
): bigint {
  if (denominator <= 0n) {
    throw new Error("Denominator must be positive.");
  }
  if (numerator < 0n) {
    return -divRoundHalfUp(-numerator, denominator);
  }
  return divRoundHalfUp(numerator, denominator);
}

export function assertPaiseWithinQuotationLimit(
  paise: bigint,
  label = "Currency amount"
): void {
  if (paise < 0n || paise > MAX_CURRENCY_PAISE) {
    throw new Error(`${label} exceeds maximum quotation limit.`);
  }
}

export function inrToPaise(amountInr: number): bigint {
  if (!Number.isFinite(amountInr) || amountInr < 0) {
    throw new Error("Currency amount must be a finite non-negative number.");
  }
  const scaled = Math.round((amountInr + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(scaled)) {
    throw new Error("Currency amount exceeds safe precision range.");
  }
  const paise = BigInt(scaled);
  if (paise > MAX_CURRENCY_PAISE) {
    throw new Error("Currency amount exceeds maximum quotation limit.");
  }
  return paise;
}

export function paiseToInr(paise: bigint): number {
  const abs = paise < 0n ? -paise : paise;
  if (abs > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error("Currency amount exceeds safe presentation precision range.");
  }
  return Number(paise) / 100;
}

export function qtyToMilli(quantity: number): bigint {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new Error("Quantity must be greater than zero.");
  }
  const scaled = Math.round((quantity + Number.EPSILON) * 1000);
  if (scaled <= 0 || !Number.isSafeInteger(scaled)) {
    throw new Error("Quantity is invalid or exceeds precision range.");
  }
  return BigInt(scaled);
}

export function pctToBps(pct: number): bigint {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
    throw new Error("Percentage must be between 0 and 100.");
  }
  const scaled = Math.round((pct + Number.EPSILON) * 100);
  return BigInt(scaled);
}

export interface ComputedLineAmounts {
  quantityMilli: bigint;
  unitPricePaise: bigint;
  grossPaise: bigint;
  discountBps: bigint;
  discountAmountPaise: bigint;
  subtotalPaise: bigint;
  taxRateBps: bigint;
  taxAmountPaise: bigint;
  totalPaise: bigint;
  quantity: number;
  unitPriceInr: number;
  grossInr: number;
  discountPct: number;
  discountAmountInr: number;
  subtotalInr: number;
  taxRatePct: number;
  taxAmountInr: number;
  totalInr: number;
}

/**
 * Exact integer-paise calculation matching Migration 0012 CHECK constraints:
 *   1. gross = round(quantity * unit_price, 2)
 *   2. discount = round(gross * (discount_pct / 100), 2)
 *   3. subtotal = gross - discount
 *   4. tax = round(subtotal * (tax_rate_pct / 100), 2)
 *   5. total = subtotal + tax
 */
export function computeLineAmountsPaise(input: {
  quantity: number;
  unitPriceInr: number;
  discountPct: number;
  taxRatePct: number;
}): ComputedLineAmounts {
  if (!Number.isFinite(input.taxRatePct) || input.taxRatePct < 0 || input.taxRatePct > 28) {
    throw new Error("GST tax rate must be between 0% and 28%.");
  }

  const quantityMilli = qtyToMilli(input.quantity);
  const unitPricePaise = inrToPaise(input.unitPriceInr);
  const discountBps = pctToBps(input.discountPct);
  const taxRateBps = pctToBps(input.taxRatePct);

  const grossPaise = divRoundHalfUp(quantityMilli * unitPricePaise, 1000n);
  assertPaiseWithinQuotationLimit(grossPaise, "Line gross amount");
  const discountAmountPaise = divRoundHalfUp(grossPaise * discountBps, 10_000n);
  const subtotalPaise = grossPaise - discountAmountPaise;
  const taxAmountPaise = divRoundHalfUp(subtotalPaise * taxRateBps, 10_000n);
  const totalPaise = subtotalPaise + taxAmountPaise;
  assertPaiseWithinQuotationLimit(totalPaise, "Line total amount");

  return {
    quantityMilli,
    unitPricePaise,
    grossPaise,
    discountBps,
    discountAmountPaise,
    subtotalPaise,
    taxRateBps,
    taxAmountPaise,
    totalPaise,
    quantity: Number(quantityMilli) / 1000,
    unitPriceInr: paiseToInr(unitPricePaise),
    grossInr: paiseToInr(grossPaise),
    discountPct: Number(discountBps) / 100,
    discountAmountInr: paiseToInr(discountAmountPaise),
    subtotalInr: paiseToInr(subtotalPaise),
    taxRatePct: Number(taxRateBps) / 100,
    taxAmountInr: paiseToInr(taxAmountPaise),
    totalInr: paiseToInr(totalPaise),
  };
}

export interface ComputedQuotationHeaderTotals {
  itemCount: number;
  chargeCount: number;
  subtotalPaise: bigint;
  discountPaise: bigint;
  taxableAmountPaise: bigint;
  cgstPaise: bigint;
  sgstPaise: bigint;
  igstPaise: bigint;
  totalTaxPaise: bigint;
  grandTotalPaise: bigint;
  advanceAmountPaise: bigint;
  balanceAmountPaise: bigint;
  indicativeSubsidyPaise: bigint;
  netOutlayAfterSubsidyPaise: bigint;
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
  indicativeSubsidyInr: number;
  netOutlayAfterSubsidyInr: number;
}

export function computeQuotationHeaderTotals(input: {
  segment: QuotationSegment;
  taxMode: QuotationTaxMode;
  lineAmounts: readonly ComputedLineAmounts[];
  chargeAmounts: readonly ComputedLineAmounts[];
  indicativeSubsidyInr: number;
  advanceAmountInr?: number | null;
  paymentMilestones?: readonly PaymentMilestoneItem[];
}): ComputedQuotationHeaderTotals {
  if (input.segment === "commercial" && input.indicativeSubsidyInr > 0) {
    throw new Error(
      "Commercial quotations cannot include residential solar subsidy."
    );
  }

  let subtotalPaise = 0n;
  let discountPaise = 0n;
  let taxableAmountPaise = 0n;
  let totalTaxPaise = 0n;

  for (const line of input.lineAmounts) {
    subtotalPaise += line.grossPaise;
    discountPaise += line.discountAmountPaise;
    taxableAmountPaise += line.subtotalPaise;
    totalTaxPaise += line.taxAmountPaise;
  }

  for (const charge of input.chargeAmounts) {
    subtotalPaise += charge.grossPaise;
    discountPaise += charge.discountAmountPaise;
    taxableAmountPaise += charge.subtotalPaise;
    totalTaxPaise += charge.taxAmountPaise;
  }

  assertPaiseWithinQuotationLimit(subtotalPaise, "Quotation subtotal");
  assertPaiseWithinQuotationLimit(discountPaise, "Quotation discount");
  assertPaiseWithinQuotationLimit(taxableAmountPaise, "Quotation taxable amount");
  assertPaiseWithinQuotationLimit(totalTaxPaise, "Quotation tax total");

  let cgstPaise = 0n;
  let sgstPaise = 0n;
  let igstPaise = 0n;

  if (input.taxMode === "intra_state_cgst_sgst") {
    // Handles odd paisa symmetrically: |cgst - sgst| <= ₹0.01 and cgst + sgst = totalTax
    cgstPaise = (totalTaxPaise + 1n) / 2n;
    sgstPaise = totalTaxPaise - cgstPaise;
  } else {
    igstPaise = totalTaxPaise;
  }

  const grandTotalPaise = taxableAmountPaise + totalTaxPaise;
  assertPaiseWithinQuotationLimit(grandTotalPaise, "Quotation grand total");

  let advanceAmountPaise = 0n;
  if (
    input.advanceAmountInr !== null &&
    input.advanceAmountInr !== undefined
  ) {
    const requestedAdvance = inrToPaise(input.advanceAmountInr);
    if (requestedAdvance > grandTotalPaise) {
      throw new Error(
        "Advance amount cannot exceed quotation grand total."
      );
    }
    advanceAmountPaise = requestedAdvance;
  } else if (input.paymentMilestones && input.paymentMilestones.length > 0) {
    const firstMilestone = input.paymentMilestones[0];
    if (firstMilestone) {
      const firstBps = pctToBps(firstMilestone.percentage);
      advanceAmountPaise = divRoundHalfUp(grandTotalPaise * firstBps, 10_000n);
    }
  }

  if (advanceAmountPaise > grandTotalPaise) {
    advanceAmountPaise = grandTotalPaise;
  }
  const balanceAmountPaise = grandTotalPaise - advanceAmountPaise;

  const indicativeSubsidyPaise =
    input.segment === "residential" ? inrToPaise(input.indicativeSubsidyInr) : 0n;
  const netOutlayAfterSubsidyPaise =
    grandTotalPaise > indicativeSubsidyPaise
      ? grandTotalPaise - indicativeSubsidyPaise
      : 0n;

  return {
    itemCount: input.lineAmounts.length,
    chargeCount: input.chargeAmounts.length,
    subtotalPaise,
    discountPaise,
    taxableAmountPaise,
    cgstPaise,
    sgstPaise,
    igstPaise,
    totalTaxPaise,
    grandTotalPaise,
    advanceAmountPaise,
    balanceAmountPaise,
    indicativeSubsidyPaise,
    netOutlayAfterSubsidyPaise,
    subtotalInr: paiseToInr(subtotalPaise),
    discountInr: paiseToInr(discountPaise),
    taxableAmountInr: paiseToInr(taxableAmountPaise),
    cgstInr: paiseToInr(cgstPaise),
    sgstInr: paiseToInr(sgstPaise),
    igstInr: paiseToInr(igstPaise),
    totalTaxInr: paiseToInr(totalTaxPaise),
    grandTotalInr: paiseToInr(grandTotalPaise),
    advanceAmountInr: paiseToInr(advanceAmountPaise),
    balanceAmountInr: paiseToInr(balanceAmountPaise),
    indicativeSubsidyInr: paiseToInr(indicativeSubsidyPaise),
    netOutlayAfterSubsidyInr: paiseToInr(netOutlayAfterSubsidyPaise),
  };
}

export interface ProductLineResolutionResult {
  companyProductId: string;
  productName: string;
  sku: string | null;
  category: string;
  brand: string | null;
  modelNumber: string | null;
  description: string | null;
  unitOfMeasure: string;
  specifications: Json;
  amounts: ComputedLineAmounts;
}

export function resolveCompanyProductLineItem(params: {
  product: Pick<
    Tables<"company_products">,
    | "id"
    | "name"
    | "sku"
    | "category"
    | "brand"
    | "model_number"
    | "description"
    | "unit_of_measure"
    | "segment_compatibility"
    | "specifications"
    | "is_archived"
    | "is_available"
    | "selling_price_inr"
    | "gst_rate_pct"
    | "default_discount_pct"
    | "min_selling_price_inr"
  >;
  quotationSegment: QuotationSegment;
  actorRole: CompanyRole;
  quantity: number;
  requestedDiscountPct: number | null;
  requestedUnitSellingPriceInr: number | null;
  requestedTaxRatePct: number | null;
  descriptionOverride?: string | null;
}): { ok: true; value: ProductLineResolutionResult } | { ok: false; error: string } {
  const { product, quotationSegment, actorRole } = params;

  if (product.is_archived) {
    return {
      ok: false,
      error: `Product "${product.name}" is archived and cannot be included in a quotation.`,
    };
  }
  if (!product.is_available) {
    return {
      ok: false,
      error: `Product "${product.name}" is currently unavailable and cannot be included in a quotation.`,
    };
  }
  if (
    !isSegmentCompatible(product.segment_compatibility, quotationSegment)
  ) {
    return {
      ok: false,
      error: `Product "${product.name}" (${product.segment_compatibility}) is not compatible with ${quotationSegment} quotations.`,
    };
  }

  const canOverridePricing = hasPermission(actorRole, "quotations:approve");

  const resolvedUnitPrice =
    params.requestedUnitSellingPriceInr !== null
      ? params.requestedUnitSellingPriceInr
      : product.selling_price_inr;

  const resolvedTaxRate =
    params.requestedTaxRatePct !== null
      ? params.requestedTaxRatePct
      : product.gst_rate_pct;

  const resolvedDiscountPct =
    params.requestedDiscountPct !== null
      ? params.requestedDiscountPct
      : product.default_discount_pct;

  if (!canOverridePricing) {
    if (
      params.requestedUnitSellingPriceInr !== null &&
      inrToPaise(params.requestedUnitSellingPriceInr) !==
        inrToPaise(product.selling_price_inr)
    ) {
      return {
        ok: false,
        error:
          "Only owners, company admins, or sales managers can override catalogue unit selling price.",
      };
    }
    if (
      params.requestedTaxRatePct !== null &&
      pctToBps(params.requestedTaxRatePct) !== pctToBps(product.gst_rate_pct)
    ) {
      return {
        ok: false,
        error:
          "Only owners, company admins, or sales managers can override catalogue GST tax rate.",
      };
    }
    if (
      pctToBps(resolvedDiscountPct) > pctToBps(product.default_discount_pct)
    ) {
      return {
        ok: false,
        error: `Discount (${resolvedDiscountPct}%) exceeds the product's default discount ceiling (${product.default_discount_pct}%). Manager approval is required.`,
      };
    }
  }

  if (
    product.min_selling_price_inr !== null &&
    product.min_selling_price_inr !== undefined
  ) {
    const minPaise = inrToPaise(product.min_selling_price_inr);
    const unitPaise = inrToPaise(resolvedUnitPrice);
    const effectiveUnitPaise = divRoundHalfUp(
      unitPaise * (10_000n - pctToBps(resolvedDiscountPct)),
      10_000n
    );

    if (unitPaise < minPaise || effectiveUnitPaise < minPaise) {
      return {
        ok: false,
        error: `Effective unit selling price for "${product.name}" cannot fall below its minimum selling price (₹${product.min_selling_price_inr.toLocaleString("en-IN")}).`,
      };
    }
  }

  const amounts = computeLineAmountsPaise({
    quantity: params.quantity,
    unitPriceInr: resolvedUnitPrice,
    discountPct: resolvedDiscountPct,
    taxRatePct: resolvedTaxRate,
  });

  return {
    ok: true,
    value: {
      companyProductId: product.id,
      productName: product.name,
      sku: product.sku,
      category: product.category,
      brand: product.brand,
      modelNumber: product.model_number,
      description: params.descriptionOverride ?? product.description,
      unitOfMeasure: product.unit_of_measure,
      specifications: sanitizeJsonSnapshot(product.specifications ?? {}),
      amounts,
    },
  };
}

export function isSegmentCompatible(
  productCompatibility: ProductSegmentCompatibility,
  quotationSegment: QuotationSegment
): boolean {
  return (
    productCompatibility === "both" || productCompatibility === quotationSegment
  );
}

export function buildCustomerSnapshot(lead: Tables<"leads">): Json {
  return sanitizeJsonSnapshot({
    lead_id: lead.id,
    customer_name: lead.customer_name,
    customer_type: lead.customer_type,
    requirement_type: lead.requirement_type,
    commercial_business_name: lead.commercial_business_name,
    phone: lead.phone,
    email: lead.email,
    address: lead.address,
    city: lead.city,
    state: lead.state,
    gstin: lead.gst_number,
    roof_ownership: lead.roof_ownership,
  });
}

export function buildCompanyNonBankingSnapshot(params: {
  company: Pick<
    Tables<"companies">,
    "id" | "name" | "business_type" | "logo_url" | "primary_color"
  >;
  businessProfile: CompanyBusinessProfileView;
}): Json {
  const { company, businessProfile } = params;
  return sanitizeJsonSnapshot({
    company_id: company.id,
    workspace_name: company.name,
    business_type: company.business_type,
    legal_name: businessProfile.legalName ?? company.name,
    gstin: businessProfile.gstin,
    registered_address: businessProfile.registeredAddress,
    city: businessProfile.city,
    state: businessProfile.state,
    pin_code: businessProfile.pinCode,
    contact_email: businessProfile.contactEmail,
    contact_phone: businessProfile.contactPhone,
    signatory_name: businessProfile.signatoryName,
    signatory_designation: businessProfile.signatoryDesignation,
    logo_url: businessProfile.logoUrl ?? company.logo_url,
    primary_color: businessProfile.primaryColor ?? company.primary_color,
  });
}

export function buildSiteSurveySnapshot(
  survey: Tables<"site_surveys"> | null
): Json {
  if (!survey) return {};
  return sanitizeJsonSnapshot({
    survey_id: survey.id,
    status: survey.status,
    completed_at: survey.completed_at,
    site_address: survey.site_address,
    roof_type: survey.roof_type,
    available_roof_area_sqft: survey.available_roof_area_sqft,
    shading_assessment: survey.shading_assessment,
    electricity_connection_type: survey.electricity_connection_type,
    discom_name: survey.discom_name,
    sanctioned_load_kw: survey.sanctioned_load_kw,
    recommended_capacity_kw: survey.recommended_capacity_kw,
  });
}

export function buildCalculatorSnapshot(
  calculation: Tables<"solar_calculations"> | null
): Json {
  if (!calculation) return {};
  return sanitizeJsonSnapshot({
    calculation_id: calculation.id,
    segment: calculation.segment,
    title: calculation.title,
    created_at: calculation.created_at,
    inputs: calculation.inputs,
    assumptions: calculation.assumptions,
    outputs: calculation.outputs,
  });
}

export function buildSubsidySnapshot(params: {
  segment: QuotationSegment;
  grandTotalInr: number;
  indicativeSubsidyInr: number;
  subsidyEligibilityConfirmed: boolean;
}): Json {
  if (params.segment === "commercial") {
    return sanitizeJsonSnapshot({
      applicable: false,
      scheme_name: null,
      indicative_subsidy_inr: 0,
      epc_invoice_total_inr: params.grandTotalInr,
      indicative_net_customer_outlay_inr: params.grandTotalInr,
      eligibility_confirmed: false,
      disclaimer:
        "PM Surya Ghar residential subsidy does not apply to commercial solar quotations.",
    });
  }

  const subsidyPaise = inrToPaise(params.indicativeSubsidyInr);
  const grandTotalPaise = inrToPaise(params.grandTotalInr);
  const netOutlayPaise =
    grandTotalPaise > subsidyPaise ? grandTotalPaise - subsidyPaise : 0n;

  return sanitizeJsonSnapshot({
    applicable: subsidyPaise > 0n,
    scheme_name: subsidyPaise > 0n ? "PM Surya Ghar Muft Bijli Yojana (Indicative)" : null,
    indicative_subsidy_inr: paiseToInr(subsidyPaise),
    epc_invoice_total_inr: paiseToInr(grandTotalPaise),
    indicative_net_customer_outlay_inr: paiseToInr(netOutlayPaise),
    eligibility_confirmed: params.subsidyEligibilityConfirmed,
    disclaimer: params.subsidyEligibilityConfirmed
      ? "Subsidy remains subject to final DISCOM & government portal disbursement; GST invoice total reflects full EPC contract value."
      : "Indicative estimate only (eligibility not yet verified). Not deducted from taxable EPC invoice total.",
  });
}

export const ALLOWED_QUOTATION_TRANSITIONS: Record<
  QuotationStatus,
  readonly QuotationStatus[]
> = {
  draft: ["in_review", "approved"],
  in_review: ["draft", "approved"],
  approved: ["sent", "expired"],
  sent: ["accepted", "rejected", "expired"],
  accepted: [],
  rejected: [],
  expired: [],
  converted: [],
};

export const REVISABLE_QUOTATION_STATUSES: readonly QuotationStatus[] = [
  "approved",
  "sent",
  "rejected",
  "expired",
] as const;

export function isQuotationTransitionAllowed(
  fromStatus: QuotationStatus,
  toStatus: QuotationStatus
): boolean {
  return ALLOWED_QUOTATION_TRANSITIONS[fromStatus].includes(toStatus);
}

export function authorizeQuotationTransition(params: {
  fromStatus: QuotationStatus;
  toStatus: QuotationStatus;
  actorRole: CompanyRole;
  actorUserId: string;
  quotationCreatedBy: string;
}): { ok: true; activityType: LeadActivityType } | { ok: false; error: string } {
  const { fromStatus, toStatus, actorRole, actorUserId, quotationCreatedBy } =
    params;

  if (!isQuotationTransitionAllowed(fromStatus, toStatus)) {
    return {
      ok: false,
      error: `Cannot transition quotation from ${fromStatus} to ${toStatus}.`,
    };
  }

  if (fromStatus === "draft" && toStatus === "in_review") {
    if (!hasPermission(actorRole, "quotations:draft")) {
      return {
        ok: false,
        error: "Your role does not permit submitting quotations for review.",
      };
    }
    return { ok: true, activityType: "quotation_submitted" };
  }

  if (fromStatus === "in_review" && toStatus === "draft") {
    const canApprove = hasPermission(actorRole, "quotations:approve");
    const isCreatorWithDraftPerm =
      hasPermission(actorRole, "quotations:draft") &&
      quotationCreatedBy === actorUserId;
    if (!canApprove && !isCreatorWithDraftPerm) {
      return {
        ok: false,
        error:
          "Only reviewers or the draft creator can return an in-review quotation to draft.",
      };
    }
    return { ok: true, activityType: "quotation_updated" };
  }

  if (
    (fromStatus === "draft" || fromStatus === "in_review") &&
    toStatus === "approved"
  ) {
    if (!hasPermission(actorRole, "quotations:approve")) {
      return {
        ok: false,
        error:
          "Only owners, company admins, or sales managers can approve quotations.",
      };
    }
    return { ok: true, activityType: "quotation_approved" };
  }

  if (fromStatus === "approved" && toStatus === "sent") {
    if (!hasPermission(actorRole, "quotations:send")) {
      return {
        ok: false,
        error:
          "Only owners, company admins, or sales managers can mark quotations as sent.",
      };
    }
    return { ok: true, activityType: "quotation_sent" };
  }

  if (
    !hasAnyPermission(actorRole, ["quotations:approve", "quotations:send"])
  ) {
    return {
      ok: false,
      error:
        "Only owners, company admins, or sales managers can record quotation outcomes or expirations.",
    };
  }

  const outcomeMap: Partial<Record<QuotationStatus, LeadActivityType>> = {
    accepted: "quotation_accepted",
    rejected: "quotation_rejected",
    expired: "quotation_expired",
  };
  return {
    ok: true,
    activityType: outcomeMap[toStatus] ?? "quotation_updated",
  };
}

export function canCreateRevision(params: {
  status: QuotationStatus;
  isLatestRevision: boolean;
  actorRole: CompanyRole;
}): { ok: true } | { ok: false; error: string } {
  if (!hasPermission(params.actorRole, "quotations:draft")) {
    return {
      ok: false,
      error: "Your role does not permit creating quotation revisions.",
    };
  }
  if (!REVISABLE_QUOTATION_STATUSES.includes(params.status)) {
    return {
      ok: false,
      error:
        "Only approved, sent, rejected, or expired quotations can be revised into a new draft.",
    };
  }
  if (!params.isLatestRevision) {
    return {
      ok: false,
      error: "Only the latest revision of a quotation can be revised.",
    };
  }
  return { ok: true };
}
