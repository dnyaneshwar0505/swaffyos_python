import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import type {
  Database,
  LeadActivityType,
  Tables,
  TablesInsert,
  TablesUpdate,
} from "@/types/database";

const MIGRATION_0012 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261209000012_quotations_core.sql"
  ),
  "utf8"
);

const VERIFICATION_SQL_0012 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "./security/quotations_0012_verification.sql"
  ),
  "utf8"
);

/**
 * NOTE ON TEST SCOPE:
 * These are static SQL invariant, TypeScript contract, and RBAC-alignment
 * checks verifying Migration 0012 and `src/types/database.ts`.
 * Live PostgreSQL / RLS / concurrency verification requires executing
 * `tests/security/quotations_0012_verification.sql` against a running Postgres /
 * Supabase instance with migrations 0001–0012 applied (NOT executed here).
 */
describe("Stage 4.2.3 migration 0012 table creation & tenant isolation", () => {
  it("creates all six public quotation tables scoped by company_id with RLS and least-privilege revokes", () => {
    for (const tableName of [
      "public.company_quotation_counters",
      "public.quotations",
      "public.quotation_payment_instructions",
      "public.quotation_line_items",
      "public.quotation_custom_charges",
      "public.quotation_revisions",
    ]) {
      expect(MIGRATION_0012).toContain(`CREATE TABLE IF NOT EXISTS ${tableName}`);
      expect(MIGRATION_0012).toContain(
        `ALTER TABLE ${tableName} ENABLE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0012).toContain(
        `REVOKE ALL ON ${tableName} FROM PUBLIC, anon, authenticated;`
      );
    }

    expect(MIGRATION_0012).toContain(
      "company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE TABLE IF NOT EXISTS private.revision_tx_locks"
    );
    expect(MIGRATION_0012).toContain(
      "REVOKE ALL ON TABLE private.revision_tx_locks FROM PUBLIC, anon, authenticated;"
    );
  });

  it("enforces same-company composite foreign keys and ON DELETE RESTRICT retention (HIGH-3)", () => {
    expect(MIGRATION_0012).toContain(
      "FOREIGN KEY (company_id, parent_quotation_id)\n    REFERENCES public.quotations(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).toContain(
      "FOREIGN KEY (company_id, lead_id)\n    REFERENCES public.leads(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).toContain(
      "FOREIGN KEY (company_id, site_survey_id)\n    REFERENCES public.site_surveys(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).toContain(
      "FOREIGN KEY (company_id, solar_calculation_id)\n    REFERENCES public.solar_calculations(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).toContain(
      "FOREIGN KEY (company_id, company_product_id)\n    REFERENCES public.company_products(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0012).not.toMatch(/ON DELETE SET NULL \((lead_id|site_survey_id|solar_calculation_id|company_product_id)\)/);
  });

  it("rejects cross-company lead, survey, calculation, parent, and product links inside guard triggers", () => {
    expect(MIGRATION_0012).toContain(
      "Linked lead does not belong to this company."
    );
    expect(MIGRATION_0012).toContain(
      "Linked site survey does not belong to this company."
    );
    expect(MIGRATION_0012).toContain(
      "Linked site survey does not belong to the selected lead."
    );
    expect(MIGRATION_0012).toContain(
      "Linked solar calculation does not belong to this company."
    );
    expect(MIGRATION_0012).toContain(
      "Linked solar calculation belongs to a different lead."
    );
    expect(MIGRATION_0012).toContain(
      "Linked solar calculation belongs to a different site survey."
    );
    expect(MIGRATION_0012).toContain(
      "Parent quotation does not belong to this company."
    );
    expect(MIGRATION_0012).toContain(
      "Linked product does not belong to this company."
    );
  });
});

describe("Stage 4.2.3 HIGH-1 confidential banking separation", () => {
  it("excludes payment_instructions_snapshot from public.quotations and isolates banking instructions to owner, company_admin, and finance", () => {
    expect(MIGRATION_0012).not.toContain("payment_instructions_snapshot");
    expect(MIGRATION_0012).toContain(
      "CREATE TABLE IF NOT EXISTS public.quotation_payment_instructions"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE POLICY quotation_payment_instructions_select_finance"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE POLICY quotation_payment_instructions_insert_finance"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE POLICY quotation_payment_instructions_update_finance"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE POLICY quotation_payment_instructions_delete_finance"
    );
    expect(MIGRATION_0012).toContain(
      "Payment bank instructions can only be attached or updated while a quotation is in approved status."
    );
  });
});

describe("Stage 4.2.3 numbering, revisions, audit locks & lineage protection (HIGH-2, MEDIUM-1, MEDIUM-2, LOW-1, LOW-2, LOW-4)", () => {
  it("enforces atomic per-company quotation number allocation and uniqueness constraints", () => {
    expect(MIGRATION_0012).toContain(
      "CREATE OR REPLACE FUNCTION private.allocate_quotation_number(_company_id uuid)"
    );
    expect(MIGRATION_0012).toContain(
      "ON CONFLICT (company_id) DO UPDATE\n  SET last_sequence = public.company_quotation_counters.last_sequence + 1"
    );
    expect(MIGRATION_0012).toContain(
      "REVOKE ALL ON FUNCTION private.allocate_quotation_number(uuid) FROM PUBLIC;"
    );
    expect(MIGRATION_0012).toContain(
      "GRANT SELECT ON public.company_quotation_counters TO authenticated;"
    );
    expect(MIGRATION_0012).not.toMatch(
      /GRANT (INSERT|UPDATE|DELETE) ON public\.company_quotation_counters/
    );
    expect(MIGRATION_0012).toContain(
      "CONSTRAINT quotations_company_number_unique UNIQUE (company_id, quotation_number)"
    );
  });

  it("blocks direct INSERT/UPDATE/DELETE on quotation_revisions and removes ON CONFLICT DO NOTHING archival bypass (MEDIUM-1)", () => {
    expect(MIGRATION_0012).toContain(
      "GRANT SELECT ON public.quotation_revisions TO authenticated;"
    );
    expect(MIGRATION_0012).not.toMatch(
      /GRANT .*?(INSERT|UPDATE|DELETE).*? ON public\.quotation_revisions/
    );
    expect(MIGRATION_0012).not.toContain("quotation_revisions_insert_scoped");
    expect(MIGRATION_0012).not.toContain(
      "ON CONFLICT (company_id, quotation_id, revision_number) DO NOTHING"
    );
    expect(MIGRATION_0012).toContain(
      "Historical quotation revisions are immutable and cannot be modified or deleted."
    );
  });

  it("protects is_latest_revision and parent_quotation_id via txid-locked revision flow, deferred invariant, and draft R2 deletion recovery (MEDIUM-2)", () => {
    expect(MIGRATION_0012).toContain("AND parent_quotation_id IS NULL");
    expect(MIGRATION_0012).toContain(
      "Child revisions can only be created through the quotation revision workflow."
    );
    expect(MIGRATION_0012).toContain(
      "Quotation latest-revision marker cannot be modified directly."
    );
    expect(MIGRATION_0012).toContain(
      "CREATE CONSTRAINT TRIGGER trg_quotations_revision_invariant"
    );
    expect(MIGRATION_0012).toContain("DEFERRABLE INITIALLY DEFERRED");
    expect(MIGRATION_0012).toContain(
      "CREATE TRIGGER trg_quotations_after_delete"
    );
    expect(MIGRATION_0012).toContain(
      "private.restore_parent_latest_revision_after_delete()"
    );
    expect(MIGRATION_0012).toContain(
      "CREATE OR REPLACE FUNCTION private.execute_quotation_revision("
    );
    expect(MIGRATION_0012).toContain(
      "CREATE OR REPLACE FUNCTION public.create_quotation_revision("
    );
    expect(MIGRATION_0012).toContain("SECURITY INVOKER");
  });

  it("locks all 16 lifecycle audit/conversion fields, removes COALESCE timestamp spoofing, and resets submitted_for_review_* on return to draft (HIGH-2, LOW-1, LOW-2, LOW-3)", () => {
    expect(MIGRATION_0012).toContain(
      "Lifecycle audit, rejection, and conversion fields cannot be supplied on quotation creation."
    );
    expect(MIGRATION_0012).toContain(
      "Lifecycle audit, rejection, and conversion fields cannot be modified directly."
    );
    expect(MIGRATION_0012).not.toMatch(
      /COALESCE\(NEW\.(submitted_for_review_at|customer_responded_at|issue_date),/
    );
    expect(MIGRATION_0012).toContain("NEW.submitted_for_review_at := NULL;");
    expect(MIGRATION_0012).toContain("NEW.submitted_for_review_by := NULL;");
    expect(MIGRATION_0012).toContain("NEW.created_at := pg_catalog.now();");
    expect(MIGRATION_0012).toContain(
      "Only owners, company admins, or sales managers can reassign quotations to another team member."
    );
  });

  it("includes full non-confidential technical, linkage, commercial, and narrative fields in revision snapshots (LOW-4)", () => {
    for (const field of [
      "'lead_id', v_src.lead_id",
      "'site_survey_id', v_src.site_survey_id",
      "'solar_calculation_id', v_src.solar_calculation_id",
      "'system_capacity_kw', v_src.system_capacity_kw",
      "'panel_summary', v_src.panel_summary",
      "'inverter_summary', v_src.inverter_summary",
      "'estimated_monthly_generation_kwh', v_src.estimated_monthly_generation_kwh",
      "'estimated_annual_generation_kwh', v_src.estimated_annual_generation_kwh",
      "'advance_amount_inr', v_src.advance_amount_inr",
      "'balance_amount_inr', v_src.balance_amount_inr",
      "'customer_notes', v_src.customer_notes",
      "'terms_and_conditions', v_src.terms_and_conditions",
      "'footer_text', v_src.footer_text",
      "'submitted_for_review_at', v_src.submitted_for_review_at",
      "'submitted_for_review_by', v_src.submitted_for_review_by",
      "'created_by', v_src.created_by",
      "'created_at', v_src.created_at",
      "'payment_milestones_snapshot', v_src.payment_milestones_snapshot",
    ]) {
      expect(MIGRATION_0012).toContain(field);
    }
  });
});

describe("Stage 4.2.3 financial reconciliation, product eligibility & JSONB protection (MEDIUM-3, MEDIUM-4, LOW-3)", () => {
  it("enforces header-to-child reconciliation, non-empty BOM, discount_pct consistency, and symmetric intra-state CGST/SGST split", () => {
    expect(MIGRATION_0012).toContain(
      "Empty quotations with no line items or custom charges cannot be submitted, approved, or sent."
    );
    expect(MIGRATION_0012).toContain(
      "Quotation header totals do not reconcile with line items and custom charges."
    );
    expect(MIGRATION_0012).toContain(
      "CONSTRAINT quotation_line_items_discount_amt_consistency_chk"
    );
    expect(MIGRATION_0012).toContain(
      "CONSTRAINT quotation_custom_charges_discount_amt_consistency_chk"
    );
    expect(MIGRATION_0012).toContain(
      "pg_catalog.abs(cgst_inr - sgst_inr) <= 0.01"
    );
    expect(MIGRATION_0012).toContain(
      "CONSTRAINT quotations_commercial_no_subsidy_chk"
    );
  });

  it("enforces active, available, segment-compatible, min-selling-price, and role-locked pricing rules on quotation_line_items", () => {
    expect(MIGRATION_0012).toContain(
      "Product-sourced line items must reference an active company product."
    );
    expect(MIGRATION_0012).toContain(
      "Archived company products cannot be newly added to quotations."
    );
    expect(MIGRATION_0012).toContain(
      "Unavailable company products cannot be added to quotations."
    );
    expect(MIGRATION_0012).toContain(
      "Selected company product is not compatible with quotation segment (%)."
    );
    expect(MIGRATION_0012).toContain(
      "Product selling price cannot be below the configured minimum selling price."
    );
    expect(MIGRATION_0012).toContain(
      "Only owners, company admins, or sales managers may override catalogue unit pricing, tax rate, or default discount limits."
    );
  });

  it("revalidates linked products at draft/in_review transitions with parent FOR UPDATE and company_products FOR SHARE without locking line items (HIGH-1, M-1)", () => {
    expect(MIGRATION_0012).toContain(
      "PERFORM 1\n      FROM public.quotations q\n      WHERE q.company_id = NEW.company_id\n        AND q.id = NEW.id\n      FOR UPDATE;"
    );
    expect(MIGRATION_0012).toContain(
      "IF OLD.status IN ('draft', 'in_review')\n         AND NEW.status IN ('in_review', 'approved') THEN"
    );
    expect(MIGRATION_0012).toContain(
      "ORDER BY li.company_product_id, li.id\n        LOOP"
    );
    expect(MIGRATION_0012).not.toContain(
      "ORDER BY li.company_product_id, li.id\n          FOR SHARE"
    );
    expect(MIGRATION_0012).toContain(
      "FROM public.company_products cp\n          WHERE cp.company_id = NEW.company_id\n            AND cp.id = v_li_prod.company_product_id\n          FOR SHARE;"
    );

    const parentLockIdx = MIGRATION_0012.indexOf("FROM public.quotations q\n      WHERE q.company_id = NEW.company_id\n        AND q.id = NEW.id\n      FOR UPDATE;");
    const childSumIdx = MIGRATION_0012.indexOf("FROM public.quotation_line_items li\n      WHERE li.company_id = NEW.company_id");
    expect(parentLockIdx).toBeGreaterThan(-1);
    expect(childSumIdx).toBeGreaterThan(parentLockIdx);
  });

  it("serializes child INSERT via FOR SHARE, child UPDATE/DELETE via FOR SHARE NOWAIT, and payment instructions against lifecycle transitions (MEDIUM-1, LOW-2)", () => {
    expect(MIGRATION_0012).toContain(
      "IF NEW.company_id IS DISTINCT FROM OLD.company_id\n       OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id THEN\n      RAISE EXCEPTION 'Quotation item ownership cannot be reassigned.';"
    );
    expect(MIGRATION_0012).toContain(
      "SELECT q.status, q.segment\n    INTO v_quote_status, v_quote_segment\n    FROM public.quotations q\n    WHERE q.company_id = v_company_id\n      AND q.id = v_quotation_id\n    FOR SHARE;"
    );
    expect(MIGRATION_0012).toContain(
      "SELECT q.status, q.segment\n      INTO v_quote_status, v_quote_segment\n      FROM public.quotations q\n      WHERE q.company_id = v_company_id\n        AND q.id = v_quotation_id\n      FOR SHARE NOWAIT;"
    );
    expect(MIGRATION_0012).toContain(
      "USING ERRCODE = 'lock_not_available';"
    );
    expect(MIGRATION_0012).toContain(
      "IF TG_OP = 'DELETE' THEN\n      RETURN OLD;\n    END IF;"
    );
    // LOW-2: Payment instructions guard locks parent quotation row (`FOR SHARE` on INSERT, `FOR SHARE NOWAIT` on UPDATE/DELETE)
    expect(MIGRATION_0012).toContain(
      "SELECT q.status\n    INTO v_quote_status\n    FROM public.quotations q\n    WHERE q.company_id = v_company_id\n      AND q.id = v_quotation_id\n    FOR SHARE;"
    );
    expect(MIGRATION_0012).toContain(
      "SELECT q.status\n      INTO v_quote_status\n      FROM public.quotations q\n      WHERE q.company_id = v_company_id\n        AND q.id = v_quotation_id\n      FOR SHARE NOWAIT;"
    );
    for (const trig of [
      "trg_quotation_line_items_guard_write",
      "trg_quotation_custom_charges_guard_write",
    ]) {
      expect(MIGRATION_0012).toContain(
        `BEFORE INSERT OR UPDATE OR DELETE ON public.${
          trig.includes("line_items")
            ? "quotation_line_items"
            : "quotation_custom_charges"
        }`
      );
    }
    expect(MIGRATION_0012).toContain(
      "Archived company products cannot be included when submitting or approving quotations (%)."
    );
    expect(MIGRATION_0012).toContain(
      "Unavailable company products cannot be included when submitting or approving quotations (%)."
    );
    expect(MIGRATION_0012).toContain(
      "Selected company product (%) is not compatible with quotation segment (%)."
    );
    expect(MIGRATION_0012).toContain(
      "Product selling price for (%) is below the configured minimum selling price."
    );
  });

  it("recursively blocks confidential cost, margin, PAN, banking, and internal-notes keys across all JSONB columns including payment_milestones_snapshot and normalized aliases (MEDIUM-4, L-1)", () => {
    expect(MIGRATION_0012).not.toMatch(
      /\b(FROM|JOIN|INTO)\s+public\.company_product_costs\b/i
    );
    expect(MIGRATION_0012).toContain(
      "CREATE OR REPLACE FUNCTION private.jsonb_has_forbidden_key(_payload jsonb)"
    );
    expect(MIGRATION_0012).toContain(
      "pg_catalog.regexp_replace(\n        pg_catalog.lower(v_entry.key),\n        '[[:space:]_-]+',\n        '',\n        'g'\n      )"
    );
    for (const jsonbCol of [
      "NEW.customer_snapshot",
      "NEW.company_snapshot",
      "NEW.technical_assumptions_snapshot",
      "NEW.calculator_snapshot",
      "NEW.site_survey_snapshot",
      "NEW.subsidy_snapshot",
      "NEW.payment_milestones_snapshot",
      "NEW.specifications",
      "NEW.quotation_snapshot",
      "NEW.line_items_snapshot",
      "NEW.charges_snapshot",
      "NEW.assumptions_snapshot",
    ]) {
      expect(MIGRATION_0012).toContain(
        `private.jsonb_has_forbidden_key(${jsonbCol})`
      );
    }
    for (const normalizedKey of [
      "'purchasecost'",
      "'purchasecostinr'",
      "'purchaseprice'",
      "'costprice'",
      "'suppliercost'",
      "'suppliercostinr'",
      "'supplierprice'",
      "'vendorcost'",
      "'margin'",
      "'marginpct'",
      "'netmargin'",
      "'netmarginpct'",
      "'grossmargin'",
      "'grossmarginpct'",
      "'markup'",
      "'markuppct'",
      "'grossprofit'",
      "'grossprofitinr'",
      "'grossprofitpct'",
      "'pan'",
      "'pannumber'",
      "'companypan'",
      "'companypannumber'",
      "'bankaccount'",
      "'bankaccountnumber'",
      "'bankifsc'",
      "'bankifsccode'",
      "'ifsc'",
      "'ifscode'",
      "'ifsccode'",
      "'internalreviewnotes'",
      "'internalpricingnotes'",
      "'profit'",
      "'profitpct'",
      "'profitinr'",
      "'unitcost'",
      "'unitcostinr'",
      "'buyingprice'",
      "'costperunit'",
      "'grossmargininr'",
      "'companyifsc'",
      "'internalnotes'",
    ]) {
      expect(MIGRATION_0012).toContain(normalizedKey);
    }
  });

  it("verifies pure key-normalization behavior without false positives on customer-facing description values (L-1 unit check)", () => {
    const FORBIDDEN_KEYS = new Set([
      "purchasecost",
      "purchasecostinr",
      "purchaseprice",
      "costprice",
      "suppliercost",
      "suppliercostinr",
      "supplierprice",
      "vendorcost",
      "margin",
      "marginpct",
      "netmargin",
      "netmarginpct",
      "grossmargin",
      "grossmarginpct",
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
      "ifsc",
      "ifscode",
      "ifsccode",
      "bankaccountholdername",
      "bankname",
      "bankbranch",
      "internalreviewnotes",
      "internalpricingnotes",
      "profit",
      "profitpct",
      "profitinr",
      "unitcost",
      "unitcostinr",
      "buyingprice",
      "costperunit",
      "grossmargininr",
      "companyifsc",
      "internalnotes",
    ]);

    const hasForbiddenKey = (payload: unknown): boolean => {
      if (payload === null || typeof payload !== "object") {
        return false;
      }
      if (Array.isArray(payload)) {
        return payload.some((item) => hasForbiddenKey(item));
      }
      for (const [k, v] of Object.entries(payload)) {
        const normalized = k.toLowerCase().replace(/[\s_-]+/g, "");
        if (FORBIDDEN_KEYS.has(normalized) || hasForbiddenKey(v)) {
          return true;
        }
      }
      return false;
    };

    // snake_case, camelCase, kebab-case, spaces, uppercase, nested objects & arrays
    expect(hasForbiddenKey({ purchase_cost: 12000 })).toBe(true);
    expect(hasForbiddenKey({ "purchase-cost": 12000 })).toBe(true);
    expect(hasForbiddenKey({ "purchase cost": 12000 })).toBe(true);
    expect(hasForbiddenKey({ purchaseCost: 12000 })).toBe(true);
    expect(hasForbiddenKey({ PURCHASE_COST: 12000 })).toBe(true);
    expect(
      hasForbiddenKey([{ label: "Stage 1", meta: { "Net Margin Pct": 14 } }])
    ).toBe(true);
    expect(hasForbiddenKey({ nested: { companyPanNumber: "ABCDE1234F" } })).toBe(
      true
    );
    expect(hasForbiddenKey({ details: { ifscode: "HDFC0001" } })).toBe(true);
    expect(hasForbiddenKey({ buyingPrice: 8000 })).toBe(true);
    expect(hasForbiddenKey({ "unit-cost": 45 })).toBe(true);
    expect(hasForbiddenKey({ nested: { "Profit INR": 5000 } })).toBe(true);
    expect(hasForbiddenKey({ "company ifsc": "HDFC0001" })).toBe(true);
    expect(hasForbiddenKey({ meta: { "internal notes": "Do not share" } })).toBe(
      true
    );

    // Ordinary customer-facing descriptions containing sensitive words as values pass cleanly
    expect(
      hasForbiddenKey({
        warranty: "Pan-India installation and margin-safe structural mounting",
        description: "Supplier warranty covered nationwide with purchase invoice",
        payment_milestones: [{ label: "Booking", percentage: 20 }],
      })
    ).toBe(false);
  });
});

describe("Stage 4.2.3 RBAC alignment, lead activities, and hardened TypeScript types", () => {
  it("aligns SQL quotation access, finance banking boundaries, and approval roles with ROLE_PERMISSIONS", () => {
    const expectedReadAllRoles = COMPANY_ROLES.filter((role) =>
      hasPermission(role, "quotations:read_all")
    );
    const expectedDraftRoles = COMPANY_ROLES.filter((role) =>
      hasPermission(role, "quotations:draft")
    );
    const expectedApproveRoles = COMPANY_ROLES.filter((role) =>
      hasPermission(role, "quotations:approve")
    );
    const expectedFinanceRoles = COMPANY_ROLES.filter(
      (role) =>
        hasPermission(role, "company:manage_settings") ||
        hasPermission(role, "finance:read")
    );

    expect(expectedReadAllRoles).toEqual([
      "owner",
      "company_admin",
      "sales_manager",
      "operations",
      "finance",
    ]);
    expect(expectedDraftRoles).toEqual([
      "owner",
      "company_admin",
      "sales_manager",
      "sales_executive",
    ]);
    expect(expectedApproveRoles).toEqual([
      "owner",
      "company_admin",
      "sales_manager",
    ]);
    expect(expectedFinanceRoles).toEqual(["owner", "company_admin", "finance"]);
    expect(MIGRATION_0012).toContain(
      "ARRAY['owner', 'company_admin', 'finance']"
    );
  });

  it("hardens all SECURITY DEFINER functions with SET search_path = '' and postgres ownership", () => {
    const definerFns = [
      "private.allocate_quotation_number(uuid)",
      "private.can_access_quotation(uuid, uuid)",
      "private.guard_quotation_write()",
      "private.enforce_quotation_group_latest_invariant()",
      "private.guard_quotation_delete()",
      "private.restore_parent_latest_revision_after_delete()",
      "private.guard_quotation_payment_instructions_write()",
      "private.guard_quotation_child_write()",
      "private.guard_quotation_revision_write()",
      "private.execute_quotation_revision(uuid, uuid, text)",
    ];

    for (const sig of definerFns) {
      expect(MIGRATION_0012).toContain(`ALTER FUNCTION ${sig} OWNER TO postgres;`);
      const escapedSig = sig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      expect(MIGRATION_0012).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION ${escapedSig} FROM PUBLIC(?:, anon)?;`)
      );
    }

    expect(MIGRATION_0012).toContain(
      "GRANT EXECUTE ON FUNCTION private.can_access_quotation(uuid, uuid) TO authenticated;"
    );
    expect(MIGRATION_0012).toContain(
      "GRANT EXECUTE ON FUNCTION public.create_quotation_revision(uuid, uuid, text)"
    );
  });

  it("preserves all legacy lead activity types and verifies hardened database TypeScript types", () => {
    const legacyTypes: LeadActivityType[] = [
      "lead_created",
      "status_changed",
      "note_added",
      "follow_up_scheduled",
      "assigned",
      "survey_scheduled",
      "survey_updated",
      "survey_completed",
      "lead_updated",
    ];
    const quotationTypes: LeadActivityType[] = [
      "quotation_created",
      "quotation_updated",
      "quotation_submitted",
      "quotation_approved",
      "quotation_sent",
      "quotation_accepted",
      "quotation_rejected",
      "quotation_expired",
      "quotation_revised",
      "quotation_converted",
    ];

    for (const t of [...legacyTypes, ...quotationTypes]) {
      expect(MIGRATION_0012).toContain(`'${t}'`);
    }

    // Type-level contract assertions for hardened schema
    type RevisionInsert = TablesInsert<"quotation_revisions">;
    type RevisionUpdate = TablesUpdate<"quotation_revisions">;
    const revisionInsertNever: RevisionInsert extends never ? true : false = true;
    const revisionUpdateNever: RevisionUpdate extends never ? true : false = true;
    expect(revisionInsertNever).toBe(true);
    expect(revisionUpdateNever).toBe(true);

    type QuotationRow = Tables<"quotations">;
    type QuotationUpdate = TablesUpdate<"quotations">;
    type HasPaymentInstrOnRow = "payment_instructions_snapshot" extends keyof QuotationRow
      ? true
      : false;
    type HasLatestFlagOnUpdate = "is_latest_revision" extends keyof QuotationUpdate
      ? true
      : false;
    const noPaymentInstrOnQuotations: HasPaymentInstrOnRow = false;
    const noLatestFlagOnUpdate: HasLatestFlagOnUpdate = false;
    expect(noPaymentInstrOnQuotations).toBe(false);
    expect(noLatestFlagOnUpdate).toBe(false);

    type PaymentInstrRow = Tables<"quotation_payment_instructions">;
    type HasAccountNumber = "bank_account_number" extends keyof PaymentInstrRow
      ? true
      : false;
    const hasIsolatedBankTable: HasAccountNumber = true;
    expect(hasIsolatedBankTable).toBe(true);

    type RevisionRpcArgs =
      Database["public"]["Functions"]["create_quotation_revision"]["Args"];
    const sampleRpcArgs: RevisionRpcArgs = {
      p_company_id: "22222222-2222-4222-8222-222222222222",
      p_quotation_id: "33333333-3333-4333-8333-333333333333",
      p_revision_reason: "Customer requested 6kW upgrade",
    };
    expect(sampleRpcArgs.p_company_id).toBeTruthy();
  });

  it("verifies transactional verification SQL script covers environment guard, tenant isolation, 9 roles, ON DELETE RESTRICT, M-1, financials, and L-2 (static SQL check, L-3)", () => {
    expect(VERIFICATION_SQL_0012).toContain("swaffy.confirm_staging_test");
    expect(VERIFICATION_SQL_0012).toContain("ROLLBACK;");
    expect(VERIFICATION_SQL_0012).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(VERIFICATION_SQL_0012).toContain("EXCEPTION WHEN raise_exception THEN");
    expect(VERIFICATION_SQL_0012).toContain("EXCEPTION WHEN check_violation THEN");
    expect(VERIFICATION_SQL_0012).toContain("EXCEPTION WHEN insufficient_privilege THEN");
    expect(VERIFICATION_SQL_0012).toContain("EXCEPTION WHEN foreign_key_violation THEN");
    expect(VERIFICATION_SQL_0012).toContain(
      "MANUAL TWO-SESSION STAGING CONCURRENCY TEST PROCEDURE"
    );
    expect(VERIFICATION_SQL_0012).toContain("FAIL: owner missing quotation read access");
    for (const roleName of COMPANY_ROLES.filter((r) => r !== "owner")) {
      expect(VERIFICATION_SQL_0012).toContain(`'${roleName}'`);
    }
    for (const token of [
      "DELETE FROM public.leads WHERE id = v_lead_a1;",
      "DELETE FROM public.site_surveys WHERE id = v_survey_a1;",
      "DELETE FROM public.solar_calculations WHERE id = v_calc_a1;",
      "DELETE FROM public.company_products WHERE id = v_prod_res_id;",
      "FAIL (M-1): Unavailable product submitted to in_review",
      "FAIL (M-1): Archived product approved",
      "FAIL (M-1): Incompatible segment product approved",
      "FAIL (M-1): Product below new min_selling_price_inr approved",
      "Custom Service Quote",
      "FAIL: Cross-tenant SELECT on company_quotation_counters",
      "FAIL: Manager priced product below min_selling_price_inr",
      "FAIL: Asymmetric CGST/SGST accepted",
      "FAIL (L-2): Revision snapshot missing source submitted_for_review_*, created_by, created_at, or lead_id metadata",
      "v_quote_hidden_pm",
      "FAIL: project_manager read unassigned quotation linked to lead without survey",
      "FAIL: Cross-tenant UPDATE modified Company A quotation",
      "FAIL: Cross-tenant DELETE removed Company A quotation",
      "FAIL: Cross-tenant UPDATE modified Company A custom charge",
      "FAIL: Cross-tenant DELETE removed Company A custom charge",
      "FAIL: Cross-tenant site_survey_id accepted",
      "FAIL: Cross-tenant solar_calculation_id accepted",
      "FAIL: Cross-tenant create_quotation_revision succeeded",
      "FAIL: Child line item updated while quotation is in_review",
      "FAIL: Child line item deleted while quotation is in_review",
      "FAIL: Child custom charge updated while quotation is approved",
      "FAIL: Child custom charge deleted while quotation is approved",
      "FAIL: issue_date was modified on approved quotation",
      "FAIL: issue_date spoofing was not overridden on approved -> sent",
      "FAIL (LOW-2): Payment instructions modified after quotation sent",
      "-- Test 4A —",
      "-- Test 4B —",
      "-- Test 4C —",
      "-- Test 5 —",
    ]) {
      expect(VERIFICATION_SQL_0012).toContain(token);
    }
  });
});
