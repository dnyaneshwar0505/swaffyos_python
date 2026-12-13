import "server-only";
import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import { getPublicIpHashSecret } from "@/lib/env/server";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { QUOTATION_UUID_PATTERN } from "@/schemas/quotations";
import type {
  Database,
  QuotationCustomerResponseType,
  QuotationShareEventType,
  Tables,
} from "@/types/database";

const RAW_SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export interface QuotationShareLinkView {
  id: string;
  label: string | null;
  tokenHint: string;
  allowPdfDownload: boolean;
  allowCustomerResponse: boolean;
  expiresAt: string;
  revokedAt: string | null;
  revokedByName: string | null;
  revocationReason: string | null;
  viewCount: number;
  downloadCount: number;
  lastViewedAt: string | null;
  lastDownloadedAt: string | null;
  lastResponseType: QuotationCustomerResponseType | null;
  lastRespondedAt: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface QuotationCustomerResponseView {
  id: string;
  shareLinkId: string;
  responseType: QuotationCustomerResponseType;
  responderName: string;
  responderEmail: string | null;
  responderPhone: string | null;
  confirmationText: string | null;
  comment: string | null;
  createdAt: string;
}

export interface QuotationShareEventView {
  id: string;
  shareLinkId: string;
  eventType: QuotationShareEventType;
  createdAt: string;
}

export function generateRawShareToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function isValidRawShareTokenFormat(token: string): boolean {
  return RAW_SHARE_TOKEN_PATTERN.test(token.trim());
}

export function hashShareToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken.trim(), "utf8").digest("hex");
}

export function deriveShareTokenHint(rawToken: string): string {
  const clean = rawToken.trim();
  if (clean.length <= 8) return clean;
  return `${clean.slice(0, 4)}…${clean.slice(-4)}`;
}

/**
 * Extracts client IP from trusted platform edge headers before falling back to
 * the rightmost `x-forwarded-for` hop added by the immediate upstream proxy.
 * Deployment assumption: production traffic terminates behind a trusted proxy/CDN
 * (Vercel Edge, Cloudflare, or managed reverse proxy) that sets or strips these headers.
 */
export function extractClientIpFromHeaders(headers: Headers): string {
  const vercelIp = headers.get("x-vercel-forwarded-for")?.split(",").pop()?.trim();
  if (vercelIp) return vercelIp;

  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  const xff = headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const rightmost = hops[hops.length - 1];
    if (rightmost) return rightmost;
  }

  return "unknown";
}

/**
 * Computes a keyed HMAC-SHA256 digest of the client IP using the dedicated
 * server-only `PUBLIC_IP_HASH_SECRET` (never falls back to service-role credentials
 * or hardcoded keys) so raw customer IP addresses are never persisted or reversible.
 */
export function hashClientIp(ip: string): string {
  const hmacKey = getPublicIpHashSecret();
  return crypto
    .createHmac("sha256", hmacKey)
    .update(`swaffy-public-proposal:${ip.trim() || "unknown"}`, "utf8")
    .digest("hex");
}

export function toQuotationShareLinkView(
  row: Omit<Tables<"quotation_share_links">, "token_hash"> & {
    token_hash?: string;
  },
  names: { createdByName?: string | null; revokedByName?: string | null } = {}
): QuotationShareLinkView {
  // Never serialize `token_hash` or raw tokens to clients.
  return {
    id: row.id,
    label: row.label,
    tokenHint: row.token_hint,
    allowPdfDownload: row.allow_pdf_download,
    allowCustomerResponse: row.allow_customer_response,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedByName: names.revokedByName ?? null,
    revocationReason: row.revocation_reason,
    viewCount: row.view_count,
    downloadCount: row.download_count,
    lastViewedAt: row.last_viewed_at,
    lastDownloadedAt: row.last_downloaded_at,
    lastResponseType: row.last_response_type,
    lastRespondedAt: row.last_responded_at,
    createdByName: names.createdByName ?? null,
    createdAt: row.created_at,
  };
}

export function toQuotationCustomerResponseView(
  row: Omit<
    Tables<"quotation_customer_responses">,
    "ip_hash" | "user_agent" | "submission_token"
  >
): QuotationCustomerResponseView {
  // Never expose `ip_hash`, `user_agent`, or `submission_token` to UI props.
  return {
    id: row.id,
    shareLinkId: row.share_link_id,
    responseType: row.response_type,
    responderName: row.responder_name,
    responderEmail: row.responder_email,
    responderPhone: row.responder_phone,
    confirmationText: row.confirmation_text,
    comment: row.comment,
    createdAt: row.created_at,
  };
}

export function toQuotationShareEventView(
  row: Omit<Tables<"quotation_share_events">, "ip_hash" | "user_agent">
): QuotationShareEventView {
  // Never expose `ip_hash` or `user_agent`.
  return {
    id: row.id,
    shareLinkId: row.share_link_id,
    eventType: row.event_type,
    createdAt: row.created_at,
  };
}

export interface ShareMutationDeps {
  serverClient?: SupabaseClient<Database>;
  adminClient?: SupabaseClient<Database>;
  generateToken?: () => string;
  now?: () => Date;
}

/**
 * Computes a deterministic share-link expiration timestamp anchored to the end
 * of `(todayIst + expiresInDays)` in Asia/Kolkata (`00:00:00 IST` of the
 * following calendar day). Eliminates millisecond clock drift so identical
 * retries produce the exact same `p_expires_at` while distinct `expiresInDays`
 * values remain distinguishable in the RPC idempotency fingerprint.
 */
export function computeShareLinkExpiresAtIso(
  expiresInDays: number,
  now: Date = new Date()
): string {
  const todayIst = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y = 1970, m = 1, d = 1] = todayIst.split("-").map(Number);
  const utcMs = Date.UTC(y, m - 1, d + expiresInDays + 1, -5, -30, 0, 0);
  return new Date(utcMs).toISOString();
}

export type CreateShareLinkServiceResult =
  | {
      status: "ok";
      alreadyApplied: boolean;
      shareLink: QuotationShareLinkView;
      rawToken: string | null;
      message: string;
    }
  | { status: "error"; message: string };

export async function createQuotationShareLink(params: {
  authContext: WorkspaceAuthorizationContext;
  quotationId: string;
  label?: string | null;
  expiresInDays: number;
  allowPdfDownload: boolean;
  allowCustomerResponse: boolean;
  replaceExisting: boolean;
  submissionToken?: string | null;
  deps?: ShareMutationDeps;
}): Promise<CreateShareLinkServiceResult> {
  const {
    authContext,
    quotationId,
    label,
    expiresInDays,
    allowPdfDownload,
    allowCustomerResponse,
    replaceExisting,
    submissionToken,
    deps,
  } = params;

  requireActiveWorkspacePermission(authContext, "quotations:send");

  const cleanQuotationId = quotationId.trim();
  if (!QUOTATION_UUID_PATTERN.test(cleanQuotationId)) {
    return { status: "error", message: "Invalid quotation ID." };
  }

  const supabase = deps?.serverClient ?? (await createSupabaseServerClient());
  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();
  const generateToken = deps?.generateToken ?? generateRawShareToken;

  const { data: quoteRow, error: quoteErr } = await supabase
    .from("quotations")
    .select("id, company_id, quotation_number, status, is_latest_revision, valid_until")
    .eq("company_id", authContext.companyId)
    .eq("id", cleanQuotationId)
    .maybeSingle();

  if (quoteErr) {
    return {
      status: "error",
      message: mapQuotationDbError(quoteErr.message, quoteErr.code),
    };
  }
  if (!quoteRow) {
    return {
      status: "error",
      message:
        "Quotation was not found in your active workspace or you do not have access.",
    };
  }
  let isRetryCandidate = false;
  if (submissionToken) {
    const { data: idempRow } = await supabase
      .from("quotation_action_idempotency")
      .select("actor_user_id, action_name, quotation_id")
      .eq("company_id", authContext.companyId)
      .eq("submission_token", submissionToken)
      .maybeSingle();

    if (
      idempRow &&
      typeof idempRow.actor_user_id === "string" &&
      typeof idempRow.action_name === "string"
    ) {
      if (idempRow.actor_user_id !== authContext.userId) {
        return {
          status: "error",
          message:
            "This submission token belongs to another user and cannot be replayed.",
        };
      }
      if (idempRow.action_name !== "create_share_link") {
        return {
          status: "error",
          message:
            "This submission token was already used for another quotation operation. Please retry with a fresh request.",
        };
      }
      if (idempRow.quotation_id !== quoteRow.id) {
        return {
          status: "error",
          message:
            "This submission token was already used for another quotation. Please retry with a fresh request.",
        };
      }
      isRetryCandidate = true;
    }
  }

  if (!isRetryCandidate && !quoteRow.is_latest_revision) {
    return {
      status: "error",
      message: "Superseded quotation revisions cannot be shared with customers.",
    };
  }
  if (!isRetryCandidate && quoteRow.status !== "sent") {
    return {
      status: "error",
      message:
        "Mark the quotation as Sent before creating a customer proposal share link.",
    };
  }

  const rawToken = generateToken();
  if (!isValidRawShareTokenFormat(rawToken)) {
    return { status: "error", message: "Generated share token format is invalid." };
  }

  const tokenHash = hashShareToken(rawToken);
  const tokenHint = deriveShareTokenHint(rawToken);
  const expiresAtIso = computeShareLinkExpiresAtIso(
    expiresInDays,
    deps?.now ? deps.now() : new Date()
  );

  const { data: rpcRaw, error: rpcErr } = await adminClient.rpc(
    "create_quotation_share_link_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: quoteRow.id,
      p_actor_user_id: authContext.userId,
      p_token_hash: tokenHash,
      p_token_hint: tokenHint,
      p_label: label?.trim() || null,
      p_allow_pdf_download: allowPdfDownload,
      p_allow_customer_response: allowCustomerResponse,
      p_expires_at: expiresAtIso,
      p_replace_existing: replaceExisting,
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: rpcErr
        ? mapQuotationDbError(rpcErr.message, rpcErr.code)
        : "Could not create customer share link right now.",
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  const linkRow = payload.share_link as
    | Tables<"quotation_share_links">
    | undefined;
  if (!linkRow || typeof linkRow.id !== "string") {
    return {
      status: "error",
      message: "Unexpected response while creating customer share link.",
    };
  }

  const alreadyApplied = Boolean(payload.already_applied);
  return {
    status: "ok",
    alreadyApplied,
    shareLink: toQuotationShareLinkView(linkRow),
    // Raw bearer token is returned ONLY when newly minted (`alreadyApplied === false`),
    // never from database replay because PostgreSQL stores only `token_hash`.
    rawToken: alreadyApplied ? null : rawToken,
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : "Customer proposal share link ready.",
  };
}

export type RevokeShareLinkServiceResult =
  | {
      status: "ok";
      alreadyApplied: boolean;
      shareLink: QuotationShareLinkView;
      message: string;
    }
  | { status: "error"; message: string };

export async function revokeQuotationShareLink(params: {
  authContext: WorkspaceAuthorizationContext;
  quotationId: string;
  shareLinkId: string;
  revocationReason?: string | null;
  submissionToken?: string | null;
  deps?: Pick<ShareMutationDeps, "serverClient" | "adminClient">;
}): Promise<RevokeShareLinkServiceResult> {
  const {
    authContext,
    quotationId,
    shareLinkId,
    revocationReason,
    submissionToken,
    deps,
  } = params;

  requireActiveWorkspacePermission(authContext, "quotations:send");

  const cleanQuotationId = quotationId.trim();
  const cleanShareLinkId = shareLinkId.trim();
  if (
    !QUOTATION_UUID_PATTERN.test(cleanQuotationId) ||
    !QUOTATION_UUID_PATTERN.test(cleanShareLinkId)
  ) {
    return { status: "error", message: "Invalid quotation or share link ID." };
  }

  const supabase = deps?.serverClient ?? (await createSupabaseServerClient());
  const adminClient = deps?.adminClient ?? createSupabaseAdminClient();

  const { data: quoteRow, error: quoteErr } = await supabase
    .from("quotations")
    .select("id")
    .eq("company_id", authContext.companyId)
    .eq("id", cleanQuotationId)
    .maybeSingle();

  if (quoteErr) {
    return {
      status: "error",
      message: mapQuotationDbError(quoteErr.message, quoteErr.code),
    };
  }
  if (!quoteRow) {
    return {
      status: "error",
      message:
        "Quotation was not found in your active workspace or you do not have access.",
    };
  }

  const { data: rpcRaw, error: rpcErr } = await adminClient.rpc(
    "revoke_quotation_share_link_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: cleanQuotationId,
      p_share_link_id: cleanShareLinkId,
      p_actor_user_id: authContext.userId,
      p_revocation_reason: revocationReason?.trim() || null,
      p_submission_token: submissionToken ?? null,
    }
  );

  if (rpcErr || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: rpcErr
        ? mapQuotationDbError(rpcErr.message, rpcErr.code)
        : "Could not revoke customer share link right now.",
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  const linkRow = payload.share_link as
    | Tables<"quotation_share_links">
    | undefined;
  if (!linkRow || typeof linkRow.id !== "string") {
    return {
      status: "error",
      message: "Unexpected response while revoking share link.",
    };
  }

  return {
    status: "ok",
    alreadyApplied: Boolean(payload.already_applied),
    shareLink: toQuotationShareLinkView(linkRow),
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : "Customer share link revoked.",
  };
}
