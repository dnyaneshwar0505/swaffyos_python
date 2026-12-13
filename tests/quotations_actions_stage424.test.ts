/**
 * MOCKED SUPABASE ACTION & QUERY TESTS (Stage 4.2.4 + Targeted Remediation)
 *
 * IMPORTANT SCOPE NOTE:
 * - Server actions and queries here execute against an in-memory JavaScript
 *   simulation of Supabase PostgREST + RPC responses.
 * - These tests validate TypeScript authorization, Zod validation, payload
 *   construction, retry-idempotency branching, rollback error handling, and
 *   query margin calculations (including negative gross profit).
 * - They do NOT prove PostgreSQL runtime RLS, trigger execution, or real row
 *   locking — Migration 0013's SQL contracts are verified statically below and
 *   must be executed against a running PostgreSQL/Supabase database before deploy.
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeLineAmountsPaise } from "@/lib/quotations/engine";

vi.mock("server-only", () => ({}));

const MIGRATION_0013 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261210000013_quotation_atomic_write_functions.sql"
  ),
  "utf8"
);

const { mockRevalidatePath, dbState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  dbState: {
    userId: "11111111-1111-4111-8111-111111111111",
    role: "sales_executive" as
      | "owner"
      | "company_admin"
      | "sales_manager"
      | "sales_executive"
      | "operations"
      | "finance"
      | "project_manager"
      | "surveyor"
      | "service",
    companyId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    businessType: "both" as "residential" | "commercial" | "both",
    queriedTables: [] as string[],
    quotations: new Map<string, Record<string, unknown>>(),
    lineItems: new Map<string, Record<string, unknown>>(),
    customCharges: new Map<string, Record<string, unknown>>(),
    revisions: new Map<string, Record<string, unknown>>(),
    paymentInstructions: new Map<string, Record<string, unknown>>(),
    productCosts: new Map<string, Record<string, unknown>>(),
    idempotency: new Map<string, Record<string, unknown>>(),
    leadActivities: [] as Array<Record<string, unknown>>,
    products: new Map<string, Record<string, unknown>>(),
    leads: new Map<string, Record<string, unknown>>(),
    surveys: new Map<string, Record<string, unknown>>(),
    calculations: new Map<string, Record<string, unknown>>(),
    seqCounter: 0,
    injectChildInsertError: false,
    injectHeaderSyncError: false,
    injectActivityInsertError: false,
    injectOptimisticRaceOnNextQuoteUpdate: false,
    inFlightLocks: new Map<string, Promise<unknown>>(),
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
        name: "Alpha Solar Pvt Ltd",
        businessType: dbState.businessType,
      },
      membership: {
        id: "mem-1",
        role: dbState.role,
        status: "active",
      },
    },
    authContext: {
      userId: dbState.userId,
      companyId: dbState.companyId,
      role: dbState.role,
      status: "active",
    },
  })),
}));

function cloneMap<V extends Record<string, unknown>>(
  src: Map<string, V>
): Map<string, V> {
  const out = new Map<string, V>();
  for (const [k, v] of src.entries()) {
    out.set(k, structuredClone(v));
  }
  return out;
}

function captureSnapshot() {
  return {
    quotations: cloneMap(dbState.quotations),
    lineItems: cloneMap(dbState.lineItems),
    customCharges: cloneMap(dbState.customCharges),
    revisions: cloneMap(dbState.revisions),
    idempotency: cloneMap(dbState.idempotency),
    leadActivities: structuredClone(dbState.leadActivities),
    seqCounter: dbState.seqCounter,
  };
}

function restoreSnapshot(snap: ReturnType<typeof captureSnapshot>) {
  dbState.quotations = snap.quotations;
  dbState.lineItems = snap.lineItems;
  dbState.customCharges = snap.customCharges;
  dbState.revisions = snap.revisions;
  dbState.idempotency = snap.idempotency;
  dbState.leadActivities = snap.leadActivities;
  dbState.seqCounter = snap.seqCounter;
}

function computeSqlEquivalentTotals(
  quote: Record<string, unknown>,
  advanceMode: "preserve" | "milestone" | "explicit" = "preserve",
  explicitAdvance?: number | null
): Record<string, unknown> {
  const items = Array.from(dbState.lineItems.values()).filter(
    (li) => li.quotation_id === quote.id
  );
  const charges = Array.from(dbState.customCharges.values()).filter(
    (cc) => cc.quotation_id === quote.id
  );

  let subtotal = 0;
  let discount = 0;
  let taxable = 0;
  let totalTax = 0;

  for (const li of items) {
    const gross =
      computeLineAmountsPaise({
        quantity: Number(li.quantity),
        unitPriceInr: Number(li.unit_selling_price_inr),
        discountPct: Number(li.discount_pct),
        taxRatePct: Number(li.tax_rate_pct),
      });
    subtotal += gross.grossInr;
    discount += Number(li.discount_amount_inr);
    taxable += Number(li.line_subtotal_inr);
    totalTax += Number(li.tax_amount_inr);
  }
  for (const cc of charges) {
    const gross =
      computeLineAmountsPaise({
        quantity: Number(cc.quantity),
        unitPriceInr: Number(cc.unit_price_inr),
        discountPct: Number(cc.discount_pct),
        taxRatePct: Number(cc.tax_rate_pct),
      });
    subtotal += gross.grossInr;
    discount += Number(cc.discount_amount_inr);
    taxable += Number(cc.subtotal_inr);
    totalTax += Number(cc.tax_amount_inr);
  }

  subtotal = Math.round(subtotal * 100) / 100;
  discount = Math.round(discount * 100) / 100;
  taxable = Math.round(taxable * 100) / 100;
  totalTax = Math.round(totalTax * 100) / 100;
  const grandTotal = Math.round((taxable + totalTax) * 100) / 100;

  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  if (quote.tax_mode === "intra_state_cgst_sgst") {
    cgst = Math.round((totalTax / 2) * 100) / 100;
    sgst = Math.round((totalTax - cgst) * 100) / 100;
  } else {
    igst = totalTax;
  }

  const milestones = Array.isArray(quote.payment_milestones_snapshot)
    ? (quote.payment_milestones_snapshot as Array<{ percentage?: number }>)
    : [];
  const firstPct = Number(milestones[0]?.percentage ?? 0);
  const tech = (quote.technical_assumptions_snapshot ?? {}) as Record<string, unknown>;

  let hasCustomAdvance = Boolean(tech.has_custom_advance);
  let advance = 0;
  if (advanceMode === "explicit") {
    const req = Math.round(Number(explicitAdvance ?? 0) * 100) / 100;
    if (req > grandTotal) {
      throw new Error("Advance amount cannot exceed quotation grand total.");
    }
    advance = req;
    hasCustomAdvance = true;
  } else if (advanceMode === "milestone") {
    hasCustomAdvance = false;
    advance =
      milestones.length > 0
        ? Math.round(grandTotal * (firstPct / 100) * 100) / 100
        : 0;
  } else {
    if (typeof tech.has_custom_advance !== "boolean") {
      if (milestones.length === 0 && Number(quote.advance_amount_inr) > 0) {
        hasCustomAdvance = true;
      } else if (milestones.length > 0) {
        const expectedOld =
          Math.round(Number(quote.grand_total_inr ?? 0) * (firstPct / 100) * 100) /
          100;
        hasCustomAdvance = Number(quote.advance_amount_inr) !== expectedOld;
      }
    }
    if (hasCustomAdvance) {
      advance = Math.min(Math.max(Number(quote.advance_amount_inr), 0), grandTotal);
    } else if (milestones.length > 0) {
      advance = Math.round(grandTotal * (firstPct / 100) * 100) / 100;
    }
  }
  const balance = Math.round((grandTotal - advance) * 100) / 100;

  return {
    ...quote,
    subtotal_inr: subtotal,
    discount_inr: discount,
    taxable_amount_inr: taxable,
    cgst_inr: cgst,
    sgst_inr: sgst,
    igst_inr: igst,
    total_tax_inr: totalTax,
    grand_total_inr: grandTotal,
    advance_amount_inr: advance,
    balance_amount_inr: balance,
    technical_assumptions_snapshot: {
      ...tech,
      segment: quote.segment,
      has_custom_advance: hasCustomAdvance,
    },
  };
}

function lookupMockIdempotency(params: {
  companyId: string;
  actionName: string;
  submissionToken?: string | null;
  expectedActorId: string;
  expectedQuotationId?: string | null;
  expectedResourceId?: string | null;
  fingerprint: string;
}): Record<string, unknown> | null {
  if (!params.submissionToken) return null;
  const key = `${params.companyId}:${params.submissionToken}`;
  const existing = dbState.idempotency.get(key);
  if (!existing) return null;

  if (existing.actor_user_id !== params.expectedActorId) {
    throw new Error("This submission token belongs to another user and cannot be replayed.");
  }
  if (existing.action_name !== params.actionName) {
    throw new Error("This submission token was already used for another quotation operation.");
  }
  if (params.expectedQuotationId && existing.quotation_id !== params.expectedQuotationId) {
    throw new Error("This submission token was already used for another quotation.");
  }
  if (params.expectedResourceId && existing.resource_id !== params.expectedResourceId) {
    throw new Error("This submission token was already used for another quotation record.");
  }
  if (existing.target_fingerprint && existing.target_fingerprint !== params.fingerprint) {
    throw new Error("This submission token was already used with different request parameters.");
  }
  return { ...existing, already_applied: true };
}

function recordMockIdempotencyAndActivity(params: {
  companyId: string;
  quotationId: string;
  quotationNumber: string;
  resourceId: string;
  actionName: string;
  submissionToken?: string | null;
  fingerprint?: string;
  responseMessage: string;
  leadId?: unknown;
  activityType: string;
  summary: string;
}) {
  if (dbState.injectActivityInsertError) {
    throw new Error("Simulated lead_activities insert failure");
  }
  if (params.leadId) {
    dbState.leadActivities.push({
      company_id: params.companyId,
      lead_id: params.leadId,
      activity_type: params.activityType,
      summary: params.summary,
      metadata: {
        quotation_id: params.quotationId,
        quotation_number: params.quotationNumber,
        resource_id: params.resourceId,
        submission_token: params.submissionToken ?? null,
      },
    });
  }
  if (params.submissionToken) {
    const key = `${params.companyId}:${params.submissionToken}`;
    dbState.idempotency.set(key, {
      company_id: params.companyId,
      actor_user_id: dbState.userId,
      action_name: params.actionName,
      submission_token: params.submissionToken,
      quotation_id: params.quotationId,
      quotation_number: params.quotationNumber,
      resource_id: params.resourceId,
      target_fingerprint: params.fingerprint ?? "",
      response_message: params.responseMessage,
    });
  }
}

async function runAtomicSimulatedTx(
  lockKey: string | null,
  fn: () => Record<string, unknown>
): Promise<{ data: Record<string, unknown> | null; error: { message: string } | null }> {
  const execute = () => {
    const snap = captureSnapshot();
    try {
      // Yield a microtask so concurrent callers share lock queue realistically
      const result = fn();
      return { data: result, error: null };
    } catch (err) {
      restoreSnapshot(snap);
      return {
        data: null,
        error: { message: err instanceof Error ? err.message : "Transaction aborted" },
      };
    }
  };

  if (!lockKey) {
    await Promise.resolve();
    return execute();
  }

  const prior = dbState.inFlightLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  dbState.inFlightLocks.set(lockKey, current);

  try {
    await prior;
    // Slight async tick so concurrent Promise.all callers queue behind lockKey
    await Promise.resolve();
    return execute();
  } finally {
    release();
    if (dbState.inFlightLocks.get(lockKey) === current) {
      dbState.inFlightLocks.delete(lockKey);
    }
  }
}

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({
        data: { user: { id: dbState.userId, email: "user@alphasolar.in" } },
        error: null,
      }),
    },
    async rpc(fnName: string, args: Record<string, unknown>) {
      const companyId = String(args.p_company_id);
      const token =
        typeof args.p_submission_token === "string"
          ? args.p_submission_token
          : null;

      if (fnName === "create_draft_quotation_atomic") {
        const lockKey = token
          ? `${companyId}:quotation_idempotency:${token}`
          : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const payload = args.p_payload as Record<string, unknown>;
          const fp = JSON.stringify(payload);
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "create_draft_quotation",
            submissionToken: token,
            expectedActorId: dbState.userId,
            fingerprint: fp,
          });
          if (cached) return cached;
          dbState.seqCounter += 1;
          const quoteId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
          const quoteNo = `QT-2026-${String(dbState.seqCounter).padStart(4, "0")}`;
          const hasExplicitAdv = typeof payload.advance_amount_inr === "number";

          const baseQuote: Record<string, unknown> = {
            id: quoteId,
            company_id: companyId,
            quotation_group_id: `gggggggg-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`,
            parent_quotation_id: null,
            base_quotation_number: quoteNo,
            quotation_number: quoteNo,
            revision_number: 1,
            is_latest_revision: true,
            status: "draft",
            created_by: dbState.userId,
            lead_id: payload.lead_id ?? null,
            site_survey_id: payload.site_survey_id ?? null,
            solar_calculation_id: payload.solar_calculation_id ?? null,
            segment: payload.segment,
            title: payload.title,
            tax_mode: payload.tax_mode ?? "intra_state_cgst_sgst",
            assigned_to: payload.assigned_to ?? null,
            customer_name: payload.customer_name,
            valid_until: payload.valid_until ?? null,
            indicative_subsidy_inr: Number(payload.indicative_subsidy_inr ?? 0),
            payment_milestones_snapshot: payload.payment_milestones_snapshot ?? [],
            subsidy_snapshot: {},
            technical_assumptions_snapshot: {
              segment: payload.segment,
              has_custom_advance: hasExplicitAdv,
            },
            advance_amount_inr: 0,
            grand_total_inr: 0,
            created_at: "2026-12-09T00:00:00Z",
            updated_at: "2026-12-09T00:00:00Z",
          };
          dbState.quotations.set(quoteId, baseQuote);

          const lines = (payload.line_items ?? []) as Array<Record<string, unknown>>;
          for (const li of lines) {
            if (dbState.injectChildInsertError) {
              throw new Error("Simulated child insert failure");
            }
            dbState.seqCounter += 1;
            const liId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
            const amounts = computeLineAmountsPaise({
              quantity: Number(li.quantity),
              unitPriceInr: Number(li.unit_selling_price_inr),
              discountPct: Number(li.discount_pct ?? 0),
              taxRatePct: Number(li.tax_rate_pct),
            });
            dbState.lineItems.set(liId, {
              id: liId,
              company_id: companyId,
              quotation_id: quoteId,
              ...li,
              discount_amount_inr: amounts.discountAmountInr,
              line_subtotal_inr: amounts.subtotalInr,
              tax_amount_inr: amounts.taxAmountInr,
              line_total_inr: amounts.totalInr,
            });
          }

          const charges = (payload.custom_charges ?? []) as Array<Record<string, unknown>>;
          for (const cc of charges) {
            if (dbState.injectChildInsertError) {
              throw new Error("Simulated child insert failure");
            }
            dbState.seqCounter += 1;
            const ccId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
            const amounts = computeLineAmountsPaise({
              quantity: Number(cc.quantity),
              unitPriceInr: Number(cc.unit_price_inr),
              discountPct: Number(cc.discount_pct ?? 0),
              taxRatePct: Number(cc.tax_rate_pct),
            });
            dbState.customCharges.set(ccId, {
              id: ccId,
              company_id: companyId,
              quotation_id: quoteId,
              ...cc,
              discount_amount_inr: amounts.discountAmountInr,
              subtotal_inr: amounts.subtotalInr,
              tax_amount_inr: amounts.taxAmountInr,
              total_inr: amounts.totalInr,
            });
          }

          if (dbState.injectHeaderSyncError) {
            throw new Error("Simulated header recalculation failure");
          }

          const updated = computeSqlEquivalentTotals(
            baseQuote,
            hasExplicitAdv ? "explicit" : "milestone",
            hasExplicitAdv ? Number(payload.advance_amount_inr) : null
          );
          dbState.quotations.set(quoteId, updated);

          const msg = `Draft quotation ${quoteNo} created.`;
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: quoteNo,
            resourceId: quoteId,
            actionName: "create_draft_quotation",
            submissionToken: token,
            fingerprint: JSON.stringify(payload),
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_created",
            summary: `Draft quotation ${quoteNo} created.`,
          });

          return {
            quotation_id: quoteId,
            quotation_number: quoteNo,
            resource_id: quoteId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "update_draft_quotation_header_atomic") {
        const quoteId = String(args.p_quotation_id);
        const lockKey = token
          ? `${companyId}:quotation_idempotency:${token}`
          : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const payload = args.p_payload as Record<string, unknown>;
          const fp = `${quoteId}|${JSON.stringify(payload)}`;
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "update_draft_header",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: quoteId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          if (!quote || quote.company_id !== companyId) {
            throw new Error("Quotation was not found in your active workspace or you do not have access.");
          }
          if (quote.status !== "draft") {
            throw new Error(`Quotation ${quote.quotation_number} is in ${quote.status} status and cannot be edited.`);
          }
          const merged = {
            ...quote,
            site_survey_id: payload.site_survey_id ?? null,
            solar_calculation_id: payload.solar_calculation_id ?? null,
            segment: payload.segment,
            title: payload.title,
            tax_mode: payload.tax_mode,
            assigned_to: payload.assigned_to ?? null,
            valid_until: payload.valid_until ?? null,
            indicative_subsidy_inr: Number(payload.indicative_subsidy_inr ?? 0),
            payment_milestones_snapshot:
              payload.payment_milestones_snapshot ?? quote.payment_milestones_snapshot,
            customer_notes: payload.customer_notes ?? null,
            terms_and_conditions: payload.terms_and_conditions ?? null,
            footer_text: payload.footer_text ?? null,
            internal_review_notes: payload.internal_review_notes ?? null,
          };
          const advMode = (payload.advance_mode ?? "preserve") as
            | "preserve"
            | "milestone"
            | "explicit";
          const updated = computeSqlEquivalentTotals(
            merged,
            advMode,
            typeof payload.advance_amount_inr === "number"
              ? payload.advance_amount_inr
              : null
          );
          dbState.quotations.set(quoteId, updated);
          const msg = "Draft quotation updated.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: quoteId,
            actionName: "update_draft_header",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: `Draft quotation ${updated.quotation_number} updated.`,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: quoteId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "add_quotation_line_item_atomic") {
        const quoteId = String(args.p_quotation_id);
        const payload = args.p_payload as Record<string, unknown>;
        const actionName =
          payload.item_source === "custom"
            ? "add_custom_line_item"
            : "add_product_line_item";
        const fp = `${quoteId}|${actionName}|${JSON.stringify(payload)}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName,
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          if (dbState.injectChildInsertError) {
            throw new Error("Simulated child insert failure");
          }
          dbState.seqCounter += 1;
          const liId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
          const prod = payload.company_product_id
            ? dbState.products.get(String(payload.company_product_id))
            : null;
          const amounts = computeLineAmountsPaise({
            quantity: Number(payload.quantity),
            unitPriceInr: Number(payload.unit_selling_price_inr),
            discountPct: Number(payload.discount_pct ?? 0),
            taxRatePct: Number(payload.tax_rate_pct),
          });
          dbState.lineItems.set(liId, {
            id: liId,
            company_id: companyId,
            quotation_id: quoteId,
            company_product_id: payload.company_product_id ?? null,
            item_source: payload.item_source ?? "product",
            product_name: prod ? prod.name : payload.product_name,
            unit_of_measure: prod ? prod.unit_of_measure : payload.unit_of_measure,
            quantity: amounts.quantity,
            unit_selling_price_inr: amounts.unitPriceInr,
            discount_pct: amounts.discountPct,
            discount_amount_inr: amounts.discountAmountInr,
            line_subtotal_inr: amounts.subtotalInr,
            tax_rate_pct: amounts.taxRatePct,
            tax_amount_inr: amounts.taxAmountInr,
            line_total_inr: amounts.totalInr,
          });
          if (dbState.injectHeaderSyncError) {
            throw new Error("Simulated header recalculation failure");
          }
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg =
            payload.item_source === "custom"
              ? "Custom line item added."
              : "Product line item added.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: liId,
            actionName,
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: liId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "update_quotation_line_item_atomic") {
        const quoteId = String(args.p_quotation_id);
        const lineItemId = String(args.p_line_item_id);
        const payload = args.p_payload as Record<string, unknown>;
        const fp = `${quoteId}|${lineItemId}|${JSON.stringify(payload)}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "update_line_item",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: lineItemId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          const li = dbState.lineItems.get(lineItemId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          if (!li || li.quotation_id !== quoteId) {
            throw new Error("Line item not found on this quotation.");
          }
          const amounts = computeLineAmountsPaise({
            quantity: Number(payload.quantity),
            unitPriceInr: Number(payload.unit_selling_price_inr ?? li.unit_selling_price_inr),
            discountPct: Number(payload.discount_pct ?? li.discount_pct),
            taxRatePct: Number(payload.tax_rate_pct ?? li.tax_rate_pct),
          });
          dbState.lineItems.set(lineItemId, {
            ...li,
            product_name:
              li.item_source === "custom"
                ? payload.product_name ?? li.product_name
                : li.product_name,
            quantity: amounts.quantity,
            unit_selling_price_inr: amounts.unitPriceInr,
            discount_pct: amounts.discountPct,
            discount_amount_inr: amounts.discountAmountInr,
            line_subtotal_inr: amounts.subtotalInr,
            tax_rate_pct: amounts.taxRatePct,
            tax_amount_inr: amounts.taxAmountInr,
            line_total_inr: amounts.totalInr,
          });
          if (dbState.injectHeaderSyncError) {
            throw new Error("Simulated header recalculation failure");
          }
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg = "Line item updated.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: lineItemId,
            actionName: "update_line_item",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: lineItemId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "remove_quotation_line_item_atomic") {
        const quoteId = String(args.p_quotation_id);
        const lineItemId = String(args.p_line_item_id);
        const fp = `${quoteId}|remove_line_item|${lineItemId}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "remove_line_item",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: lineItemId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          const li = dbState.lineItems.get(lineItemId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          if (!li || li.quotation_id !== quoteId) {
            throw new Error("Line item not found on this quotation.");
          }
          dbState.lineItems.delete(lineItemId);
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg = "Line item removed.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: lineItemId,
            actionName: "remove_line_item",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: lineItemId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "add_quotation_custom_charge_atomic") {
        const quoteId = String(args.p_quotation_id);
        const payload = args.p_payload as Record<string, unknown>;
        const fp = `${quoteId}|add_custom_charge|${JSON.stringify(payload)}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "add_custom_charge",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          dbState.seqCounter += 1;
          const ccId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
          const amounts = computeLineAmountsPaise({
            quantity: Number(payload.quantity),
            unitPriceInr: Number(payload.unit_price_inr),
            discountPct: Number(payload.discount_pct ?? 0),
            taxRatePct: Number(payload.tax_rate_pct),
          });
          dbState.customCharges.set(ccId, {
            id: ccId,
            company_id: companyId,
            quotation_id: quoteId,
            ...payload,
            quantity: amounts.quantity,
            unit_price_inr: amounts.unitPriceInr,
            discount_pct: amounts.discountPct,
            discount_amount_inr: amounts.discountAmountInr,
            subtotal_inr: amounts.subtotalInr,
            tax_rate_pct: amounts.taxRatePct,
            tax_amount_inr: amounts.taxAmountInr,
            total_inr: amounts.totalInr,
          });
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg = "Custom charge added.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: ccId,
            actionName: "add_custom_charge",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: ccId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "update_quotation_custom_charge_atomic") {
        const quoteId = String(args.p_quotation_id);
        const chargeId = String(args.p_charge_id);
        const payload = args.p_payload as Record<string, unknown>;
        const fp = `${quoteId}|${chargeId}|${JSON.stringify(payload)}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "update_custom_charge",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: chargeId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          const cc = dbState.customCharges.get(chargeId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          if (!cc || cc.quotation_id !== quoteId) {
            throw new Error("Custom charge not found on this quotation.");
          }
          const amounts = computeLineAmountsPaise({
            quantity: Number(payload.quantity),
            unitPriceInr: Number(payload.unit_price_inr),
            discountPct: Number(payload.discount_pct ?? 0),
            taxRatePct: Number(payload.tax_rate_pct),
          });
          dbState.customCharges.set(chargeId, {
            ...cc,
            ...payload,
            quantity: amounts.quantity,
            unit_price_inr: amounts.unitPriceInr,
            discount_pct: amounts.discountPct,
            discount_amount_inr: amounts.discountAmountInr,
            subtotal_inr: amounts.subtotalInr,
            tax_rate_pct: amounts.taxRatePct,
            tax_amount_inr: amounts.taxAmountInr,
            total_inr: amounts.totalInr,
          });
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg = "Custom charge updated.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: chargeId,
            actionName: "update_custom_charge",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: chargeId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "remove_quotation_custom_charge_atomic") {
        const quoteId = String(args.p_quotation_id);
        const chargeId = String(args.p_charge_id);
        const fp = `${quoteId}|remove_custom_charge|${chargeId}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "remove_custom_charge",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: chargeId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const quote = dbState.quotations.get(quoteId);
          const cc = dbState.customCharges.get(chargeId);
          if (!quote || quote.company_id !== companyId || quote.status !== "draft") {
            throw new Error("Quotation items and charges cannot be modified after quotation status leaves draft.");
          }
          if (!cc || cc.quotation_id !== quoteId) {
            throw new Error("Custom charge not found on this quotation.");
          }
          dbState.customCharges.delete(chargeId);
          const updated = computeSqlEquivalentTotals(quote, "preserve");
          dbState.quotations.set(quoteId, updated);
          const msg = "Custom charge removed.";
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: chargeId,
            actionName: "remove_custom_charge",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: chargeId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "transition_quotation_status_atomic") {
        const quoteId = String(args.p_quotation_id);
        const expectedFrom = String(args.p_expected_from_status);
        const targetStatus = String(args.p_target_status);
        const fp = `${quoteId}|${targetStatus}|${Boolean(args.p_update_review_notes)}|${String(args.p_internal_review_notes ?? "")}|${String(args.p_rejection_reason ?? "")}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          if (targetStatus === "converted") {
            throw new Error("Quotations can only be converted through the atomic project conversion workflow.");
          }
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "transition_status",
            submissionToken: token,
            expectedActorId: dbState.userId,
            expectedQuotationId: quoteId,
            expectedResourceId: quoteId,
            fingerprint: fp,
          });
          if (cached) return cached;
          if (dbState.injectOptimisticRaceOnNextQuoteUpdate) {
            dbState.injectOptimisticRaceOnNextQuoteUpdate = false;
            throw new Error("Quotation status changed concurrently before this update completed.");
          }
          const quote = dbState.quotations.get(quoteId);
          if (!quote || quote.company_id !== companyId) {
            throw new Error("Quotation was not found in your active workspace or you do not have access.");
          }
          if (quote.status !== expectedFrom) {
            throw new Error("Quotation status changed concurrently before this update completed.");
          }
          const synced =
            quote.status === "draft" &&
            (targetStatus === "in_review" || targetStatus === "approved")
              ? computeSqlEquivalentTotals(quote, "preserve")
              : quote;
          const updated: Record<string, unknown> = {
            ...synced,
            status: targetStatus,
            internal_review_notes: args.p_update_review_notes
              ? args.p_internal_review_notes ?? null
              : synced.internal_review_notes,
            rejection_reason:
              targetStatus === "rejected"
                ? args.p_rejection_reason ?? null
                : targetStatus === "draft"
                  ? null
                  : synced.rejection_reason,
          };
          dbState.quotations.set(quoteId, updated);
          const msg = `Quotation moved to ${targetStatus}.`;
          const actMap: Record<string, string> = {
            in_review: "quotation_submitted",
            draft: "quotation_updated",
            approved: "quotation_approved",
            sent: "quotation_sent",
            accepted: "quotation_accepted",
            rejected: "quotation_rejected",
            expired: "quotation_expired",
          };
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: quoteId,
            quotationNumber: String(updated.quotation_number),
            resourceId: quoteId,
            actionName: "transition_status",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: updated.lead_id,
            activityType: actMap[targetStatus] ?? "quotation_updated",
            summary: msg,
          });
          return {
            quotation_id: quoteId,
            quotation_number: updated.quotation_number,
            resource_id: quoteId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      if (fnName === "create_quotation_revision_atomic") {
        const srcId = String(args.p_quotation_id);
        const fp = `${srcId}|create_revision|${String(args.p_revision_reason ?? "").trim()}`;
        const lockKey = token ? `${companyId}:quotation_idempotency:${token}` : null;
        return runAtomicSimulatedTx(lockKey, () => {
          const cached = lookupMockIdempotency({
            companyId,
            actionName: "create_revision",
            submissionToken: token,
            expectedActorId: dbState.userId,
            fingerprint: fp,
          });
          if (cached) return cached;
          const src = dbState.quotations.get(srcId);
          if (!src || src.company_id !== companyId || !src.is_latest_revision) {
            throw new Error("Only the latest revision of a quotation can be revised.");
          }
          dbState.quotations.set(srcId, { ...src, is_latest_revision: false });
          dbState.seqCounter += 1;
          const newId = `99999999-9999-4999-8999-${String(dbState.seqCounter).padStart(12, "0")}`;
          const nextRev = Number(src.revision_number) + 1;
          const newNo = `${src.base_quotation_number}-R${nextRev}`;
          dbState.quotations.set(newId, {
            ...src,
            id: newId,
            parent_quotation_id: src.id,
            quotation_number: newNo,
            revision_number: nextRev,
            is_latest_revision: true,
            status: "draft",
            created_by: dbState.userId,
          });
          for (const li of Array.from(dbState.lineItems.values())) {
            if (li.quotation_id === src.id) {
              dbState.seqCounter += 1;
              const clonedId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
              dbState.lineItems.set(clonedId, {
                ...li,
                id: clonedId,
                quotation_id: newId,
              });
            }
          }
          for (const cc of Array.from(dbState.customCharges.values())) {
            if (cc.quotation_id === src.id) {
              dbState.seqCounter += 1;
              const clonedId = `00000000-0000-4000-8000-${String(dbState.seqCounter).padStart(12, "0")}`;
              dbState.customCharges.set(clonedId, {
                ...cc,
                id: clonedId,
                quotation_id: newId,
              });
            }
          }
          const msg = `Revision ${newNo} created as a draft.`;
          recordMockIdempotencyAndActivity({
            companyId,
            quotationId: newId,
            quotationNumber: newNo,
            resourceId: newId,
            actionName: "create_revision",
            submissionToken: token,
            fingerprint: fp,
            responseMessage: msg,
            leadId: src.lead_id,
            activityType: "quotation_revised",
            summary: msg,
          });
          return {
            quotation_id: newId,
            quotation_number: newNo,
            resource_id: newId,
            already_applied: false,
            response_message: msg,
          };
        });
      }

      throw new Error(`Unexpected RPC: ${fnName}`);
    },
    from(table: string) {
      dbState.queriedTables.push(table);
      const getStore = (): Map<string, Record<string, unknown>> | null => {
        switch (table) {
          case "quotations":
            return dbState.quotations;
          case "quotation_line_items":
            return dbState.lineItems;
          case "quotation_custom_charges":
            return dbState.customCharges;
          case "quotation_revisions":
            return dbState.revisions;
          case "quotation_payment_instructions":
            return dbState.paymentInstructions;
          case "quotation_action_idempotency":
            return dbState.idempotency;
          case "company_product_costs":
            return dbState.productCosts;
          case "company_products":
            return dbState.products;
          case "leads":
            return dbState.leads;
          case "site_surveys":
            return dbState.surveys;
          case "solar_calculations":
            return dbState.calculations;
          default:
            return null;
        }
      };

      const makeFilterBuilder = (
        rowsSupplier: () => Array<Record<string, unknown>>,
        op: "select" | "update" | "delete" = "select",
        updatePayload?: Record<string, unknown>,
        exactCount = false
      ) => {
        const filters: Array<(row: Record<string, unknown>) => boolean> = [];
        let rangeBounds: [number, number] | null = null;
        const builder = {
          eq(col: string, val: unknown) {
            filters.push((r) => r[col] === val);
            return builder;
          },
          in(col: string, vals: unknown[]) {
            filters.push((r) => vals.includes(r[col]));
            return builder;
          },
          or(expr: string) {
            const m = expr.match(/ilike\.%([^%]+)%/);
            const needle = (m?.[1] ?? "").toLowerCase();
            filters.push(
              (r) =>
                !needle ||
                String(r.quotation_number ?? "").toLowerCase().includes(needle) ||
                String(r.title ?? "").toLowerCase().includes(needle) ||
                String(r.customer_name ?? "").toLowerCase().includes(needle)
            );
            return builder;
          },
          order() {
            return builder;
          },
          limit() {
            return builder;
          },
          range(from: number, to: number) {
            rangeBounds = [from, to];
            return builder;
          },
          select(_cols?: string, opts?: { count?: string }) {
            if (opts?.count === "exact") exactCount = true;
            return builder;
          },
          async maybeSingle() {
            const matched = rowsSupplier().filter((r) => filters.every((fn) => fn(r)));
            if (op === "update" && updatePayload) {
              const store = getStore();
              const target = matched[0];
              if (!target || !store) return { data: null, error: null };
              const updated: Record<string, unknown> = { ...target, ...updatePayload };
              store.set(String(target.id), updated);
              return { data: updated, error: null };
            }
            if (op === "delete") {
              const store = getStore();
              const target = matched[0];
              if (!target || !store) return { data: null, error: null };
              store.delete(String(target.id));
              return { data: target, error: null };
            }
            return { data: matched[0] ?? null, error: null };
          },
          async single() {
            const res = await builder.maybeSingle();
            if (!res.data) return { data: null, error: { message: "Not found" } };
            return res;
          },
          then(resolve: (val: unknown) => void) {
            const matched = rowsSupplier().filter((r) => filters.every((fn) => fn(r)));
            if (op === "delete") {
              const store = getStore();
              for (const row of matched) store?.delete(String(row.id));
              resolve({ data: matched, error: null });
              return;
            }
            const sliced = rangeBounds
              ? matched.slice(rangeBounds[0], rangeBounds[1] + 1)
              : matched;
            resolve({
              data: sliced,
              count: exactCount ? matched.length : undefined,
              error: null,
            });
          },
        };
        return builder;
      };

      return {
        select(_cols?: string, opts?: { count?: string }) {
          return makeFilterBuilder(() => {
            if (table === "companies") {
              return [
                {
                  id: dbState.companyId,
                  name: "Alpha Solar Pvt Ltd",
                  business_type: dbState.businessType,
                  logo_url: null,
                  primary_color: "#F59E0B",
                },
              ];
            }
            if (table === "company_business_profiles") {
              return [
                {
                  company_id: dbState.companyId,
                  legal_name: "Alpha Solar Energy Pvt Ltd",
                  gstin: "27AABCU9603R1ZM",
                  registered_address: "12 MG Road",
                  city: "Pune",
                  state: "Maharashtra",
                  pin_code: "411001",
                  contact_email: "quotes@alphasolar.in",
                  contact_phone: "9876543210",
                  signatory_name: "A. Mehta",
                  signatory_designation: "Director",
                },
              ];
            }
            if (table === "company_settings") {
              return [
                {
                  company_id: dbState.companyId,
                  quotation_defaults: {
                    quotation_prefix: "QT",
                    default_validity_days: 15,
                    residential_payment_milestones: [
                      { label: "Booking", percentage: 20 },
                      { label: "Dispatch", percentage: 60 },
                      { label: "Commissioning", percentage: 20 },
                    ],
                  },
                },
              ];
            }
            if (table === "company_memberships") {
              return [
                {
                  company_id: dbState.companyId,
                  user_id: dbState.userId,
                  status: "active",
                  role: dbState.role,
                },
              ];
            }
            if (table === "profiles") {
              return [
                {
                  id: dbState.userId,
                  full_name: "Test User",
                  email: "user@alphasolar.in",
                },
              ];
            }
            if (table === "lead_activities") return dbState.leadActivities;
            const store = getStore();
            return store ? Array.from(store.values()) : [];
          }, "select", undefined, opts?.count === "exact");
        },
        delete() {
          return makeFilterBuilder(
            () => {
              const store = getStore();
              return store ? Array.from(store.values()) : [];
            },
            "delete"
          );
        },
      };
    },
  })),
}));

import {
  addDraftCustomChargeAction,
  addDraftCustomLineItemAction,
  addDraftProductLineItemAction,
  approveQuotationAction,
  createDraftQuotationAction,
  createQuotationRevisionAction,
  deleteDraftQuotationAction,
  expireQuotationAction,
  markQuotationSentAction,
  recordQuotationAcceptedAction,
  recordQuotationRejectedAction,
  removeDraftCustomChargeAction,
  removeDraftLineItemAction,
  returnQuotationToDraftAction,
  submitQuotationForReviewAction,
  updateDraftCustomChargeAction,
  updateDraftLineItemAction,
  updateDraftQuotationHeaderAction,
} from "@/lib/quotations/actions";
import { getQuotationDetail, listCompanyQuotations } from "@/lib/quotations/queries";

const LEAD_A1 = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LEAD_A2 = "22222222-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LEAD_COMPANY_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SURVEY_A1 = "33333333-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SURVEY_A2 = "44444444-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CALC_A1 = "55555555-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROD_PANEL = "66666666-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PROD_COMM = "77777777-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN_1 = "88888888-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN_2 = "99999999-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN_3 = "aaaaaaaa-aaaa-4aaa-8aaa-111111111111";
const TOKEN_4 = "aaaaaaaa-aaaa-4aaa-8aaa-222222222222";
const TOKEN_5 = "aaaaaaaa-aaaa-4aaa-8aaa-333333333333";
const TOKEN_6 = "aaaaaaaa-aaaa-4aaa-8aaa-444444444444";
const TOKEN_7 = "aaaaaaaa-aaaa-4aaa-8aaa-555555555555";

beforeEach(() => {
  dbState.userId = "11111111-1111-4111-8111-111111111111";
  dbState.role = "sales_executive";
  dbState.companyId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  dbState.businessType = "both";
  dbState.queriedTables = [];
  dbState.quotations.clear();
  dbState.lineItems.clear();
  dbState.customCharges.clear();
  dbState.revisions.clear();
  dbState.paymentInstructions.clear();
  dbState.productCosts.clear();
  dbState.idempotency.clear();
  dbState.leadActivities = [];
  dbState.products.clear();
  dbState.leads.clear();
  dbState.surveys.clear();
  dbState.calculations.clear();
  dbState.seqCounter = 0;
  dbState.injectChildInsertError = false;
  dbState.injectHeaderSyncError = false;
  dbState.injectActivityInsertError = false;
  dbState.injectOptimisticRaceOnNextQuoteUpdate = false;
  dbState.inFlightLocks.clear();

  dbState.leads.set(LEAD_A1, {
    id: LEAD_A1,
    company_id: dbState.companyId,
    customer_name: "Ramesh Kulkarni",
    phone: "9876543210",
    email: "ramesh@example.com",
    address: "Baner",
    city: "Pune",
    state: "Maharashtra",
    customer_type: "homeowner",
    requirement_type: "residential",
  });
  dbState.leads.set(LEAD_A2, {
    id: LEAD_A2,
    company_id: dbState.companyId,
    customer_name: "Meera Textiles Pvt Ltd",
    phone: "9876500000",
    email: "meera@example.com",
    address: "MIDC",
    city: "Pune",
    state: "Maharashtra",
    customer_type: "industrial",
    requirement_type: "commercial",
    gst_number: "27AAACM1234F1Z5",
  });
  dbState.leads.set(LEAD_COMPANY_B, {
    id: LEAD_COMPANY_B,
    company_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    customer_name: "Beta Lead",
    phone: "9999999999",
  });

  dbState.surveys.set(SURVEY_A1, {
    id: SURVEY_A1,
    company_id: dbState.companyId,
    lead_id: LEAD_A1,
    status: "completed",
    site_address: "Baner Road",
    available_roof_area_sqft: 600,
    sanctioned_load_kw: 5,
  });
  dbState.surveys.set(SURVEY_A2, {
    id: SURVEY_A2,
    company_id: dbState.companyId,
    lead_id: LEAD_A2,
    status: "completed",
    site_address: "MIDC Plot 4",
  });

  dbState.calculations.set(CALC_A1, {
    id: CALC_A1,
    company_id: dbState.companyId,
    lead_id: LEAD_A1,
    survey_id: SURVEY_A1,
    segment: "residential",
    title: "5kW Baseline",
    inputs: { monthlyBill: 4500 },
    assumptions: { tariff: 8 },
    outputs: { sizing: { recommendedSystemKw: 5 } },
    created_at: "2026-12-09T00:00:00Z",
  });

  dbState.products.set(PROD_PANEL, {
    id: PROD_PANEL,
    company_id: dbState.companyId,
    name: "550W Mono PERC Panel",
    sku: "PNL-550",
    category: "solar_panel",
    brand: "Swaffy",
    model_number: "SW550",
    description: "25-year linear output warranty",
    unit_of_measure: "panel",
    segment_compatibility: "residential",
    specifications: { wattage: 550 },
    is_available: true,
    is_archived: false,
    selling_price_inr: 18000,
    gst_rate_pct: 12,
    default_discount_pct: 5,
    min_selling_price_inr: 16500,
  });

  dbState.products.set(PROD_COMM, {
    id: PROD_COMM,
    company_id: dbState.companyId,
    name: "50kW Commercial Inverter",
    sku: "INV-50K",
    category: "on_grid_inverter",
    brand: "Swaffy",
    model_number: "SW50K",
    description: "3-phase HT commercial inverter",
    unit_of_measure: "unit",
    segment_compatibility: "commercial",
    specifications: { rated_kw: 50 },
    is_available: true,
    is_archived: false,
    selling_price_inr: 180000,
    gst_rate_pct: 18,
    default_discount_pct: 0,
    min_selling_price_inr: 170000,
  });

  dbState.productCosts.set("cost-1", {
    company_product_id: PROD_PANEL,
    company_id: dbState.companyId,
    purchase_cost_inr: 12500,
    internal_pricing_notes: "Confidential supplier rate",
  });
});

describe("Migration 0013 — Static SQL Contract & Lock-Order Verification", () => {
  it("defines company-scoped quotation_action_idempotency and strictly SECURITY INVOKER atomic RPCs", () => {
    expect(MIGRATION_0013).toContain(
      "CREATE TABLE IF NOT EXISTS public.quotation_action_idempotency"
    );
    expect(MIGRATION_0013).toContain(
      "UNIQUE (company_id, action_name, submission_token)"
    );
    expect(MIGRATION_0013).toContain(
      "ALTER TABLE public.quotation_action_idempotency ENABLE ROW LEVEL SECURITY;"
    );
    expect(MIGRATION_0013).toContain(
      "GRANT SELECT, INSERT ON public.quotation_action_idempotency TO authenticated;"
    );
    expect(MIGRATION_0013).not.toMatch(/SECURITY DEFINER/i);
    expect(MIGRATION_0013).not.toContain("company_product_costs");

    for (const rpcName of [
      "public.create_draft_quotation_atomic",
      "public.update_draft_quotation_header_atomic",
      "public.add_quotation_line_item_atomic",
      "public.update_quotation_line_item_atomic",
      "public.remove_quotation_line_item_atomic",
      "public.add_quotation_custom_charge_atomic",
      "public.update_quotation_custom_charge_atomic",
      "public.remove_quotation_custom_charge_atomic",
      "public.transition_quotation_status_atomic",
      "public.create_quotation_revision_atomic",
    ]) {
      expect(MIGRATION_0013).toContain(`CREATE OR REPLACE FUNCTION ${rpcName}`);
      expect(MIGRATION_0013).toContain(`GRANT EXECUTE ON FUNCTION ${rpcName}`);
    }
  });
});

describe("Stage 4.2.4 Mocked Server Actions — Atomic Draft Creation, Rollback & Idempotency", () => {
  it("creates draft quotation via atomic RPC, supports concurrent & sequential retries, and rolls back on child/sync/activity failure", async () => {
    const res = await createDraftQuotationAction({
      leadId: LEAD_A1,
      siteSurveyId: SURVEY_A1,
      solarCalculationId: CALC_A1,
      segment: "residential",
      title: "5 kW Rooftop System",
      taxMode: "intra_state_cgst_sgst",
      indicativeSubsidyInr: 78000,
      productLineItems: [{ companyProductId: PROD_PANEL, quantity: 10, discountPct: 5 }],
      customCharges: [
        {
          chargeCategory: "installation",
          name: "Mounting & Cabling",
          quantity: 1,
          unitPriceInr: 10000,
          discountPct: 0,
          taxRatePct: 18,
        },
      ],
      submissionToken: TOKEN_1,
      companyId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      grandTotalInr: 1,
    });

    expect(res.status).toBe("ok");
    if (res.status !== "ok" || !res.id) throw new Error("Expected ok");
    const saved = dbState.quotations.get(res.id)!;
    expect(saved.grand_total_inr).toBe(203320);
    expect(saved.advance_amount_inr).toBe(40664);
    expect(dbState.leadActivities).toHaveLength(1);

    // Parallel retries with the same submissionToken must execute once
    const [retryA, retryB] = await Promise.all([
      createDraftQuotationAction({
        leadId: LEAD_A1,
        segment: "residential",
        title: "5 kW Rooftop System",
        submissionToken: TOKEN_2,
        productLineItems: [{ companyProductId: PROD_PANEL, quantity: 1 }],
      }),
      createDraftQuotationAction({
        leadId: LEAD_A1,
        segment: "residential",
        title: "5 kW Rooftop System",
        submissionToken: TOKEN_2,
        productLineItems: [{ companyProductId: PROD_PANEL, quantity: 1 }],
      }),
    ]);
    expect(retryA.status).toBe("ok");
    expect(retryB.status).toBe("ok");
    if (retryA.status === "ok" && retryB.status === "ok") {
      expect(retryA.id).toBe(retryB.id);
    }
    expect(dbState.quotations.size).toBe(2);
    expect(dbState.leadActivities).toHaveLength(2);

    // Child insert failure rolls back parent quotation & activities atomically
    dbState.injectChildInsertError = true;
    const childFail = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Failing Child Insert",
      productLineItems: [{ companyProductId: PROD_PANEL, quantity: 2 }],
      submissionToken: TOKEN_3,
    });
    expect(childFail.status).toBe("error");
    expect(dbState.quotations.size).toBe(2);
    expect(dbState.leadActivities).toHaveLength(2);
    dbState.injectChildInsertError = false;

    // Activity insert failure rolls back entire draft creation atomically (MEDIUM-2)
    dbState.injectActivityInsertError = true;
    const actFail = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Failing Activity Log",
      productLineItems: [{ companyProductId: PROD_PANEL, quantity: 2 }],
      submissionToken: TOKEN_4,
    });
    expect(actFail.status).toBe("error");
    expect(dbState.quotations.size).toBe(2);
    expect(dbState.leadActivities).toHaveLength(2);
    expect(dbState.idempotency.has(`${dbState.companyId}:${TOKEN_4}`)).toBe(false);
    dbState.injectActivityInsertError = false;
  });

  it("rejects cross-company leads, mismatched survey links, and unauthorized roles", async () => {
    const crossCompany = await createDraftQuotationAction({
      leadId: LEAD_COMPANY_B,
      segment: "residential",
      title: "Cross-Tenant",
    });
    expect(crossCompany.status).toBe("error");

    const mismatchedSurvey = await createDraftQuotationAction({
      leadId: LEAD_A1,
      siteSurveyId: SURVEY_A2,
      segment: "residential",
      title: "Mismatched Survey",
    });
    expect(mismatchedSurvey.status).toBe("error");

    dbState.role = "surveyor";
    expect(
      (await createDraftQuotationAction({
        leadId: LEAD_A1,
        segment: "residential",
        title: "Surveyor Draft",
      })).status
    ).toBe("error");
  });
});

describe("Stage 4.2.4 Mocked Server Actions — Child CRUD, Header Update, Custom Advance & Idempotency", () => {
  it("supports custom items, updates, removals, header updates, atomic rollback on sync error, retry idempotency, and custom advance preservation", async () => {
    // Create draft WITH configured 20% milestone AND an explicit custom advance of ₹50,000
    const created = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Custom Advance Draft",
      advanceAmountInr: 50000,
      productLineItems: [{ companyProductId: PROD_PANEL, quantity: 5 }], // 5 * 18,000 * 0.95 * 1.12 = 95,760
    });
    expect(created.status).toBe("ok");
    if (created.status !== "ok" || !created.id) throw new Error("Expected ok");
    const quoteId = created.id;
    expect(dbState.quotations.get(quoteId)?.advance_amount_inr).toBe(50000);

    // Add custom line item (with idempotent retry returning same line item UUID)
    const addCustom1 = await addDraftCustomLineItemAction({
      quotationId: quoteId,
      item: {
        productName: "AC/DC Earthing & LA Kit",
        unitOfMeasure: "kit",
        quantity: 1,
        unitSellingPriceInr: 10000,
        discountPct: 0,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_1,
    });
    const addCustomRetry = await addDraftCustomLineItemAction({
      quotationId: quoteId,
      item: {
        productName: "AC/DC Earthing & LA Kit",
        unitOfMeasure: "kit",
        quantity: 1,
        unitSellingPriceInr: 10000,
        discountPct: 0,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_1,
    });
    expect(addCustom1.status).toBe("ok");
    expect(addCustomRetry.status).toBe("ok");
    if (addCustom1.status === "ok" && addCustomRetry.status === "ok") {
      expect(addCustom1.id).toBeTruthy();
      expect(addCustomRetry.id).toBe(addCustom1.id);
    }
    // Custom advance of ₹50,000 MUST be preserved after line item addition (MEDIUM-1 #5/#6)
    expect(dbState.quotations.get(quoteId)?.advance_amount_inr).toBe(50000);

    // Header update omitting `advanceAmountInr` preserves ₹50,000 custom advance
    const headerRes = await updateDraftQuotationHeaderAction({
      quotationId: quoteId,
      segment: "residential",
      title: "Custom Advance Draft Renamed",
      taxMode: "intra_state_cgst_sgst",
      submissionToken: TOKEN_2,
    });
    expect(headerRes.status).toBe("ok");
    expect(dbState.quotations.get(quoteId)?.title).toBe("Custom Advance Draft Renamed");
    expect(dbState.quotations.get(quoteId)?.advance_amount_inr).toBe(50000);

    // Simulated header sync error rolls back updateDraftLineItemAction cleanly
    if (addCustom1.status !== "ok" || !addCustom1.id) throw new Error("Missing ID");
    const customLineId = addCustom1.id;
    const prevGrandTotal = dbState.quotations.get(quoteId)?.grand_total_inr;
    dbState.injectHeaderSyncError = true;
    const failedLineUpdate = await updateDraftLineItemAction({
      quotationId: quoteId,
      lineItemId: customLineId,
      quantity: 3,
      submissionToken: TOKEN_3,
    });
    expect(failedLineUpdate.status).toBe("error");
    expect(dbState.lineItems.get(customLineId)?.quantity).toBe(1);
    expect(dbState.quotations.get(quoteId)?.grand_total_inr).toBe(prevGrandTotal);
    dbState.injectHeaderSyncError = false;

    // Valid updateDraftLineItemAction + exact retry idempotency + mismatched payload rejection (NEW-02)
    const updateLine1 = await updateDraftLineItemAction({
      quotationId: quoteId,
      lineItemId: customLineId,
      quantity: 2,
      submissionToken: TOKEN_3,
    });
    const updateLineRetry = await updateDraftLineItemAction({
      quotationId: quoteId,
      lineItemId: customLineId,
      quantity: 2,
      submissionToken: TOKEN_3,
    });
    const updateLineTampered = await updateDraftLineItemAction({
      quotationId: quoteId,
      lineItemId: customLineId,
      quantity: 99,
      submissionToken: TOKEN_3,
    });
    expect(updateLine1.status).toBe("ok");
    expect(updateLineRetry.status).toBe("ok");
    expect(updateLineTampered.status).toBe("error");
    expect(dbState.lineItems.get(customLineId)?.quantity).toBe(2);
    expect(dbState.quotations.get(quoteId)?.advance_amount_inr).toBe(50000);

    // Custom charge add + update + remove with exact retry idempotency & mismatch rejection
    const addedCharge = await addDraftCustomChargeAction({
      quotationId: quoteId,
      charge: {
        chargeCategory: "commissioning",
        name: "CEIG Inspection",
        quantity: 1,
        unitPriceInr: 10000,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_4,
    });
    expect(addedCharge.status).toBe("ok");
    if (addedCharge.status !== "ok" || !addedCharge.id) throw new Error("Expected ok");
    const chargeId = addedCharge.id;

    const updatedCharge = await updateDraftCustomChargeAction({
      quotationId: quoteId,
      chargeId,
      charge: {
        chargeCategory: "commissioning",
        name: "CEIG Express Inspection",
        quantity: 1,
        unitPriceInr: 12000,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_5,
    });
    const updatedChargeRetry = await updateDraftCustomChargeAction({
      quotationId: quoteId,
      chargeId,
      charge: {
        chargeCategory: "commissioning",
        name: "CEIG Express Inspection",
        quantity: 1,
        unitPriceInr: 12000,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_5,
    });
    const updatedChargeTampered = await updateDraftCustomChargeAction({
      quotationId: quoteId,
      chargeId,
      charge: {
        chargeCategory: "commissioning",
        name: "Different",
        quantity: 5,
        unitPriceInr: 99999,
        taxRatePct: 18,
      },
      submissionToken: TOKEN_5,
    });
    expect(updatedCharge.status).toBe("ok");
    expect(updatedChargeRetry.status).toBe("ok");
    expect(updatedChargeTampered.status).toBe("error");
    expect(dbState.customCharges.get(chargeId)?.unit_price_inr).toBe(12000);

    const removedCharge = await removeDraftCustomChargeAction({
      quotationId: quoteId,
      rowId: chargeId,
      submissionToken: TOKEN_6,
    });
    const removedChargeRetry = await removeDraftCustomChargeAction({
      quotationId: quoteId,
      rowId: chargeId,
      submissionToken: TOKEN_6,
    });
    expect(removedCharge.status).toBe("ok");
    expect(removedChargeRetry.status).toBe("ok");
    expect(dbState.customCharges.has(chargeId)).toBe(false);

    // removeDraftLineItemAction + retry idempotency
    const removedLine = await removeDraftLineItemAction({
      quotationId: quoteId,
      rowId: customLineId,
      submissionToken: TOKEN_7,
    });
    const removedLineRetry = await removeDraftLineItemAction({
      quotationId: quoteId,
      rowId: customLineId,
      submissionToken: TOKEN_7,
    });
    expect(removedLine.status).toBe("ok");
    expect(removedLineRetry.status).toBe("ok");
    expect(dbState.lineItems.has(customLineId)).toBe(false);
    expect(dbState.quotations.get(quoteId)?.advance_amount_inr).toBe(50000);
  });
});

describe("Stage 4.2.4 Mocked Lifecycle Transitions, Revisions, Negative Margin & Privacy", () => {
  it("enforces full lifecycle transitions (return to draft, in_review->approved product revalidation, accept, reject, expire) & revisions", async () => {
    const created = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Lifecycle Test Quote",
      validUntil: "2099-12-31",
    });
    if (created.status !== "ok" || !created.id) throw new Error("Expected ok");
    const quoteId = created.id;

    expect((await submitQuotationForReviewAction({ quotationId: quoteId })).status).toBe("error");

    await addDraftProductLineItemAction({
      quotationId: quoteId,
      item: { companyProductId: PROD_PANEL, quantity: 5 },
    });

    // Submit & retry submit (idempotent even after status moved to in_review)
    const sub1 = await submitQuotationForReviewAction({
      quotationId: quoteId,
      submissionToken: TOKEN_1,
    });
    const subRetry = await submitQuotationForReviewAction({
      quotationId: quoteId,
      submissionToken: TOKEN_1,
    });
    expect(sub1.status).toBe("ok");
    expect(subRetry.status).toBe("ok");
    expect(dbState.quotations.get(quoteId)?.status).toBe("in_review");

    // Product archived while quotation is in `in_review` blocks `in_review -> approved` (LOW-1)
    dbState.role = "sales_manager";
    const panel = dbState.products.get(PROD_PANEL)!;
    dbState.products.set(PROD_PANEL, { ...panel, is_archived: true });
    const blockedApprove = await approveQuotationAction({ quotationId: quoteId });
    expect(blockedApprove.status).toBe("error");
    if (blockedApprove.status === "error") {
      expect(blockedApprove.message).toContain("archived");
    }
    dbState.products.set(PROD_PANEL, { ...panel, is_archived: false });

    // Return to draft (in_review -> draft), then resubmit & approve
    expect(
      (
        await returnQuotationToDraftAction({
          quotationId: quoteId,
          internalReviewNotes: "Add earthing item",
        })
      ).status
    ).toBe("ok");
    expect(dbState.quotations.get(quoteId)?.status).toBe("draft");

    expect((await submitQuotationForReviewAction({ quotationId: quoteId })).status).toBe("ok");

    dbState.injectOptimisticRaceOnNextQuoteUpdate = true;
    expect((await approveQuotationAction({ quotationId: quoteId })).status).toBe("error");

    expect((await approveQuotationAction({ quotationId: quoteId })).status).toBe("ok");
    expect((await markQuotationSentAction({ quotationId: quoteId })).status).toBe("ok");
    expect((await recordQuotationAcceptedAction({ quotationId: quoteId })).status).toBe("ok");
    expect(dbState.quotations.get(quoteId)?.status).toBe("accepted");

    // Test reject & expire on a second quote + revision retry idempotency
    const q2 = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Second Quote",
      validUntil: "2099-12-31",
      productLineItems: [{ companyProductId: PROD_PANEL, quantity: 3 }],
    });
    if (q2.status !== "ok" || !q2.id) throw new Error("Expected ok");
    expect((await approveQuotationAction({ quotationId: q2.id })).status).toBe("ok");
    expect((await expireQuotationAction({ quotationId: q2.id })).status).toBe("ok");
    expect(dbState.quotations.get(q2.id)?.status).toBe("expired");

    // Create revision R2 from expired R1 with idempotent retry even after R1.is_latest_revision === false
    dbState.role = "sales_executive";
    const rev1 = await createQuotationRevisionAction({
      quotationId: q2.id,
      revisionReason: "Extend quote validity",
      submissionToken: TOKEN_2,
    });
    const revRetry = await createQuotationRevisionAction({
      quotationId: q2.id,
      revisionReason: "Extend quote validity",
      submissionToken: TOKEN_2,
    });
    expect(rev1.status).toBe("ok");
    expect(revRetry.status).toBe("ok");
    if (rev1.status === "ok" && revRetry.status === "ok") {
      expect(revRetry.id).toBe(rev1.id);
    }

    // Reject flow on R2
    if (rev1.status !== "ok" || !rev1.id) throw new Error("Expected ok");
    dbState.role = "sales_manager";
    expect((await approveQuotationAction({ quotationId: rev1.id })).status).toBe("ok");
    expect((await markQuotationSentAction({ quotationId: rev1.id })).status).toBe("ok");
    expect(
      (
        await recordQuotationRejectedAction({
          quotationId: rev1.id,
          rejectionReason: "Customer delayed purchase",
        })
      ).status
    ).toBe("ok");
  });

  it("handles negative gross profit safely in getQuotationDetail without crashing and isolates costs/banking (HIGH-1)", async () => {
    // Manager creates below-cost promotional quotation (cost ₹12,500 vs selling ₹10,000, no min floor)
    dbState.products.set(PROD_PANEL, {
      ...dbState.products.get(PROD_PANEL)!,
      min_selling_price_inr: null,
    });
    dbState.role = "sales_manager";
    const created = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Below Cost Promo Quote",
      productLineItems: [
        {
          companyProductId: PROD_PANEL,
          quantity: 10,
          unitSellingPriceInr: 10000,
          discountPct: 0,
        },
      ],
    });
    if (created.status !== "ok" || !created.id) throw new Error("Expected ok");
    const quoteId = created.id;

    await approveQuotationAction({ quotationId: quoteId });
    dbState.paymentInstructions.set(quoteId, {
      quotation_id: quoteId,
      company_id: dbState.companyId,
      bank_account_number: "9988776655",
      bank_ifsc_code: "HDFC0001234",
    });

    // Authorized cost-viewing role (`owner` / `finance`) opens negative-margin quote without throwing
    // Selling = 10 * 10,000 = 100,000; Cost = 10 * 12,500 = 125,000 => Profit = -25,000 (-25% margin, -20% markup)
    const finView = await getQuotationDetail(
      {
        userId: dbState.userId,
        companyId: dbState.companyId,
        role: "finance",
        status: "active",
      },
      quoteId
    );
    expect(finView).not.toBeNull();
    expect(finView?.confidentialMarginSummary?.totalTaxableSellingInr).toBe(100000);
    expect(finView?.confidentialMarginSummary?.totalPurchaseCostInr).toBe(125000);
    expect(finView?.confidentialMarginSummary?.grossProfitInr).toBe(-25000);
    expect(finView?.confidentialMarginSummary?.grossMarginPct).toBe(-25);
    expect(finView?.confidentialMarginSummary?.markupPct).toBe(-20);
    expect(finView?.paymentInstructions?.bank_account_number).toBe("9988776655");

    // Sales manager never touches cost or payment instruction tables
    dbState.queriedTables = [];
    const mgrView = await getQuotationDetail(
      {
        userId: dbState.userId,
        companyId: dbState.companyId,
        role: "sales_manager",
        status: "active",
      },
      quoteId
    );
    expect(mgrView?.confidentialMarginSummary).toBeNull();
    expect(mgrView?.paymentInstructions).toBeNull();
    expect(dbState.queriedTables).not.toContain("company_product_costs");
    expect(dbState.queriedTables).not.toContain("quotation_payment_instructions");

    const listRes = await listCompanyQuotations(
      {
        userId: dbState.userId,
        companyId: dbState.companyId,
        role: "sales_manager",
        status: "active",
      },
      { segment: "residential", status: "approved", page: 1, pageSize: 10 }
    );
    expect(listRes.totalCount).toBe(1);
    expect(listRes.items[0]?.id).toBe(quoteId);
  });

  it("allows deleting unrevised drafts cleanly", async () => {
    const created = await createDraftQuotationAction({
      leadId: LEAD_A1,
      segment: "residential",
      title: "Disposable Draft",
    });
    if (created.status !== "ok" || !created.id) throw new Error("Expected ok");

    const delRes = await deleteDraftQuotationAction(created.id);
    expect(delRes.status).toBe("ok");
    expect(dbState.quotations.has(created.id)).toBe(false);
  });
});
