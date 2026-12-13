import { computeLeadsDashboardMetrics, type LeadMetricInput, type SurveyMetricInput } from "@/lib/leads/metrics";
import { sanitizeBrandHttpsLogoUrl } from "@/lib/workspace/branding";
import type { QuotationSettingsReadiness } from "@/schemas/quotationSettings";
import type { ProjectStatus, QuotationStatus } from "@/types/database";

export interface ExecutiveLeadMetrics {
  totalLeads: number;
  activeLeads: number;
  newLeads: number;
  qualifiedLeads: number;
  surveysScheduled: number;
  followUpsDue: number;
  wonLeads: number;
  lostLeads: number;
  conversionRatePct: number;
}

export interface ExecutiveQuotationRowInput {
  status: QuotationStatus;
  grand_total_inr: number;
  is_latest_revision: boolean;
}

export interface ExecutiveQuotationMetrics {
  totalLatestCount: number;
  draftCount: number;
  inReviewCount: number;
  approvedCount: number;
  sentCount: number;
  acceptedCount: number;
  rejectedCount: number;
  expiredCount: number;
  openCount: number;
  openValueInr: number;
  sentValueInr: number;
  acceptedValueInr: number;
}

export interface ExecutiveProjectRowInput {
  status: ProjectStatus;
  system_capacity_kw: number | null;
}

export interface ExecutiveProjectMetrics {
  totalCount: number;
  activeCount: number;
  onHoldCount: number;
  completedCount: number;
  cancelledCount: number;
  activeCapacityKw: number;
}

export interface SetupReadinessItem {
  id: string;
  label: string;
  completed: boolean;
  href: string;
  detail: string;
}

function toSafePaise(amountInr: number): bigint {
  if (!Number.isFinite(amountInr) || amountInr <= 0) {
    return 0n;
  }
  const scaled = Math.round((amountInr + Number.EPSILON) * 100);
  if (!Number.isSafeInteger(scaled) || scaled <= 0) {
    return 0n;
  }
  return BigInt(scaled);
}

/**
 * Computes active-pipeline and lead KPIs strictly from tenant lead/survey rows.
 */
export function computeExecutiveLeadMetrics(
  leads: readonly LeadMetricInput[],
  surveys: readonly SurveyMetricInput[],
  referenceNow: Date = new Date()
): ExecutiveLeadMetrics {
  const base = computeLeadsDashboardMetrics(leads, surveys, referenceNow);
  const activeLeads = leads.filter(
    (lead) => lead.status !== "won" && lead.status !== "lost"
  ).length;

  return {
    ...base,
    activeLeads,
  };
}

/**
 * Computes exact quotation pipeline counts and INR totals from latest-revision rows.
 */
export function computeExecutiveQuotationMetrics(
  rows: readonly ExecutiveQuotationRowInput[]
): ExecutiveQuotationMetrics {
  let draftCount = 0;
  let inReviewCount = 0;
  let approvedCount = 0;
  let sentCount = 0;
  let acceptedCount = 0;
  let rejectedCount = 0;
  let expiredCount = 0;

  let openPaise = 0n;
  let sentPaise = 0n;
  let acceptedPaise = 0n;
  let totalLatestCount = 0;

  for (const row of rows) {
    if (!row.is_latest_revision) {
      continue;
    }
    totalLatestCount += 1;
    const rowPaise = toSafePaise(row.grand_total_inr);

    switch (row.status) {
      case "draft":
        draftCount += 1;
        openPaise += rowPaise;
        break;
      case "in_review":
        inReviewCount += 1;
        openPaise += rowPaise;
        break;
      case "approved":
        approvedCount += 1;
        openPaise += rowPaise;
        break;
      case "sent":
        sentCount += 1;
        sentPaise += rowPaise;
        openPaise += rowPaise;
        break;
      case "accepted":
        acceptedCount += 1;
        acceptedPaise += rowPaise;
        break;
      case "converted":
        break;
      case "rejected":
        rejectedCount += 1;
        break;
      case "expired":
        expiredCount += 1;
        break;
    }
  }

  return {
    totalLatestCount,
    draftCount,
    inReviewCount,
    approvedCount,
    sentCount,
    acceptedCount,
    rejectedCount,
    expiredCount,
    openCount: draftCount + inReviewCount + approvedCount + sentCount,
    openValueInr: Number(openPaise) / 100,
    sentValueInr: Number(sentPaise) / 100,
    acceptedValueInr: Number(acceptedPaise) / 100,
  };
}

/**
 * Computes separate EPC project execution metrics strictly from tenant project
 * rows (never from accepted quotations).
 */
export function computeExecutiveProjectMetrics(
  rows: readonly ExecutiveProjectRowInput[]
): ExecutiveProjectMetrics {
  let activeCount = 0;
  let onHoldCount = 0;
  let completedCount = 0;
  let cancelledCount = 0;
  let activeCapacityDeciKw = 0;

  for (const row of rows) {
    switch (row.status) {
      case "active":
        activeCount += 1;
        if (
          typeof row.system_capacity_kw === "number" &&
          Number.isFinite(row.system_capacity_kw) &&
          row.system_capacity_kw > 0
        ) {
          activeCapacityDeciKw += Math.round(row.system_capacity_kw * 100);
        }
        break;
      case "on_hold":
        onHoldCount += 1;
        break;
      case "completed":
        completedCount += 1;
        break;
      case "cancelled":
        cancelledCount += 1;
        break;
    }
  }

  return {
    totalCount: rows.length,
    activeCount,
    onHoldCount,
    completedCount,
    cancelledCount,
    activeCapacityKw: Number((activeCapacityDeciKw / 100).toFixed(2)),
  };
}

/**
 * Builds the non-confidential workspace setup readiness checklist for authorized
 * company administrators. Never exposes bank/PAN status to unauthorized roles.
 */
export function buildWorkspaceSetupChecklist(params: {
  logoUrl: string | null | undefined;
  readiness: QuotationSettingsReadiness | null;
  canViewBankDetails: boolean;
  settingsMigrationPending: boolean;
}): SetupReadinessItem[] {
  const { logoUrl, readiness, canViewBankDetails, settingsMigrationPending } =
    params;

  const hasValidLogo =
    Boolean(sanitizeBrandHttpsLogoUrl(logoUrl)) ||
    (typeof logoUrl === "string" && logoUrl.trim().length > 0);

  const items: SetupReadinessItem[] = [
    {
      id: "logo",
      label: "Company branding & logo",
      completed: hasValidLogo,
      href: "/settings/quotations",
      detail: hasValidLogo
        ? "Brand identity configured"
        : "Add an HTTPS logo URL or brand accent color",
    },
  ];

  if (settingsMigrationPending || !readiness) {
    return items;
  }

  items.push({
    id: "legal-profile",
    label: "GST & legal entity profile",
    completed: readiness.isProfileConfigured,
    href: "/settings/quotations",
    detail: readiness.isProfileConfigured
      ? "Legal name, GSTIN, and signatory ready"
      : `Missing: ${readiness.missingProfileFields.slice(0, 2).join(", ")}`,
  });

  items.push({
    id: "quotation-defaults",
    label: "Quotation validity & terms",
    completed: readiness.isDefaultsConfigured,
    href: "/settings/quotations",
    detail: readiness.isDefaultsConfigured
      ? "Validity and proposal terms configured"
      : `Missing: ${readiness.missingDefaultFields[0] ?? "Default terms"}`,
  });

  if (canViewBankDetails) {
    items.push({
      id: "payment-details",
      label: "PAN & NEFT/RTGS banking details",
      completed: readiness.isBankConfigured,
      href: "/settings/quotations",
      detail: readiness.isBankConfigured
        ? "Confidential billing profile configured"
        : "Add PAN and bank details for finance review",
    });
  }

  return items;
}
