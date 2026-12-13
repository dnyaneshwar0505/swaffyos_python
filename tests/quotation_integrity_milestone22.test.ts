/**
 * MILESTONE 2.2 SECURITY REMEDIATION TESTS — NEW-01 (HIGH) & NEW-02 (MEDIUM)
 *
 * Scope & Limitations:
 * - Verifies static PostgreSQL DDL/function contracts in Migration 0017
 *   (`20261211000017_quotation_integrity_remediation.sql`) and TypeScript
 *   types/error mapping.
 * - Executes TypeScript server actions (`convertQuotationToProjectAction`,
 *   quotation lifecycle/revision/draft actions) against an in-memory simulation
 *   of Supabase PostgREST + PostgreSQL triggers/RPCs/constraints.
 * - Does NOT constitute live PostgreSQL/Supabase runtime execution; live SQL
 *   verification must run in staging after migrations 0012–0017 are deployed.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import { mapProjectDbError } from "@/lib/projects/errors";
import { mapQuotationDbError } from "@/lib/quotations/errors";
import {
  computeShareLinkExpiresAtIso,
  createQuotationShareLink,
} from "@/lib/quotations/sharing";
import type { Database } from "@/types/database";

vi.mock("server-only", () => ({}));

const MIGRATION_0017 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261211000017_quotation_integrity_remediation.sql"
  ),
  "utf8"
);

const DATABASE_TS = fs.readFileSync(
  path.resolve(import.meta.dirname, "../src/types/database.ts"),
  "utf8"
);

const IDS = {
  companyA: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  companyB: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  ownerA: "11111111-1111-4111-8111-111111111111",
  adminA: "11111111-1111-4111-8111-111111111112",
  salesMgrA: "22222222-2222-4222-8222-222222222222",
  salesExecA: "33333333-3333-4333-8333-333333333333",
  pmA: "44444444-4444-4444-8444-444444444444",
  leadA: "55555555-5555-4555-8555-555555555555",
  quoteA1: "66666666-6666-4666-8666-666666666661",
  quoteA2: "66666666-6666-4666-8666-666666666662",
  lineA1: "77777777-7777-4777-8777-777777777771",
  unrelatedProjectA: "88888888-8888-4888-8888-888888888881",
  projectB: "88888888-8888-4888-8888-888888888882",
  shareLinkA1: "99999999-9999-4999-8999-999999999991",
  token1: "cccccccc-cccc-4ccc-8ccc-000000000001",
  token2: "cccccccc-cccc-4ccc-8ccc-000000000002",
  token3: "cccccccc-cccc-4ccc-8ccc-000000000003",
  token4: "cccccccc-cccc-4ccc-8ccc-000000000004",
  token5: "cccccccc-cccc-4ccc-8ccc-000000000005",
  token6: "cccccccc-cccc-4ccc-8ccc-000000000006",
};

const { mockRevalidatePath, dbState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  dbState: {
    actorId: "11111111-1111-4111-8111-111111111111",
    actorRole: "owner" as
      | "owner"
      | "company_admin"
      | "sales_manager"
      | "sales_executive"
      | "project_manager",
    companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    hideOtherActorIdempOnSelect: false,
    injectConversionFailure: false,
    quotations: new Map<string, Record<string, unknown>>(),
    products: new Map<string, Record<string, unknown>>(),
    lineItems: new Map<string, Record<string, unknown>>(),
    projects: new Map<string, Record<string, unknown>>(),
    shareLinks: new Map<string, Record<string, unknown>>(),
    idempotency: new Map<string, Record<string, unknown>>(),
    conversionTxLocks: new Set<string>(),
    memberships: new Map<string, Record<string, unknown>>(),
    leadActivities: [] as Array<Record<string, unknown>>,
    locks: new Map<string, Promise<unknown>>(),
    seq: 0,
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: vi.fn(async () => ({
    status: "ready",
    workspace: {
      company: {
        id: dbState.companyId,
        name: "Swaffy Solar EPC",
        businessType: "both",
      },
      membership: {
        id: "mem-1",
        role: dbState.actorRole,
        status: "active",
      },
    },
    authContext: {
      userId: dbState.actorId,
      companyId: dbState.companyId,
      role: dbState.actorRole,
      status: "active",
    },
  })),
}));

function makeAuthContext(
  role: WorkspaceAuthorizationContext["role"],
  userId = IDS.ownerA,
  companyId = IDS.companyA
): WorkspaceAuthorizationContext {
  return { userId, companyId, role, status: "active" };
}

function captureSnapshot() {
  return {
    quotations: new Map(
      Array.from(dbState.quotations.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    products: new Map(
      Array.from(dbState.products.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    lineItems: new Map(
      Array.from(dbState.lineItems.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    projects: new Map(
      Array.from(dbState.projects.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    shareLinks: new Map(
      Array.from(dbState.shareLinks.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    idempotency: new Map(
      Array.from(dbState.idempotency.entries()).map(([k, v]) => [k, structuredClone(v)])
    ),
    conversionTxLocks: new Set(dbState.conversionTxLocks),
    leadActivities: structuredClone(dbState.leadActivities),
    seq: dbState.seq,
  };
}

function restoreSnapshot(snap: ReturnType<typeof captureSnapshot>) {
  dbState.quotations = snap.quotations;
  dbState.products = snap.products;
  dbState.lineItems = snap.lineItems;
  dbState.projects = snap.projects;
  dbState.shareLinks = snap.shareLinks;
  dbState.idempotency = snap.idempotency;
  dbState.conversionTxLocks = snap.conversionTxLocks;
  dbState.leadActivities = snap.leadActivities;
  dbState.seq = snap.seq;
}

/**
 * Simulates PostgreSQL `private.guard_quotation_write()` + Migration 0014
 * share-link invalidation + Migration 0017 structural constraints.
 */
function simulatePgQuotationUpdate(
  quoteId: string,
  companyId: string,
  patch: Record<string, unknown>,
  txId: string
): Record<string, unknown> {
  const existing = dbState.quotations.get(quoteId);
  if (!existing || existing.company_id !== companyId) {
    throw new Error(
      "Quotation was not found in your active workspace or you do not have access."
    );
  }

  const next = { ...existing, ...patch };

  // Role check for direct UPDATE RLS (only owner/admin/sales_mgr/assigned exec)
  const mem = dbState.memberships.get(`${companyId}:${dbState.actorId}`);
  const role = String(mem?.role ?? "");
  if (
    mem?.status !== "active" ||
    !["owner", "company_admin", "sales_manager", "sales_executive"].includes(role)
  ) {
    throw { code: "42501", message: "row-level security policy violation" };
  }

  // Trigger check: terminal converted immutability
  if (
    existing.status === "converted" &&
    (next.status !== "converted" ||
      next.converted_project_id !== existing.converted_project_id)
  ) {
    throw new Error("Quotations in terminal status (converted) cannot be modified.");
  }

  if (next.status !== existing.status) {
    if (existing.status === "accepted" && next.status !== "converted") {
      throw new Error("Accepted quotations can only move to converted.");
    }
    if (next.status === "converted") {
      if (!["owner", "company_admin"].includes(role)) {
        throw {
          code: "42501",
          message:
            "Only company owners and company admins can convert accepted quotations into projects.",
        };
      }
      if (!existing.is_latest_revision) {
        throw new Error(
          "Only the latest revision of an accepted quotation can be converted to a project."
        );
      }
      if (!next.converted_project_id) {
        throw new Error(
          "Converted quotation must reference a valid same-company project."
        );
      }
      const lockKey = `${txId}:${dbState.actorId}:${companyId}:${quoteId}:${next.converted_project_id}`;
      if (!dbState.conversionTxLocks.has(lockKey)) {
        throw {
          code: "42501",
          message:
            "Accepted quotations can only be converted through the atomic project conversion workflow.",
        };
      }
      const proj = dbState.projects.get(String(next.converted_project_id));
      if (
        !proj ||
        proj.company_id !== companyId ||
        proj.source_quotation_id !== quoteId
      ) {
        throw new Error(
          "Converted quotation must reference a same-company project created from this exact quotation."
        );
      }
      next.converted_at = "2026-12-11T13:00:00Z";
      next.converted_by = dbState.actorId;
    }
  }

  // Schema CHECK & FK checks:
  const isConv = next.status === "converted";
  const hasProj = next.converted_project_id !== null && next.converted_project_id !== undefined;
  if (isConv !== hasProj) {
    throw new Error("violates check constraint quotations_converted_requires_project_chk");
  }
  if (hasProj) {
    const targetProj = dbState.projects.get(String(next.converted_project_id));
    if (
      !targetProj ||
      targetProj.company_id !== next.company_id ||
      targetProj.source_quotation_id !== next.id
    ) {
      throw {
        code: "23503",
        message:
          "violates foreign key constraint quotations_company_converted_project_source_fkey",
      };
    }
  }

  dbState.quotations.set(quoteId, next);

  // Migration 0014 `trg_quotations_invalidate_share_links`: auto-revoke on converted/expired
  if (
    existing.status !== next.status &&
    (next.status === "converted" || next.status === "expired")
  ) {
    for (const [linkId, link] of dbState.shareLinks.entries()) {
      if (
        link.company_id === companyId &&
        link.quotation_id === quoteId &&
        !link.revoked_at
      ) {
        dbState.shareLinks.set(linkId, {
          ...link,
          revoked_at: "2026-12-11T13:00:00Z",
          revocation_reason: `Quotation status changed to ${String(next.status)}.`,
        });
      }
    }
  }

  return next;
}

function lookupPgSimulatedIdempotency(params: {
  companyId: string;
  actionName: string;
  submissionToken: string | null;
  expectedActorId: string;
  expectedQuotationId?: string | null;
  expectedResourceId?: string | null;
  fingerprint: string;
}): Record<string, unknown> | null {
  if (!params.submissionToken) return null;
  const row = dbState.idempotency.get(`${params.companyId}:${params.submissionToken}`);
  if (!row) return null;

  if (row.actor_user_id !== params.expectedActorId) {
    throw {
      code: "23505",
      message: "This submission token belongs to another user and cannot be replayed.",
    };
  }
  if (row.action_name !== params.actionName) {
    throw {
      code: "23505",
      message: `This submission token was already used for another quotation operation (${String(row.action_name)}).`,
    };
  }
  if (params.expectedQuotationId && row.quotation_id !== params.expectedQuotationId) {
    throw {
      code: "23505",
      message: "This submission token was already used for another quotation.",
    };
  }
  if (params.expectedResourceId && row.resource_id !== params.expectedResourceId) {
    throw {
      code: "23505",
      message: "This submission token was already used for another quotation record.",
    };
  }
  if (row.target_fingerprint && row.target_fingerprint !== params.fingerprint) {
    throw {
      code: "23505",
      message: "This submission token was already used with different request parameters.",
    };
  }
  return { ...row, already_applied: true };
}

async function runSerializedTx(
  lockKey: string | null,
  fn: (txId: string) => Record<string, unknown>
): Promise<{
  data: Record<string, unknown> | null;
  error: { code?: string; message: string } | null;
}> {
  const exec = () => {
    const snap = captureSnapshot();
    const txId = `tx-${++dbState.seq}`;
    try {
      const data = fn(txId);
      return { data, error: null };
    } catch (err) {
      restoreSnapshot(snap);
      const e = err as { code?: string; message?: string };
      return {
        data: null,
        error: {
          code: e?.code,
          message: e?.message ?? "Transaction aborted",
        },
      };
    }
  };

  if (!lockKey) {
    await Promise.resolve();
    return exec();
  }

  const prev = dbState.locks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((res) => {
    release = res;
  });
  dbState.locks.set(lockKey, current);
  try {
    await prev;
    await Promise.resolve();
    return exec();
  } finally {
    release();
    if (dbState.locks.get(lockKey) === current) {
      dbState.locks.delete(lockKey);
    }
  }
}

function createSimulatedSupabase() {
  return {
    auth: {
      getUser: async () => ({
        data: { user: { id: dbState.actorId, email: "user@swaffy.in" } },
        error: null,
      }),
    },
    async rpc(fnName: string, args: Record<string, unknown>) {
      const companyId = String(args.p_company_id);
      const token =
        typeof args.p_submission_token === "string" ? args.p_submission_token : null;
      const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;

      if (fnName === "convert_quotation_to_project_atomic") {
        return runSerializedTx(lockKey, (txId) => {
          const mem = dbState.memberships.get(`${companyId}:${dbState.actorId}`);
          if (
            mem?.status !== "active" ||
            !["owner", "company_admin"].includes(String(mem?.role))
          ) {
            throw {
              code: "42501",
              message:
                "Only company owners and company admins can convert accepted quotations into projects.",
            };
          }

          const quotationId = String(args.p_quotation_id);
          const quote = dbState.quotations.get(quotationId);
          if (!quote || quote.company_id !== companyId) {
            throw new Error(
              "Quotation was not found in your active workspace or you do not have access."
            );
          }

          const cleanName =
            String(args.p_project_name ?? "").trim() ||
            String(quote.title ?? "").trim() ||
            `${String(quote.customer_name)} Solar Installation`;
          const cleanNotes =
            typeof args.p_notes === "string" && args.p_notes.trim()
              ? args.p_notes.trim()
              : "";
          const fp = [
            quotationId,
            cleanName,
            String(args.p_assigned_pm_user_id ?? ""),
            String(args.p_target_start_date ?? ""),
            String(args.p_expected_completion_date ?? ""),
            cleanNotes,
          ].join("|");

          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName: "convert_to_project",
            submissionToken: token,
            expectedActorId: dbState.actorId,
            expectedQuotationId: quotationId,
            fingerprint: fp,
          });
          if (cached) {
            const prevProj = dbState.projects.get(String(cached.resource_id));
            if (!prevProj) {
              throw new Error("Previously converted project record could not be located.");
            }
            return {
              already_applied: true,
              project_id: prevProj.id,
              project_number: prevProj.project_number,
              quotation_id: quote.id,
              quotation_number: quote.quotation_number,
              response_message: cached.response_message,
            };
          }

          if (!quote.is_latest_revision) {
            throw new Error(
              "Only the latest revision of an accepted quotation can be converted to a project."
            );
          }
          if (
            quote.converted_project_id ||
            quote.status === "converted" ||
            Array.from(dbState.projects.values()).some(
              (p) => p.company_id === companyId && p.source_quotation_id === quotationId
            )
          ) {
            throw {
              code: "23505",
              message: "This quotation has already been converted into a project.",
            };
          }
          if (quote.status !== "accepted") {
            throw new Error(
              "Only accepted quotations can be converted into solar projects."
            );
          }

          const projSeq = ++dbState.seq;
          const projId = `88888888-8888-4888-8888-${String(projSeq).padStart(12, "0")}`;
          const projNo = `PRJ-2026-${String(projSeq).padStart(4, "0")}`;
          dbState.projects.set(projId, {
            id: projId,
            company_id: companyId,
            project_number: projNo,
            project_name: cleanName,
            source_quotation_id: quotationId,
            lead_id: quote.lead_id,
            status: "active",
            created_by: dbState.actorId,
          });

          const txLockKey = `${txId}:${dbState.actorId}:${companyId}:${quotationId}:${projId}`;
          dbState.conversionTxLocks.add(txLockKey);

          simulatePgQuotationUpdate(
            quotationId,
            companyId,
            { status: "converted", converted_project_id: projId },
            txId
          );

          dbState.conversionTxLocks.delete(txLockKey);

          if (dbState.injectConversionFailure) {
            throw new Error("Simulated post-update failure during atomic conversion");
          }

          const msg = `Project ${projNo} created from quotation ${String(quote.quotation_number)}.`;
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: dbState.actorId,
              action_name: "convert_to_project",
              submission_token: token,
              quotation_id: quotationId,
              quotation_number: quote.quotation_number,
              resource_id: projId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }

          dbState.leadActivities.push({
            company_id: companyId,
            lead_id: quote.lead_id,
            activity_type: "quotation_converted",
            summary: msg,
          });

          return {
            already_applied: false,
            project_id: projId,
            project_number: projNo,
            quotation_id: quotationId,
            quotation_number: quote.quotation_number,
            response_message: msg,
          };
        });
      }

      if (fnName === "transition_quotation_status_atomic") {
        return runSerializedTx(lockKey, (txId) => {
          const targetStatus = String(args.p_target_status);
          if (targetStatus === "converted") {
            throw {
              code: "42501",
              message:
                "Quotations can only be converted through the atomic project conversion workflow.",
            };
          }
          const quotationId = String(args.p_quotation_id);
          const expectedFrom = String(args.p_expected_from_status);
          const fp = [
            quotationId,
            targetStatus,
            Boolean(args.p_update_review_notes),
            String(args.p_internal_review_notes ?? ""),
            String(args.p_rejection_reason ?? ""),
          ].join("|");

          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName: "transition_status",
            submissionToken: token,
            expectedActorId: dbState.actorId,
            expectedQuotationId: quotationId,
            expectedResourceId: quotationId,
            fingerprint: fp,
          });
          if (cached) return cached;

          const quote = dbState.quotations.get(quotationId);
          if (!quote || quote.company_id !== companyId) {
            throw new Error("Quotation was not found in your active workspace or you do not have access.");
          }
          if (quote.status !== expectedFrom) {
            throw new Error("Quotation status changed concurrently before this update completed.");
          }
          const updated = simulatePgQuotationUpdate(
            quotationId,
            companyId,
            { status: targetStatus },
            txId
          );
          const msg = `Quotation moved to ${targetStatus}.`;
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: dbState.actorId,
              action_name: "transition_status",
              submission_token: token,
              quotation_id: quotationId,
              quotation_number: updated.quotation_number,
              resource_id: quotationId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }
          return {
            quotation_id: quotationId,
            quotation_number: updated.quotation_number,
            resource_id: quotationId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "create_quotation_revision_atomic") {
        return runSerializedTx(lockKey, () => {
          const srcId = String(args.p_quotation_id);
          const reason = String(args.p_revision_reason ?? "").trim();
          const fp = `${srcId}|create_revision|${reason}`;
          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName: "create_revision",
            submissionToken: token,
            expectedActorId: dbState.actorId,
            fingerprint: fp,
          });
          if (cached) return cached;

          const src = dbState.quotations.get(srcId);
          if (!src || src.company_id !== companyId || !src.is_latest_revision) {
            throw new Error("Only the latest revision of a quotation can be revised.");
          }
          dbState.quotations.set(srcId, { ...src, is_latest_revision: false });
          const nextSeq = ++dbState.seq;
          const newId = `66666666-6666-4666-8666-${String(nextSeq).padStart(12, "0")}`;
          const nextRev = Number(src.revision_number) + 1;
          const newNo = `${String(src.base_quotation_number)}-R${nextRev}`;
          dbState.quotations.set(newId, {
            ...src,
            id: newId,
            parent_quotation_id: srcId,
            quotation_number: newNo,
            revision_number: nextRev,
            is_latest_revision: true,
            status: "draft",
          });
          const msg = `Revision ${newNo} created as a draft.`;
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: dbState.actorId,
              action_name: "create_revision",
              submission_token: token,
              quotation_id: newId,
              quotation_number: newNo,
              resource_id: newId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }
          return {
            quotation_id: newId,
            quotation_number: newNo,
            resource_id: newId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "add_quotation_line_item_atomic") {
        return runSerializedTx(lockKey, () => {
          const quoteId = String(args.p_quotation_id);
          const payload = args.p_payload as Record<string, unknown>;
          const itemSource = String(payload.item_source ?? "product");
          const actionName =
            itemSource === "custom" ? "add_custom_line_item" : "add_product_line_item";
          const fp = `${quoteId}|${actionName}|${JSON.stringify(payload)}`;
          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName,
            submissionToken: token,
            expectedActorId: dbState.actorId,
            expectedQuotationId: quoteId,
            fingerprint: fp,
          });
          if (cached) return cached;

          const quote = dbState.quotations.get(quoteId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error(
              "Quotation items and charges cannot be modified after quotation status leaves draft."
            );
          }

          if (itemSource === "product") {
            const prod = dbState.products.get(String(payload.company_product_id));
            if (!prod || prod.company_id !== companyId) {
              throw new Error("Linked product does not belong to this company.");
            }
            if (prod.is_archived) {
              throw new Error("Archived company products cannot be added.");
            }
            if (!prod.is_available) {
              throw new Error("Unavailable company products cannot be added.");
            }
          }

          const newItemId = `77777777-7777-4777-8777-${String(++dbState.seq).padStart(12, "0")}`;
          dbState.lineItems.set(newItemId, {
            id: newItemId,
            company_id: companyId,
            quotation_id: quoteId,
            item_source: itemSource,
            company_product_id: payload.company_product_id ?? null,
            product_name:
              itemSource === "product"
                ? dbState.products.get(String(payload.company_product_id))?.name
                : payload.product_name,
            quantity: payload.quantity,
            unit_selling_price_inr: payload.unit_selling_price_inr,
            discount_pct: payload.discount_pct ?? 0,
            tax_rate_pct: payload.tax_rate_pct ?? 18,
            display_order: payload.display_order ?? 0,
          });

          const msg = "Product line item added.";
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: dbState.actorId,
              action_name: actionName,
              submission_token: token,
              quotation_id: quoteId,
              quotation_number: quote.quotation_number,
              resource_id: newItemId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }
          return {
            quotation_id: quoteId,
            quotation_number: quote.quotation_number,
            resource_id: newItemId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "update_quotation_line_item_atomic") {
        return runSerializedTx(lockKey, () => {
          const quoteId = String(args.p_quotation_id);
          const itemId = String(args.p_line_item_id);
          const payload = args.p_payload as Record<string, unknown>;
          const fp = `${quoteId}|${itemId}|${JSON.stringify(payload)}`;
          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName: "update_line_item",
            submissionToken: token,
            expectedActorId: dbState.actorId,
            expectedQuotationId: quoteId,
            expectedResourceId: itemId,
            fingerprint: fp,
          });
          if (cached) return cached;

          const quote = dbState.quotations.get(quoteId);
          const li = dbState.lineItems.get(itemId);
          if (!quote || quote.status !== "draft" || !li) {
            throw new Error("Line item cannot be modified.");
          }
          if (li.item_source === "product") {
            const prod = dbState.products.get(String(li.company_product_id));
            if (prod?.is_archived) {
              throw new Error("Archived company products cannot be updated.");
            }
          }
          dbState.lineItems.set(itemId, { ...li, quantity: payload.quantity });
          const msg = "Line item updated.";
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: dbState.actorId,
              action_name: "update_line_item",
              submission_token: token,
              quotation_id: quoteId,
              quotation_number: quote.quotation_number,
              resource_id: itemId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }
          return {
            quotation_id: quoteId,
            quotation_number: quote.quotation_number,
            resource_id: itemId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "create_quotation_share_link_atomic") {
        return runSerializedTx(lockKey, () => {
          const quotationId = String(args.p_quotation_id);
          const actorUserId = String(args.p_actor_user_id);
          const expiresAtIso = new Date(String(args.p_expires_at)).toISOString();
          const fp = [
            quotationId,
            String(args.p_label ?? "").trim(),
            Boolean(args.p_allow_pdf_download ?? true),
            Boolean(args.p_allow_customer_response ?? true),
            Boolean(args.p_replace_existing ?? false),
            expiresAtIso,
          ].join("|");

          const cached = lookupPgSimulatedIdempotency({
            companyId,
            actionName: "create_share_link",
            submissionToken: token,
            expectedActorId: actorUserId,
            expectedQuotationId: quotationId,
            fingerprint: fp,
          });
          if (cached) {
            const prevLink = dbState.shareLinks.get(String(cached.resource_id));
            if (!prevLink) {
              throw new Error("Previously created share link could not be located.");
            }
            return {
              already_applied: true,
              share_link: { ...prevLink },
              response_message: cached.response_message,
            };
          }

          const quote = dbState.quotations.get(quotationId);
          if (!quote || quote.company_id !== companyId) {
            throw new Error(
              "Quotation was not found in your active workspace or you do not have access."
            );
          }
          if (!quote.is_latest_revision) {
            throw new Error("Superseded quotation revisions cannot be shared with customers.");
          }
          if (quote.status !== "sent") {
            throw new Error("Customer share links can only be created when quotation status is sent.");
          }

          const linkId = `99999999-9999-4999-8999-${String(++dbState.seq).padStart(12, "0")}`;
          const linkRecord = {
            id: linkId,
            company_id: companyId,
            quotation_id: quotationId,
            token_hint: String(args.p_token_hint),
            label: args.p_label ?? null,
            allow_pdf_download: Boolean(args.p_allow_pdf_download ?? true),
            allow_customer_response: Boolean(args.p_allow_customer_response ?? true),
            expires_at: expiresAtIso,
            revoked_at: null,
            revoked_by: null,
            revocation_reason: null,
            view_count: 0,
            download_count: 0,
            last_viewed_at: null,
            last_downloaded_at: null,
            last_response_type: null,
            last_responded_at: null,
            created_by: actorUserId,
            created_at: "2026-12-11T12:00:00Z",
            updated_at: "2026-12-11T12:00:00Z",
          };
          dbState.shareLinks.set(linkId, linkRecord);

          const msg = `Customer proposal share link created for ${String(quote.quotation_number)}.`;
          if (token) {
            dbState.idempotency.set(`${companyId}:${token}`, {
              company_id: companyId,
              actor_user_id: actorUserId,
              action_name: "create_share_link",
              submission_token: token,
              quotation_id: quotationId,
              quotation_number: quote.quotation_number,
              resource_id: linkId,
              target_fingerprint: fp,
              response_message: msg,
            });
          }

          return {
            already_applied: false,
            share_link: linkRecord,
            response_message: msg,
          };
        });
      }

      throw new Error(`Unexpected RPC: ${fnName}`);
    },
    from(table: string) {
      const filters: Array<(row: Record<string, unknown>) => boolean> = [];
      let op: "select" | "update" | "insert" = "select";
      let patch: Record<string, unknown> = {};

      const rowsForTable = (): Array<Record<string, unknown>> => {
        if (table === "quotations") return Array.from(dbState.quotations.values());
        if (table === "company_products") return Array.from(dbState.products.values());
        if (table === "quotation_line_items") return Array.from(dbState.lineItems.values());
        if (table === "quotation_custom_charges") return [];
        if (table === "projects") return Array.from(dbState.projects.values());
        if (table === "quotation_action_idempotency") {
          const all = Array.from(dbState.idempotency.values());
          return dbState.hideOtherActorIdempOnSelect
            ? all.filter((r) => r.actor_user_id === dbState.actorId)
            : all;
        }
        return [];
      };

      const builder = {
        select() {
          return builder;
        },
        update(data: Record<string, unknown>) {
          op = "update";
          patch = data;
          return builder;
        },
        async insert() {
          op = "insert";
          if (table === "quotation_action_idempotency") {
            return {
              data: null,
              error: {
                code: "42501",
                message: "permission denied for table quotation_action_idempotency",
              },
            };
          }
          return { data: null, error: { code: "42501", message: "permission denied" } };
        },
        eq(col: string, val: unknown) {
          filters.push((r) => r[col] === val);
          return builder;
        },
        in(col: string, vals: readonly unknown[]) {
          filters.push((r) => vals.includes(r[col]));
          return builder;
        },
        async maybeSingle() {
          const matched = rowsForTable().filter((r) => filters.every((f) => f(r)));
          if (op === "update") {
            if (!matched[0]) return { data: null, error: null };
            try {
              const updated = simulatePgQuotationUpdate(
                String(matched[0].id),
                String(matched[0].company_id),
                patch,
                `direct-tx-${++dbState.seq}`
              );
              return { data: updated, error: null };
            } catch (err) {
              const e = err as { code?: string; message?: string };
              return {
                data: null,
                error: { code: e?.code, message: e?.message ?? "Update failed" },
              };
            }
          }
          return { data: matched[0] ?? null, error: null };
        },
        then(
          resolve: (val: {
            data: Array<Record<string, unknown>>;
            error: null;
          }) => void
        ) {
          const matched = rowsForTable().filter((r) => filters.every((f) => f(r)));
          resolve({ data: matched, error: null });
        },
      };
      return builder;
    },
  };
}

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => createSimulatedSupabase()),
}));

vi.mock("@/lib/supabase/admin", () => ({
  createSupabaseAdminClient: vi.fn(() => createSimulatedSupabase()),
}));

import { convertQuotationToProjectAction } from "@/lib/projects/actions";
import {
  addDraftProductLineItemAction,
  approveQuotationAction,
  createQuotationRevisionAction,
  createQuotationShareLinkAction,
  markQuotationSentAction,
  recordQuotationAcceptedAction,
  updateDraftLineItemAction,
} from "@/lib/quotations/actions";

beforeEach(() => {
  vi.clearAllMocks();
  dbState.actorId = IDS.ownerA;
  dbState.actorRole = "owner";
  dbState.companyId = IDS.companyA;
  dbState.hideOtherActorIdempOnSelect = false;
  dbState.injectConversionFailure = false;
  dbState.quotations.clear();
  dbState.products.clear();
  dbState.lineItems.clear();
  dbState.projects.clear();
  dbState.shareLinks.clear();
  dbState.idempotency.clear();
  dbState.conversionTxLocks.clear();
  dbState.leadActivities = [];
  dbState.locks.clear();
  dbState.seq = 0;

  dbState.memberships.set(`${IDS.companyA}:${IDS.ownerA}`, {
    role: "owner",
    status: "active",
  });
  dbState.memberships.set(`${IDS.companyA}:${IDS.adminA}`, {
    role: "company_admin",
    status: "active",
  });
  dbState.memberships.set(`${IDS.companyA}:${IDS.salesMgrA}`, {
    role: "sales_manager",
    status: "active",
  });
  dbState.memberships.set(`${IDS.companyA}:${IDS.salesExecA}`, {
    role: "sales_executive",
    status: "active",
  });

  dbState.quotations.set(IDS.quoteA1, {
    id: IDS.quoteA1,
    company_id: IDS.companyA,
    quotation_group_id: "gggggggg-0000-4000-8000-000000000001",
    base_quotation_number: "QT-2026-0001",
    quotation_number: "QT-2026-0001",
    revision_number: 1,
    is_latest_revision: true,
    lead_id: IDS.leadA,
    segment: "residential",
    title: "5 kW Home Solar",
    status: "accepted",
    customer_name: "Ananya Rao",
    converted_project_id: null,
    created_by: IDS.salesExecA,
  });

  dbState.quotations.set(IDS.quoteA2, {
    id: IDS.quoteA2,
    company_id: IDS.companyA,
    quotation_group_id: "gggggggg-0000-4000-8000-000000000002",
    base_quotation_number: "QT-2026-0002",
    quotation_number: "QT-2026-0002",
    revision_number: 1,
    is_latest_revision: true,
    lead_id: IDS.leadA,
    segment: "residential",
    tax_mode: "intra_state_cgst_sgst",
    title: "3 kW Draft System",
    status: "draft",
    customer_name: "Rohan Sharma",
    indicative_subsidy_inr: 0,
    advance_amount_inr: 0,
    grand_total_inr: 100800,
    subsidy_snapshot: {},
    technical_assumptions_snapshot: { segment: "residential", has_custom_advance: false },
    payment_milestones_snapshot: [],
    converted_project_id: null,
    created_by: IDS.salesExecA,
  });

  dbState.lineItems.set(IDS.lineA1, {
    id: IDS.lineA1,
    company_id: IDS.companyA,
    quotation_id: IDS.quoteA2,
    item_source: "custom",
    product_name: "545W Mono PERC Panel",
    unit_of_measure: "nos",
    quantity: 6,
    unit_selling_price_inr: 15000,
    discount_pct: 0,
    tax_rate_pct: 12,
  });

  dbState.projects.set(IDS.unrelatedProjectA, {
    id: IDS.unrelatedProjectA,
    company_id: IDS.companyA,
    project_number: "PRJ-2026-9901",
    source_quotation_id: "99999999-9999-4999-8999-000000000099",
  });

  dbState.projects.set(IDS.projectB, {
    id: IDS.projectB,
    company_id: IDS.companyB,
    project_number: "PRJ-2026-9902",
    source_quotation_id: IDS.quoteA1,
  });

  dbState.shareLinks.set(IDS.shareLinkA1, {
    id: IDS.shareLinkA1,
    company_id: IDS.companyA,
    quotation_id: IDS.quoteA1,
    revoked_at: null,
  });
});

describe("Milestone 2.2 Remediation — NEW-01 (Quotation Conversion Protection)", () => {
  it("static SQL contract verifies Migration 0017 structural constraints, private conversion_tx_locks, guard_quotation_write, and transition block", () => {
    expect(MIGRATION_0017).toContain("projects_company_id_source_quotation_unique");
    expect(MIGRATION_0017).toContain("quotations_converted_requires_project_chk");
    expect(MIGRATION_0017).toContain("quotations_company_converted_project_source_fkey");
    expect(MIGRATION_0017).toContain("CREATE TABLE IF NOT EXISTS private.conversion_tx_locks");
    expect(MIGRATION_0017).toContain(
      "REVOKE ALL ON TABLE private.conversion_tx_locks FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0017).toContain(
      "CREATE OR REPLACE FUNCTION private.guard_quotation_write()"
    );
    expect(MIGRATION_0017).toContain(
      "Accepted quotations can only be converted through the atomic project conversion workflow."
    );
    expect(MIGRATION_0017).toContain(
      "Converted quotation must reference a same-company project created from this exact quotation."
    );
    expect(MIGRATION_0017).toContain("IF p_target_status = 'converted' THEN");
    expect(MIGRATION_0017).toContain("DELETE FROM private.conversion_tx_locks");
  });

  it("1-2. blocks sales_manager from direct quotation UPDATE or lifecycle RPC conversion", async () => {
    dbState.actorId = IDS.salesMgrA;
    dbState.actorRole = "sales_manager";
    const client = createSimulatedSupabase();

    // 1. Direct PostgREST UPDATE attempt by sales_manager
    const directRes = await client
      .from("quotations")
      .update({ status: "converted", converted_project_id: IDS.unrelatedProjectA })
      .eq("company_id", IDS.companyA)
      .eq("id", IDS.quoteA1)
      .maybeSingle();
    expect(directRes.error).not.toBeNull();
    expect(directRes.error?.code).toBe("42501");
    expect(dbState.quotations.get(IDS.quoteA1)?.status).toBe("accepted");

    // 2a. Direct transition_quotation_status_atomic RPC call by sales_manager
    const rpcRes = await client.rpc("transition_quotation_status_atomic", {
      p_company_id: IDS.companyA,
      p_quotation_id: IDS.quoteA1,
      p_expected_from_status: "accepted",
      p_target_status: "converted",
      p_submission_token: IDS.token1,
    });
    expect(rpcRes.error).not.toBeNull();
    expect(rpcRes.error?.code).toBe("42501");
    expect(mapQuotationDbError(rpcRes.error?.message, rpcRes.error?.code)).toContain(
      "atomic project conversion workflow"
    );

    // 2b. Sales manager also blocked from convert_quotation_to_project_atomic
    const convActionRes = await convertQuotationToProjectAction(
      { quotationId: IDS.quoteA1, projectName: "Unauthorized Conversion" },
      {
        authContext: makeAuthContext("sales_manager", IDS.salesMgrA),
        supabase: client as never,
      }
    );
    expect(convActionRes.status).toBe("error");
    expect(dbState.quotations.get(IDS.quoteA1)?.status).toBe("accepted");
  });

  it("3-6. blocks owner/company_admin direct bypass, null project ID, unrelated same-company project, and cross-company project", async () => {
    dbState.actorId = IDS.ownerA;
    dbState.actorRole = "owner";
    const client = createSimulatedSupabase();

    // 3. Direct owner UPDATE even with valid-looking unrelated project fails without conversion_tx_locks
    const bypassRes = await client
      .from("quotations")
      .update({ status: "converted", converted_project_id: IDS.unrelatedProjectA })
      .eq("company_id", IDS.companyA)
      .eq("id", IDS.quoteA1)
      .maybeSingle();
    expect(bypassRes.error?.code).toBe("42501");

    // 4. Null project ID with status='converted' rejected (trigger + CHECK constraint)
    const nullProjRes = await client
      .from("quotations")
      .update({ status: "converted", converted_project_id: null })
      .eq("company_id", IDS.companyA)
      .eq("id", IDS.quoteA1)
      .maybeSingle();
    expect(nullProjRes.error?.message).toContain("valid same-company project");

    // 5. Unrelated same-company project rejected even if lock existed
    dbState.conversionTxLocks.add(
      `direct-tx-${dbState.seq + 1}:${IDS.ownerA}:${IDS.companyA}:${IDS.quoteA1}:${IDS.unrelatedProjectA}`
    );
    const unrelatedRes = await client
      .from("quotations")
      .update({ status: "converted", converted_project_id: IDS.unrelatedProjectA })
      .eq("company_id", IDS.companyA)
      .eq("id", IDS.quoteA1)
      .maybeSingle();
    expect(unrelatedRes.error?.message).toContain("exact quotation");
    dbState.conversionTxLocks.clear();

    // 6. Cross-company project rejected even if source_quotation_id matches quoteA1
    dbState.conversionTxLocks.add(
      `direct-tx-${dbState.seq + 1}:${IDS.ownerA}:${IDS.companyA}:${IDS.quoteA1}:${IDS.projectB}`
    );
    const crossCompanyRes = await client
      .from("quotations")
      .update({ status: "converted", converted_project_id: IDS.projectB })
      .eq("company_id", IDS.companyA)
      .eq("id", IDS.quoteA1)
      .maybeSingle();
    expect(crossCompanyRes.error?.message).toContain("exact quotation");
    expect(dbState.quotations.get(IDS.quoteA1)?.status).toBe("accepted");
  });

  it("7-10. valid atomic conversion links project + invalidates share links + handles retries + rolls back on failure", async () => {
    const client = createSimulatedSupabase();

    // 8. Simulated failure rolls back project creation & leaves quotation accepted with share link intact
    dbState.injectConversionFailure = true;
    const failedConv = await convertQuotationToProjectAction(
      {
        quotationId: IDS.quoteA1,
        projectName: "Ananya 5 kW EPC",
        submissionToken: IDS.token1,
      },
      {
        authContext: makeAuthContext("owner", IDS.ownerA),
        supabase: client as never,
      }
    );
    expect(failedConv.status).toBe("error");
    expect(dbState.quotations.get(IDS.quoteA1)?.status).toBe("accepted");
    expect(dbState.quotations.get(IDS.quoteA1)?.converted_project_id).toBeNull();
    expect(dbState.shareLinks.get(IDS.shareLinkA1)?.revoked_at).toBeNull();
    expect(dbState.projects.has(IDS.unrelatedProjectA)).toBe(true);
    expect(
      Array.from(dbState.projects.values()).filter(
        (p) => p.company_id === IDS.companyA && p.source_quotation_id === IDS.quoteA1
      )
    ).toHaveLength(0);
    dbState.injectConversionFailure = false;

    // 7 & 10. Valid conversion succeeds, cleans tx lock, links project <-> quote, and auto-revokes share link
    const okConv = await convertQuotationToProjectAction(
      {
        quotationId: IDS.quoteA1,
        projectName: "Ananya 5 kW EPC",
        submissionToken: IDS.token1,
      },
      {
        authContext: makeAuthContext("owner", IDS.ownerA),
        supabase: client as never,
      }
    );
    expect(okConv.status).toBe("ok");
    if (okConv.status !== "ok" || !okConv.projectId) throw new Error("Expected ok");
    expect(dbState.conversionTxLocks.size).toBe(0);
    expect(dbState.quotations.get(IDS.quoteA1)?.status).toBe("converted");
    expect(dbState.quotations.get(IDS.quoteA1)?.converted_project_id).toBe(
      okConv.projectId
    );
    expect(dbState.projects.get(okConv.projectId)?.source_quotation_id).toBe(IDS.quoteA1);
    expect(dbState.shareLinks.get(IDS.shareLinkA1)?.revoked_at).not.toBeNull();

    // 9. Legitimate retry returns original project idempotently (and mismatched payload fails)
    const retryConv = await convertQuotationToProjectAction(
      {
        quotationId: IDS.quoteA1,
        projectName: "Ananya 5 kW EPC",
        submissionToken: IDS.token1,
      },
      {
        authContext: makeAuthContext("owner", IDS.ownerA),
        supabase: client as never,
      }
    );
    expect(retryConv.status).toBe("ok");
    if (retryConv.status === "ok") {
      expect(retryConv.alreadyApplied).toBe(true);
      expect(retryConv.projectId).toBe(okConv.projectId);
    }

    const tamperedRetry = await convertQuotationToProjectAction(
      {
        quotationId: IDS.quoteA1,
        projectName: "Tampered Project Title",
        submissionToken: IDS.token1,
      },
      {
        authContext: makeAuthContext("owner", IDS.ownerA),
        supabase: client as never,
      }
    );
    expect(tamperedRetry.status).toBe("error");
  });
});

describe("Milestone 2.2 Remediation — NEW-02 (Scoped Quotation Idempotency)", () => {
  it("1. verifies SQL and database types revoke direct authenticated INSERT on quotation_action_idempotency", async () => {
    expect(MIGRATION_0017).toContain(
      "DROP POLICY IF EXISTS quotation_action_idempotency_insert_scoped ON public.quotation_action_idempotency;"
    );
    expect(MIGRATION_0017).toContain(
      "REVOKE ALL ON public.quotation_action_idempotency FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0017).toContain(
      "GRANT SELECT ON public.quotation_action_idempotency TO authenticated;"
    );
    expect(MIGRATION_0017).toContain("quotation_action_idempotency_company_token_uidx");
    expect(MIGRATION_0017).toContain(
      "ON public.quotation_action_idempotency (company_id, submission_token);"
    );

    // Type-level & source verification on src/types/database.ts
    type IdempInsert = Database["public"]["Tables"]["quotation_action_idempotency"]["Insert"];
    const assertNever: IdempInsert extends never ? true : false = true;
    expect(assertNever).toBe(true);
    expect(DATABASE_TS).toContain("target_fingerprint: string;");

    // Direct insert rejected in simulated DB
    const client = createSimulatedSupabase();
    const directInsert = await client.from("quotation_action_idempotency").insert();
    expect(directInsert.error?.code).toBe("42501");
  });

  it("2-7. enforces actor, quotation, action, and fingerprint scoping and preserves legitimate lost-response retries", async () => {
    // Seed draft -> approve as ownerA using token2
    dbState.actorId = IDS.ownerA;
    dbState.actorRole = "owner";

    const first = await approveQuotationAction({
      quotationId: IDS.quoteA2,
      internalReviewNotes: "Approved v1",
      submissionToken: IDS.token2,
    });
    expect(first.status).toBe("ok");
    expect(dbState.quotations.get(IDS.quoteA2)?.status).toBe("approved");

    // 2 & 7. Same actor + token + action + quotation + fingerprint after lost response (status is now 'approved', not 'draft') -> replays cleanly
    const legitRetry = await approveQuotationAction({
      quotationId: IDS.quoteA2,
      internalReviewNotes: "Approved v1",
      submissionToken: IDS.token2,
    });
    expect(legitRetry.status).toBe("ok");

    // 3a. Different actor (sales_manager) reusing token2 -> rejected (both visible RLS path and hidden RLS -> DB RPC path)
    dbState.actorId = IDS.salesMgrA;
    dbState.actorRole = "sales_manager";
    const diffActorVisible = await approveQuotationAction({
      quotationId: IDS.quoteA2,
      internalReviewNotes: "Approved v1",
      submissionToken: IDS.token2,
    });
    expect(diffActorVisible.status).toBe("error");
    if (diffActorVisible.status === "error") {
      expect(diffActorVisible.message).toContain("another user");
    }

    // 3b. Simulate RLS hiding Actor A's row from Actor B on SELECT so DB lookup catches 23505 directly
    dbState.hideOtherActorIdempOnSelect = true;
    const diffActorHidden = await markQuotationSentAction({
      quotationId: IDS.quoteA2,
      submissionToken: IDS.token2,
    });
    expect(diffActorHidden.status).toBe("error");
    if (diffActorHidden.status === "error") {
      expect(diffActorHidden.message).toContain("another user");
    }
    dbState.hideOtherActorIdempOnSelect = false;

    // 4. Different quotation (quoteA1) with token2 as ownerA -> rejected
    dbState.actorId = IDS.ownerA;
    dbState.actorRole = "owner";
    const diffQuote = await approveQuotationAction({
      quotationId: IDS.quoteA1,
      internalReviewNotes: "Approved v1",
      submissionToken: IDS.token2,
    });
    expect(diffQuote.status).toBe("error");

    // 5. Different action (`create_revision` / `mark_sent` via `transition_status` note or different action_name) with token2 -> rejected
    const diffAction = await createQuotationRevisionAction({
      quotationId: IDS.quoteA2,
      revisionReason: "Check cross-action reuse",
      submissionToken: IDS.token2,
    });
    expect(diffAction.status).toBe("error");
    if (diffAction.status === "error") {
      expect(diffAction.message).toContain("another quotation operation");
    }

    // 6. Different payload/fingerprint (note changed) on same actor/action/quotation -> rejected
    const diffPayload = await approveQuotationAction({
      quotationId: IDS.quoteA2,
      internalReviewNotes: "Changed review note",
      submissionToken: IDS.token2,
    });
    expect(diffPayload.status).toBe("error");
    if (diffPayload.status === "error") {
      expect(diffPayload.message).toContain("different parameters");
    }

    // 7b. Also test legitimate retry of createQuotationRevisionAction after is_latest_revision became false
    const rev1 = await createQuotationRevisionAction({
      quotationId: IDS.quoteA2,
      revisionReason: "Extend validity",
      submissionToken: IDS.token3,
    });
    expect(rev1.status).toBe("ok");
    const revRetry = await createQuotationRevisionAction({
      quotationId: IDS.quoteA2,
      revisionReason: "Extend validity",
      submissionToken: IDS.token3,
    });
    expect(revRetry.status).toBe("ok");
    if (rev1.status === "ok" && revRetry.status === "ok") {
      expect(revRetry.id).toBe(rev1.id);
    }

    // Reusing token3 for a different revision reason or different source quote -> rejected
    const revDiffReason = await createQuotationRevisionAction({
      quotationId: IDS.quoteA2,
      revisionReason: "Different reason",
      submissionToken: IDS.token3,
    });
    expect(revDiffReason.status).toBe("error");

    // Send & accept quoteA2 cleanly so normal non-conversion lifecycle remains intact
    expect((await markQuotationSentAction({ quotationId: IDS.quoteA2 })).status).toBe("ok");
    expect((await recordQuotationAcceptedAction({ quotationId: IDS.quoteA2 })).status).toBe("ok");
  });

  it("8. concurrent duplicate submissions share token lock safely and reject concurrent tampered payloads", async () => {
    expect(
      (
        await approveQuotationAction({
          quotationId: IDS.quoteA2,
          submissionToken: IDS.token6,
        })
      ).status
    ).toBe("ok");

    const revRes = await createQuotationRevisionAction({
      quotationId: IDS.quoteA2,
      revisionReason: "Concurrent draft test",
      submissionToken: IDS.token4,
    });
    expect(revRes.status).toBe("ok");
    if (revRes.status !== "ok" || !revRes.id) throw new Error("Expected revision");
    const draftQuoteId = revRes.id;

    dbState.lineItems.set("77777777-7777-4777-8777-777777777799", {
      id: "77777777-7777-4777-8777-777777777799",
      company_id: IDS.companyA,
      quotation_id: draftQuoteId,
      item_source: "custom",
      product_name: "AC Combiner Box",
      unit_of_measure: "nos",
      quantity: 1,
      unit_selling_price_inr: 6500,
      discount_pct: 0,
      tax_rate_pct: 18,
    });

    const [dupA, dupB, tamperedC] = await Promise.all([
      updateDraftLineItemAction({
        quotationId: draftQuoteId,
        lineItemId: "77777777-7777-4777-8777-777777777799",
        quantity: 4,
        submissionToken: IDS.token5,
      }),
      updateDraftLineItemAction({
        quotationId: draftQuoteId,
        lineItemId: "77777777-7777-4777-8777-777777777799",
        quantity: 4,
        submissionToken: IDS.token5,
      }),
      updateDraftLineItemAction({
        quotationId: draftQuoteId,
        lineItemId: "77777777-7777-4777-8777-777777777799",
        quantity: 12,
        submissionToken: IDS.token5,
      }),
    ]);

    expect(dupA.status).toBe("ok");
    expect(dupB.status).toBe("ok");
    expect(tamperedC.status).toBe("error");
    expect(
      dbState.lineItems.get("77777777-7777-4777-8777-777777777799")?.quantity
    ).toBe(4);
  });

  it("9. Milestone 2.4 Task 1: share-link fingerprint includes deterministic expiration and rejects mismatching expiry with 23505", async () => {
    expect(MIGRATION_0017).toContain(
      "pg_catalog.to_char(p_expires_at AT TIME ZONE 'UTC'"
    );

    const t1 = new Date("2026-12-11T10:15:30.123Z");
    const t2LaterSameDay = new Date("2026-12-11T17:45:59.987Z");
    const iso14a = computeShareLinkExpiresAtIso(14, t1);
    const iso14b = computeShareLinkExpiresAtIso(14, t2LaterSameDay);
    const iso7 = computeShareLinkExpiresAtIso(7, t1);
    expect(iso14a).toBe(iso14b);
    expect(iso7).not.toBe(iso14a);

    // Move quoteA2 to 'sent' so share link minting is permitted
    expect(
      (
        await approveQuotationAction({
          quotationId: IDS.quoteA2,
        })
      ).status
    ).toBe("ok");
    expect((await markQuotationSentAction({ quotationId: IDS.quoteA2 })).status).toBe("ok");

    const serverClient = createSimulatedSupabase();
    const first = await createQuotationShareLink({
      authContext: makeAuthContext("owner", IDS.ownerA),
      quotationId: IDS.quoteA2,
      label: "Client Link",
      expiresInDays: 14,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token1,
      deps: {
        serverClient: serverClient as never,
        adminClient: serverClient as never,
        now: () => t1,
      },
    });
    expect(first.status).toBe("ok");
    if (first.status !== "ok") throw new Error("Expected initial share link");
    expect(first.alreadyApplied).toBe(false);
    expect(first.rawToken).toBeTruthy();

    // Retry later with exact same expiration input -> replays without creating a new link or leaking token
    const replay = await createQuotationShareLink({
      authContext: makeAuthContext("owner", IDS.ownerA),
      quotationId: IDS.quoteA2,
      label: "Client Link",
      expiresInDays: 14,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token1,
      deps: {
        serverClient: serverClient as never,
        adminClient: serverClient as never,
        now: () => t2LaterSameDay,
      },
    });
    expect(replay.status).toBe("ok");
    if (replay.status === "ok") {
      expect(replay.alreadyApplied).toBe(true);
      expect(replay.shareLink.id).toBe(first.shareLink.id);
      expect(replay.rawToken).toBeNull();
    }

    // Retry with same token but DIFFERENT expiresInDays -> rejected (23505)
    const mismatchExpiry = await createQuotationShareLink({
      authContext: makeAuthContext("owner", IDS.ownerA),
      quotationId: IDS.quoteA2,
      label: "Client Link",
      expiresInDays: 7,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token1,
      deps: {
        serverClient: serverClient as never,
        adminClient: serverClient as never,
        now: () => t1,
      },
    });
    expect(mismatchExpiry.status).toBe("error");
    if (mismatchExpiry.status === "error") {
      expect(mismatchExpiry.message).toMatch(/different parameters|already used/i);
    }
    const quoteA2Links = Array.from(dbState.shareLinks.values()).filter(
      (link) => link.quotation_id === IDS.quoteA2
    );
    expect(quoteA2Links).toHaveLength(1);
  });

  it("10. Milestone 2.4 Task 2: permits legitimate late idempotent retries after state/product/line-item changes while still blocking new invalid mutations", async () => {
    const prodId = "44444444-4444-4444-8444-000000000099";
    const freshTokenA = "cccccccc-cccc-4ccc-8ccc-000000000091";
    const freshTokenB = "cccccccc-cccc-4ccc-8ccc-000000000092";
    const freshTokenC = "cccccccc-cccc-4ccc-8ccc-000000000093";
    const freshTokenD = "cccccccc-cccc-4ccc-8ccc-000000000094";

    dbState.products.set(prodId, {
      id: prodId,
      company_id: IDS.companyA,
      name: "550W Mono PERC Module",
      sku: "MOD-550",
      category: "solar_panel",
      brand: "SwaffySolar",
      model_number: "SS-550M",
      description: "High efficiency module",
      unit_of_measure: "nos",
      segment_compatibility: "both",
      specifications: { watt_peak: 550 },
      is_archived: false,
      is_available: true,
      selling_price_inr: 15000,
      gst_rate_pct: 12,
      default_discount_pct: 5,
      min_selling_price_inr: 13000,
    });

    // A. addDraftProductLineItemAction succeeds while draft & active product
    const addInput = {
      quotationId: IDS.quoteA2,
      item: {
        companyProductId: prodId,
        quantity: 10,
        unitSellingPriceInr: 15000,
        discountPct: 0,
        taxRatePct: 12,
        displayOrder: 0,
      },
      submissionToken: IDS.token1,
    };
    const added = await addDraftProductLineItemAction(addInput);
    expect(added.status).toBe("ok");
    if (added.status !== "ok" || !added.id) throw new Error("Expected line item id");
    const addedItemId = added.id;

    // Update that product line item with token2 while draft & active
    const updateInput = {
      quotationId: IDS.quoteA2,
      lineItemId: addedItemId,
      quantity: 12,
      unitSellingPriceInr: 15000,
      discountPct: 0,
      taxRatePct: 12,
      displayOrder: 0,
      submissionToken: IDS.token2,
    };
    const updated = await updateDraftLineItemAction(updateInput);
    expect(updated.status).toBe("ok");

    // Advance quotation through approved -> sent -> mint share link -> accepted while product active,
    // then archive product and verify late retries + fresh validation
    expect((await approveQuotationAction({ quotationId: IDS.quoteA2 })).status).toBe("ok");
    expect((await markQuotationSentAction({ quotationId: IDS.quoteA2 })).status).toBe("ok");

    const shareFirst = await createQuotationShareLinkAction({
      quotationId: IDS.quoteA2,
      label: "Proposal Link",
      expiresInDays: 14,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token3,
    });
    expect(shareFirst.status).toBe("ok");

    expect((await recordQuotationAcceptedAction({ quotationId: IDS.quoteA2 })).status).toBe(
      "ok"
    );

    const prod = dbState.products.get(prodId)!;
    dbState.products.set(prodId, { ...prod, is_archived: true, is_available: false });

    // 1) Late retry of addDraftProductLineItemAction after quotation became 'accepted' & product archived -> replays cleanly
    const addRetry = await addDraftProductLineItemAction(addInput);
    expect(addRetry.status).toBe("ok");
    if (addRetry.status === "ok") {
      expect(addRetry.id).toBe(addedItemId);
    }

    // Tampered late retry of addDraftProductLineItemAction fails (23505)
    const addTampered = await addDraftProductLineItemAction({
      ...addInput,
      item: { ...addInput.item, quantity: 99 },
    });
    expect(addTampered.status).toBe("error");
    if (addTampered.status === "error") {
      expect(addTampered.message).toContain("different parameters");
    }

    // New request against archived product / non-draft still blocked before RPC
    const addFreshBlocked = await addDraftProductLineItemAction({
      ...addInput,
      submissionToken: freshTokenA,
    });
    expect(addFreshBlocked.status).toBe("error");

    // 2) Late retry of updateDraftLineItemAction after quotation became 'accepted' & product archived -> replays cleanly
    const updateRetryArchived = await updateDraftLineItemAction(updateInput);
    expect(updateRetryArchived.status).toBe("ok");

    // Remove the line item from state; retry of updateDraftLineItemAction STILL replays original commit
    dbState.lineItems.delete(addedItemId);
    const updateRetryRemoved = await updateDraftLineItemAction(updateInput);
    expect(updateRetryRemoved.status).toBe("ok");

    // Tampered retry after removal fails with 23505
    const updateTamperedRemoved = await updateDraftLineItemAction({
      ...updateInput,
      quantity: 25,
    });
    expect(updateTamperedRemoved.status).toBe("error");
    if (updateTamperedRemoved.status === "error") {
      expect(updateTamperedRemoved.message).toContain("different parameters");
    }

    // Fresh request against removed line item still rejected before RPC on an active draft
    const draftQuoteId = "66666666-6666-4666-8666-666666666663";
    dbState.quotations.set(draftQuoteId, {
      ...dbState.quotations.get(IDS.quoteA2)!,
      id: draftQuoteId,
      quotation_number: "QT-2026-0003",
      status: "draft",
      is_latest_revision: true,
    });
    const updateFreshMissing = await updateDraftLineItemAction({
      quotationId: draftQuoteId,
      lineItemId: addedItemId,
      quantity: 5,
      submissionToken: freshTokenB,
    });
    expect(updateFreshMissing.status).toBe("error");
    if (updateFreshMissing.status === "error") {
      expect(updateFreshMissing.message).toContain("Line item not found");
    }

    // 3) Late retry of createQuotationShareLinkAction after quotation left 'sent' -> replays cleanly (rawToken null)
    const shareRetryAccepted = await createQuotationShareLinkAction({
      quotationId: IDS.quoteA2,
      label: "Proposal Link",
      expiresInDays: 14,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token3,
    });
    expect(shareRetryAccepted.status).toBe("ok");
    if (shareRetryAccepted.status === "ok" && shareFirst.status === "ok") {
      expect(shareRetryAccepted.id).toBe(shareFirst.id);
      expect(shareRetryAccepted.shareToken).toBeNull();
    }

    // Mismatched expiration on late retry still rejected (23505)
    const shareTamperedLate = await createQuotationShareLinkAction({
      quotationId: IDS.quoteA2,
      label: "Proposal Link",
      expiresInDays: 7,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: IDS.token3,
    });
    expect(shareTamperedLate.status).toBe("error");
    if (shareTamperedLate.status === "error") {
      expect(shareTamperedLate.message).toMatch(/different parameters|already used/i);
    }

    // New share-link request without idempotency candidate on 'accepted' quotation is rejected before RPC
    const shareFreshBlocked = await createQuotationShareLinkAction({
      quotationId: IDS.quoteA2,
      label: "Unauthorized New Link",
      expiresInDays: 14,
      allowPdfDownload: true,
      allowCustomerResponse: true,
      replaceExisting: false,
      submissionToken: freshTokenC,
    });
    expect(shareFreshBlocked.status).toBe("error");
    if (shareFreshBlocked.status === "error") {
      expect(shareFreshBlocked.message).toContain("Sent");
    }

    // Verify new request against archived product on an active DRAFT quotation is still blocked cleanly
    const addDraftArchivedFresh = await addDraftProductLineItemAction({
      quotationId: draftQuoteId,
      item: addInput.item,
      submissionToken: freshTokenD,
    });
    expect(addDraftArchivedFresh.status).toBe("error");
    if (addDraftArchivedFresh.status === "error") {
      expect(addDraftArchivedFresh.message).toContain("archived");
    }
  });

  it("11. Milestone 2.4 Task 3: mapProjectDbError references migrations 0015 through 0017 when schema cache is missing", () => {
    expect(
      mapProjectDbError('relation "public.projects" does not exist')
    ).toBe(
      "Projects database tables or RPCs are not deployed yet. Apply migrations 0015 through 0017 first."
    );
  });
});
