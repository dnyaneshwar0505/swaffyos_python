import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyInventoryDbError, mapInventoryDbError } from "@/lib/inventory/errors";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import {
  INVENTORY_ACTION_NAMES,
  INVENTORY_SERIAL_STATUSES,
  negativeStockAdjustmentInputSchema,
  openingStockInputSchema,
  positiveStockAdjustmentInputSchema,
  reorderLevelInputSchema,
} from "@/schemas/inventory";
import type { Database } from "@/types/database";

const MIGRATION_0019 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261212000019_inventory_stock_operations_foundation.sql"
  ),
  "utf8"
);

const VERIFICATION_SQL_0019 = fs.readFileSync(
  path.resolve(import.meta.dirname, "./security/inventory_0019_verification.sql"),
  "utf8"
);

/**
 * NOTE: These tests verify static SQL contracts, DDL constraints, permission separation,
 * TypeScript database type alignment, Zod schemas, and error mapping in vitest.
 * Live PostgreSQL trigger/RLS/locking/transaction behavior remains unverified against
 * a running DB until Migration 0019 + `tests/security/inventory_0019_verification.sql`
 * are executed on staging.
 */
describe("Milestone 3.1.3.2 — Migration 0019 Stock Operations Foundation", () => {
  it("keeps migrations 0001–0018 intact and appends 0019 without premature transfer/damage RPCs", () => {
    const migrationsDir = path.resolve(import.meta.dirname, "../supabase/migrations");
    const files = fs.readdirSync(migrationsDir).sort();
    expect(files.length).toBeGreaterThanOrEqual(19);
    expect(files[17]).toBe("20261211000018_inventory_foundation.sql");
    expect(files[18]).toBe("20261212000019_inventory_stock_operations_foundation.sql");

    // Must not prematurely add transfer or damage quarantine/recovery/writeoff RPCs
    expect(MIGRATION_0019).not.toMatch(
      /CREATE OR REPLACE FUNCTION public\.(record_warehouse_transfer|record_damage_|mark_inventory_damaged)/i
    );
  });

  it("creates all required stock-operations tables and company_products.is_serial_tracked", () => {
    expect(MIGRATION_0019).toContain(
      "CREATE TABLE IF NOT EXISTS public.inventory_action_idempotency"
    );
    expect(MIGRATION_0019).toContain(
      "CREATE TABLE IF NOT EXISTS public.inventory_reorder_audit_logs"
    );
    expect(MIGRATION_0019).toContain("ADD COLUMN IF NOT EXISTS is_serial_tracked boolean NOT NULL DEFAULT false");
    expect(MIGRATION_0019).toContain(
      "CREATE TABLE IF NOT EXISTS public.inventory_serial_numbers"
    );
    expect(MIGRATION_0019).toContain(
      "CREATE TABLE IF NOT EXISTS public.inventory_movement_serials"
    );
  });

  it("enforces FORCE ROW LEVEL SECURITY, least-privilege grants, and hides financial idempotency from operations", () => {
    const tables = [
      "inventory_action_idempotency",
      "inventory_reorder_audit_logs",
      "inventory_serial_numbers",
      "inventory_movement_serials",
    ] as const;

    for (const table of tables) {
      expect(MIGRATION_0019).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0019).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0019).toContain(
        `REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`
      );
      expect(MIGRATION_0019).toContain(
        `GRANT SELECT ON TABLE public.${table} TO authenticated;`
      );
      expect(MIGRATION_0019).not.toContain(`GRANT INSERT ON TABLE public.${table}`);
      expect(MIGRATION_0019).not.toContain(`GRANT UPDATE ON TABLE public.${table}`);
      expect(MIGRATION_0019).not.toContain(`GRANT DELETE ON TABLE public.${table}`);
    }

    const idemPolicy = MIGRATION_0019.match(
      /CREATE POLICY inventory_action_idempotency_select_scoped[\s\S]*?\);/
    )?.[0];
    expect(idemPolicy).toBeDefined();
    expect(idemPolicy).toContain("ARRAY['owner', 'company_admin', 'finance']");
    expect(idemPolicy).toContain("action_name = 'set_reorder_level'");
    expect(idemPolicy).toContain("actor_user_id = auth.uid()");
  });

  it("secures private helpers and public stock RPCs with SECURITY DEFINER, empty search_path, postgres owner, and strict grants", () => {
    const securedFunctions = [
      "private.prevent_inventory_log_mutation()",
      "private.acquire_inventory_idempotency_lock(uuid, uuid)",
      "private.lookup_inventory_idempotency(uuid, uuid, text, uuid, text)",
      "private.record_inventory_idempotency(uuid, uuid, text, uuid, text, uuid, jsonb)",
      "private.guard_company_product_write()",
      "private.assert_inventory_movement_serial_parity()",
      "private.canonicalize_inventory_serial_numbers(text[], boolean, numeric)",
      "public.set_inventory_reorder_level_atomic(uuid, uuid, uuid, numeric, text, uuid)",
      "public.record_opening_stock_atomic(uuid, uuid, uuid, numeric, numeric, text[], text, text, uuid)",
      "public.record_stock_adjustment_in_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid)",
      "public.record_stock_adjustment_out_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid)",
    ];

    for (const sig of securedFunctions) {
      expect(MIGRATION_0019).toContain(`ALTER FUNCTION ${sig} OWNER TO postgres;`);
      expect(MIGRATION_0019).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC`);
    }

    const rpcGrants = [
      "public.set_inventory_reorder_level_atomic(uuid, uuid, uuid, numeric, text, uuid)",
      "public.record_opening_stock_atomic(uuid, uuid, uuid, numeric, numeric, text[], text, text, uuid)",
      "public.record_stock_adjustment_in_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid)",
      "public.record_stock_adjustment_out_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid)",
    ];
    for (const rpcSig of rpcGrants) {
      expect(MIGRATION_0019).toContain(`GRANT EXECUTE ON FUNCTION ${rpcSig} TO authenticated;`);
    }
  });

  it("enforces role boundaries in both permissions.ts and SQL RPCs cleanly", () => {
    for (const role of COMPANY_ROLES) {
      const canReorder = hasPermission(role, "inventory:manage_reorder_levels");
      const canFinancialStock = hasPermission(role, "inventory:manage_financial_stock");

      if (role === "owner" || role === "company_admin" || role === "finance") {
        expect(canReorder).toBe(true);
        expect(canFinancialStock).toBe(true);
      } else if (role === "operations") {
        expect(canReorder).toBe(true);
        expect(canFinancialStock).toBe(false);
        expect(hasPermission(role, "inventory:read_valuation")).toBe(false);
        // Existing catalogue cost visibility for procurement does not grant financial stock mutation rights.
        expect(hasPermission(role, "products:view_cost")).toBe(true);
      } else {
        expect(canReorder).toBe(false);
        expect(canFinancialStock).toBe(false);
      }
    }

    // Finance must not gain warehouse configuration rights
    expect(hasPermission("finance", "inventory:manage_warehouses")).toBe(false);

    // SQL role gates align with the permission model
    expect(MIGRATION_0019).toContain(
      "Only authorized inventory operators can update reorder levels."
    );
    expect(MIGRATION_0019).toContain(
      "Only company owners, admins, or finance users can record opening stock."
    );
    expect(MIGRATION_0019).toContain(
      "Only company owners, admins, or finance users can record positive stock adjustments."
    );
    expect(MIGRATION_0019).toContain(
      "Only company owners, admins, or finance users can record negative stock adjustments."
    );
  });

  it("protects product serial-tracking configuration and deferred movement serial parity", () => {
    expect(MIGRATION_0019).toContain(
      "OR NEW.is_serial_tracked IS DISTINCT FROM OLD.is_serial_tracked"
    );
    expect(MIGRATION_0019).toContain(
      "Product serial tracking setting cannot be changed after stock balances, movements, or serial records exist."
    );
    expect(MIGRATION_0019).toContain(
      "CREATE CONSTRAINT TRIGGER trg_inventory_movements_serial_parity_deferred"
    );
    expect(MIGRATION_0019).toContain(
      "CREATE CONSTRAINT TRIGGER trg_inventory_movement_serials_parity_deferred"
    );
    expect(MIGRATION_0019).toContain("DEFERRABLE INITIALLY DEFERRED");
    expect(MIGRATION_0019).toContain(
      "FOREIGN KEY (company_id, movement_id, company_product_id)"
    );
    expect(MIGRATION_0019).toContain(
      "FOREIGN KEY (company_id, company_product_id, serial_id)"
    );
    expect(MIGRATION_0019).toContain(
      "UNIQUE (company_id, company_product_id, normalized_serial)"
    );
  });

  it("implements authoritative WAC, negative adjustment unreserved checks, last-unit residual clearing, and opening-stock guards", () => {
    expect(MIGRATION_0019).toContain(
      "Opening stock can only be recorded before non-zero stock exists for this warehouse product."
    );
    expect(MIGRATION_0019).toContain(
      "Opening stock cannot be recorded because stock movements already exist for this warehouse product."
    );
    expect(MIGRATION_0019).toContain(
      "v_available := (v_bal.on_hand_qty - v_bal.reserved_qty)::numeric(12, 3);"
    );
    expect(MIGRATION_0019).toContain(
      "Adjusted quantity exceeds available unreserved stock."
    );
    expect(MIGRATION_0019).toContain("IF v_qty_after = 0 THEN");
    expect(MIGRATION_0019).toContain(
      "cumulative_writeoff_inr = (iv.cumulative_writeoff_inr + v_writeoff_expense)::numeric(16, 2)"
    );
    // record_stock_adjustment_out_atomic must not accept a client-supplied cost parameter
    const outSigMatch = MIGRATION_0019.match(
      /CREATE OR REPLACE FUNCTION public\.record_stock_adjustment_out_atomic\(([\s\S]*?)\)\s*RETURNS jsonb/
    );
    expect(outSigMatch?.[1]).toBeDefined();
    expect(outSigMatch?.[1]).not.toContain("p_unit_cost");
  });

  it("validates Milestone 3.1.3.2 Zod schemas and serial/cost constraints", () => {
    const validUuid = "11111111-1111-4111-8111-111111111111";

    expect(
      openingStockInputSchema.safeParse({
        warehouseId: validUuid,
        companyProductId: validUuid,
        quantity: 10,
        unitCostInr: 12500.5,
        serialNumbers: ["SN-1", "SN-2"],
        submissionToken: validUuid,
      }).success
    ).toBe(true);

    // Rejects missing explicit unitCostInr on opening stock
    expect(
      openingStockInputSchema.safeParse({
        warehouseId: validUuid,
        companyProductId: validUuid,
        quantity: 10,
      }).success
    ).toBe(false);

    // Rejects duplicate case-insensitive serials in submission
    const dupSerialRes = positiveStockAdjustmentInputSchema.safeParse({
      warehouseId: validUuid,
      companyProductId: validUuid,
      quantity: 2,
      unitCostInr: 0,
      reason: "Cycle count gain",
      notes: "Physical recount found two unopened units",
      serialNumbers: ["SN-100", " sn-100 "],
    });
    expect(dupSerialRes.success).toBe(false);

    // Rejects short/missing notes on negative adjustment
    const badNegRes = negativeStockAdjustmentInputSchema.safeParse({
      warehouseId: validUuid,
      companyProductId: validUuid,
      quantity: 1,
      reason: "Loss",
      notes: "No",
    });
    expect(badNegRes.success).toBe(false);

    // Reorder level supports optional reason + submissionToken and null clearing
    expect(
      reorderLevelInputSchema.safeParse({
        warehouseId: validUuid,
        companyProductId: validUuid,
        reorderLevel: null,
        reason: "Discontinuing buffer",
        submissionToken: validUuid,
      }).success
    ).toBe(true);

    expect(INVENTORY_SERIAL_STATUSES).toContain("adjusted_out");
    expect(INVENTORY_ACTION_NAMES).toEqual([
      "set_reorder_level",
      "opening_stock",
      "stock_adjustment_in",
      "stock_adjustment_out",
    ]);
  });

  it("classifies new Migration 0019 error states cleanly", () => {
    const dupSerialErr = classifyInventoryDbError(
      'duplicate key value violates unique constraint "inventory_serial_numbers_company_product_serial_unique"',
      "23505"
    );
    expect(dupSerialErr.code).toBe("conflict");

    const tokenErr = classifyInventoryDbError(
      "Submission token abc has already been used for a different inventory action or parameters.",
      "23505"
    );
    expect(tokenErr.code).toBe("conflict");

    const unreservedErr = classifyInventoryDbError(
      "Adjusted quantity exceeds available unreserved stock.",
      "22023"
    );
    expect(unreservedErr.code).toBe("validation_error");

    const roleErr = classifyInventoryDbError(
      "Only company owners, admins, or finance users can record opening stock.",
      "42501"
    );
    expect(roleErr.code).toBe("permission_denied");

    expect(
      mapInventoryDbError("relation \"public.inventory_serial_numbers\" does not exist", "42P01")
    ).toMatch(/Migration 0018/i);
  });

  it("keeps Database TypeScript types aligned with Migration 0019 tables and RPCs", () => {
    type CompanyProductRow = Database["public"]["Tables"]["company_products"]["Row"];
    type SerialRow = Database["public"]["Tables"]["inventory_serial_numbers"]["Row"];
    type AuditRow = Database["public"]["Tables"]["inventory_reorder_audit_logs"]["Row"];
    type IdemRow = Database["public"]["Tables"]["inventory_action_idempotency"]["Row"];
    type OpeningArgs = Database["public"]["Functions"]["record_opening_stock_atomic"]["Args"];

    const hasTracked: CompanyProductRow["is_serial_tracked"] = true;
    const serialStatus: SerialRow["status"] = "adjusted_out";
    const actionName: IdemRow["action_name"] = "stock_adjustment_out";
    const auditSample: Pick<AuditRow, "previous_reorder_level" | "new_reorder_level"> = {
      previous_reorder_level: 10,
      new_reorder_level: 0,
    };
    const openingSample: OpeningArgs = {
      p_company_id: "1",
      p_warehouse_id: "2",
      p_company_product_id: "3",
      p_quantity: 5,
      p_unit_cost_inr: 100,
    };

    expect(hasTracked).toBe(true);
    expect(serialStatus).toBe("adjusted_out");
    expect(actionName).toBe("stock_adjustment_out");
    expect(auditSample.new_reorder_level).toBe(0);
    expect(openingSample.p_quantity).toBe(5);
  });

  it("includes a ROLLBACK-safe staging SQL verification script covering roles, idempotency, serials, and WAC", () => {
    expect(VERIFICATION_SQL_0019).toContain("swaffy.confirm_staging_test");
    expect(VERIFICATION_SQL_0019).toContain("BEGIN;");
    expect(VERIFICATION_SQL_0019).toContain("ROLLBACK;");
    expect(VERIFICATION_SQL_0019).toContain("set_inventory_reorder_level_atomic");
    expect(VERIFICATION_SQL_0019).toContain("record_opening_stock_atomic");
    expect(VERIFICATION_SQL_0019).toContain("record_stock_adjustment_in_atomic");
    expect(VERIFICATION_SQL_0019).toContain("record_stock_adjustment_out_atomic");
  });
});
