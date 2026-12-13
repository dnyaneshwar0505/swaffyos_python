import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { hasForbiddenSnapshotKey, sanitizeJsonSnapshot } from "@/lib/quotations/engine";
import {
  buildOfficialPdfSnapshotPayload,
  computeCanonicalPdfSnapshotHash,
  computeSha256Hex,
  type OfficialQuotationPdfSnapshot,
} from "@/lib/quotations/pdf/snapshot";
import { buildSafePdfDownloadFilename, QUOTATION_PDF_BUCKET } from "@/lib/quotations/pdf/storage";
import {
  hashShareToken,
  isValidRawShareTokenFormat,
} from "@/lib/quotations/sharing";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { isPublicProposalSharingConfigured } from "@/lib/env/server";
import { publicProposalResponseSchema } from "@/schemas/quotations";
import type {
  Database,
  Json,
  QuotationCustomerResponseType,
  QuotationStatus,
  Tables,
} from "@/types/database";

export type PublicProposalAccessState =
  | "active"
  | "not_found"
  | "revoked"
  | "expired"
  | "superseded"
  | "unavailable"
  | "rate_limited";

export interface PublicProposalActiveView {
  accessState: "active";
  canRespond: boolean;
  allowPdfDownload: boolean;
  pdfAvailable: boolean;
  snapshotHash: string;
  expiresAt: string;
  quotationStatus: "sent" | "accepted" | "rejected";
  snapshot: OfficialQuotationPdfSnapshot;
  latestResponse: {
    responseType: QuotationCustomerResponseType;
    responderName: string;
    comment: string | null;
    createdAt: string;
  } | null;
}

export interface PublicProposalBlockedView {
  accessState: Exclude<PublicProposalAccessState, "active">;
  message: string;
}

export type PublicProposalLoadResult =
  | PublicProposalActiveView
  | PublicProposalBlockedView;

export interface PublicProposalDeps {
  adminClient?: SupabaseClient<Database>;
}

interface RawPublicRpcPayload {
  access_state?: unknown;
  can_respond?: unknown;
  allow_pdf_download?: unknown;
  link?: Record<string, unknown> | null;
  quotation?: Record<string, unknown> | null;
  line_items?: Array<Record<string, unknown>>;
  custom_charges?: Array<Record<string, unknown>>;
  pdf_document?: Record<string, unknown> | null;
  latest_response?: Record<string, unknown> | null;
}

function getBlockedStateMessage(
  state: Exclude<PublicProposalAccessState, "active">
): string {
  switch (state) {
    case "revoked":
      return "This proposal share link has been revoked. Please contact the solar team for an updated link.";
    case "expired":
      return "This proposal link or validity period has expired. Please contact the solar team for a fresh proposal.";
    case "superseded":
      return "A newer revision of this proposal has been issued. Please ask the solar team for the latest link.";
    case "rate_limited":
      return "Too many requests from your connection. Please wait a minute and try again.";
    case "unavailable":
    case "not_found":
    default:
      return "This proposal link is invalid or no longer available.";
  }
}

async function checkPublicRateLimit(
  adminClient: SupabaseClient<Database>,
  scopeKey: string,
  windowSeconds: number,
  maxRequests: number
): Promise<boolean> {
  const { data, error } = await adminClient.rpc("check_public_rate_limit", {
    _scope_key: scopeKey,
    _window_seconds: windowSeconds,
    _max_requests: maxRequests,
  });

  if (error || !data || typeof data !== "object" || Array.isArray(data)) {
    // Fail closed if rate-limit enforcement fails in production/RPC checks.
    return false;
  }

  return (data as Record<string, unknown>).allowed === true;
}

function buildAllowlistedSnapshotPair(raw: RawPublicRpcPayload): {
  snapshot: OfficialQuotationPdfSnapshot;
  snapshotHash: string;
  sentEquivalentHash: string;
  quotationStatus: "sent" | "accepted" | "rejected";
} {
  const q = (raw.quotation ?? {}) as Record<string, unknown>;
  const rawStatus = q.status as QuotationStatus;
  if (rawStatus !== "sent" && rawStatus !== "accepted" && rawStatus !== "rejected") {
    throw new Error("Proposal is not in a customer-viewable status.");
  }

  const dummyId = "00000000-0000-4000-8000-000000000000";
  const nowIso = "2026-01-01T00:00:00Z";

  const quoteAdapter: Tables<"quotations"> = {
    id: dummyId,
    company_id: dummyId,
    quotation_group_id: dummyId,
    parent_quotation_id: null,
    base_quotation_number: String(q.base_quotation_number ?? ""),
    quotation_number: String(q.quotation_number ?? ""),
    revision_number: Number(q.revision_number ?? 1),
    is_latest_revision: true,
    lead_id: null,
    site_survey_id: null,
    solar_calculation_id: null,
    segment: q.segment as Tables<"quotations">["segment"],
    title: String(q.title ?? ""),
    status: rawStatus,
    assigned_to: null,
    customer_name: String(q.customer_name ?? ""),
    customer_contact_person: (q.customer_contact_person as string | null) ?? null,
    customer_email: (q.customer_email as string | null) ?? null,
    customer_phone: (q.customer_phone as string | null) ?? null,
    customer_address: (q.customer_address as string | null) ?? null,
    customer_city: (q.customer_city as string | null) ?? null,
    customer_state: (q.customer_state as string | null) ?? null,
    customer_gstin: (q.customer_gstin as string | null) ?? null,
    customer_snapshot: sanitizeJsonSnapshot(q.customer_snapshot ?? {}),
    company_legal_name: String(q.company_legal_name ?? ""),
    company_gstin: (q.company_gstin as string | null) ?? null,
    company_registered_address: (q.company_registered_address as string | null) ?? null,
    company_contact_email: (q.company_contact_email as string | null) ?? null,
    company_contact_phone: (q.company_contact_phone as string | null) ?? null,
    company_logo_url: (q.company_logo_url as string | null) ?? null,
    company_primary_color: (q.company_primary_color as string | null) ?? null,
    company_signatory_name: (q.company_signatory_name as string | null) ?? null,
    company_signatory_designation: (q.company_signatory_designation as string | null) ?? null,
    company_snapshot: sanitizeJsonSnapshot(q.company_snapshot ?? {}),
    system_capacity_kw: typeof q.system_capacity_kw === "number" ? q.system_capacity_kw : null,
    panel_summary: (q.panel_summary as string | null) ?? null,
    inverter_summary: (q.inverter_summary as string | null) ?? null,
    estimated_monthly_generation_kwh:
      typeof q.estimated_monthly_generation_kwh === "number"
        ? q.estimated_monthly_generation_kwh
        : null,
    estimated_annual_generation_kwh:
      typeof q.estimated_annual_generation_kwh === "number"
        ? q.estimated_annual_generation_kwh
        : null,
    technical_assumptions_snapshot: {},
    calculator_snapshot: sanitizeJsonSnapshot(q.calculator_snapshot ?? {}),
    site_survey_snapshot: sanitizeJsonSnapshot(q.site_survey_snapshot ?? {}),
    currency_code: String(q.currency_code ?? "INR"),
    tax_mode: q.tax_mode as Tables<"quotations">["tax_mode"],
    subtotal_inr: Number(q.subtotal_inr ?? 0),
    discount_inr: Number(q.discount_inr ?? 0),
    taxable_amount_inr: Number(q.taxable_amount_inr ?? 0),
    cgst_inr: Number(q.cgst_inr ?? 0),
    sgst_inr: Number(q.sgst_inr ?? 0),
    igst_inr: Number(q.igst_inr ?? 0),
    total_tax_inr: Number(q.total_tax_inr ?? 0),
    grand_total_inr: Number(q.grand_total_inr ?? 0),
    advance_amount_inr: Number(q.advance_amount_inr ?? 0),
    balance_amount_inr: Number(q.balance_amount_inr ?? 0),
    indicative_subsidy_inr:
      q.segment === "commercial" ? 0 : Number(q.indicative_subsidy_inr ?? 0),
    subsidy_snapshot: sanitizeJsonSnapshot(q.subsidy_snapshot ?? {}),
    payment_milestones_snapshot: sanitizeJsonSnapshot(
      q.payment_milestones_snapshot ?? []
    ),
    customer_notes: (q.customer_notes as string | null) ?? null,
    terms_and_conditions: (q.terms_and_conditions as string | null) ?? null,
    footer_text: (q.footer_text as string | null) ?? null,
    internal_review_notes: null,
    issue_date: (q.issue_date as string | null) ?? null,
    valid_until: (q.valid_until as string | null) ?? null,
    submitted_for_review_at: null,
    submitted_for_review_by: null,
    approved_at: null,
    approved_by: null,
    sent_at: null,
    sent_by: null,
    customer_responded_at: null,
    accepted_at: null,
    accepted_by: null,
    rejected_at: null,
    rejected_by: null,
    rejection_reason: null,
    expired_at: null,
    converted_at: null,
    converted_by: null,
    converted_project_id: null,
    created_by: dummyId,
    updated_by: null,
    created_at: nowIso,
    updated_at: nowIso,
  };

  if (
    hasForbiddenSnapshotKey(q.customer_snapshot) ||
    hasForbiddenSnapshotKey(q.company_snapshot) ||
    hasForbiddenSnapshotKey(q.site_survey_snapshot) ||
    hasForbiddenSnapshotKey(q.calculator_snapshot) ||
    hasForbiddenSnapshotKey(q.subsidy_snapshot) ||
    hasForbiddenSnapshotKey(q.payment_milestones_snapshot)
  ) {
    throw new Error("Proposal snapshot contains restricted internal fields.");
  }

  const lineItems: Tables<"quotation_line_items">[] = (raw.line_items ?? []).map(
    (item, idx) => {
      if (hasForbiddenSnapshotKey(item.specifications)) {
        throw new Error("Proposal line item contains restricted internal keys.");
      }
      return {
        id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
        company_id: dummyId,
        quotation_id: dummyId,
        company_product_id: null,
        item_source: (item.item_source as Tables<"quotation_line_items">["item_source"]) ?? "product",
        product_name: String(item.product_name ?? ""),
        sku: (item.sku as string | null) ?? null,
        category: (item.category as string | null) ?? null,
        brand: (item.brand as string | null) ?? null,
        model_number: (item.model_number as string | null) ?? null,
        description: (item.description as string | null) ?? null,
        unit_of_measure: String(item.unit_of_measure ?? "unit"),
        specifications: sanitizeJsonSnapshot((item.specifications ?? {}) as Json),
        quantity: Number(item.quantity ?? 1),
        unit_selling_price_inr: Number(item.unit_selling_price_inr ?? 0),
        discount_pct: Number(item.discount_pct ?? 0),
        discount_amount_inr: Number(item.discount_amount_inr ?? 0),
        line_subtotal_inr: Number(item.line_subtotal_inr ?? 0),
        tax_rate_pct: Number(item.tax_rate_pct ?? 0),
        tax_amount_inr: Number(item.tax_amount_inr ?? 0),
        line_total_inr: Number(item.line_total_inr ?? 0),
        display_order: Number(item.display_order ?? idx),
        created_at: nowIso,
        updated_at: nowIso,
      };
    }
  );

  const customCharges: Tables<"quotation_custom_charges">[] = (
    raw.custom_charges ?? []
  ).map((charge, idx) => ({
    id: `00000000-0000-4000-9000-${String(idx + 1).padStart(12, "0")}`,
    company_id: dummyId,
    quotation_id: dummyId,
    charge_category:
      (charge.charge_category as Tables<"quotation_custom_charges">["charge_category"]) ??
      "installation",
    name: String(charge.name ?? ""),
    description: (charge.description as string | null) ?? null,
    unit: String(charge.unit ?? "lot"),
    quantity: Number(charge.quantity ?? 1),
    unit_price_inr: Number(charge.unit_price_inr ?? 0),
    discount_pct: Number(charge.discount_pct ?? 0),
    discount_amount_inr: Number(charge.discount_amount_inr ?? 0),
    subtotal_inr: Number(charge.subtotal_inr ?? 0),
    tax_rate_pct: Number(charge.tax_rate_pct ?? 0),
    tax_amount_inr: Number(charge.tax_amount_inr ?? 0),
    total_inr: Number(charge.total_inr ?? 0),
    display_order: Number(charge.display_order ?? idx),
    created_at: nowIso,
    updated_at: nowIso,
  }));

  const snapshot = buildOfficialPdfSnapshotPayload({
    quotation: quoteAdapter,
    lineItems,
    customCharges,
  });
  const snapshotHash = computeCanonicalPdfSnapshotHash(snapshot);

  const sentEquivalentSnapshot =
    rawStatus === "sent"
      ? snapshot
      : buildOfficialPdfSnapshotPayload({
          quotation: { ...quoteAdapter, status: "sent" },
          lineItems,
          customCharges,
        });
  const sentEquivalentHash =
    computeCanonicalPdfSnapshotHash(sentEquivalentSnapshot);

  return {
    snapshot,
    snapshotHash,
    sentEquivalentHash,
    quotationStatus: rawStatus,
  };
}

/**
 * Loads the strictly allowlisted public customer proposal DTO by raw share
 * token after enforcing token syntax validation, SHA-256 hashing, server-side
 * rate limiting, and active/unrevoked/unexpired/latest-revision rules.
 */
export async function loadPublicProposalByRawToken(params: {
  rawToken: string;
  ipHash: string;
  userAgent?: string | null;
  recordViewEvent?: boolean;
  deps?: PublicProposalDeps;
}): Promise<PublicProposalLoadResult> {
  const { rawToken, ipHash, userAgent, recordViewEvent = true, deps } = params;

  if (!isValidRawShareTokenFormat(rawToken)) {
    return {
      accessState: "not_found",
      message: getBlockedStateMessage("not_found"),
    };
  }

  if (!deps?.adminClient && !isPublicProposalSharingConfigured()) {
    return {
      accessState: "unavailable",
      message: "Proposal sharing is not configured on this environment.",
    };
  }

  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const tokenHash = hashShareToken(rawToken);

  const [ipAllowed, tokenAllowed] = await Promise.all([
    checkPublicRateLimit(adminClient, `view:${ipHash}`, 60, 60),
    checkPublicRateLimit(
      adminClient,
      `view_tok:${tokenHash.slice(0, 16)}:${ipHash.slice(0, 16)}`,
      60,
      30
    ),
  ]);

  if (!ipAllowed || !tokenAllowed) {
    return {
      accessState: "rate_limited",
      message: getBlockedStateMessage("rate_limited"),
    };
  }

  const { data: rpcRaw, error: rpcErr } = await adminClient.rpc(
    "get_public_proposal_by_token",
    { p_token_hash: tokenHash }
  );

  if (rpcErr || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      accessState: "unavailable",
      message: getBlockedStateMessage("unavailable"),
    };
  }

  const parsed = rpcRaw as RawPublicRpcPayload;
  const state = parsed.access_state as PublicProposalAccessState | undefined;

  if (state !== "active") {
    const safeState: Exclude<PublicProposalAccessState, "active"> =
      state === "revoked" ||
      state === "expired" ||
      state === "superseded" ||
      state === "unavailable"
        ? state
        : "not_found";
    return {
      accessState: safeState,
      message: getBlockedStateMessage(safeState),
    };
  }

  let built;
  try {
    built = buildAllowlistedSnapshotPair(parsed);
  } catch {
    return {
      accessState: "unavailable",
      message: getBlockedStateMessage("unavailable"),
    };
  }

  const pdfDocMeta = parsed.pdf_document;
  const pdfDocHash =
    pdfDocMeta && typeof pdfDocMeta.snapshot_hash === "string"
      ? pdfDocMeta.snapshot_hash
      : null;

  const pdfMatchesSnapshot =
    pdfDocHash !== null &&
    (pdfDocHash === built.snapshotHash ||
      (built.quotationStatus === "accepted" &&
        pdfDocHash === built.sentEquivalentHash));

  const allowPdfDownload = Boolean(parsed.allow_pdf_download);
  const canRespond = Boolean(parsed.can_respond) && built.quotationStatus === "sent";
  const expiresAt =
    parsed.link && typeof parsed.link.expires_at === "string"
      ? parsed.link.expires_at
      : "";

  const rawLatestResp = parsed.latest_response;
  const latestResponse =
    rawLatestResp &&
    typeof rawLatestResp.response_type === "string" &&
    typeof rawLatestResp.responder_name === "string" &&
    typeof rawLatestResp.created_at === "string"
      ? {
          responseType: rawLatestResp.response_type as QuotationCustomerResponseType,
          responderName: rawLatestResp.responder_name,
          comment:
            typeof rawLatestResp.comment === "string"
              ? rawLatestResp.comment
              : null,
          createdAt: rawLatestResp.created_at,
        }
      : null;

  if (recordViewEvent) {
    await adminClient.rpc("record_public_proposal_event_atomic", {
      p_token_hash: tokenHash,
      p_event_type: "viewed",
      p_ip_hash: ipHash,
      p_user_agent: userAgent ?? null,
      p_log_view_activity: false,
    });
  }

  return {
    accessState: "active",
    canRespond,
    allowPdfDownload,
    pdfAvailable:
      allowPdfDownload &&
      pdfMatchesSnapshot &&
      built.quotationStatus !== "rejected",
    snapshotHash: built.snapshotHash,
    expiresAt,
    quotationStatus: built.quotationStatus,
    snapshot: built.snapshot,
    latestResponse,
  };
}

export type PublicPdfDownloadResult =
  | {
      status: "ok";
      buffer: Buffer;
      filename: string;
    }
  | {
      status: "not_found" | "forbidden" | "rate_limited" | "conflict" | "error";
      message: string;
    };

export async function downloadPublicProposalPdf(params: {
  rawToken: string;
  ipHash: string;
  userAgent?: string | null;
  deps?: PublicProposalDeps;
}): Promise<PublicPdfDownloadResult> {
  const { rawToken, ipHash, userAgent, deps } = params;

  if (!isValidRawShareTokenFormat(rawToken)) {
    return {
      status: "not_found",
      message: "This proposal link is invalid or no longer available.",
    };
  }

  if (!deps?.adminClient && !isPublicProposalSharingConfigured()) {
    return {
      status: "error",
      message: "Proposal download is not available right now.",
    };
  }

  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const tokenHash = hashShareToken(rawToken);

  const [ipAllowed, tokenAllowed] = await Promise.all([
    checkPublicRateLimit(adminClient, `pdf:${ipHash}`, 60, 20),
    checkPublicRateLimit(
      adminClient,
      `pdf_tok:${tokenHash.slice(0, 16)}:${ipHash.slice(0, 16)}`,
      60,
      10
    ),
  ]);
  if (!ipAllowed || !tokenAllowed) {
    return {
      status: "rate_limited",
      message: getBlockedStateMessage("rate_limited"),
    };
  }

  const { data: proposalRaw, error: proposalErr } = await adminClient.rpc(
    "get_public_proposal_by_token",
    { p_token_hash: tokenHash }
  );

  if (
    proposalErr ||
    !proposalRaw ||
    typeof proposalRaw !== "object" ||
    Array.isArray(proposalRaw)
  ) {
    return {
      status: "not_found",
      message: "This proposal link is invalid or no longer available.",
    };
  }

  const parsedProposal = proposalRaw as RawPublicRpcPayload;
  if (parsedProposal.access_state !== "active") {
    return {
      status: "forbidden",
      message: getBlockedStateMessage(
        (parsedProposal.access_state as Exclude<
          PublicProposalAccessState,
          "active"
        >) ?? "unavailable"
      ),
    };
  }

  if (!parsedProposal.allow_pdf_download) {
    return {
      status: "forbidden",
      message: "PDF download is disabled for this proposal share link.",
    };
  }

  let built;
  try {
    built = buildAllowlistedSnapshotPair(parsedProposal);
  } catch {
    return { status: "error", message: "Proposal snapshot validation failed." };
  }

  if (built.quotationStatus === "rejected") {
    return {
      status: "forbidden",
      message: "PDF download is no longer available for declined proposals.",
    };
  }

  // Read-only PDF metadata lookup (zero download telemetry writes before SHA-256 passes).
  const { data: sourceRaw, error: sourceErr } = await adminClient.rpc(
    "get_public_proposal_pdf_source",
    { p_token_hash: tokenHash }
  );

  if (
    sourceErr ||
    !sourceRaw ||
    typeof sourceRaw !== "object" ||
    Array.isArray(sourceRaw)
  ) {
    return {
      status: "error",
      message: "Could not download proposal PDF right now.",
    };
  }

  const sourcePayload = sourceRaw as Record<string, unknown>;
  if (sourcePayload.access_state !== "active") {
    return {
      status:
        sourcePayload.access_state === "pdf_not_found"
          ? "not_found"
          : "forbidden",
      message:
        sourcePayload.access_state === "pdf_not_found"
          ? "Official PDF has not been generated for this proposal yet."
          : "Proposal PDF download is not permitted for this link.",
    };
  }

  const pdf = sourcePayload.pdf as Record<string, unknown> | undefined;
  if (
    !pdf ||
    typeof pdf.storage_bucket !== "string" ||
    typeof pdf.storage_path !== "string" ||
    typeof pdf.pdf_sha256 !== "string" ||
    typeof pdf.snapshot_hash !== "string"
  ) {
    return { status: "error", message: "Proposal PDF metadata is incomplete." };
  }

  const hashMatches =
    pdf.snapshot_hash === built.snapshotHash ||
    (built.quotationStatus === "accepted" &&
      pdf.snapshot_hash === built.sentEquivalentHash);

  if (!hashMatches) {
    return {
      status: "conflict",
      message:
        "The official PDF is being refreshed for the latest quotation update. Please contact the solar team.",
    };
  }

  if (pdf.storage_bucket !== QUOTATION_PDF_BUCKET) {
    return {
      status: "forbidden",
      message: "PDF storage bucket validation failed.",
    };
  }

  const { data: blobData, error: dlErr } = await adminClient.storage
    .from(pdf.storage_bucket)
    .download(pdf.storage_path);

  if (dlErr || !blobData) {
    return {
      status: "error",
      message: "Could not retrieve proposal PDF file.",
    };
  }

  const arrayBuffer = await blobData.arrayBuffer();
  const buffer = Buffer.from(arrayBuffer);
  if (buffer.byteLength === 0 || computeSha256Hex(buffer) !== pdf.pdf_sha256) {
    return {
      status: "error",
      message: "Proposal PDF failed integrity verification.",
    };
  }

  // Record download telemetry ONLY after bytes pass SHA-256 verification, and
  // revalidate active/unrevoked/unexpired link state right before returning bytes.
  const { data: eventRaw, error: eventErr } = await adminClient.rpc(
    "record_public_proposal_event_atomic",
    {
      p_token_hash: tokenHash,
      p_event_type: "pdf_downloaded",
      p_ip_hash: ipHash,
      p_user_agent: userAgent ?? null,
      p_log_view_activity: false,
    }
  );

  if (
    eventErr ||
    !eventRaw ||
    typeof eventRaw !== "object" ||
    Array.isArray(eventRaw)
  ) {
    return {
      status: "error",
      message: "Could not download proposal PDF right now.",
    };
  }

  const eventPayload = eventRaw as Record<string, unknown>;
  if (eventPayload.access_state !== "active") {
    return {
      status:
        eventPayload.access_state === "pdf_not_found"
          ? "not_found"
          : "forbidden",
      message:
        eventPayload.access_state === "pdf_not_found"
          ? "Official PDF has not been generated for this proposal yet."
          : "Proposal PDF download is not permitted for this link.",
    };
  }

  return {
    status: "ok",
    buffer,
    filename: buildSafePdfDownloadFilename(
      String(pdf.quotation_number ?? built.snapshot.quotationNumber),
      Number(pdf.revision_number ?? built.snapshot.revisionNumber)
    ),
  };
}

export const MAX_PUBLIC_RESPONSE_BODY_BYTES = 16 * 1024;

export type ConsumeResponseRateLimitResult =
  | { allowed: true }
  | {
      allowed: false;
      status: "rate_limited" | "forbidden" | "error";
      message: string;
    };

export async function consumePublicResponseRateLimit(params: {
  rawToken: string;
  ipHash: string;
  deps?: PublicProposalDeps;
}): Promise<ConsumeResponseRateLimitResult> {
  const { rawToken, ipHash, deps } = params;

  if (!isValidRawShareTokenFormat(rawToken)) {
    return {
      allowed: false,
      status: "forbidden",
      message: "This proposal link is invalid or no longer available.",
    };
  }

  if (!deps?.adminClient && !isPublicProposalSharingConfigured()) {
    return {
      allowed: false,
      status: "error",
      message: "Proposal response service is unavailable right now.",
    };
  }

  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const tokenHash = hashShareToken(rawToken);

  const [ipAllowed, tokenAllowed] = await Promise.all([
    checkPublicRateLimit(adminClient, `resp:${ipHash}`, 60, 10),
    checkPublicRateLimit(
      adminClient,
      `resp_tok:${tokenHash.slice(0, 16)}:${ipHash.slice(0, 16)}`,
      60,
      5
    ),
  ]);

  if (!ipAllowed || !tokenAllowed) {
    return {
      allowed: false,
      status: "rate_limited",
      message: getBlockedStateMessage("rate_limited"),
    };
  }

  return { allowed: true };
}

export type ReadBoundedJsonBodyResult =
  | { ok: true; data: unknown }
  | { ok: false; status: 400 | 413 | 415; error: string };

export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number = MAX_PUBLIC_RESPONSE_BODY_BYTES
): Promise<ReadBoundedJsonBodyResult> {
  const contentTypeRaw = request.headers.get("content-type");
  if (!contentTypeRaw) {
    return {
      ok: false,
      status: 415,
      error: "Content-Type header must be application/json.",
    };
  }

  const parts = contentTypeRaw.split(";").map((p) => p.trim());
  const mediaType = parts[0]?.toLowerCase();
  if (mediaType !== "application/json") {
    return {
      ok: false,
      status: 415,
      error: "Content-Type must be application/json.",
    };
  }

  for (const param of parts.slice(1)) {
    if (!param) continue;
    const eqIdx = param.indexOf("=");
    if (eqIdx > 0) {
      const paramName = param.slice(0, eqIdx).trim().toLowerCase();
      const paramVal = param
        .slice(eqIdx + 1)
        .trim()
        .replace(/^"|"$/g, "")
        .toLowerCase();
      if (paramName === "charset" && paramVal !== "utf-8" && paramVal !== "utf8") {
        return {
          ok: false,
          status: 415,
          error: "Only UTF-8 JSON payloads are supported.",
        };
      }
    }
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await request.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        status: 413,
        error: "Request body exceeds maximum allowed size (16 KB).",
      };
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: "Request body is required." };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          error: "Request body exceeds maximum allowed size (16 KB).",
        };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, status: 400, error: "Could not read request payload." };
  }

  if (totalBytes === 0) {
    return { ok: false, status: 400, error: "Invalid request payload." };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    const parsedJson = JSON.parse(text);
    return { ok: true, data: parsedJson };
  } catch {
    return { ok: false, status: 400, error: "Invalid JSON request payload." };
  }
}

export type SubmitPublicProposalResponseResult =
  | {
      status: "ok";
      alreadyApplied: boolean;
      responseType: QuotationCustomerResponseType;
      quotationStatus: string;
      recordedAt: string;
      message: string;
    }
  | {
      status: "validation_error" | "rate_limited" | "conflict" | "forbidden" | "error";
      message: string;
      fieldErrors?: Record<string, string>;
    };

export async function submitPublicProposalResponse(params: {
  rawToken: string;
  rawBody: unknown;
  ipHash: string;
  userAgent?: string | null;
  skipRateLimit?: boolean;
  deps?: PublicProposalDeps;
}): Promise<SubmitPublicProposalResponseResult> {
  const { rawToken, rawBody, ipHash, userAgent, skipRateLimit = false, deps } =
    params;

  if (!isValidRawShareTokenFormat(rawToken)) {
    return {
      status: "forbidden",
      message: "This proposal link is invalid or no longer available.",
    };
  }

  if (!deps?.adminClient && !isPublicProposalSharingConfigured()) {
    return {
      status: "error",
      message: "Proposal response service is unavailable right now.",
    };
  }

  if (!skipRateLimit) {
    const rl = await consumePublicResponseRateLimit({ rawToken, ipHash, deps });
    if (!rl.allowed) {
      return { status: rl.status, message: rl.message };
    }
  }

  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const tokenHash = hashShareToken(rawToken);

  const parsed = publicProposalResponseSchema.safeParse(rawBody);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const k = issue.path.map(String).join(".") || "form";
      if (!fieldErrors[k]) fieldErrors[k] = issue.message;
    }
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Please check your response details and try again.",
      fieldErrors,
    };
  }

  const { data: proposalRaw, error: proposalErr } = await adminClient.rpc(
    "get_public_proposal_by_token",
    { p_token_hash: tokenHash }
  );

  if (
    proposalErr ||
    !proposalRaw ||
    typeof proposalRaw !== "object" ||
    Array.isArray(proposalRaw)
  ) {
    return {
      status: "error",
      message: "Could not verify proposal link before recording your response.",
    };
  }

  const parsedProposal = proposalRaw as RawPublicRpcPayload;
  if (parsedProposal.access_state !== "active") {
    return {
      status: "forbidden",
      message: getBlockedStateMessage(
        (parsedProposal.access_state as Exclude<
          PublicProposalAccessState,
          "active"
        >) ?? "unavailable"
      ),
    };
  }

  let built;
  try {
    built = buildAllowlistedSnapshotPair(parsedProposal);
  } catch {
    return {
      status: "error",
      message: "Proposal snapshot validation failed.",
    };
  }

  const { data: rpcRaw, error: rpcErr } = await adminClient.rpc(
    "record_public_quotation_response",
    {
      p_token_hash: tokenHash,
      p_submission_token: parsed.data.submissionToken,
      p_response_type: parsed.data.responseType,
      p_responder_name: parsed.data.responderName,
      p_responder_email: parsed.data.responderEmail ?? null,
      p_responder_phone: parsed.data.responderPhone ?? null,
      p_confirmation_text: parsed.data.confirmationText ?? null,
      p_comment: parsed.data.comment ?? null,
      p_client_snapshot_hash: parsed.data.snapshotHash,
      p_verified_snapshot_hash: built.sentEquivalentHash,
      p_ip_hash: ipHash,
      p_user_agent: userAgent ?? null,
    }
  );

  if (rpcErr || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    const code = rpcErr?.code;
    const msg = rpcErr?.message ?? "";
    if (
      code === "40001" ||
      code === "23505" ||
      msg.includes("already been recorded") ||
      msg.includes("changed since your page loaded") ||
      msg.includes("different customer action")
    ) {
      return {
        status: "conflict",
        message: msg.includes("changed since your page loaded")
          ? "Proposal details changed since your page loaded. Please refresh and review before responding."
          : msg.includes("different customer action")
            ? "This submission token was already used for another response. Refresh to continue."
            : "A final customer response has already been recorded for this proposal.",
      };
    }
    if (
      msg.includes("revoked") ||
      msg.includes("expired") ||
      msg.includes("disabled") ||
      msg.includes("newer revision")
    ) {
      return {
        status: "forbidden",
        message:
          "This proposal link is expired, superseded, revoked, or no longer accepting responses.",
      };
    }
    return {
      status: "error",
      message: "Could not record your response right now. Please try again.",
    };
  }

  const resObj = rpcRaw as Record<string, unknown>;
  const responseType =
    resObj.response_type as QuotationCustomerResponseType;

  const successMessage =
    responseType === "accepted"
      ? "Thank you! Your proposal acceptance has been recorded."
      : responseType === "rejected"
        ? "Your decision to decline this proposal has been recorded."
        : "Your change request has been sent to the solar team.";

  return {
    status: "ok",
    alreadyApplied: Boolean(resObj.already_applied),
    responseType,
    quotationStatus: String(resObj.quotation_status ?? built.quotationStatus),
    recordedAt: String(resObj.recorded_at ?? new Date().toISOString()),
    message: successMessage,
  };
}
