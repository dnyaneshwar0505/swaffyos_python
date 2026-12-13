import "server-only";

import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import {
  requireActiveWorkspacePermission,
  requireAnyActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import type { BusinessType } from "@/lib/permissions/roles";
import {
  canCreateRevision,
  computeLineAmountsPaise,
  inrToPaise,
  paiseToInr,
  signedDivRoundHalfUp,
} from "@/lib/quotations/engine";
import {
  buildOfficialPdfSnapshotPayload,
  computeCanonicalPdfSnapshotHash,
  isEligibleForOfficialPdf,
} from "@/lib/quotations/pdf/snapshot";
import {
  toQuotationPdfDocumentView,
  type QuotationPdfDocumentView,
} from "@/lib/quotations/pdf/storage";
import {
  toQuotationCustomerResponseView,
  toQuotationShareEventView,
  toQuotationShareLinkView,
  type QuotationCustomerResponseView,
  type QuotationShareEventView,
  type QuotationShareLinkView,
} from "@/lib/quotations/sharing";
import {
  canViewInternalReviewNotes,
  filterQuotationActivities,
  parseQuotationCalculationOption,
  resolveBuilderPrefillLinks,
  sanitizeQuotationForRole,
} from "@/lib/quotations/presentation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  resolveCompanyBusinessProfile,
  resolveCompanyQuotationDefaults,
  type CompanyBusinessProfileView,
  type CompanyQuotationDefaultsView,
} from "@/schemas/quotationSettings";
import {
  QUOTATION_UUID_PATTERN,
  listQuotationsFilterSchema,
  type ListQuotationsFilterInput,
} from "@/schemas/quotations";
import type { SavedCalculationView } from "@/lib/calculator/snapshot";
import type {
  ProductCategory,
  ProductSegmentCompatibility,
  QuotationSegment,
  QuotationStatus,
  RoofType,
  SiteSurveyStatus,
  Tables,
} from "@/types/database";

const QUOTATION_READ_PERMISSIONS = [
  "quotations:read_all",
  "quotations:read_assigned",
] as const;

function isSchemaMissingError(message: string | undefined): boolean {
  if (!message) return false;
  const normalized = message.toLowerCase();
  return (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache") ||
    normalized.includes("relation")
  );
}

export interface QuotationCapabilities {
  canDraft: boolean;
  canApprove: boolean;
  canSend: boolean;
  canGeneratePdf: boolean;
  canViewCost: boolean;
  canViewPaymentInstructions: boolean;
  canViewInternalNotes: boolean;
}

export interface QuotationListItemView {
  id: string;
  companyId: string;
  quotationGroupId: string;
  parentQuotationId: string | null;
  quotationNumber: string;
  baseQuotationNumber: string;
  revisionNumber: number;
  isLatestRevision: boolean;
  leadId: string | null;
  siteSurveyId: string | null;
  solarCalculationId: string | null;
  segment: QuotationSegment;
  title: string;
  status: QuotationStatus;
  customerName: string;
  systemCapacityKw: number | null;
  taxMode: Tables<"quotations">["tax_mode"];
  subtotalInr: number;
  discountInr: number;
  taxableAmountInr: number;
  totalTaxInr: number;
  grandTotalInr: number;
  indicativeSubsidyInr: number;
  issueDate: string | null;
  validUntil: string | null;
  assignedTo: string | null;
  assignedName: string | null;
  createdBy: string;
  createdByName: string | null;
  convertedProjectId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedQuotationsResult {
  items: QuotationListItemView[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  migrationPending: boolean;
  capabilities: QuotationCapabilities;
}

export interface ConfidentialQuotationMarginSummary {
  totalPurchaseCostInr: number;
  totalTaxableSellingInr: number;
  grossProfitInr: number;
  grossMarginPct: number | null;
  markupPct: number | null;
  uncostedProductItemCount: number;
  customLineItemCount: number;
}

export interface QuotationActivityView {
  id: string;
  activityType: Tables<"lead_activities">["activity_type"];
  description: string;
  actorName: string | null;
  createdAt: string;
}

export interface QuotationDetailData {
  quotation: Tables<"quotations">;
  lineItems: Tables<"quotation_line_items">[];
  customCharges: Tables<"quotation_custom_charges">[];
  revisions: Tables<"quotation_revisions">[];
  activities: QuotationActivityView[];
  pdfDocuments: QuotationPdfDocumentView[];
  expectedPdfSnapshotHash: string | null;
  shareLinks: QuotationShareLinkView[];
  customerResponses: QuotationCustomerResponseView[];
  shareEvents: QuotationShareEventView[];
  /**
   * Strictly `null` unless the caller holds `finance:read` or
   * `company:manage_settings` (`owner`, `company_admin`, `finance`).
   */
  paymentInstructions: Tables<"quotation_payment_instructions"> | null;
  /**
   * Strictly `null` unless the caller holds `products:view_cost`
   * (`owner`, `company_admin`, `operations`, `finance`).
   */
  confidentialMarginSummary: ConfidentialQuotationMarginSummary | null;
  createdByName: string | null;
  assignedName: string | null;
  canRevise: boolean;
  canEditDraft: boolean;
  canDeleteDraft: boolean;
  capabilities: QuotationCapabilities;
}

export function resolveQuotationCapabilities(
  context: WorkspaceAuthorizationContext
): QuotationCapabilities {
  const canSend = hasPermission(context.role, "quotations:send");
  return {
    canDraft: hasPermission(context.role, "quotations:draft"),
    canApprove: hasPermission(context.role, "quotations:approve"),
    canSend,
    canGeneratePdf: canSend,
    canViewCost: hasPermission(context.role, "products:view_cost"),
    canViewPaymentInstructions: hasAnyPermission(context.role, [
      "company:manage_settings",
      "finance:read",
    ]),
    canViewInternalNotes: canViewInternalReviewNotes(context.role),
  };
}

async function resolveProfileNames(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  userIds: readonly string[]
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(userIds.filter(Boolean)));
  if (unique.length === 0) return new Map();

  const { data } = await supabase
    .from("profiles")
    .select("id, full_name, email")
    .in("id", unique);

  const map = new Map<string, string>();
  for (const row of data ?? []) {
    const label =
      row.full_name?.trim() || row.email?.split("@")[0] || "Team member";
    map.set(row.id, label);
  }
  return map;
}

function toListItemView(
  row: Tables<"quotations">,
  profileMap: Map<string, string>
): QuotationListItemView {
  return {
    id: row.id,
    companyId: row.company_id,
    quotationGroupId: row.quotation_group_id,
    parentQuotationId: row.parent_quotation_id,
    quotationNumber: row.quotation_number,
    baseQuotationNumber: row.base_quotation_number,
    revisionNumber: row.revision_number,
    isLatestRevision: row.is_latest_revision,
    leadId: row.lead_id,
    siteSurveyId: row.site_survey_id,
    solarCalculationId: row.solar_calculation_id,
    segment: row.segment,
    title: row.title,
    status: row.status,
    customerName: row.customer_name,
    systemCapacityKw: row.system_capacity_kw,
    taxMode: row.tax_mode,
    subtotalInr: row.subtotal_inr,
    discountInr: row.discount_inr,
    taxableAmountInr: row.taxable_amount_inr,
    totalTaxInr: row.total_tax_inr,
    grandTotalInr: row.grand_total_inr,
    indicativeSubsidyInr: row.indicative_subsidy_inr,
    issueDate: row.issue_date,
    validUntil: row.valid_until,
    assignedTo: row.assigned_to,
    assignedName: row.assigned_to
      ? profileMap.get(row.assigned_to) ?? null
      : null,
    createdBy: row.created_by,
    createdByName: profileMap.get(row.created_by) ?? null,
    convertedProjectId: row.converted_project_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Lists quotations visible to the active authenticated member with pagination
 * and filters. Never reads or exposes confidential banking or product costs.
 */
export async function listCompanyQuotations(
  context: WorkspaceAuthorizationContext,
  rawFilters: Partial<ListQuotationsFilterInput> = {}
): Promise<PaginatedQuotationsResult> {
  requireAnyActiveWorkspacePermission(context, QUOTATION_READ_PERMISSIONS);
  const capabilities = resolveQuotationCapabilities(context);

  const parsed = listQuotationsFilterSchema.safeParse(rawFilters);
  const filters = parsed.success
    ? parsed.data
    : {
      page: 1,
      pageSize: 20,
      status: "all" as const,
      segment: "all" as const,
      leadId: null,
      query: null,
    };

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("quotations")
    .select("*", { count: "exact" })
    .eq("company_id", context.companyId)
    .order("updated_at", { ascending: false });

  if (filters.status && filters.status !== "all") {
    query = query.eq("status", filters.status);
  }
  if (filters.segment && filters.segment !== "all") {
    query = query.eq("segment", filters.segment);
  }
  if (filters.leadId) {
    query = query.eq("lead_id", filters.leadId);
  }
  if (filters.query) {
    const escaped = filters.query.replace(/[%_,()]/g, " ").trim();
    if (escaped.length > 0) {
      query = query.or(
        `quotation_number.ilike.%${escaped}%,title.ilike.%${escaped}%,customer_name.ilike.%${escaped}%`
      );
    }
  }

  const from = (filters.page - 1) * filters.pageSize;
  const to = from + filters.pageSize - 1;
  const { data, count, error } = await query.range(from, to);

  if (error) {
    if (isSchemaMissingError(error.message)) {
      return {
        items: [],
        totalCount: 0,
        page: filters.page,
        pageSize: filters.pageSize,
        totalPages: 0,
        migrationPending: true,
        capabilities,
      };
    }
    throw new Error("Could not load quotations right now.");
  }

  const rows = (data ?? []) as Tables<"quotations">[];
  const profileIds = rows.flatMap((r) =>
    [r.created_by, r.assigned_to].filter((id): id is string => Boolean(id))
  );
  const profileMap = await resolveProfileNames(supabase, profileIds);

  const totalCount = count ?? rows.length;
  const totalPages =
    totalCount > 0 ? Math.ceil(totalCount / filters.pageSize) : 0;

  return {
    items: rows.map((row) => toListItemView(row, profileMap)),
    totalCount,
    page: filters.page,
    pageSize: filters.pageSize,
    totalPages,
    migrationPending: false,
    capabilities,
  };
}

export async function listQuotationsForLead(
  context: WorkspaceAuthorizationContext,
  leadId: string
): Promise<QuotationListItemView[]> {
  requireAnyActiveWorkspacePermission(context, QUOTATION_READ_PERMISSIONS);
  if (!QUOTATION_UUID_PATTERN.test(leadId.trim())) {
    return [];
  }

  const res = await listCompanyQuotations(context, {
    leadId: leadId.trim(),
    page: 1,
    pageSize: 100,
  });
  return res.items;
}

/**
 * Loads full quotation details scoped to `context.companyId` and RLS.
 * Banking instructions and purchase-cost margins are stripped/omitted unless
 * the caller holds explicit authorization (`finance:read` / `products:view_cost`).
 */
export async function getQuotationDetail(
  context: WorkspaceAuthorizationContext,
  quotationId: string
): Promise<QuotationDetailData | null> {
  requireAnyActiveWorkspacePermission(context, QUOTATION_READ_PERMISSIONS);
  if (!QUOTATION_UUID_PATTERN.test(quotationId.trim())) {
    return null;
  }

  const capabilities = resolveQuotationCapabilities(context);
  const supabase = await createSupabaseServerClient();
  const cleanId = quotationId.trim();

  const { data: quoteRow, error: quoteError } = await supabase
    .from("quotations")
    .select("*")
    .eq("company_id", context.companyId)
    .eq("id", cleanId)
    .maybeSingle();

  if (quoteError) {
    if (isSchemaMissingError(quoteError.message)) {
      return null;
    }
    throw new Error("Could not load quotation details.");
  }

  if (!quoteRow) {
    return null;
  }

  const rawQuoteRow = quoteRow as Tables<"quotations">;
  const safeQuoteRow = sanitizeQuotationForRole(rawQuoteRow, context.role);

  const [
    itemsRes,
    chargesRes,
    revisionsRes,
    paymentRes,
    rawActivities,
    rawPdfDocs,
    rawShareLinks,
    rawCustomerResponses,
    rawShareEvents,
  ] =
    await Promise.all([
      supabase
        .from("quotation_line_items")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("quotation_id", cleanId)
        .order("display_order", { ascending: true })
        .order("created_at", { ascending: true }),
      supabase
        .from("quotation_custom_charges")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("quotation_id", cleanId)
        .order("display_order", { ascending: true })
        .order("created_at", { ascending: true }),
      supabase
        .from("quotation_revisions")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("quotation_id", cleanId)
        .order("revision_number", { ascending: false }),
      capabilities.canViewPaymentInstructions && safeQuoteRow.status !== "draft"
        ? supabase
            .from("quotation_payment_instructions")
            .select("*")
            .eq("company_id", context.companyId)
            .eq("quotation_id", cleanId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      safeQuoteRow.lead_id
        ? Promise.resolve(
            supabase
              .from("lead_activities")
              .select("*")
              .eq("company_id", context.companyId)
              .eq("lead_id", safeQuoteRow.lead_id)
              .order("created_at", { ascending: false })
              .limit(40)
          )
            .then((res) => (res?.data ?? []) as Tables<"lead_activities">[])
            .catch(() => [] as Tables<"lead_activities">[])
        : Promise.resolve([] as Tables<"lead_activities">[]),
      Promise.resolve(
        supabase
          .from("quotation_pdf_documents")
          .select("*")
          .eq("company_id", context.companyId)
          .eq("quotation_id", cleanId)
          .order("created_at", { ascending: false })
      )
        .then((res) =>
          res?.error
            ? ([] as Tables<"quotation_pdf_documents">[])
            : ((res?.data ?? []) as Tables<"quotation_pdf_documents">[])
        )
        .catch(() => [] as Tables<"quotation_pdf_documents">[]),
      Promise.resolve(
        supabase
          .from("quotation_share_links")
          .select(
            "id, company_id, quotation_id, token_hint, label, allow_pdf_download, allow_customer_response, expires_at, revoked_at, revoked_by, revocation_reason, view_count, download_count, last_viewed_at, last_downloaded_at, last_response_type, last_responded_at, created_by, created_at, updated_at"
          )
          .eq("company_id", context.companyId)
          .eq("quotation_id", cleanId)
          .order("created_at", { ascending: false })
      )
        .then((res) =>
          res?.error
            ? ([] as Array<Omit<Tables<"quotation_share_links">, "token_hash">>)
            : ((res?.data ?? []) as Array<
                Omit<Tables<"quotation_share_links">, "token_hash">
              >)
        )
        .catch(
          () => [] as Array<Omit<Tables<"quotation_share_links">, "token_hash">>
        ),
      Promise.resolve(
        supabase
          .from("quotation_customer_responses")
          .select(
            "id, company_id, quotation_id, share_link_id, response_type, responder_name, responder_email, responder_phone, confirmation_text, comment, snapshot_hash_at_response, created_at"
          )
          .eq("company_id", context.companyId)
          .eq("quotation_id", cleanId)
          .order("created_at", { ascending: false })
      )
        .then((res) =>
          res?.error
            ? ([] as Array<
                Omit<
                  Tables<"quotation_customer_responses">,
                  "ip_hash" | "user_agent" | "submission_token"
                >
              >)
            : ((res?.data ?? []) as Array<
                Omit<
                  Tables<"quotation_customer_responses">,
                  "ip_hash" | "user_agent" | "submission_token"
                >
              >)
        )
        .catch(
          () =>
            [] as Array<
              Omit<
                Tables<"quotation_customer_responses">,
                "ip_hash" | "user_agent" | "submission_token"
              >
            >
        ),
      Promise.resolve(
        supabase
          .from("quotation_share_events")
          .select("id, company_id, quotation_id, share_link_id, event_type, created_at")
          .eq("company_id", context.companyId)
          .eq("quotation_id", cleanId)
          .order("created_at", { ascending: false })
          .limit(25)
      )
        .then((res) =>
          res?.error
            ? ([] as Array<
                Omit<Tables<"quotation_share_events">, "ip_hash" | "user_agent">
              >)
            : ((res?.data ?? []) as Array<
                Omit<Tables<"quotation_share_events">, "ip_hash" | "user_agent">
              >)
        )
        .catch(
          () =>
            [] as Array<
              Omit<Tables<"quotation_share_events">, "ip_hash" | "user_agent">
            >
        ),
    ]);

  const quotationActivitiesRows = filterQuotationActivities(rawActivities, {
    quotationId: safeQuoteRow.id,
    quotationNumber: safeQuoteRow.quotation_number,
    baseQuotationNumber: safeQuoteRow.base_quotation_number,
  });

  const lineItems = (itemsRes.data ?? []) as Tables<"quotation_line_items">[];
  const customCharges = (chargesRes.data ?? []) as Tables<"quotation_custom_charges">[];
  const revisions = (revisionsRes.data ?? []) as Tables<"quotation_revisions">[];

  let confidentialMarginSummary: ConfidentialQuotationMarginSummary | null =
    null;

  if (capabilities.canViewCost) {
    const productIds = Array.from(
      new Set(
        lineItems
          .map((item) => item.company_product_id)
          .filter((id): id is string => Boolean(id))
      )
    );

    const costMap = new Map<string, number>();
    if (productIds.length > 0) {
      const { data: costsData } = await supabase
        .from("company_product_costs")
        .select("company_product_id, purchase_cost_inr")
        .eq("company_id", context.companyId)
        .in("company_product_id", productIds);

      for (const costRow of costsData ?? []) {
        costMap.set(costRow.company_product_id, costRow.purchase_cost_inr);
      }
    }

    let totalCostPaise = 0n;
    let totalSellingPaise = 0n;
    let uncostedProductItemCount = 0;
    let customLineItemCount = 0;

    for (const item of lineItems) {
      totalSellingPaise += inrToPaise(item.line_subtotal_inr);
      if (!item.company_product_id) {
        customLineItemCount += 1;
        continue;
      }
      const unitCost = costMap.get(item.company_product_id);
      if (unitCost === undefined) {
        uncostedProductItemCount += 1;
        continue;
      }
      const lineCost = computeLineAmountsPaise({
        quantity: item.quantity,
        unitPriceInr: unitCost,
        discountPct: 0,
        taxRatePct: 0,
      });
      totalCostPaise += lineCost.grossPaise;
    }

    for (const charge of customCharges) {
      totalSellingPaise += inrToPaise(charge.subtotal_inr);
    }

    const grossProfitPaise = totalSellingPaise - totalCostPaise;
    const grossMarginPct =
      totalSellingPaise > 0n
        ? Number(signedDivRoundHalfUp(grossProfitPaise * 10_000n, totalSellingPaise)) /
        100
        : null;
    const markupPct =
      totalCostPaise > 0n
        ? Number(signedDivRoundHalfUp(grossProfitPaise * 10_000n, totalCostPaise)) /
        100
        : null;

    confidentialMarginSummary = {
      totalPurchaseCostInr: paiseToInr(totalCostPaise),
      totalTaxableSellingInr: paiseToInr(totalSellingPaise),
      grossProfitInr: paiseToInr(grossProfitPaise),
      grossMarginPct,
      markupPct,
      uncostedProductItemCount,
      customLineItemCount,
    };
  }

  const profileIds = [
    safeQuoteRow.created_by,
    safeQuoteRow.assigned_to,
    ...quotationActivitiesRows.map((a) => a.actor_user_id),
    ...rawPdfDocs.map((d) => d.created_by),
    ...rawShareLinks.flatMap((l) => [l.created_by, l.revoked_by]),
  ].filter((id): id is string => Boolean(id));
  const profileMap = await resolveProfileNames(supabase, profileIds);

  const canRevise = canCreateRevision({
    status: safeQuoteRow.status,
    isLatestRevision: safeQuoteRow.is_latest_revision,
    actorRole: context.role,
  }).ok;

  const canEditDraft =
    safeQuoteRow.status === "draft" && capabilities.canDraft;

  const canDeleteDraft =
    safeQuoteRow.status === "draft" &&
    safeQuoteRow.is_latest_revision &&
    revisions.length === 0 &&
    (context.role === "owner" ||
      context.role === "company_admin" ||
      (capabilities.canDraft && safeQuoteRow.created_by === context.userId));

  const activities: QuotationActivityView[] = quotationActivitiesRows.map(
    (act) => ({
      id: act.id,
      activityType: act.activity_type,
      description: act.details ? `${act.summary} — ${act.details}` : act.summary,
      actorName: act.actor_user_id
        ? profileMap.get(act.actor_user_id) ?? "Team member"
        : "System",
      createdAt: act.created_at,
    })
  );

  let expectedPdfSnapshotHash: string | null = null;
  if (
    isEligibleForOfficialPdf(safeQuoteRow.status) &&
    lineItems.length + customCharges.length > 0
  ) {
    try {
      const pdfSnapshot = buildOfficialPdfSnapshotPayload({
        quotation: safeQuoteRow,
        lineItems,
        customCharges,
      });
      expectedPdfSnapshotHash = computeCanonicalPdfSnapshotHash(pdfSnapshot);
    } catch {
      expectedPdfSnapshotHash = null;
    }
  }

  const pdfDocuments: QuotationPdfDocumentView[] = rawPdfDocs.map((doc) =>
    toQuotationPdfDocumentView(
      doc,
      doc.created_by ? profileMap.get(doc.created_by) ?? null : null
    )
  );

  const shareLinks: QuotationShareLinkView[] = rawShareLinks.map((link) =>
    toQuotationShareLinkView(link, {
      createdByName: link.created_by ? profileMap.get(link.created_by) ?? null : null,
      revokedByName: link.revoked_by ? profileMap.get(link.revoked_by) ?? null : null,
    })
  );

  const customerResponses: QuotationCustomerResponseView[] =
    rawCustomerResponses.map((resp) => toQuotationCustomerResponseView(resp));

  const shareEvents: QuotationShareEventView[] = rawShareEvents.map((evt) =>
    toQuotationShareEventView(evt)
  );

  return {
    quotation: safeQuoteRow,
    lineItems,
    customCharges,
    revisions,
    activities,
    pdfDocuments,
    expectedPdfSnapshotHash,
    shareLinks,
    customerResponses,
    shareEvents,
    paymentInstructions: paymentRes.data ?? null,
    confidentialMarginSummary,
    createdByName: profileMap.get(safeQuoteRow.created_by) ?? null,
    assignedName: safeQuoteRow.assigned_to
      ? profileMap.get(safeQuoteRow.assigned_to) ?? null
      : null,
    canRevise,
    canEditDraft,
    canDeleteDraft,
    capabilities,
  };
}

export interface QuotationBuilderLeadOption {
  id: string;
  customerName: string;
  customerType: Tables<"leads">["customer_type"];
  requirementType: Tables<"leads">["requirement_type"];
  commercialBusinessName: string | null;
  phone: string;
  email: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  gstNumber: string | null;
  status: Tables<"leads">["status"];
  assignedTo: string | null;
}

export interface QuotationBuilderSurveyOption {
  id: string;
  leadId: string;
  status: SiteSurveyStatus;
  siteAddress: string;
  roofType: RoofType | null;
  availableRoofAreaSqft: number | null;
  sanctionedLoadKw: number | null;
  recommendedCapacityKw: number | null;
  scheduledFor: string | null;
  createdAt: string;
}

export interface QuotationBuilderProductOption {
  id: string;
  name: string;
  sku: string | null;
  category: ProductCategory;
  brand: string | null;
  modelNumber: string | null;
  description: string | null;
  unitOfMeasure: string;
  segmentCompatibility: ProductSegmentCompatibility;
  sellingPriceInr: number;
  minSellingPriceInr: number | null;
  gstRatePct: number;
  defaultDiscountPct: number;
}

export interface QuotationBuilderTeamMember {
  userId: string;
  fullName: string;
  role: string;
}

export interface QuotationBuilderBootstrapData {
  migrationPending: boolean;
  availableSegments: QuotationSegment[];
  capabilities: QuotationCapabilities;
  leads: QuotationBuilderLeadOption[];
  surveys: QuotationBuilderSurveyOption[];
  calculations: SavedCalculationView[];
  products: QuotationBuilderProductOption[];
  teamMembers: QuotationBuilderTeamMember[];
  quotationDefaults: CompanyQuotationDefaultsView;
  businessProfile: CompanyBusinessProfileView;
  companyName: string;
  initialLeadId: string | null;
  initialSurveyId: string | null;
  initialCalculationId: string | null;
}

/**
 * Loads non-confidential bootstrap options for the Quotation Builder (`/quotations/new`
 * and draft editor) strictly scoped to `context.companyId`.
 * Never queries `company_product_costs` or `company_financial_profiles`.
 */
export async function getQuotationBuilderBootstrap(
  context: WorkspaceAuthorizationContext,
  prefill: {
    leadId?: string | null;
    surveyId?: string | null;
    calculationId?: string | null;
  } = {}
): Promise<QuotationBuilderBootstrapData> {
  requireActiveWorkspacePermission(context, "quotations:draft");
  const capabilities = resolveQuotationCapabilities(context);
  const supabase = await createSupabaseServerClient();

  const cleanLeadId =
    prefill.leadId && QUOTATION_UUID_PATTERN.test(prefill.leadId.trim())
      ? prefill.leadId.trim()
      : null;
  const cleanSurveyId =
    prefill.surveyId && QUOTATION_UUID_PATTERN.test(prefill.surveyId.trim())
      ? prefill.surveyId.trim()
      : null;
  const cleanCalcId =
    prefill.calculationId &&
    QUOTATION_UUID_PATTERN.test(prefill.calculationId.trim())
      ? prefill.calculationId.trim()
      : null;

  const [
    companyRes,
    settingsRes,
    businessRes,
    leadsRes,
    explicitLeadRes,
    surveysRes,
    calcsRes,
    productsRes,
    membersRes,
  ] = await Promise.all([
    supabase
      .from("companies")
      .select("id, name, business_type, logo_url, primary_color")
      .eq("id", context.companyId)
      .maybeSingle(),
    supabase
      .from("company_settings")
      .select("quotation_defaults")
      .eq("company_id", context.companyId)
      .maybeSingle(),
    supabase
      .from("company_business_profiles")
      .select("*")
      .eq("company_id", context.companyId)
      .maybeSingle(),
    supabase
      .from("leads")
      .select(
        "id, customer_name, customer_type, requirement_type, commercial_business_name, phone, email, address, city, state, gst_number, status, assigned_to"
      )
      .eq("company_id", context.companyId)
      .order("updated_at", { ascending: false })
      .limit(200),
    cleanLeadId
      ? supabase
          .from("leads")
          .select(
            "id, customer_name, customer_type, requirement_type, commercial_business_name, phone, email, address, city, state, gst_number, status, assigned_to"
          )
          .eq("company_id", context.companyId)
          .eq("id", cleanLeadId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase
      .from("site_surveys")
      .select(
        "id, lead_id, status, site_address, roof_type, available_roof_area_sqft, sanctioned_load_kw, recommended_capacity_kw, scheduled_for, created_at"
      )
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false })
      .limit(250),
    supabase
      .from("solar_calculations")
      .select("*")
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false })
      .limit(250),
    supabase
      .from("company_products")
      .select(
        "id, name, sku, category, brand, model_number, description, unit_of_measure, segment_compatibility, selling_price_inr, min_selling_price_inr, gst_rate_pct, default_discount_pct, is_available, is_archived"
      )
      .eq("company_id", context.companyId)
      .eq("is_archived", false)
      .eq("is_available", true)
      .order("name", { ascending: true })
      .limit(300),
    supabase
      .from("company_memberships")
      .select("user_id, role")
      .eq("company_id", context.companyId)
      .eq("status", "active"),
  ]);

  const errors = [
    companyRes.error,
    settingsRes.error,
    businessRes.error,
    leadsRes.error,
    surveysRes.error,
    calcsRes.error,
    productsRes.error,
  ]
    .map((e) => e?.message)
    .filter((m): m is string => Boolean(m));

  const businessType = (companyRes.data?.business_type ?? "both") as BusinessType;
  const availableSegments = resolveAvailableSegments(
    businessType
  ) as QuotationSegment[];
  const companyName = companyRes.data?.name ?? "Solar Workspace";

  if (errors.some((m) => isSchemaMissingError(m))) {
    return {
      migrationPending: true,
      availableSegments,
      capabilities,
      leads: [],
      surveys: [],
      calculations: [],
      products: [],
      teamMembers: [],
      quotationDefaults: resolveCompanyQuotationDefaults(
        settingsRes.data?.quotation_defaults
      ),
      businessProfile: resolveCompanyBusinessProfile(businessRes.data ?? null, {
        logoUrl: companyRes.data?.logo_url ?? null,
        primaryColor: companyRes.data?.primary_color ?? null,
      }),
      companyName,
      initialLeadId: null,
      initialSurveyId: null,
      initialCalculationId: null,
    };
  }

  const rawLeadsMap = new Map<string, QuotationBuilderLeadOption>();
  const rawLeadRows = [
    ...(explicitLeadRes.data ? [explicitLeadRes.data] : []),
    ...(leadsRes.data ?? []),
  ];
  for (const l of rawLeadRows) {
    if (!rawLeadsMap.has(l.id)) {
      rawLeadsMap.set(l.id, {
        id: l.id,
        customerName: l.customer_name,
        customerType: l.customer_type,
        requirementType: l.requirement_type,
        commercialBusinessName: l.commercial_business_name,
        phone: l.phone,
        email: l.email,
        address: l.address,
        city: l.city,
        state: l.state,
        gstNumber: l.gst_number,
        status: l.status,
        assignedTo: l.assigned_to,
      });
    }
  }
  const leads = Array.from(rawLeadsMap.values());

  const surveys: QuotationBuilderSurveyOption[] = (surveysRes.data ?? []).map(
    (s) => ({
      id: s.id,
      leadId: s.lead_id,
      status: s.status,
      siteAddress: s.site_address,
      roofType: s.roof_type,
      availableRoofAreaSqft: s.available_roof_area_sqft,
      sanctionedLoadKw: s.sanctioned_load_kw,
      recommendedCapacityKw: s.recommended_capacity_kw,
      scheduledFor: s.scheduled_for,
      createdAt: s.created_at,
    })
  );

  const calculations: SavedCalculationView[] = (calcsRes.data ?? []).map((c) =>
    parseQuotationCalculationOption(c as Tables<"solar_calculations">)
  );

  const products: QuotationBuilderProductOption[] = (productsRes.data ?? []).map(
    (p) => ({
      id: p.id,
      name: p.name,
      sku: p.sku,
      category: p.category,
      brand: p.brand,
      modelNumber: p.model_number,
      description: p.description,
      unitOfMeasure: p.unit_of_measure,
      segmentCompatibility: p.segment_compatibility,
      sellingPriceInr: p.selling_price_inr,
      minSellingPriceInr: p.min_selling_price_inr,
      gstRatePct: p.gst_rate_pct,
      defaultDiscountPct: p.default_discount_pct,
    })
  );

  const memberRows = membersRes.data ?? [];
  const memberProfileMap = await resolveProfileNames(
    supabase,
    memberRows.map((m) => m.user_id)
  );
  const teamMembers: QuotationBuilderTeamMember[] = memberRows.map((m) => ({
    userId: m.user_id,
    fullName: memberProfileMap.get(m.user_id) ?? "Team member",
    role: m.role,
  }));

  const {
    initialLeadId: resolvedLeadId,
    initialSurveyId: resolvedSurveyId,
    initialCalculationId: resolvedCalcId,
  } = resolveBuilderPrefillLinks({
    leads,
    surveys,
    calculations,
    cleanLeadId,
    cleanSurveyId,
    cleanCalcId,
  });

  return {
    migrationPending: false,
    availableSegments,
    capabilities,
    leads,
    surveys,
    calculations,
    products,
    teamMembers,
    quotationDefaults: resolveCompanyQuotationDefaults(
      settingsRes.data?.quotation_defaults
    ),
    businessProfile: resolveCompanyBusinessProfile(businessRes.data ?? null, {
      logoUrl: companyRes.data?.logo_url ?? null,
      primaryColor: companyRes.data?.primary_color ?? null,
    }),
    companyName,
    initialLeadId: resolvedLeadId,
    initialSurveyId: resolvedSurveyId,
    initialCalculationId: resolvedCalcId,
  };
}
