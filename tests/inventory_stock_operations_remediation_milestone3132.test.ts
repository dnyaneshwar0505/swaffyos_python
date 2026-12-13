import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyInventoryDbError } from "@/lib/inventory/errors";
import {
  openingStockInputSchema,
  positiveStockAdjustmentInputSchema,
} from "@/schemas/inventory";

const MIGRATION_0019 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261212000019_inventory_stock_operations_foundation.sql"
  ),
  "utf8"
);

const MIGRATION_0020 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261212000020_inventory_stock_operations_remediation.sql"
  ),
  "utf8"
);

const VERIFICATION_SQL_0019 = fs.readFileSync(
  path.resolve(import.meta.dirname, "./security/inventory_0019_verification.sql"),
  "utf8"
);

const VALID_UUID = "11111111-1111-4111-8111-111111111111";

/**
 * Regression suite for Milestone 3.1.3.2 Remediation (M-01, M-02, M-03, L-01, L-02).
 *
 * NOTE: Runtime TypeScript/Zod & error-classification checks execute genuinely in Node.
 * Migration 0020 SQL assertions are static source checks; real PostgreSQL concurrency,
 * RLS, and deferred trigger checks require running `inventory_0019_verification.sql`
 * and multi-session psql checks against a live staging database.
 */
describe("Milestone 3.1.3.2 Remediation — Migration 0020 & Application Contracts", () => {
  it("appends Migration 0020 while keeping migrations 0001–0019 unmodified in sequence", () => {
    const migrationsDir = path.resolve(import.meta.dirname, "../supabase/migrations");
    const files = fs.readdirSync(migrationsDir).sort();
    expect(files.length).toBeGreaterThanOrEqual(20);
    expect(files[18]).toBe("20261212000019_inventory_stock_operations_foundation.sql");
    expect(files[19]).toBe("20261212000020_inventory_stock_operations_remediation.sql");
    expect(MIGRATION_0019).toContain("CREATE TABLE IF NOT EXISTS public.inventory_serial_numbers");
  });

  it("M-01: runs pure serial fingerprinting and idempotency lookup BEFORE FOR SHARE locks and mutable warehouse/product checks", () => {
    expect(MIGRATION_0020).toContain(
      "CREATE OR REPLACE FUNCTION private.build_inventory_serial_fingerprint("
    );
    expect(MIGRATION_0020).toContain(
      "ALTER FUNCTION private.build_inventory_serial_fingerprint(text[]) OWNER TO postgres;"
    );

    const rpcs = [
      "record_opening_stock_atomic",
      "record_stock_adjustment_in_atomic",
      "record_stock_adjustment_out_atomic",
    ] as const;

    for (const rpc of rpcs) {
      const fnMatch = MIGRATION_0020.match(
        new RegExp(
          `CREATE OR REPLACE FUNCTION public\\.${rpc}\\([\\s\\S]*?END;\\s*\\$\\$;`
        )
      );
      expect(fnMatch?.[0]).toBeDefined();
      const body = fnMatch![0];

      const roleIdx = body.indexOf("private.has_active_company_role");
      const serialFpIdx = body.indexOf("private.build_inventory_serial_fingerprint");
      const idemLockIdx = body.indexOf("private.acquire_inventory_idempotency_lock");
      const idemLookupIdx = body.indexOf("private.lookup_inventory_idempotency");
      const balLockIdx = body.indexOf("private.acquire_inventory_balance_lock");
      const whLockIdx = body.indexOf("FROM public.warehouses w");
      const prodLockIdx = body.indexOf("FROM public.company_products cp");

      expect(roleIdx).toBeGreaterThan(-1);
      expect(serialFpIdx).toBeGreaterThan(roleIdx);
      expect(idemLockIdx).toBeGreaterThan(serialFpIdx);
      expect(idemLookupIdx).toBeGreaterThan(idemLockIdx);
      expect(balLockIdx).toBeGreaterThan(idemLookupIdx);
      expect(whLockIdx).toBeGreaterThan(balLockIdx);
      expect(prodLockIdx).toBeGreaterThan(whLockIdx);
    }
  });

  it("M-02: enforces uniform transaction-scoped per-key inventory balance advisory locking across all 4 stock RPCs", () => {
    expect(MIGRATION_0020).toContain(
      "CREATE OR REPLACE FUNCTION private.acquire_inventory_balance_lock("
    );
    expect(MIGRATION_0020).toContain("pg_catalog.pg_advisory_xact_lock(");
    expect(MIGRATION_0020).not.toContain("pg_advisory_lock(");

    const allRpcs = [
      "set_inventory_reorder_level_atomic",
      "record_opening_stock_atomic",
      "record_stock_adjustment_in_atomic",
      "record_stock_adjustment_out_atomic",
    ] as const;

    for (const rpc of allRpcs) {
      const fnMatch = MIGRATION_0020.match(
        new RegExp(
          `CREATE OR REPLACE FUNCTION public\\.${rpc}\\([\\s\\S]*?END;\\s*\\$\\$;`
        )
      );
      expect(fnMatch?.[0]).toBeDefined();
      const body = fnMatch![0];

      const idemIdx = body.indexOf("private.acquire_inventory_idempotency_lock");
      const balLockIdx = body.indexOf("private.acquire_inventory_balance_lock");
      const balSelectIdx = body.indexOf("FROM public.inventory_balances ib");

      expect(idemIdx).toBeGreaterThan(-1);
      expect(balLockIdx).toBeGreaterThan(idemIdx);
      expect(balSelectIdx).toBeGreaterThan(balLockIdx);
    }
  });

  it("L-02: protects immutable identity columns on inventory_serial_numbers while preserving status/warehouse transitions", () => {
    expect(MIGRATION_0020).toContain(
      "CREATE OR REPLACE FUNCTION private.guard_inventory_serial_write()"
    );
    expect(MIGRATION_0020).toContain(
      "ALTER FUNCTION private.guard_inventory_serial_write() OWNER TO postgres;"
    );
    expect(MIGRATION_0020).toContain("NEW.id IS DISTINCT FROM OLD.id");
    expect(MIGRATION_0020).toContain("NEW.company_id IS DISTINCT FROM OLD.company_id");
    expect(MIGRATION_0020).toContain(
      "NEW.company_product_id IS DISTINCT FROM OLD.company_product_id"
    );
    expect(MIGRATION_0020).toContain(
      "NEW.serial_number IS DISTINCT FROM OLD.serial_number"
    );
    expect(MIGRATION_0020).toContain("NEW.created_by IS DISTINCT FROM OLD.created_by");
    expect(MIGRATION_0020).toContain("NEW.created_at IS DISTINCT FROM OLD.created_at");
    expect(MIGRATION_0020).toContain(
      "CREATE TRIGGER trg_inventory_serial_numbers_guard_write"
    );
    // Must allow status and warehouse_id updates by not listing them in the immutability block
    const guardMatch = MIGRATION_0020.match(
      /CREATE OR REPLACE FUNCTION private\.guard_inventory_serial_write\(\)[\s\S]*?END;\s*\$\$;/
    )?.[0];
    expect(guardMatch).toBeDefined();
    expect(guardMatch).not.toContain("NEW.status");
    expect(guardMatch).not.toContain("NEW.warehouse_id");
  });

  it("L-01: validates resulting valuation and avg unit cost boundaries in SQL, Zod schemas, and errors.ts", () => {
    // SQL pre-cast bounds
    expect(MIGRATION_0020).toContain("v_raw_value > 99999999999999.99");
    expect(MIGRATION_0020).toContain("v_raw_avg > 999999999999.9999");
    expect(MIGRATION_0020).toContain("v_raw_qty_after > 999999999.999");
    expect(MIGRATION_0020).toContain("v_raw_usable_after > 99999999999999.99");
    expect(MIGRATION_0020).toContain("v_raw_cum_writeoff > 99999999999999.99");

    // 1. Just below & at usable_value_inr limit (₹99,999,999,999,999.99)
    expect(
      openingStockInputSchema.safeParse({
        warehouseId: VALID_UUID,
        companyProductId: VALID_UUID,
        quantity: 1000,
        unitCostInr: 99_999_999_999.99,
      }).success
    ).toBe(true);

    // 2. Above usable_value_inr limit while individual inputs look valid
    const overUsable = openingStockInputSchema.safeParse({
      warehouseId: VALID_UUID,
      companyProductId: VALID_UUID,
      quantity: 1000,
      unitCostInr: 100_000_000_000,
    });
    expect(overUsable.success).toBe(false);

    // 3. Very small quantity + high unit cost:
    //    0.001 * 999_999_999_994.99 = 999_999_999.99499 -> rounds to 999_999_999.99
    //    avg = 999_999_999.99 / 0.001 = 999_999_999_990.0000 <= 999_999_999_999.9999 (valid!)
    expect(
      positiveStockAdjustmentInputSchema.safeParse({
        warehouseId: VALID_UUID,
        companyProductId: VALID_UUID,
        quantity: 0.001,
        unitCostInr: 999_999_999_994.99,
        reason: "High value calibration",
        notes: "Boundary test just below avg_unit_cost limit",
      }).success
    ).toBe(true);

    //    0.001 * 999_999_999_999 = 999_999_999.999 -> rounds up to 1_000_000_000.00
    //    avg = 1_000_000_000.00 / 0.001 = 1_000_000_000_000.0000 > 999_999_999_999.9999 (overflow!)
    const tinyQtyAvgOverflow = positiveStockAdjustmentInputSchema.safeParse({
      warehouseId: VALID_UUID,
      companyProductId: VALID_UUID,
      quantity: 0.001,
      unitCostInr: 999_999_999_999,
      reason: "High value calibration",
      notes: "Boundary test overflowing avg_unit_cost numeric(16,4)",
    });
    expect(tinyQtyAvgOverflow.success).toBe(false);

    // 4. SQLSTATE 22003 classification in errors.ts
    const overflowErr = classifyInventoryDbError("numeric field overflow", "22003");
    expect(overflowErr.code).toBe("validation_error");
    expect(overflowErr.message).not.toMatch(/numeric field overflow/i);
  });

  it("M-03: verification SQL exercises SET CONSTRAINTS ALL IMMEDIATE, Company B cross-tenant negatives, reserved/damaged protection, and replay after archival", () => {
    expect(VERIFICATION_SQL_0019).toContain("SET CONSTRAINTS ALL IMMEDIATE;");
    expect(VERIFICATION_SQL_0019).toContain("SET CONSTRAINTS ALL DEFERRED;");
    expect(VERIFICATION_SQL_0019).toContain("v_wh_b_def");
    expect(VERIFICATION_SQL_0019).toContain("v_prod_b");
    expect(VERIFICATION_SQL_0019).toContain("B-SER-001");
    expect(VERIFICATION_SQL_0019).toContain("Attempting to consume reserved qty");
    expect(VERIFICATION_SQL_0019).toContain("Attempting damaged or reserved qty");
    expect(VERIFICATION_SQL_0019).toContain("Testing post-archival replay");
    expect(VERIFICATION_SQL_0019).toContain("Serial adjustment_out replay failed after warehouse deactivation");
    expect(VERIFICATION_SQL_0019).toContain("adjustment_in replay with mutated cost");
    expect(VERIFICATION_SQL_0019).toContain("INV-TAMPER");
    expect(VERIFICATION_SQL_0019).toContain("MANUAL MULTI-SESSION CONCURRENCY VERIFICATION");
    expect(VERIFICATION_SQL_0019).toContain("Test E — Concurrent Operations on Different Inventory Keys");
  });
});
