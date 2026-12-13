"use server";

import { revalidatePath } from "next/cache";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import {
  authorizeQuotationTransition,
  buildCalculatorSnapshot,
  buildCompanyNonBankingSnapshot,
  buildCustomerSnapshot,
  buildSiteSurveySnapshot,
  buildSubsidySnapshot,
  canCreateRevision,
  computeLineAmountsPaise,
  computeQuotationHeaderTotals,
  hasForbiddenSnapshotKey,
  isSegmentCompatible,
  resolveCompanyProductLineItem,
  sanitizeJsonSnapshot,
  type ComputedLineAmounts,
} from "@/lib/quotations/engine";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import {
  generateAndStoreOfficialQuotationPdf,
  type QuotationPdfDocumentView,
} from "@/lib/quotations/pdf/storage";
import {
  createQuotationShareLink,
  revokeQuotationShareLink,
  type QuotationShareLinkView,
} from "@/lib/quotations/sharing";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  resolveCompanyBusinessProfile,
  resolveCompanyQuotationDefaults,
  type PaymentMilestoneItem,
} from "@/schemas/quotationSettings";
import {
  QUOTATION_UUID_PATTERN,
  addDraftCustomChargeSchema,
  addDraftCustomLineItemSchema,
  addDraftProductLineItemSchema,
  createDraftQuotationSchema,
  createQuotationRevisionSchema,
  createQuotationShareLinkSchema,
  generateQuotationPdfSchema,
  rejectQuotationSchema,
  removeDraftChildRowSchema,
  revokeQuotationShareLinkSchema,
  transitionQuotationBaseSchema,
  updateDraftCustomChargeSchema,
  updateDraftLineItemSchema,
  updateDraftQuotationHeaderSchema,
} from "@/schemas/quotations";
import type { BusinessType } from "@/lib/permissions/roles";
import type {
  Json,
  QuotationStatus,
  Tables,
} from "@/types/database";

export type QuotationActionResult =
  | {
      status: "ok";
      id?: string;
      quotationNumber?: string;
      pdfDocument?: QuotationPdfDocumentView;
      shareLink?: QuotationShareLinkView;
      shareToken?: string | null;
      message: string;
    }
  | {
      status: "validation_error";
      message: string;
      fieldErrors: Record<string, string>;
    }
  | { status: "error"; message: string };

/**
 * Supported `quotation_action_idempotency.action_name` values.
 * Note: `generate_pdf`, `create_share_link`, and `revoke_share_link` writes
 * are executed inside dedicated `service_role`-only atomic RPCs enforcing
 * `quotations:send` (`owner`, `company_admin`, `sales_manager` — a strict
 * subset of the `quotation_action_idempotency` RLS roles).
 */
type QuotationIdempotencyActionName =
  | "create_draft_quotation"
  | "update_draft_header"
  | "add_product_line_item"
  | "add_custom_line_item"
  | "update_line_item"
  | "remove_line_item"
  | "add_custom_charge"
  | "update_custom_charge"
  | "remove_custom_charge"
  | "transition_status"
  | "create_revision"
  | "generate_pdf"
  | "create_share_link"
  | "revoke_share_link";

interface AtomicRpcPayloadResult {
  quotation_id: string;
  quotation_number: string;
  resource_id: string;
  already_applied: boolean;
  response_message: string;
}

function zodIssuesToFieldErrors(
  issues: Array<{ path: PropertyKey[]; message: string }>
): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

function getTodayIstDateString(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function addCalendarDaysToIsoDate(baseIsoDate: string, days: number): string {
  const parts = baseIsoDate.split("-").map(Number);
  const y = parts[0] ?? 1970;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

async function getAuthenticatedQuotationContext(): Promise<
  | { ok: false; error: string }
  | {
      ok: true;
      supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
      authContext: WorkspaceAuthorizationContext;
      businessType: BusinessType;
    }
> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { ok: false, error: "Your session expired. Please sign in again." };
  }

  const moduleContext = await getActiveModuleContext(user);
  if (moduleContext.status !== "ready") {
    return {
      ok: false,
      error: "Active company workspace membership is required.",
    };
  }

  return {
    ok: true,
    supabase,
    authContext: moduleContext.authContext,
    businessType: moduleContext.workspace.company.businessType,
  };
}

function parseMilestonesJson(raw: Json | null | undefined): PaymentMilestoneItem[] {
  if (!Array.isArray(raw)) return [];
  const items: PaymentMilestoneItem[] = [];
  for (const entry of raw) {
    if (
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry) &&
      typeof (entry as Record<string, unknown>).label === "string" &&
      typeof (entry as Record<string, unknown>).percentage === "number"
    ) {
      items.push({
        label: String((entry as Record<string, unknown>).label),
        percentage: Number((entry as Record<string, unknown>).percentage),
      });
    }
  }
  return items;
}

function hasExistingCustomAdvance(quotation: Tables<"quotations">): boolean {
  const tech =
    quotation.technical_assumptions_snapshot &&
    typeof quotation.technical_assumptions_snapshot === "object" &&
    !Array.isArray(quotation.technical_assumptions_snapshot)
      ? (quotation.technical_assumptions_snapshot as Record<string, unknown>)
      : {};

  if (typeof tech.has_custom_advance === "boolean") {
    return tech.has_custom_advance;
  }

  const milestones = parseMilestonesJson(quotation.payment_milestones_snapshot);
  if (milestones.length === 0) {
    return quotation.advance_amount_inr > 0;
  }

  const firstPct = milestones[0]?.percentage ?? 0;
  const milestoneExpected = computeQuotationHeaderTotals({
    segment: quotation.segment,
    taxMode: quotation.tax_mode,
    lineAmounts: [
      computeLineAmountsPaise({
        quantity: 1,
        unitPriceInr: quotation.grand_total_inr,
        discountPct: 0,
        taxRatePct: 0,
      }),
    ],
    chargeAmounts: [],
    indicativeSubsidyInr: 0,
    advanceAmountInr: null,
    paymentMilestones: [{ label: milestones[0]?.label ?? "Booking", percentage: firstPct }],
  }).advanceAmountInr;

  return quotation.advance_amount_inr !== milestoneExpected;
}

type IdempotentActionPrecheckResult =
  | { kind: "none" }
  | { kind: "candidate" }
  | { kind: "mismatch"; message: string };

/**
 * Inspects whether a client submission token already has a recorded row in
 * `quotation_action_idempotency` for this workspace, failing closed on any
 * actor, action, quotation, or resource mismatch while never short-circuiting
 * payload-fingerprint validation away from PostgreSQL.
 */
async function inspectIdempotentActionCandidate(params: {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  companyId: string;
  actorUserId: string;
  actionName: QuotationIdempotencyActionName;
  submissionToken: string | null | undefined;
  expectedQuotationId?: string;
  expectedResourceId?: string;
}): Promise<IdempotentActionPrecheckResult> {
  if (!params.submissionToken) return { kind: "none" };

  const { data } = await params.supabase
    .from("quotation_action_idempotency")
    .select("actor_user_id, action_name, quotation_id, resource_id")
    .eq("company_id", params.companyId)
    .eq("submission_token", params.submissionToken)
    .maybeSingle();

  if (!data) return { kind: "none" };

  if (data.actor_user_id && data.actor_user_id !== params.actorUserId) {
    return {
      kind: "mismatch",
      message: "This submission token belongs to another user and cannot be replayed.",
    };
  }
  if (data.action_name && data.action_name !== params.actionName) {
    return {
      kind: "mismatch",
      message:
        "This submission token was already used for another quotation operation. Please retry with a fresh request.",
    };
  }
  if (
    params.expectedQuotationId &&
    data.quotation_id !== params.expectedQuotationId
  ) {
    return {
      kind: "mismatch",
      message:
        "This submission token was already used for another quotation. Please retry with a fresh request.",
    };
  }
  if (
    params.expectedResourceId &&
    data.resource_id !== params.expectedResourceId
  ) {
    return {
      kind: "mismatch",
      message:
        "This submission token was already used for another quotation record. Please retry with a fresh request.",
    };
  }

  return { kind: "candidate" };
}

function parseAtomicRpcResult(
  raw: unknown,
  fallbackMessage: string
): AtomicRpcPayloadResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.quotation_id !== "string" ||
    typeof obj.quotation_number !== "string" ||
    typeof obj.resource_id !== "string"
  ) {
    return null;
  }
  return {
    quotation_id: obj.quotation_id,
    quotation_number: obj.quotation_number,
    resource_id: obj.resource_id,
    already_applied: Boolean(obj.already_applied),
    response_message:
      typeof obj.response_message === "string" && obj.response_message.length > 0
        ? obj.response_message
        : fallbackMessage,
  };
}

function revalidateQuotationPaths(quotationId?: string, leadId?: string | null) {
  revalidatePath("/workspace");
  revalidatePath("/quotations");
  if (quotationId) {
    revalidatePath(`/quotations/${quotationId}`);
  }
  if (leadId) {
    revalidatePath(`/leads/${leadId}`);
  }
}

async function validateLeadSurveyCalculationLinks(params: {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  companyId: string;
  leadId: string;
  siteSurveyId: string | null;
  solarCalculationId: string | null;
}): Promise<
  | {
      ok: true;
      lead: Tables<"leads">;
      survey: Tables<"site_surveys"> | null;
      calculation: Tables<"solar_calculations"> | null;
    }
  | { ok: false; error: string }
> {
  const { supabase, companyId, leadId, siteSurveyId, solarCalculationId } =
    params;

  const [leadRes, surveyRes, calcRes] = await Promise.all([
    supabase
      .from("leads")
      .select("*")
      .eq("company_id", companyId)
      .eq("id", leadId)
      .maybeSingle(),
    siteSurveyId
      ? supabase
          .from("site_surveys")
          .select("*")
          .eq("company_id", companyId)
          .eq("id", siteSurveyId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    solarCalculationId
      ? supabase
          .from("solar_calculations")
          .select("*")
          .eq("company_id", companyId)
          .eq("id", solarCalculationId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (leadRes.error || !leadRes.data) {
    return {
      ok: false,
      error: "Selected lead was not found in your active workspace or access was denied.",
    };
  }

  if (siteSurveyId) {
    if (surveyRes.error || !surveyRes.data) {
      return {
        ok: false,
        error: "Selected site survey was not found in your active workspace.",
      };
    }
    if (surveyRes.data.lead_id !== leadId) {
      return {
        ok: false,
        error: "Selected site survey does not belong to the chosen lead.",
      };
    }
  }

  if (solarCalculationId) {
    if (calcRes.error || !calcRes.data) {
      return {
        ok: false,
        error: "Selected solar calculation was not found in your active workspace.",
      };
    }
    if (calcRes.data.lead_id && calcRes.data.lead_id !== leadId) {
      return {
        ok: false,
        error: "Selected solar calculation belongs to a different lead.",
      };
    }
    if (
      siteSurveyId &&
      calcRes.data.survey_id &&
      calcRes.data.survey_id !== siteSurveyId
    ) {
      return {
        ok: false,
        error: "Selected solar calculation belongs to a different site survey.",
      };
    }
  }

  return {
    ok: true,
    lead: leadRes.data,
    survey: surveyRes.data ?? null,
    calculation: calcRes.data ?? null,
  };
}

async function fetchDraftChildRowsAndRecompute(params: {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  companyId: string;
  quotation: Tables<"quotations">;
  overrideAdvanceInr?: number | null;
  preserveCustomAdvance?: boolean;
  overrideMilestones?: readonly PaymentMilestoneItem[];
  overrideSubsidyInr?: number;
  overrideSubsidyConfirmed?: boolean;
}) {
  const { supabase, companyId, quotation } = params;

  const [itemsRes, chargesRes] = await Promise.all([
    supabase
      .from("quotation_line_items")
      .select("*")
      .eq("company_id", companyId)
      .eq("quotation_id", quotation.id),
    supabase
      .from("quotation_custom_charges")
      .select("*")
      .eq("company_id", companyId)
      .eq("quotation_id", quotation.id),
  ]);

  if (itemsRes.error || chargesRes.error) {
    throw new Error("Could not load quotation line items for recalculation.");
  }

  const lineItems = (itemsRes.data ?? []) as Tables<"quotation_line_items">[];
  const customCharges = (chargesRes.data ?? []) as Tables<"quotation_custom_charges">[];

  const lineAmounts: ComputedLineAmounts[] = lineItems.map((li) =>
    computeLineAmountsPaise({
      quantity: li.quantity,
      unitPriceInr: li.unit_selling_price_inr,
      discountPct: li.discount_pct,
      taxRatePct: li.tax_rate_pct,
    })
  );

  const chargeAmounts: ComputedLineAmounts[] = customCharges.map((cc) =>
    computeLineAmountsPaise({
      quantity: cc.quantity,
      unitPriceInr: cc.unit_price_inr,
      discountPct: cc.discount_pct,
      taxRatePct: cc.tax_rate_pct,
    })
  );

  const milestones =
    params.overrideMilestones ??
    parseMilestonesJson(quotation.payment_milestones_snapshot);

  const subsidyInr =
    params.overrideSubsidyInr ?? quotation.indicative_subsidy_inr;

  const existingSubsidyObj =
    quotation.subsidy_snapshot &&
    typeof quotation.subsidy_snapshot === "object" &&
    !Array.isArray(quotation.subsidy_snapshot)
      ? (quotation.subsidy_snapshot as Record<string, unknown>)
      : {};
  const subsidyConfirmed =
    params.overrideSubsidyConfirmed ??
    Boolean(existingSubsidyObj.eligibility_confirmed);

  let resolvedAdvanceOverride: number | null =
    params.overrideAdvanceInr !== undefined ? params.overrideAdvanceInr : null;

  if (
    params.overrideAdvanceInr === undefined &&
    (params.preserveCustomAdvance ?? hasExistingCustomAdvance(quotation))
  ) {
    const provisionalTotals = computeQuotationHeaderTotals({
      segment: quotation.segment,
      taxMode: quotation.tax_mode,
      lineAmounts,
      chargeAmounts,
      indicativeSubsidyInr: subsidyInr,
      advanceAmountInr: null,
      paymentMilestones: milestones,
    });
    resolvedAdvanceOverride = Math.min(
      Math.max(quotation.advance_amount_inr, 0),
      provisionalTotals.grandTotalInr
    );
  }

  const totals = computeQuotationHeaderTotals({
    segment: quotation.segment,
    taxMode: quotation.tax_mode,
    lineAmounts,
    chargeAmounts,
    indicativeSubsidyInr: subsidyInr,
    advanceAmountInr: resolvedAdvanceOverride,
    paymentMilestones: milestones,
  });

  const subsidySnapshot = buildSubsidySnapshot({
    segment: quotation.segment,
    grandTotalInr: totals.grandTotalInr,
    indicativeSubsidyInr: totals.indicativeSubsidyInr,
    subsidyEligibilityConfirmed: subsidyConfirmed,
  });

  return { lineItems, customCharges, totals, subsidySnapshot, milestones };
}

async function ensureQuotationDraftMutable(
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>,
  authContext: WorkspaceAuthorizationContext,
  quotationId: string,
  options: { allowNonDraftForRetry?: boolean } = {}
): Promise<
  | { ok: true; quotation: Tables<"quotations"> }
  | { ok: false; message: string }
> {
  const { data: quoteRow, error } = await supabase
    .from("quotations")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("id", quotationId)
    .maybeSingle();

  if (error) {
    return { ok: false, message: mapQuotationDbError(error.message, error.code) };
  }
  if (!quoteRow) {
    return {
      ok: false,
      message: "Quotation was not found in your active workspace or you do not have access.",
    };
  }
  if (quoteRow.status !== "draft" && !options.allowNonDraftForRetry) {
    return {
      ok: false,
      message: `Quotation ${quoteRow.quotation_number} is in ${quoteRow.status} status and cannot be edited. Create a new revision instead.`,
    };
  }

  return { ok: true, quotation: quoteRow };
}

async function validateDraftProductLinksForQuotation(params: {
  supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
  companyId: string;
  quotation: Tables<"quotations">;
  lineItems?: Tables<"quotation_line_items">[];
}): Promise<{ ok: true } | { ok: false; message: string }> {
  let lineItems = params.lineItems;
  if (!lineItems) {
    const { data, error } = await params.supabase
      .from("quotation_line_items")
      .select("*")
      .eq("company_id", params.companyId)
      .eq("quotation_id", params.quotation.id);

    if (error) {
      return {
        ok: false,
        message: mapQuotationDbError(error.message, error.code),
      };
    }
    lineItems = (data ?? []) as Tables<"quotation_line_items">[];
  }

  const linkedProductIds = Array.from(
    new Set(
      lineItems
        .map((i) => i.company_product_id)
        .filter((id): id is string => Boolean(id))
    )
  );
  if (linkedProductIds.length === 0) {
    return { ok: true };
  }

  const { data: prods, error: prodErr } = await params.supabase
    .from("company_products")
    .select("*")
    .eq("company_id", params.companyId)
    .in("id", linkedProductIds);

  if (prodErr) {
    return {
      ok: false,
      message: mapQuotationDbError(prodErr.message, prodErr.code),
    };
  }

  const prodMap = new Map((prods ?? []).map((p) => [p.id, p]));
  for (const li of lineItems) {
    if (!li.company_product_id) continue;
    const prod = prodMap.get(li.company_product_id);
    if (!prod) {
      return {
        ok: false,
        message: `Linked product "${li.product_name}" no longer exists in this workspace.`,
      };
    }
    const check = resolveCompanyProductLineItem({
      product: prod,
      quotationSegment: params.quotation.segment,
      actorRole: "owner",
      quantity: li.quantity,
      requestedDiscountPct: li.discount_pct,
      requestedUnitSellingPriceInr: li.unit_selling_price_inr,
      requestedTaxRatePct: li.tax_rate_pct,
    });
    if (!check.ok) {
      return { ok: false, message: check.error };
    }
  }

  return { ok: true };
}

/**
 * Creates a new draft quotation atomically (header, line items, custom charges,
 * lead activity, and idempotency record in a single PostgreSQL transaction).
 */
export async function createDraftQuotationAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = createDraftQuotationSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Please review the quotation inputs.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }
  const { supabase, authContext, businessType } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Your role does not permit drafting quotations.",
    };
  }

  const data = parsed.data;

  const allowedSegments = resolveAvailableSegments(businessType);
  if (!allowedSegments.includes(data.segment)) {
    return {
      status: "error",
      message: `Your company workspace is configured for ${businessType} solar only.`,
    };
  }

  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "create_draft_quotation",
    submissionToken: data.submissionToken,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const linkCheck = await validateLeadSurveyCalculationLinks({
    supabase,
    companyId: authContext.companyId,
    leadId: data.leadId,
    siteSurveyId: data.siteSurveyId,
    solarCalculationId: data.solarCalculationId,
  });
  if (!linkCheck.ok) {
    return { status: "error", message: linkCheck.error };
  }

  if (
    data.assignedTo &&
    data.assignedTo !== authContext.userId &&
    !hasPermission(authContext.role, "quotations:approve")
  ) {
    return {
      status: "error",
      message:
        "Only owners, company admins, or sales managers can assign quotations to another team member.",
    };
  }

  if (data.assignedTo) {
    const { data: memberRow } = await supabase
      .from("company_memberships")
      .select("user_id")
      .eq("company_id", authContext.companyId)
      .eq("user_id", data.assignedTo)
      .eq("status", "active")
      .maybeSingle();

    if (!memberRow) {
      return {
        status: "error",
        message: "Assigned team member must be an active member of this company.",
      };
    }
  }

  for (const customItem of data.customLineItems) {
    if (hasForbiddenSnapshotKey(customItem.specifications)) {
      return {
        status: "validation_error",
        message:
          "Custom line-item specifications cannot contain cost, margin, PAN, or banking keys.",
        fieldErrors: {
          customLineItems:
            "Remove confidential cost, margin, PAN, or banking keys from specifications.",
        },
      };
    }
  }

  const productIds = Array.from(
    new Set(data.productLineItems.map((i) => i.companyProductId))
  );

  const [companyRes, businessRes, settingsRes, productsRes] = await Promise.all([
    supabase
      .from("companies")
      .select("id, name, business_type, logo_url, primary_color")
      .eq("id", authContext.companyId)
      .maybeSingle(),
    supabase
      .from("company_business_profiles")
      .select("*")
      .eq("company_id", authContext.companyId)
      .maybeSingle(),
    supabase
      .from("company_settings")
      .select("quotation_defaults")
      .eq("company_id", authContext.companyId)
      .maybeSingle(),
    productIds.length > 0
      ? supabase
          .from("company_products")
          .select("*")
          .eq("company_id", authContext.companyId)
          .in("id", productIds)
      : Promise.resolve({ data: [], error: null }),
  ]);

  if (companyRes.error || !companyRes.data) {
    return {
      status: "error",
      message: "Could not verify active company workspace details.",
    };
  }
  if (productsRes.error) {
    return {
      status: "error",
      message: mapQuotationDbError(
        productsRes.error.message,
        productsRes.error.code
      ),
    };
  }

  const productMap = new Map(
    (productsRes.data ?? []).map((prod) => [prod.id, prod])
  );

  const resolvedProductLines: Array<{
    companyProductId: string;
    itemSource: "product";
    productName: string;
    sku: string | null;
    category: string | null;
    brand: string | null;
    modelNumber: string | null;
    description: string | null;
    unitOfMeasure: string;
    specifications: Json;
    amounts: ComputedLineAmounts;
    displayOrder: number;
  }> = [];

  try {
    for (const inputItem of data.productLineItems) {
      const product = productMap.get(inputItem.companyProductId);
      if (!product) {
        return {
          status: "error",
          message:
            "One or more selected products were not found in your company catalogue.",
        };
      }

      const resolved = resolveCompanyProductLineItem({
        product,
        quotationSegment: data.segment,
        actorRole: authContext.role,
        quantity: inputItem.quantity,
        requestedDiscountPct: inputItem.discountPct,
        requestedUnitSellingPriceInr: inputItem.unitSellingPriceInr,
        requestedTaxRatePct: inputItem.taxRatePct,
        descriptionOverride: inputItem.description,
      });
      if (!resolved.ok) {
        return { status: "error", message: resolved.error };
      }

      resolvedProductLines.push({
        companyProductId: resolved.value.companyProductId,
        itemSource: "product",
        productName: resolved.value.productName,
        sku: resolved.value.sku,
        category: resolved.value.category,
        brand: resolved.value.brand,
        modelNumber: resolved.value.modelNumber,
        description: resolved.value.description,
        unitOfMeasure: resolved.value.unitOfMeasure,
        specifications: resolved.value.specifications,
        amounts: resolved.value.amounts,
        displayOrder: inputItem.displayOrder,
      });
    }
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid product line item amounts.",
    };
  }

  let resolvedCustomLines;
  let resolvedCharges;
  try {
    resolvedCustomLines = data.customLineItems.map((item) => ({
      companyProductId: null,
      itemSource: "custom" as const,
      productName: item.productName,
      sku: item.sku,
      category: item.category,
      brand: item.brand,
      modelNumber: item.modelNumber,
      description: item.description,
      unitOfMeasure: item.unitOfMeasure,
      specifications: sanitizeJsonSnapshot(item.specifications),
      amounts: computeLineAmountsPaise({
        quantity: item.quantity,
        unitPriceInr: item.unitSellingPriceInr,
        discountPct: item.discountPct,
        taxRatePct: item.taxRatePct,
      }),
      displayOrder: item.displayOrder,
    }));

    resolvedCharges = data.customCharges.map((charge) => ({
      chargeCategory: charge.chargeCategory,
      name: charge.name,
      description: charge.description,
      unit: charge.unit,
      amounts: computeLineAmountsPaise({
        quantity: charge.quantity,
        unitPriceInr: charge.unitPriceInr,
        discountPct: charge.discountPct,
        taxRatePct: charge.taxRatePct,
      }),
      displayOrder: charge.displayOrder,
    }));
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid line item or charge amounts.",
    };
  }

  const businessProfile = resolveCompanyBusinessProfile(businessRes.data, {
    logoUrl: companyRes.data.logo_url,
    primaryColor: companyRes.data.primary_color,
  });
  const quotationDefaults = resolveCompanyQuotationDefaults(
    settingsRes.data?.quotation_defaults
  );

  const segmentMilestones =
    data.paymentMilestones ??
    (data.segment === "commercial"
      ? quotationDefaults.commercialPaymentMilestones
      : quotationDefaults.residentialPaymentMilestones);

  const segmentTerms =
    data.termsAndConditions ??
    (data.segment === "commercial"
      ? quotationDefaults.commercialTermsAndConditions
      : quotationDefaults.residentialTermsAndConditions);

  const resolvedValidUntil =
    data.validUntil ??
    (quotationDefaults.defaultValidityDays !== null
      ? addCalendarDaysToIsoDate(
          getTodayIstDateString(),
          quotationDefaults.defaultValidityDays
        )
      : null);

  try {
    computeQuotationHeaderTotals({
      segment: data.segment,
      taxMode: data.taxMode,
      lineAmounts: [
        ...resolvedProductLines.map((l) => l.amounts),
        ...resolvedCustomLines.map((l) => l.amounts),
      ],
      chargeAmounts: resolvedCharges.map((c) => c.amounts),
      indicativeSubsidyInr: data.indicativeSubsidyInr,
      advanceAmountInr: data.advanceAmountInr,
      paymentMilestones: segmentMilestones,
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error ? err.message : "Invalid quotation financial totals.",
    };
  }

  const companySnapshot = buildCompanyNonBankingSnapshot({
    company: companyRes.data,
    businessProfile,
  });
  const customerSnapshot = buildCustomerSnapshot(linkCheck.lead);
  const siteSurveySnapshot = buildSiteSurveySnapshot(linkCheck.survey);
  const calculatorSnapshot = buildCalculatorSnapshot(linkCheck.calculation);

  const milestonesSnapshot: Json = segmentMilestones.map((m) => ({
    label: m.label,
    percentage: m.percentage,
  }));

  const payload: Json = {
    lead_id: linkCheck.lead.id,
    site_survey_id: linkCheck.survey?.id ?? null,
    solar_calculation_id: linkCheck.calculation?.id ?? null,
    segment: data.segment,
    title: data.title,
    tax_mode: data.taxMode,
    assigned_to: data.assignedTo ?? null,
    customer_name: linkCheck.lead.customer_name,
    customer_contact_person: linkCheck.lead.commercial_business_name ?? null,
    customer_email: linkCheck.lead.email ?? null,
    customer_phone: linkCheck.lead.phone ?? null,
    customer_address: linkCheck.lead.address ?? null,
    customer_city: linkCheck.lead.city ?? null,
    customer_state: linkCheck.lead.state ?? null,
    customer_gstin: linkCheck.lead.gst_number ?? null,
    customer_snapshot: customerSnapshot,
    company_legal_name: businessProfile.legalName ?? companyRes.data.name,
    company_gstin: businessProfile.gstin,
    company_registered_address: businessProfile.registeredAddress,
    company_contact_email: businessProfile.contactEmail,
    company_contact_phone: businessProfile.contactPhone,
    company_logo_url: businessProfile.logoUrl,
    company_primary_color: businessProfile.primaryColor,
    company_signatory_name: businessProfile.signatoryName,
    company_signatory_designation: businessProfile.signatoryDesignation,
    company_snapshot: companySnapshot,
    system_capacity_kw: data.systemCapacityKw,
    panel_summary: data.panelSummary,
    inverter_summary: data.inverterSummary,
    estimated_monthly_generation_kwh: data.estimatedMonthlyGenerationKwh,
    estimated_annual_generation_kwh: data.estimatedAnnualGenerationKwh,
    calculator_snapshot: calculatorSnapshot,
    site_survey_snapshot: siteSurveySnapshot,
    indicative_subsidy_inr:
      data.segment === "commercial" ? 0 : data.indicativeSubsidyInr,
    subsidy_eligibility_confirmed:
      data.segment === "commercial" ? false : data.subsidyEligibilityConfirmed,
    advance_amount_inr: data.advanceAmountInr,
    payment_milestones_snapshot: milestonesSnapshot,
    customer_notes: data.customerNotes ?? quotationDefaults.defaultCustomerNotes,
    terms_and_conditions: segmentTerms,
    footer_text: data.footerText ?? quotationDefaults.defaultFooterText,
    internal_review_notes:
      data.internalReviewNotes ??
      quotationDefaults.defaultInternalReviewInstructions,
    valid_until: resolvedValidUntil,
    line_items: [...resolvedProductLines, ...resolvedCustomLines].map(
      (item) => ({
        company_product_id: item.companyProductId,
        item_source: item.itemSource,
        product_name: item.productName,
        sku: item.sku,
        category: item.category,
        brand: item.brand,
        model_number: item.modelNumber,
        description: item.description,
        unit_of_measure: item.unitOfMeasure,
        specifications: item.specifications,
        quantity: item.amounts.quantity,
        unit_selling_price_inr: item.amounts.unitPriceInr,
        discount_pct: item.amounts.discountPct,
        tax_rate_pct: item.amounts.taxRatePct,
        display_order: item.displayOrder,
      })
    ),
    custom_charges: resolvedCharges.map((charge) => ({
      charge_category: charge.chargeCategory,
      name: charge.name,
      description: charge.description,
      unit: charge.unit,
      quantity: charge.amounts.quantity,
      unit_price_inr: charge.amounts.unitPriceInr,
      discount_pct: charge.amounts.discountPct,
      tax_rate_pct: charge.amounts.taxRatePct,
      display_order: charge.displayOrder,
    })),
  };

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "create_draft_quotation_atomic",
    {
      p_company_id: authContext.companyId,
      p_payload: payload,
      p_submission_token: data.submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Draft quotation created.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while creating quotation.",
    };
  }

  revalidateQuotationPaths(parsedResult.quotation_id, linkCheck.lead.id);

  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

/**
 * Atomically updates editable fields on a draft quotation, preserving custom
 * advance amounts when `advanceAmountInr` is omitted (`undefined`).
 */
export async function updateDraftQuotationHeaderAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = updateDraftQuotationHeaderSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Please review quotation details.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }
  const { supabase, authContext, businessType } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Your role does not permit editing draft quotations.",
    };
  }

  const data = parsed.data;
  if (!resolveAvailableSegments(businessType).includes(data.segment)) {
    return {
      status: "error",
      message: `Your company workspace is configured for ${businessType} solar only.`,
    };
  }

  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "update_draft_header",
    submissionToken: data.submissionToken,
    expectedQuotationId: data.quotationId,
    expectedResourceId: data.quotationId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    data.quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) {
    return { status: "error", message: draftCheck.message };
  }
  const current = draftCheck.quotation;

  if (
    data.assignedTo !== current.assigned_to &&
    !hasPermission(authContext.role, "quotations:approve")
  ) {
    return {
      status: "error",
      message:
        "Only owners, company admins, or sales managers can reassign quotations.",
    };
  }

  if (data.assignedTo) {
    const { data: memberRow } = await supabase
      .from("company_memberships")
      .select("user_id")
      .eq("company_id", authContext.companyId)
      .eq("user_id", data.assignedTo)
      .eq("status", "active")
      .maybeSingle();

    if (!memberRow) {
      return {
        status: "error",
        message: "Assigned team member must be an active member of this company.",
      };
    }
  }

  let siteSurveySnapshot = current.site_survey_snapshot;
  let calculatorSnapshot = current.calculator_snapshot;

  if (current.lead_id) {
    const linkCheck = await validateLeadSurveyCalculationLinks({
      supabase,
      companyId: authContext.companyId,
      leadId: current.lead_id,
      siteSurveyId: data.siteSurveyId,
      solarCalculationId: data.solarCalculationId,
    });
    if (!linkCheck.ok) {
      return { status: "error", message: linkCheck.error };
    }
    siteSurveySnapshot = buildSiteSurveySnapshot(linkCheck.survey);
    calculatorSnapshot = buildCalculatorSnapshot(linkCheck.calculation);
  } else if (data.siteSurveyId || data.solarCalculationId) {
    return {
      status: "error",
      message:
        "Attach a lead to this quotation before linking a survey or solar calculation.",
    };
  }

  const updatedQuoteBasis: Tables<"quotations"> = {
    ...current,
    segment: data.segment,
    tax_mode: data.taxMode,
  };

  const advanceMode =
    data.advanceAmountInr === undefined
      ? "preserve"
      : data.advanceAmountInr === null
        ? "milestone"
        : "explicit";

  let recomputed;
  try {
    recomputed = await fetchDraftChildRowsAndRecompute({
      supabase,
      companyId: authContext.companyId,
      quotation: updatedQuoteBasis,
      overrideAdvanceInr:
        advanceMode === "preserve"
          ? undefined
          : advanceMode === "milestone"
            ? null
            : data.advanceAmountInr,
      preserveCustomAdvance:
        advanceMode === "preserve" ? hasExistingCustomAdvance(current) : false,
      overrideMilestones: data.paymentMilestones,
      overrideSubsidyInr: data.indicativeSubsidyInr,
      overrideSubsidyConfirmed: data.subsidyEligibilityConfirmed,
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof Error
          ? err.message
          : "Could not recalculate quotation totals.",
    };
  }

  if (data.segment !== current.segment) {
    const prodIds = Array.from(
      new Set(
        recomputed.lineItems
          .map((i) => i.company_product_id)
          .filter((id): id is string => Boolean(id))
      )
    );
    if (prodIds.length > 0) {
      const { data: prods } = await supabase
        .from("company_products")
        .select("id, name, segment_compatibility")
        .eq("company_id", authContext.companyId)
        .in("id", prodIds);

      for (const prod of prods ?? []) {
        if (!isSegmentCompatible(prod.segment_compatibility, data.segment)) {
          return {
            status: "error",
            message: `Product "${prod.name}" (${prod.segment_compatibility}) is not compatible with ${data.segment} quotations.`,
          };
        }
      }
    }
  }

  const payload: Record<string, Json> = {
    site_survey_id: data.siteSurveyId,
    solar_calculation_id: data.solarCalculationId,
    segment: data.segment,
    title: data.title,
    tax_mode: data.taxMode,
    assigned_to: data.assignedTo,
    valid_until: data.validUntil,
    system_capacity_kw: data.systemCapacityKw,
    panel_summary: data.panelSummary,
    inverter_summary: data.inverterSummary,
    estimated_monthly_generation_kwh: data.estimatedMonthlyGenerationKwh,
    estimated_annual_generation_kwh: data.estimatedAnnualGenerationKwh,
    site_survey_snapshot: siteSurveySnapshot,
    calculator_snapshot: calculatorSnapshot,
    indicative_subsidy_inr:
      data.segment === "commercial" ? 0 : data.indicativeSubsidyInr,
    subsidy_eligibility_confirmed:
      data.segment === "commercial" ? false : data.subsidyEligibilityConfirmed,
    advance_mode: advanceMode,
    advance_amount_inr:
      advanceMode === "explicit" ? data.advanceAmountInr ?? 0 : null,
    customer_notes: data.customerNotes,
    terms_and_conditions: data.termsAndConditions,
    footer_text: data.footerText,
    internal_review_notes: data.internalReviewNotes,
  };

  if (data.paymentMilestones !== undefined) {
    payload.payment_milestones_snapshot = data.paymentMilestones.map((m) => ({
      label: m.label,
      percentage: m.percentage,
    }));
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "update_draft_quotation_header_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: current.id,
      p_payload: payload,
      p_submission_token: data.submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Draft quotation updated.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while updating quotation.",
    };
  }

  revalidateQuotationPaths(current.id, current.lead_id);

  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function addDraftProductLineItemAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = addDraftProductLineItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid product line item.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, item, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "add_product_line_item",
    submissionToken,
    expectedQuotationId: quotationId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const isRetryCandidate = idempCheck.kind === "candidate";
  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: isRetryCandidate }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  const { data: product, error: prodErr } = await supabase
    .from("company_products")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("id", item.companyProductId)
    .maybeSingle();

  if (prodErr || !product) {
    return {
      status: "error",
      message: "Selected product was not found in your company catalogue.",
    };
  }

  let payloadDescription: string | null = item.description ?? product.description ?? null;
  let payloadSpecifications: Json = sanitizeJsonSnapshot(product.specifications);
  let payloadAmounts: ComputedLineAmounts;

  let resolved;
  try {
    resolved = resolveCompanyProductLineItem({
      product,
      quotationSegment: quotation.segment,
      actorRole: authContext.role,
      quantity: item.quantity,
      requestedDiscountPct: item.discountPct,
      requestedUnitSellingPriceInr: item.unitSellingPriceInr,
      requestedTaxRatePct: item.taxRatePct,
      descriptionOverride: item.description,
    });
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid line item amount.",
    };
  }
  if (resolved.ok) {
    payloadDescription = resolved.value.description;
    payloadSpecifications = resolved.value.specifications;
    payloadAmounts = resolved.value.amounts;
  } else if (isRetryCandidate) {
    // Allow an authenticated idempotent retry to reach the database RPC even if
    // the product was archived/unavailable or pricing policy changed after commit;
    // PostgreSQL remains authoritative for fingerprint verification and replay.
    try {
      payloadAmounts = computeLineAmountsPaise({
        quantity: item.quantity,
        unitPriceInr: item.unitSellingPriceInr ?? product.selling_price_inr,
        discountPct: item.discountPct ?? product.default_discount_pct,
        taxRatePct: item.taxRatePct ?? product.gst_rate_pct,
      });
    } catch (err) {
      return {
        status: "error",
        message: err instanceof Error ? err.message : "Invalid line item amount.",
      };
    }
  } else {
    return { status: "error", message: resolved.error };
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "add_quotation_line_item_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_payload: {
        item_source: "product",
        company_product_id: product.id,
        description: payloadDescription,
        specifications: payloadSpecifications,
        quantity: payloadAmounts.quantity,
        unit_selling_price_inr: payloadAmounts.unitPriceInr,
        discount_pct: payloadAmounts.discountPct,
        tax_rate_pct: payloadAmounts.taxRatePct,
        display_order: item.displayOrder,
      },
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Product line item added.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while adding product line item.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function addDraftCustomLineItemAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = addDraftCustomLineItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid custom line item.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, item, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "add_custom_line_item",
    submissionToken,
    expectedQuotationId: quotationId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  if (hasForbiddenSnapshotKey(item.specifications)) {
    return {
      status: "validation_error",
      message:
        "Custom item specifications cannot contain cost, margin, PAN, or banking keys.",
      fieldErrors: {
        "item.specifications": "Remove confidential cost, margin, PAN, or banking keys.",
      },
    };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  let amounts: ComputedLineAmounts;
  try {
    amounts = computeLineAmountsPaise({
      quantity: item.quantity,
      unitPriceInr: item.unitSellingPriceInr,
      discountPct: item.discountPct,
      taxRatePct: item.taxRatePct,
    });
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid custom line item amount.",
    };
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "add_quotation_line_item_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_payload: {
        item_source: "custom",
        product_name: item.productName,
        sku: item.sku,
        category: item.category,
        brand: item.brand,
        model_number: item.modelNumber,
        description: item.description,
        unit_of_measure: item.unitOfMeasure,
        specifications: sanitizeJsonSnapshot(item.specifications),
        quantity: amounts.quantity,
        unit_selling_price_inr: amounts.unitPriceInr,
        discount_pct: amounts.discountPct,
        tax_rate_pct: amounts.taxRatePct,
        display_order: item.displayOrder,
      },
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Custom line item added.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while adding custom line item.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function updateDraftLineItemAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = updateDraftLineItemSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid line item update.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const data = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "update_line_item",
    submissionToken: data.submissionToken,
    expectedQuotationId: data.quotationId,
    expectedResourceId: data.lineItemId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const isRetryCandidate = idempCheck.kind === "candidate";
  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    data.quotationId,
    { allowNonDraftForRetry: isRetryCandidate }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  const { data: existingItem, error: itemErr } = await supabase
    .from("quotation_line_items")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("quotation_id", quotation.id)
    .eq("id", data.lineItemId)
    .maybeSingle();

  let payload: Record<string, Json>;

  if (itemErr || !existingItem) {
    if (!isRetryCandidate) {
      return { status: "error", message: "Line item not found on this quotation." };
    }

    // Late idempotent retry when the line item was deleted after commit:
    // construct deterministic payload from request inputs and delegate
    // fingerprint matching / replay / mismatch rejection to PostgreSQL.
    payload = {
      quantity: data.quantity,
      display_order: data.displayOrder ?? 0,
    };
    if (data.description !== undefined) {
      payload.description = data.description;
    }
    if (data.productName !== null && data.productName !== undefined) {
      payload.product_name = data.productName;
    }
    if (data.unitOfMeasure !== null && data.unitOfMeasure !== undefined) {
      payload.unit_of_measure = data.unitOfMeasure;
    }
    if (
      data.unitSellingPriceInr !== null &&
      data.unitSellingPriceInr !== undefined &&
      data.taxRatePct !== null &&
      data.taxRatePct !== undefined
    ) {
      try {
        const amounts = computeLineAmountsPaise({
          quantity: data.quantity,
          unitPriceInr: data.unitSellingPriceInr,
          discountPct: data.discountPct ?? 0,
          taxRatePct: data.taxRatePct,
        });
        payload.unit_selling_price_inr = amounts.unitPriceInr;
        payload.discount_pct = amounts.discountPct;
        payload.tax_rate_pct = amounts.taxRatePct;
      } catch (err) {
        return {
          status: "error",
          message: err instanceof Error ? err.message : "Invalid line item amount.",
        };
      }
    } else {
      if (data.unitSellingPriceInr !== null && data.unitSellingPriceInr !== undefined) {
        payload.unit_selling_price_inr = data.unitSellingPriceInr;
      }
      if (data.discountPct !== null && data.discountPct !== undefined) {
        payload.discount_pct = data.discountPct;
      }
      if (data.taxRatePct !== null && data.taxRatePct !== undefined) {
        payload.tax_rate_pct = data.taxRatePct;
      }
    }
  } else {
    payload = {
      quantity: data.quantity,
      display_order: data.displayOrder ?? existingItem.display_order,
    };
    if (data.description !== undefined) {
      payload.description = data.description;
    }

    if (existingItem.item_source === "product") {
      if (!existingItem.company_product_id) {
        return {
          status: "error",
          message:
            "The linked catalogue product is no longer eligible. Remove this item and add an active replacement product.",
        };
      }

      const { data: product, error: prodErr } = await supabase
        .from("company_products")
        .select("*")
        .eq("company_id", authContext.companyId)
        .eq("id", existingItem.company_product_id)
        .maybeSingle();

      if (prodErr || !product) {
        if (!isRetryCandidate) {
          return {
            status: "error",
            message: "Linked product was not found in your company catalogue.",
          };
        }
        try {
          const amounts = computeLineAmountsPaise({
            quantity: data.quantity,
            unitPriceInr:
              data.unitSellingPriceInr ?? existingItem.unit_selling_price_inr,
            discountPct: data.discountPct ?? existingItem.discount_pct,
            taxRatePct: data.taxRatePct ?? existingItem.tax_rate_pct,
          });
          payload.unit_selling_price_inr = amounts.unitPriceInr;
          payload.discount_pct = amounts.discountPct;
          payload.tax_rate_pct = amounts.taxRatePct;
        } catch (err) {
          return {
            status: "error",
            message: err instanceof Error ? err.message : "Invalid line item amount.",
          };
        }
      } else {
        let resolved;
        try {
          resolved = resolveCompanyProductLineItem({
            product,
            quotationSegment: quotation.segment,
            actorRole: authContext.role,
            quantity: data.quantity,
            requestedDiscountPct: data.discountPct,
            requestedUnitSellingPriceInr: data.unitSellingPriceInr,
            requestedTaxRatePct: data.taxRatePct,
            descriptionOverride:
              data.description !== undefined ? data.description : existingItem.description,
          });
        } catch (err) {
          return {
            status: "error",
            message: err instanceof Error ? err.message : "Invalid line item amount.",
          };
        }

        if (resolved.ok) {
          payload.unit_selling_price_inr = resolved.value.amounts.unitPriceInr;
          payload.discount_pct = resolved.value.amounts.discountPct;
          payload.tax_rate_pct = resolved.value.amounts.taxRatePct;
        } else if (isRetryCandidate) {
          try {
            const amounts = computeLineAmountsPaise({
              quantity: data.quantity,
              unitPriceInr: data.unitSellingPriceInr ?? product.selling_price_inr,
              discountPct: data.discountPct ?? product.default_discount_pct,
              taxRatePct: data.taxRatePct ?? product.gst_rate_pct,
            });
            payload.unit_selling_price_inr = amounts.unitPriceInr;
            payload.discount_pct = amounts.discountPct;
            payload.tax_rate_pct = amounts.taxRatePct;
          } catch (err) {
            return {
              status: "error",
              message: err instanceof Error ? err.message : "Invalid line item amount.",
            };
          }
        } else {
          return { status: "error", message: resolved.error };
        }
      }
    } else {
      let amounts: ComputedLineAmounts;
      try {
        amounts = computeLineAmountsPaise({
          quantity: data.quantity,
          unitPriceInr:
            data.unitSellingPriceInr ?? existingItem.unit_selling_price_inr,
          discountPct: data.discountPct ?? existingItem.discount_pct,
          taxRatePct: data.taxRatePct ?? existingItem.tax_rate_pct,
        });
      } catch (err) {
        return {
          status: "error",
          message: err instanceof Error ? err.message : "Invalid line item amount.",
        };
      }

      payload.product_name = data.productName ?? existingItem.product_name;
      payload.unit_of_measure = data.unitOfMeasure ?? existingItem.unit_of_measure;
      payload.unit_selling_price_inr = amounts.unitPriceInr;
      payload.discount_pct = amounts.discountPct;
      payload.tax_rate_pct = amounts.taxRatePct;
    }
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "update_quotation_line_item_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_line_item_id: data.lineItemId,
      p_payload: payload,
      p_submission_token: data.submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Line item updated.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while updating line item.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function removeDraftLineItemAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = removeDraftChildRowSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid delete request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, rowId, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "remove_line_item",
    submissionToken,
    expectedQuotationId: quotationId,
    expectedResourceId: rowId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "remove_quotation_line_item_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_line_item_id: rowId,
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Line item removed.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while removing line item.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function addDraftCustomChargeAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = addDraftCustomChargeSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid custom charge.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, charge, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "add_custom_charge",
    submissionToken,
    expectedQuotationId: quotationId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  let amounts: ComputedLineAmounts;
  try {
    amounts = computeLineAmountsPaise({
      quantity: charge.quantity,
      unitPriceInr: charge.unitPriceInr,
      discountPct: charge.discountPct,
      taxRatePct: charge.taxRatePct,
    });
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid custom charge amount.",
    };
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "add_quotation_custom_charge_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_payload: {
        charge_category: charge.chargeCategory,
        name: charge.name,
        description: charge.description,
        unit: charge.unit,
        quantity: amounts.quantity,
        unit_price_inr: amounts.unitPriceInr,
        discount_pct: amounts.discountPct,
        tax_rate_pct: amounts.taxRatePct,
        display_order: charge.displayOrder,
      },
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Custom charge added.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while adding custom charge.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function updateDraftCustomChargeAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = updateDraftCustomChargeSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid custom charge update.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, chargeId, charge, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "update_custom_charge",
    submissionToken,
    expectedQuotationId: quotationId,
    expectedResourceId: chargeId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  let amounts: ComputedLineAmounts;
  try {
    amounts = computeLineAmountsPaise({
      quantity: charge.quantity,
      unitPriceInr: charge.unitPriceInr,
      discountPct: charge.discountPct,
      taxRatePct: charge.taxRatePct,
    });
  } catch (err) {
    return {
      status: "error",
      message: err instanceof Error ? err.message : "Invalid custom charge amount.",
    };
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "update_quotation_custom_charge_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_charge_id: chargeId,
      p_payload: {
        charge_category: charge.chargeCategory,
        name: charge.name,
        description: charge.description,
        unit: charge.unit,
        quantity: amounts.quantity,
        unit_price_inr: amounts.unitPriceInr,
        discount_pct: amounts.discountPct,
        tax_rate_pct: amounts.taxRatePct,
        display_order: charge.displayOrder,
      },
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Custom charge updated.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while updating custom charge.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

export async function removeDraftCustomChargeAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = removeDraftChildRowSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid delete request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, rowId, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "remove_custom_charge",
    submissionToken,
    expectedQuotationId: quotationId,
    expectedResourceId: rowId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const draftCheck = await ensureQuotationDraftMutable(
    supabase,
    authContext,
    quotationId,
    { allowNonDraftForRetry: idempCheck.kind === "candidate" }
  );
  if (!draftCheck.ok) return { status: "error", message: draftCheck.message };
  const quotation = draftCheck.quotation;

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "remove_quotation_custom_charge_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quotation.id,
      p_charge_id: rowId,
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Custom charge removed.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while removing custom charge.",
    };
  }

  revalidateQuotationPaths(quotation.id, quotation.lead_id);
  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

async function runQuotationStatusTransition(params: {
  quotationId: string;
  targetStatus: QuotationStatus;
  allowedFromStatuses: readonly QuotationStatus[];
  internalReviewNotes?: string | null;
  rejectionReason?: string | null;
  submissionToken?: string | null;
  successMessage: string;
}): Promise<QuotationActionResult> {
  if (params.targetStatus === ("converted" as QuotationStatus)) {
    return {
      status: "error",
      message:
        "Quotations can only be converted through the atomic project conversion workflow.",
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "transition_status",
    submissionToken: params.submissionToken,
    expectedQuotationId: params.quotationId,
    expectedResourceId: params.quotationId,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const { data: quoteRow, error: fetchErr } = await supabase
    .from("quotations")
    .select("*")
    .eq("company_id", authContext.companyId)
    .eq("id", params.quotationId)
    .maybeSingle();

  if (fetchErr) {
    return {
      status: "error",
      message: mapQuotationDbError(fetchErr.message, fetchErr.code),
    };
  }
  if (!quoteRow) {
    return {
      status: "error",
      message: "Quotation was not found in your active workspace or you do not have access.",
    };
  }

  const expectedFromStatus =
    idempCheck.kind === "candidate"
      ? params.allowedFromStatuses[0] ?? quoteRow.status
      : quoteRow.status;

  if (
    idempCheck.kind !== "candidate" &&
    !params.allowedFromStatuses.includes(quoteRow.status)
  ) {
    return {
      status: "error",
      message: `Quotation ${quoteRow.quotation_number} is currently ${quoteRow.status} and cannot transition to ${params.targetStatus}.`,
    };
  }

  const authCheck = authorizeQuotationTransition({
    fromStatus: expectedFromStatus,
    toStatus: params.targetStatus,
    actorRole: authContext.role,
    actorUserId: authContext.userId,
    quotationCreatedBy: quoteRow.created_by,
  });
  if (!authCheck.ok) {
    return { status: "error", message: authCheck.error };
  }

  if (
    idempCheck.kind !== "candidate" &&
    params.targetStatus === "sent" &&
    quoteRow.valid_until
  ) {
    const todayIst = getTodayIstDateString();
    if (quoteRow.valid_until < todayIst) {
      return {
        status: "error",
        message:
          "This quotation's validity date has already expired. Create a new revision to extend valid_until before sending.",
      };
    }
  }

  if (
    idempCheck.kind !== "candidate" &&
    (quoteRow.status === "draft" || quoteRow.status === "in_review") &&
    (params.targetStatus === "in_review" || params.targetStatus === "approved")
  ) {
    if (quoteRow.status === "draft") {
      let recomputed;
      try {
        recomputed = await fetchDraftChildRowsAndRecompute({
          supabase,
          companyId: authContext.companyId,
          quotation: quoteRow,
          preserveCustomAdvance: hasExistingCustomAdvance(quoteRow),
        });
      } catch (err) {
        return {
          status: "error",
          message:
            err instanceof Error
              ? err.message
              : "Could not verify quotation totals.",
        };
      }

      if (
        recomputed.totals.itemCount + recomputed.totals.chargeCount === 0
      ) {
        return {
          status: "error",
          message:
            "Add at least one line item or custom charge before submitting or approving this quotation.",
        };
      }

      const productCheck = await validateDraftProductLinksForQuotation({
        supabase,
        companyId: authContext.companyId,
        quotation: quoteRow,
        lineItems: recomputed.lineItems,
      });
      if (!productCheck.ok) {
        return { status: "error", message: productCheck.message };
      }
    } else {
      // `in_review -> approved`: revalidate linked products cleanly without
      // mutating locked header totals (LOW-1 parity with Migration 0012).
      const productCheck = await validateDraftProductLinksForQuotation({
        supabase,
        companyId: authContext.companyId,
        quotation: quoteRow,
      });
      if (!productCheck.ok) {
        return { status: "error", message: productCheck.message };
      }
    }
  }

  const updateReviewNotes =
    params.internalReviewNotes !== undefined &&
    hasPermission(authContext.role, "quotations:approve");

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "transition_quotation_status_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quoteRow.id,
      p_expected_from_status: expectedFromStatus,
      p_target_status: params.targetStatus,
      p_internal_review_notes: updateReviewNotes
        ? params.internalReviewNotes ?? null
        : null,
      p_update_review_notes: updateReviewNotes,
      p_rejection_reason:
        params.targetStatus === "rejected"
          ? params.rejectionReason ?? null
          : null,
      p_submission_token: params.submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, params.successMessage);
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while updating quotation status.",
    };
  }

  revalidateQuotationPaths(quoteRow.id, quoteRow.lead_id);

  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: params.successMessage,
  };
}

export async function submitQuotationForReviewAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid review submission.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "in_review",
    allowedFromStatuses: ["draft"],
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation submitted for review.",
  });
}

export async function returnQuotationToDraftAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid return-to-draft request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "draft",
    allowedFromStatuses: ["in_review"],
    internalReviewNotes: parsed.data.internalReviewNotes ?? undefined,
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation returned to draft for edits.",
  });
}

export async function approveQuotationAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid approval request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "approved",
    allowedFromStatuses: ["draft", "in_review"],
    internalReviewNotes: parsed.data.internalReviewNotes ?? undefined,
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation approved.",
  });
}

export async function markQuotationSentAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid send request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "sent",
    allowedFromStatuses: ["approved"],
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation marked as sent.",
  });
}

export async function recordQuotationAcceptedAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid acceptance request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "accepted",
    allowedFromStatuses: ["sent"],
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation marked as accepted by customer.",
  });
}

export async function recordQuotationRejectedAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = rejectQuotationSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Rejection reason is required.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "rejected",
    allowedFromStatuses: ["sent"],
    rejectionReason: parsed.data.rejectionReason,
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation marked as rejected.",
  });
}

export async function expireQuotationAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = transitionQuotationBaseSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid expiration request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  return runQuotationStatusTransition({
    quotationId: parsed.data.quotationId,
    targetStatus: "expired",
    allowedFromStatuses: ["approved", "sent"],
    submissionToken: parsed.data.submissionToken,
    successMessage: "Quotation marked as expired.",
  });
}

/**
 * Atomically archives the source quotation revision, clones the next draft
 * revision, inserts the lead activity, and writes the idempotency token.
 */
export async function createQuotationRevisionAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = createQuotationRevisionSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid revision request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { quotationId, revisionReason, submissionToken } = parsed.data;
  const idempCheck = await inspectIdempotentActionCandidate({
    supabase,
    companyId: authContext.companyId,
    actorUserId: authContext.userId,
    actionName: "create_revision",
    submissionToken,
  });
  if (idempCheck.kind === "mismatch") {
    return { status: "error", message: idempCheck.message };
  }

  const { data: sourceQuote, error: fetchErr } = await supabase
    .from("quotations")
    .select("id, lead_id, quotation_number, status, is_latest_revision")
    .eq("company_id", authContext.companyId)
    .eq("id", quotationId)
    .maybeSingle();

  if (fetchErr) {
    return {
      status: "error",
      message: mapQuotationDbError(fetchErr.message, fetchErr.code),
    };
  }
  if (!sourceQuote) {
    return {
      status: "error",
      message: "Quotation was not found in your active workspace or you do not have access.",
    };
  }

  if (idempCheck.kind !== "candidate") {
    const revCheck = canCreateRevision({
      status: sourceQuote.status,
      isLatestRevision: sourceQuote.is_latest_revision,
      actorRole: authContext.role,
    });
    if (!revCheck.ok) {
      return { status: "error", message: revCheck.error };
    }
  }

  const { data: rpcData, error: rpcErr } = await supabase.rpc(
    "create_quotation_revision_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: sourceQuote.id,
      p_revision_reason: revisionReason,
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr) {
    return {
      status: "error",
      message: mapQuotationDbError(rpcErr.message, rpcErr.code),
    };
  }

  const parsedResult = parseAtomicRpcResult(rpcData, "Quotation revision created.");
  if (!parsedResult) {
    return {
      status: "error",
      message: "Unexpected response while creating quotation revision.",
    };
  }

  revalidateQuotationPaths(sourceQuote.id, sourceQuote.lead_id);
  revalidateQuotationPaths(parsedResult.quotation_id, sourceQuote.lead_id);

  return {
    status: "ok",
    id: parsedResult.resource_id,
    quotationNumber: parsedResult.quotation_number,
    message: parsedResult.response_message,
  };
}

/**
 * Deletes an unrevised draft quotation (historical revisions and non-draft
 * quotations are strictly protected in RLS and PostgreSQL triggers).
 */
export async function deleteDraftQuotationAction(
  quotationId: string
): Promise<QuotationActionResult> {
  if (!QUOTATION_UUID_PATTERN.test(quotationId.trim())) {
    return { status: "error", message: "Invalid quotation ID." };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:draft");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const cleanId = quotationId.trim();
  const { data: deleted, error: delErr } = await supabase
    .from("quotations")
    .delete()
    .eq("company_id", authContext.companyId)
    .eq("id", cleanId)
    .eq("status", "draft")
    .select("id, lead_id, quotation_number")
    .maybeSingle();

  if (delErr) {
    return {
      status: "error",
      message: mapQuotationDbError(delErr.message, delErr.code),
    };
  }

  if (!deleted) {
    return {
      status: "error",
      message:
        "You do not have permission to delete this quotation, or it is no longer an unrevised draft.",
    };
  }

  revalidateQuotationPaths(deleted.id, deleted.lead_id);
  return {
    status: "ok",
    id: deleted.id,
    quotationNumber: deleted.quotation_number,
    message: `Draft quotation ${deleted.quotation_number} deleted.`,
  };
}

/**
 * Generates and stores an immutable official quotation PDF from the frozen
 * quotation snapshot (`quotations:send` only, post-approval statuses only).
 */
export async function generateQuotationPdfAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = generateQuotationPdfSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid PDF generation request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:send");
  } catch (err) {
    return {
      status: "error",
      message: err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { data: quoteRow } = await supabase
    .from("quotations")
    .select("id, lead_id, quotation_number")
    .eq("company_id", authContext.companyId)
    .eq("id", parsed.data.quotationId)
    .maybeSingle();

  let result;
  try {
    result = await generateAndStoreOfficialQuotationPdf({
      authContext,
      quotationId: parsed.data.quotationId,
      submissionToken: parsed.data.submissionToken,
      deps: { serverClient: supabase },
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Could not generate official quotation PDF.",
    };
  }

  if (result.status !== "ok") {
    return { status: "error", message: result.message };
  }

  revalidateQuotationPaths(parsed.data.quotationId, quoteRow?.lead_id ?? null);

  return {
    status: "ok",
    id: result.document.id,
    quotationNumber: quoteRow?.quotation_number,
    pdfDocument: result.document,
    message: result.message,
  };
}

/**
 * Mints a secure customer proposal share link (`quotations:send` only,
 * `sent` latest-revision quotations only). Returns the raw bearer token
 * once when newly created; never stored or returned on subsequent reads.
 */
export async function createQuotationShareLinkAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = createQuotationShareLinkSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ?? "Invalid customer share link request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:send");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { data: quoteRow } = await supabase
    .from("quotations")
    .select("id, lead_id, quotation_number")
    .eq("company_id", authContext.companyId)
    .eq("id", parsed.data.quotationId)
    .maybeSingle();

  let result;
  try {
    result = await createQuotationShareLink({
      authContext,
      quotationId: parsed.data.quotationId,
      label: parsed.data.label,
      expiresInDays: parsed.data.expiresInDays,
      allowPdfDownload: parsed.data.allowPdfDownload,
      allowCustomerResponse: parsed.data.allowCustomerResponse,
      replaceExisting: parsed.data.replaceExisting,
      submissionToken: parsed.data.submissionToken,
      deps: { serverClient: supabase },
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Could not create customer share link.",
    };
  }

  if (result.status !== "ok") {
    return { status: "error", message: result.message };
  }

  revalidateQuotationPaths(parsed.data.quotationId, quoteRow?.lead_id ?? null);

  return {
    status: "ok",
    id: result.shareLink.id,
    quotationNumber: quoteRow?.quotation_number,
    shareLink: result.shareLink,
    shareToken: result.rawToken,
    message: result.message,
  };
}

/**
 * Revokes an existing customer proposal share link immediately (`quotations:send` only).
 */
export async function revokeQuotationShareLinkAction(
  rawInput: unknown
): Promise<QuotationActionResult> {
  const parsed = revokeQuotationShareLinkSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ?? "Invalid share link revocation request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedQuotationContext();
  if (!ctx.ok) return { status: "error", message: ctx.error };
  const { supabase, authContext } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "quotations:send");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError ? err.message : "Permission denied.",
    };
  }

  const { data: quoteRow } = await supabase
    .from("quotations")
    .select("id, lead_id, quotation_number")
    .eq("company_id", authContext.companyId)
    .eq("id", parsed.data.quotationId)
    .maybeSingle();

  let result;
  try {
    result = await revokeQuotationShareLink({
      authContext,
      quotationId: parsed.data.quotationId,
      shareLinkId: parsed.data.shareLinkId,
      revocationReason: parsed.data.revocationReason,
      submissionToken: parsed.data.submissionToken,
      deps: { serverClient: supabase },
    });
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Could not revoke customer share link.",
    };
  }

  if (result.status !== "ok") {
    return { status: "error", message: result.message };
  }

  revalidateQuotationPaths(parsed.data.quotationId, quoteRow?.lead_id ?? null);

  return {
    status: "ok",
    id: result.shareLink.id,
    quotationNumber: quoteRow?.quotation_number,
    shareLink: result.shareLink,
    message: result.message,
  };
}
