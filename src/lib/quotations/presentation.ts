import { hasAnyPermission, type CompanyRole } from "@/lib/permissions";
import {
  createClientSubmissionToken,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/utils/submissionToken";
import {
  authorizeQuotationTransition,
  canCreateRevision,
  computeLineAmountsPaise,
  computeQuotationHeaderTotals,
  divRoundHalfUp,
  inrToPaise,
  paiseToInr,
  pctToBps,
  type ComputedLineAmounts,
  type ComputedQuotationHeaderTotals,
} from "@/lib/quotations/engine";
import { parseSavedCalculationRow, type SavedCalculationView } from "@/lib/calculator/snapshot";
import type { PaymentMilestoneItem } from "@/schemas/quotationSettings";
import {
  QUOTATION_CHARGE_CATEGORIES,
  QUOTATION_SEGMENTS,
  QUOTATION_STATUSES,
  QUOTATION_TAX_MODES,
} from "@/schemas/quotations";
import type {
  Json,
  QuotationChargeCategory,
  QuotationSegment,
  QuotationStatus,
  QuotationTaxMode,
  Tables,
} from "@/types/database";

export const QUOTATION_STATUS_LABELS: Record<QuotationStatus, string> = {
  draft: "Draft",
  in_review: "In Review",
  approved: "Approved",
  sent: "Sent",
  accepted: "Accepted",
  rejected: "Rejected",
  expired: "Expired",
  converted: "Converted",
};

export const QUOTATION_SEGMENT_LABELS: Record<QuotationSegment, string> = {
  residential: "Residential",
  commercial: "Commercial",
};

export const QUOTATION_TAX_MODE_LABELS: Record<QuotationTaxMode, string> = {
  intra_state_cgst_sgst: "Intra-state (CGST + SGST)",
  inter_state_igst: "Inter-state (IGST)",
};

export const QUOTATION_CHARGE_CATEGORY_LABELS: Record<
  QuotationChargeCategory,
  string
> = {
  installation: "Installation",
  transportation: "Transportation",
  civil_work: "Civil Work",
  electrical_work: "Electrical Work",
  additional_materials: "Additional Materials",
  commissioning: "Commissioning",
  net_metering: "Net Metering",
  other: "Other",
};

export function formatQuotationStatus(status: string): string {
  if ((QUOTATION_STATUSES as readonly string[]).includes(status)) {
    return QUOTATION_STATUS_LABELS[status as QuotationStatus];
  }
  return status.replace(/_/g, " ");
}

export function formatQuotationSegment(segment: string): string {
  if ((QUOTATION_SEGMENTS as readonly string[]).includes(segment)) {
    return QUOTATION_SEGMENT_LABELS[segment as QuotationSegment];
  }
  return segment.replace(/_/g, " ");
}

export function formatQuotationTaxMode(taxMode: string): string {
  if ((QUOTATION_TAX_MODES as readonly string[]).includes(taxMode)) {
    return QUOTATION_TAX_MODE_LABELS[taxMode as QuotationTaxMode];
  }
  return taxMode.replace(/_/g, " ");
}

export function formatQuotationChargeCategory(category: string): string {
  if ((QUOTATION_CHARGE_CATEGORIES as readonly string[]).includes(category)) {
    return QUOTATION_CHARGE_CATEGORY_LABELS[category as QuotationChargeCategory];
  }
  return category.replace(/_/g, " ");
}

export function formatQuotationCurrency(amountInr: number): string {
  if (!Number.isFinite(amountInr)) {
    return "₹0";
  }
  const hasDecimals = Math.abs(amountInr - Math.round(amountInr)) > 0.004;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(amountInr);
}

export function formatQuantityValue(value: number): string {
  if (!Number.isFinite(value)) {
    return "0";
  }
  return value.toLocaleString("en-IN", { maximumFractionDigits: 3 });
}

export function canViewInternalReviewNotes(role: CompanyRole): boolean {
  return hasAnyPermission(role, ["quotations:draft", "quotations:approve"]);
}

/**
 * Strips confidential `internal_review_notes` from quotation records when the
 * caller does not hold `quotations:draft` or `quotations:approve`.
 */
export function sanitizeQuotationForRole<
  T extends { internal_review_notes: string | null },
>(row: T, role: CompanyRole): T {
  if (canViewInternalReviewNotes(role)) {
    return row;
  }
  return {
    ...row,
    internal_review_notes: null,
  };
}

export interface AvailableQuotationTransitions {
  canEditDraft: boolean;
  canSubmitForReview: boolean;
  canReturnToDraft: boolean;
  canApprove: boolean;
  canMarkSent: boolean;
  canRecordAccepted: boolean;
  canRecordRejected: boolean;
  canExpire: boolean;
  canCreateRevision: boolean;
  canDeleteDraft: boolean;
}

export function getAvailableQuotationTransitions(params: {
  status: QuotationStatus;
  isLatestRevision: boolean;
  actorRole: CompanyRole;
  createdBy: string;
  actorUserId: string;
  hasRevisionHistory: boolean;
}): AvailableQuotationTransitions {
  const canDraft = hasAnyPermission(params.actorRole, ["quotations:draft"]);
  const isDraft = params.status === "draft";

  const checkTransition = (toStatus: QuotationStatus) =>
    authorizeQuotationTransition({
      fromStatus: params.status,
      toStatus,
      actorRole: params.actorRole,
      actorUserId: params.actorUserId,
      quotationCreatedBy: params.createdBy,
    }).ok;

  const revCheck = canCreateRevision({
    status: params.status,
    isLatestRevision: params.isLatestRevision,
    actorRole: params.actorRole,
  });

  const canDeleteDraft =
    isDraft &&
    params.isLatestRevision &&
    !params.hasRevisionHistory &&
    (params.actorRole === "owner" ||
      params.actorRole === "company_admin" ||
      (canDraft && params.createdBy === params.actorUserId));

  return {
    canEditDraft: isDraft && canDraft,
    canSubmitForReview: checkTransition("in_review"),
    canReturnToDraft: isDraft ? false : checkTransition("draft"),
    canApprove: checkTransition("approved"),
    canMarkSent: checkTransition("sent"),
    canRecordAccepted: checkTransition("accepted"),
    canRecordRejected: checkTransition("rejected"),
    canExpire: checkTransition("expired"),
    canCreateRevision: revCheck.ok,
    canDeleteDraft,
  };
}

export interface PreviewMilestoneRow {
  label: string;
  percentage: number;
  amountInr: number;
}

export interface QuotationBuilderPreview {
  isPreviewOnly: true;
  totals: ComputedQuotationHeaderTotals;
  milestones: PreviewMilestoneRow[];
  hasCalculationError: boolean;
  errorMessage: string | null;
}

export function parsePreviewNumberInput(raw: string | number): number {
  if (typeof raw === "number") {
    return raw;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? Number.NaN : Number(trimmed);
}

export function computeQuotationBuilderPreview(params: {
  segment: QuotationSegment;
  taxMode: QuotationTaxMode;
  lineItems: ReadonlyArray<{
    quantity: number;
    unitSellingPriceInr: number;
    discountPct: number;
    taxRatePct: number;
  }>;
  customCharges: ReadonlyArray<{
    quantity: number;
    unitPriceInr: number;
    discountPct: number;
    taxRatePct: number;
  }>;
  indicativeSubsidyInr: number;
  advanceAmountInr?: number | null;
  paymentMilestones?: readonly PaymentMilestoneItem[];
}): QuotationBuilderPreview {
  const emptyTotals = computeQuotationHeaderTotals({
    segment: params.segment,
    taxMode: params.taxMode,
    lineAmounts: [],
    chargeAmounts: [],
    indicativeSubsidyInr: 0,
  });

  const makeErrorResult = (message: string): QuotationBuilderPreview => ({
    isPreviewOnly: true,
    totals: emptyTotals,
    milestones: [],
    hasCalculationError: true,
    errorMessage: message,
  });

  try {
    const lineAmounts: ComputedLineAmounts[] = [];
    for (let i = 0; i < params.lineItems.length; i++) {
      const item = params.lineItems[i]!;
      const checked = computeSafeLinePreview({
        quantity: item.quantity,
        unitPriceInr: item.unitSellingPriceInr,
        discountPct: item.discountPct,
        taxRatePct: item.taxRatePct,
      });
      if (!checked.ok) {
        return makeErrorResult(`Line item #${i + 1}: ${checked.error}`);
      }
      lineAmounts.push(checked.amounts);
    }

    const chargeAmounts: ComputedLineAmounts[] = [];
    for (let i = 0; i < params.customCharges.length; i++) {
      const charge = params.customCharges[i]!;
      const checked = computeSafeLinePreview({
        quantity: charge.quantity,
        unitPriceInr: charge.unitPriceInr,
        discountPct: charge.discountPct,
        taxRatePct: charge.taxRatePct,
      });
      if (!checked.ok) {
        return makeErrorResult(`Custom charge #${i + 1}: ${checked.error}`);
      }
      chargeAmounts.push(checked.amounts);
    }

    if (params.segment === "residential") {
      if (
        !Number.isFinite(params.indicativeSubsidyInr) ||
        params.indicativeSubsidyInr < 0
      ) {
        return makeErrorResult("Indicative subsidy must be zero or greater.");
      }
    }

    if (
      params.advanceAmountInr !== undefined &&
      params.advanceAmountInr !== null &&
      (!Number.isFinite(params.advanceAmountInr) || params.advanceAmountInr < 0)
    ) {
      return makeErrorResult("Advance amount must be zero or greater.");
    }

    const safeSubsidy =
      params.segment === "commercial" ? 0 : params.indicativeSubsidyInr;

    const totals = computeQuotationHeaderTotals({
      segment: params.segment,
      taxMode: params.taxMode,
      lineAmounts,
      chargeAmounts,
      indicativeSubsidyInr: safeSubsidy,
      advanceAmountInr: params.advanceAmountInr,
      paymentMilestones: params.paymentMilestones,
    });

    const milestones: PreviewMilestoneRow[] = (
      params.paymentMilestones ?? []
    ).map((m) => ({
      label: m.label,
      percentage: m.percentage,
      amountInr: computeMilestoneAmountInr(totals.grandTotalInr, m.percentage),
    }));

    return {
      isPreviewOnly: true,
      totals,
      milestones,
      hasCalculationError: false,
      errorMessage: null,
    };
  } catch (err) {
    return makeErrorResult(
      err instanceof Error ? err.message : "Could not calculate preview totals."
    );
  }
}

export function resolveLeadQuotationPrefillHref(params: {
  leadId: string;
  surveys: ReadonlyArray<{ id: string; status: string }>;
  calculations: ReadonlyArray<{ id: string }>;
}): string {
  const search = new URLSearchParams({ leadId: params.leadId });

  const preferredSurvey =
    params.surveys.find((s) => s.status === "approved") ??
    params.surveys.find((s) => s.status === "completed") ??
    params.surveys.find((s) => s.status !== "cancelled");

  if (preferredSurvey) {
    search.set("surveyId", preferredSurvey.id);
  }

  const latestCalc = params.calculations[0];
  if (latestCalc) {
    search.set("calculationId", latestCalc.id);
  }

  return `/quotations/new?${search.toString()}`;
}

export function extractCalculationPrefillFields(calc: SavedCalculationView): {
  capacityKw: number | null;
  monthlyGenKwh: number | null;
  annualGenKwh: number | null;
  subsidyInr: number | null;
  panelWattageW: number | null;
} {
  const capacityKw = calc.summary.recommendedSystemKw;
  const annualGenKwh = calc.summary.annualGenerationYear1Kwh;
  const monthlyGenKwh =
    annualGenKwh !== null ? Math.round((annualGenKwh / 12) * 100) / 100 : null;
  const subsidyInr = calc.summary.subsidyInr;
  const rawPanel = calc.inputsRecord.panelWattageW;
  const panelWattageW =
    typeof rawPanel === "number" && Number.isFinite(rawPanel) ? rawPanel : null;
  return {
    capacityKw,
    monthlyGenKwh,
    annualGenKwh,
    subsidyInr,
    panelWattageW,
  };
}

export function extractSubsidyEligibilityConfirmed(raw: Json | null | undefined): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return false;
  }
  const obj = raw as Record<string, unknown>;
  return obj.eligibility_confirmed === true;
}

export function extractRevisionDisplaySummary(rawSnapshot: Json | null | undefined): {
  grandTotalInr: number | null;
  statusAtArchive: string | null;
} {
  if (!rawSnapshot || typeof rawSnapshot !== "object" || Array.isArray(rawSnapshot)) {
    return { grandTotalInr: null, statusAtArchive: null };
  }
  const obj = rawSnapshot as Record<string, unknown>;
  const grandTotalInr =
    typeof obj.grand_total_inr === "number" && Number.isFinite(obj.grand_total_inr)
      ? obj.grand_total_inr
      : null;
  const statusAtArchive =
    typeof obj.status === "string" ? formatQuotationStatus(obj.status) : null;
  return { grandTotalInr, statusAtArchive };
}

export type SafeLinePreviewResult =
  | { ok: true; amounts: ComputedLineAmounts }
  | { ok: false; error: string };

/**
 * Pure non-throwing wrapper around `computeLineAmountsPaise` for live builder UI
 * line previews so invalid user keystrokes never crash React rendering.
 */
export function computeSafeLinePreview(input: {
  quantity: number;
  unitPriceInr: number;
  discountPct: number;
  taxRatePct: number;
}): SafeLinePreviewResult {
  if (!Number.isFinite(input.quantity) || input.quantity <= 0) {
    return { ok: false, error: "Quantity must be greater than zero." };
  }
  if (!Number.isFinite(input.unitPriceInr) || input.unitPriceInr < 0) {
    return { ok: false, error: "Unit price must be zero or greater." };
  }
  if (
    !Number.isFinite(input.discountPct) ||
    input.discountPct < 0 ||
    input.discountPct > 100
  ) {
    return { ok: false, error: "Discount must be between 0% and 100%." };
  }
  if (
    !Number.isFinite(input.taxRatePct) ||
    input.taxRatePct < 0 ||
    input.taxRatePct > 28
  ) {
    return { ok: false, error: "GST must be between 0% and 28%." };
  }

  try {
    return {
      ok: true,
      amounts: computeLineAmountsPaise(input),
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Error ? err.message : "Invalid line item calculation.",
    };
  }
}

export function computeMilestoneAmountInr(
  grandTotalInr: number,
  percentage: number
): number {
  if (
    !Number.isFinite(grandTotalInr) ||
    grandTotalInr <= 0 ||
    !Number.isFinite(percentage) ||
    percentage <= 0 ||
    percentage > 100
  ) {
    return 0;
  }
  try {
    const grandTotalPaise = inrToPaise(grandTotalInr);
    const pctBps = pctToBps(percentage);
    return paiseToInr(divRoundHalfUp(grandTotalPaise * pctBps, 10_000n));
  } catch {
    return 0;
  }
}

export function parsePaymentMilestonesSnapshot(
  raw: Json | null | undefined,
  grandTotalInr?: number | null
): PreviewMilestoneRow[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const safeTotal =
    typeof grandTotalInr === "number" &&
    Number.isFinite(grandTotalInr) &&
    grandTotalInr >= 0
      ? grandTotalInr
      : 0;

  const rows: PreviewMilestoneRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const percentage =
      typeof obj.percentage === "number" &&
      Number.isFinite(obj.percentage) &&
      obj.percentage >= 0 &&
      obj.percentage <= 100
        ? obj.percentage
        : null;

    if (!label || percentage === null) {
      continue;
    }

    const explicitAmount =
      typeof obj.amount_inr === "number" &&
      Number.isFinite(obj.amount_inr) &&
      obj.amount_inr >= 0
        ? obj.amount_inr
        : typeof obj.amountInr === "number" &&
            Number.isFinite(obj.amountInr) &&
            obj.amountInr >= 0
          ? obj.amountInr
          : null;

    const amountInr =
      explicitAmount !== null
        ? explicitAmount
        : computeMilestoneAmountInr(safeTotal, percentage);

    rows.push({ label, percentage, amountInr });
  }
  return rows;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsExactQuotationNumber(
  text: string,
  quotationNumber: string,
  baseQuotationNumber: string
): boolean {
  const candidates = [quotationNumber, baseQuotationNumber].filter(
    (token) => token.trim().length > 0
  );
  for (const token of candidates) {
    const pattern = new RegExp(
      `(?:^|[^A-Z0-9-])${escapeRegExp(token)}(?=$|[^A-Z0-9-])`,
      "i"
    );
    if (pattern.test(text)) {
      return true;
    }
  }
  return false;
}

function isSameQuotationRevisionChainNumber(
  candidateNumber: string,
  quotationNumber: string,
  baseQuotationNumber: string
): boolean {
  if (!candidateNumber) return false;
  if (candidateNumber === quotationNumber || candidateNumber === baseQuotationNumber) {
    return true;
  }
  return (
    baseQuotationNumber.length > 0 &&
    candidateNumber.startsWith(`${baseQuotationNumber}-R`)
  );
}

/**
 * Filters lead activities down to events belonging specifically to the viewed
 * quotation (or prior revisions in its exact base quotation number chain).
 */
export function filterQuotationActivities(
  rawActivities: ReadonlyArray<Tables<"lead_activities">>,
  params: {
    quotationId: string;
    quotationNumber: string;
    baseQuotationNumber: string;
  }
): Tables<"lead_activities">[] {
  return rawActivities.filter((act) => {
    const meta =
      act.metadata &&
      typeof act.metadata === "object" &&
      !Array.isArray(act.metadata)
        ? (act.metadata as Record<string, unknown>)
        : {};
    const metaQuoteId =
      typeof meta.quotation_id === "string" ? meta.quotation_id.trim() : "";
    const metaBaseNum =
      typeof meta.base_quotation_number === "string"
        ? meta.base_quotation_number.trim()
        : "";
    const metaQuoteNum =
      typeof meta.quotation_number === "string"
        ? meta.quotation_number.trim()
        : "";

    if (metaQuoteId === params.quotationId) {
      return true;
    }

    if (metaQuoteId) {
      if (metaBaseNum) {
        return metaBaseNum === params.baseQuotationNumber;
      }
      if (metaQuoteNum) {
        return isSameQuotationRevisionChainNumber(
          metaQuoteNum,
          params.quotationNumber,
          params.baseQuotationNumber
        );
      }
      return false;
    }

    if (metaBaseNum) {
      return metaBaseNum === params.baseQuotationNumber;
    }

    if (metaQuoteNum) {
      return isSameQuotationRevisionChainNumber(
        metaQuoteNum,
        params.quotationNumber,
        params.baseQuotationNumber
      );
    }

    if (!act.activity_type.startsWith("quotation_")) {
      return false;
    }

    return (
      containsExactQuotationNumber(
        act.summary,
        params.quotationNumber,
        params.baseQuotationNumber
      ) ||
      containsExactQuotationNumber(
        act.details ?? "",
        params.quotationNumber,
        params.baseQuotationNumber
      )
    );
  });
}

/**
 * Resolves valid, tenant-consistent lead/survey/calculation prefill IDs without
 * pairing an orphaned survey or calculation to an unrelated lead.
 */
export function resolveBuilderPrefillLinks(params: {
  leads: ReadonlyArray<{ id: string }>;
  surveys: ReadonlyArray<{ id: string; leadId: string }>;
  calculations: ReadonlyArray<{ id: string; leadId: string | null }>;
  cleanLeadId: string | null;
  cleanSurveyId: string | null;
  cleanCalcId: string | null;
}): {
  initialLeadId: string | null;
  initialSurveyId: string | null;
  initialCalculationId: string | null;
} {
  const leadIds = new Set(params.leads.map((l) => l.id));
  const surveyMap = new Map(params.surveys.map((s) => [s.id, s]));
  const calcMap = new Map(params.calculations.map((c) => [c.id, c]));

  if (params.cleanLeadId) {
    if (!leadIds.has(params.cleanLeadId)) {
      return {
        initialLeadId: null,
        initialSurveyId: null,
        initialCalculationId: null,
      };
    }

    const matchedSurvey = params.cleanSurveyId
      ? surveyMap.get(params.cleanSurveyId)
      : undefined;
    const matchedCalc = params.cleanCalcId
      ? calcMap.get(params.cleanCalcId)
      : undefined;

    return {
      initialLeadId: params.cleanLeadId,
      initialSurveyId:
        matchedSurvey && matchedSurvey.leadId === params.cleanLeadId
          ? matchedSurvey.id
          : null,
      initialCalculationId:
        matchedCalc && matchedCalc.leadId === params.cleanLeadId
          ? matchedCalc.id
          : null,
    };
  }

  const matchedSurvey = params.cleanSurveyId
    ? surveyMap.get(params.cleanSurveyId)
    : undefined;
  const matchedCalc = params.cleanCalcId
    ? calcMap.get(params.cleanCalcId)
    : undefined;

  const surveyLeadId =
    matchedSurvey && leadIds.has(matchedSurvey.leadId)
      ? matchedSurvey.leadId
      : null;
  const calcLeadId =
    matchedCalc && matchedCalc.leadId && leadIds.has(matchedCalc.leadId)
      ? matchedCalc.leadId
      : null;

  if (params.cleanSurveyId && params.cleanCalcId) {
    if (surveyLeadId && calcLeadId && surveyLeadId === calcLeadId) {
      return {
        initialLeadId: surveyLeadId,
        initialSurveyId: matchedSurvey!.id,
        initialCalculationId: matchedCalc!.id,
      };
    }
    return {
      initialLeadId: null,
      initialSurveyId: null,
      initialCalculationId: null,
    };
  }

  if (surveyLeadId && matchedSurvey) {
    return {
      initialLeadId: surveyLeadId,
      initialSurveyId: matchedSurvey.id,
      initialCalculationId: null,
    };
  }

  if (calcLeadId && matchedCalc) {
    return {
      initialLeadId: calcLeadId,
      initialSurveyId: null,
      initialCalculationId: matchedCalc.id,
    };
  }

  return {
    initialLeadId: null,
    initialSurveyId: null,
    initialCalculationId: null,
  };
}

export {
  createClientSubmissionToken,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
};

export interface DraftHeaderMilestoneFormRow {
  label: string;
  percentage: string;
}

export interface DraftHeaderFormState {
  title: string;
  segment: QuotationSegment;
  taxMode: QuotationTaxMode;
  validUntil: string;
  assignedTo: string;
  siteSurveyId: string;
  solarCalculationId: string;
  systemCapacityKw: string;
  panelSummary: string;
  inverterSummary: string;
  monthlyGenKwh: string;
  annualGenKwh: string;
  indicativeSubsidyInr: string;
  subsidyEligibilityConfirmed: boolean;
  advanceInput: string;
  advanceModified: boolean;
  paymentMilestones: DraftHeaderMilestoneFormRow[];
  customerNotes: string;
  termsAndConditions: string;
  footerText: string;
  internalReviewNotes: string;
}

export function createDraftHeaderEditState(
  quotation: Tables<"quotations">,
  canViewInternalNotes: boolean
): DraftHeaderFormState {
  const milestones = parsePaymentMilestonesSnapshot(
    quotation.payment_milestones_snapshot,
    quotation.grand_total_inr
  );
  return {
    title: quotation.title,
    segment: quotation.segment,
    taxMode: quotation.tax_mode,
    validUntil: quotation.valid_until ?? "",
    assignedTo: quotation.assigned_to ?? "",
    siteSurveyId: quotation.site_survey_id ?? "",
    solarCalculationId: quotation.solar_calculation_id ?? "",
    systemCapacityKw:
      quotation.system_capacity_kw !== null
        ? String(quotation.system_capacity_kw)
        : "",
    panelSummary: quotation.panel_summary ?? "",
    inverterSummary: quotation.inverter_summary ?? "",
    monthlyGenKwh:
      quotation.estimated_monthly_generation_kwh !== null
        ? String(quotation.estimated_monthly_generation_kwh)
        : "",
    annualGenKwh:
      quotation.estimated_annual_generation_kwh !== null
        ? String(quotation.estimated_annual_generation_kwh)
        : "",
    indicativeSubsidyInr:
      quotation.segment === "commercial"
        ? "0"
        : String(quotation.indicative_subsidy_inr ?? 0),
    subsidyEligibilityConfirmed:
      quotation.segment === "commercial"
        ? false
        : extractSubsidyEligibilityConfirmed(quotation.subsidy_snapshot),
    advanceInput: "",
    advanceModified: false,
    paymentMilestones: milestones.map((m) => ({
      label: m.label,
      percentage: String(m.percentage),
    })),
    customerNotes: quotation.customer_notes ?? "",
    termsAndConditions: quotation.terms_and_conditions ?? "",
    footerText: quotation.footer_text ?? "",
    internalReviewNotes: canViewInternalNotes
      ? quotation.internal_review_notes ?? ""
      : "",
  };
}

/**
 * Transitions draft header segment cleanly: switching to commercial immediately
 * clears subsidy and eligibility confirmation so returning to residential never
 * resurrects an obsolete subsidy amount.
 */
export function applySegmentChangeToDraftHeader(
  state: DraftHeaderFormState,
  nextSegment: QuotationSegment
): DraftHeaderFormState {
  if (nextSegment === "commercial") {
    return {
      ...state,
      segment: nextSegment,
      indicativeSubsidyInr: "0",
      subsidyEligibilityConfirmed: false,
    };
  }
  return {
    ...state,
    segment: nextSegment,
  };
}

export function buildDraftHeaderUpdatePayload(params: {
  quotation: Tables<"quotations">;
  form: DraftHeaderFormState;
  canApprove: boolean;
  canViewInternalNotes: boolean;
  submissionToken: string | null;
}) {
  const { quotation, form, canApprove, canViewInternalNotes, submissionToken } =
    params;

  const cleanedMilestones = form.paymentMilestones
    .map((m) => ({
      label: m.label.trim(),
      percentage: Number(m.percentage),
    }))
    .filter((m) => m.label !== "" || Number.isFinite(m.percentage))
    .map((m) => ({
      label: m.label,
      percentage: Number.isFinite(m.percentage) ? m.percentage : 0,
    }));

  return {
    quotationId: quotation.id,
    siteSurveyId: form.siteSurveyId || null,
    solarCalculationId: form.solarCalculationId || null,
    segment: form.segment,
    title: form.title,
    taxMode: form.taxMode,
    assignedTo: canApprove ? form.assignedTo || null : quotation.assigned_to,
    validUntil: form.validUntil || null,
    systemCapacityKw:
      form.systemCapacityKw.trim() === "" ? null : form.systemCapacityKw,
    panelSummary: form.panelSummary.trim() || null,
    inverterSummary: form.inverterSummary.trim() || null,
    estimatedMonthlyGenerationKwh:
      form.monthlyGenKwh.trim() === "" ? null : form.monthlyGenKwh,
    estimatedAnnualGenerationKwh:
      form.annualGenKwh.trim() === "" ? null : form.annualGenKwh,
    indicativeSubsidyInr:
      form.segment === "commercial" ? 0 : form.indicativeSubsidyInr || "0",
    subsidyEligibilityConfirmed:
      form.segment === "commercial" ? false : form.subsidyEligibilityConfirmed,
    advanceAmountInr: !form.advanceModified
      ? undefined
      : form.advanceInput.trim() === ""
        ? null
        : form.advanceInput,
    paymentMilestones: cleanedMilestones,
    customerNotes: form.customerNotes.trim() || null,
    termsAndConditions: form.termsAndConditions.trim() || null,
    footerText: form.footerText.trim() || null,
    internalReviewNotes: canViewInternalNotes
      ? form.internalReviewNotes.trim() || null
      : quotation.internal_review_notes,
    submissionToken,
  };
}

export function parseQuotationCalculationOption(
  row: Tables<"solar_calculations">
): SavedCalculationView {
  return parseSavedCalculationRow(row, {
    createdByName: null,
    canDelete: false,
  });
}
