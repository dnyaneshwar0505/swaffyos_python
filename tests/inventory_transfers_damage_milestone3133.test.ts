import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = path.resolve(import.meta.dirname, "../supabase/migrations");
const MIGRATION_0019_PATH = path.join(
  MIGRATIONS_DIR,
  "20261212000019_inventory_stock_operations_foundation.sql"
);
const MIGRATION_0020_PATH = path.join(
  MIGRATIONS_DIR,
  "20261212000020_inventory_stock_operations_remediation.sql"
);
const MIGRATION_0021_PATH = path.join(
  MIGRATIONS_DIR,
  "20261212000021_inventory_transfers_and_damage_lifecycle.sql"
);
const VERIFICATION_0021_PATH = path.resolve(
  import.meta.dirname,
  "security/inventory_0021_verification.sql"
);

const MIGRATION_0019 = fs.readFileSync(MIGRATION_0019_PATH, "utf8");
const MIGRATION_0020 = fs.readFileSync(MIGRATION_0020_PATH, "utf8");
const MIGRATION_0021 = fs.readFileSync(MIGRATION_0021_PATH, "utf8");
const VERIFICATION_0021 = fs.readFileSync(VERIFICATION_0021_PATH, "utf8");

function extractFunctionBody(sql: string, signaturePrefix: string): string {
  const start = sql.indexOf(`CREATE OR REPLACE FUNCTION ${signaturePrefix}`);
  expect(start).toBeGreaterThan(-1);
  const rest = sql.slice(start);
  const endMatch = rest.indexOf("\n$$;");
  expect(endMatch).toBeGreaterThan(-1);
  return rest.slice(0, endMatch);
}

/**
 * Mirrors private.build_inventory_serial_fingerprint + private.hash_inventory_fingerprint
 * to validate canonicalization and SHA-256 sizing properties statically in unit tests
 * (does not substitute for staging PostgreSQL runtime execution).
 */
function canonicalSerialFp(serials: readonly string[] | null): string {
  if (!serials || serials.length === 0) return "[]";
  const normalized = serials.map((s) => s.trim().toLowerCase()).sort();
  return JSON.stringify(normalized);
}

function canonicalTransferHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

describe("Milestone 3.1.3.3.3 / 3.1.3.3.5 Migration 0021 static SQL contracts", () => {
  it("appends Migration 0021 after frozen Migrations 0001–0020", () => {
    const files = fs.readdirSync(MIGRATIONS_DIR).sort();
    expect(files).toHaveLength(21);
    expect(files[17]).toBe("20261211000018_inventory_foundation.sql");
    expect(files[18]).toBe("20261212000019_inventory_stock_operations_foundation.sql");
    expect(files[19]).toBe("20261212000020_inventory_stock_operations_remediation.sql");
    expect(files[20]).toBe("20261212000021_inventory_transfers_and_damage_lifecycle.sql");
  });

  it("creates all six Milestone 3.1.3.3 tables with FORCE RLS and no direct authenticated writes", () => {
    const tables = [
      "public.company_transfer_counters",
      "public.inventory_transfers",
      "public.inventory_transfer_lines",
      "public.inventory_transfer_serials",
      "public.inventory_damage_recovery_requests",
      "public.inventory_damage_recovery_request_serials",
    ];

    for (const table of tables) {
      expect(MIGRATION_0021).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      expect(MIGRATION_0021).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(MIGRATION_0021).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`);
      expect(MIGRATION_0021).toContain(`REVOKE ALL ON TABLE ${table} FROM PUBLIC, anon, authenticated;`);
    }

    for (const table of tables.slice(1)) {
      expect(MIGRATION_0021).toContain(`GRANT SELECT ON TABLE ${table} TO authenticated;`);
    }
    expect(MIGRATION_0021).not.toContain("GRANT SELECT ON TABLE public.company_transfer_counters");
  });

  it("enforces two-step vs direct transfer statuses without creating any draft status", () => {
    expect(MIGRATION_0021).toContain(
      "status IN ('dispatched', 'partially_received', 'received', 'closed_short', 'cancelled')"
    );
    expect(MIGRATION_0021).not.toContain("'draft'");
    expect(MIGRATION_0021).toContain("transfer_mode IN ('two_step', 'direct')");
    expect(MIGRATION_0021).toContain("CREATE TRIGGER trg_inventory_transfers_guard_write");
    expect(MIGRATION_0021).toContain("CREATE TRIGGER trg_inventory_transfer_lines_guard_write");
    expect(MIGRATION_0021).toContain("CREATE TRIGGER trg_inventory_transfer_serials_guard_write");
  });

  it("enforces partial unique reservation per damaged serial and immutability on recovery request triggers", () => {
    expect(MIGRATION_0021).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS inventory_damage_recovery_req_serials_one_pending_idx"
    );
    expect(MIGRATION_0021).toContain(
      "ON public.inventory_damage_recovery_request_serials (company_id, serial_id)"
    );
    expect(MIGRATION_0021).toContain("WHERE is_pending = true;");
    expect(MIGRATION_0021).toContain("CREATE TRIGGER trg_inventory_damage_recovery_requests_guard_write");
    expect(MIGRATION_0021).toContain("CREATE TRIGGER trg_inventory_damage_recovery_req_serials_guard_write");
    expect(MIGRATION_0021).toContain("Approved recovery request must link to a damage_recovery movement.");
  });

  it("defines and hardens all 10 atomic SECURITY DEFINER RPCs with strict role authorization", () => {
    const rpcs = [
      {
        sig: "public.dispatch_warehouse_transfer_atomic(uuid, uuid, uuid, jsonb, text, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations']",
      },
      {
        sig: "public.transfer_inventory_direct_atomic(uuid, uuid, uuid, jsonb, text, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations']",
      },
      {
        sig: "public.receive_warehouse_transfer_atomic(uuid, uuid, jsonb, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations']",
      },
      {
        sig: "public.cancel_warehouse_transfer_atomic(uuid, uuid, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations']",
      },
      {
        sig: "public.mark_inventory_damaged_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations', 'finance']",
      },
      {
        sig: "public.request_damage_recovery_review_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations', 'finance']",
      },
      {
        sig: "public.cancel_damage_recovery_request_atomic(uuid, uuid, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'operations', 'finance']",
      },
      {
        sig: "public.reject_damage_recovery_request_atomic(uuid, uuid, text, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'finance']",
      },
      {
        sig: "public.recover_damaged_inventory_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'finance']",
      },
      {
        sig: "public.write_off_damaged_inventory_atomic(uuid, uuid, uuid, numeric, text, text, text[], text, uuid, uuid)",
        roles: "ARRAY['owner', 'company_admin', 'finance']",
      },
    ];

    for (const rpc of rpcs) {
      expect(MIGRATION_0021).toContain(`ALTER FUNCTION ${rpc.sig} OWNER TO postgres;`);
      expect(MIGRATION_0021).toContain(`REVOKE ALL ON FUNCTION ${rpc.sig} FROM PUBLIC, anon;`);
      expect(MIGRATION_0021).toContain(`GRANT EXECUTE ON FUNCTION ${rpc.sig} TO authenticated;`);
      expect(MIGRATION_0021).toContain(rpc.roles);
    }

    const rejectBlock = extractFunctionBody(MIGRATION_0021, "public.reject_damage_recovery_request_atomic");
    expect(rejectBlock).not.toContain("'operations'");

    const recoverBlock = extractFunctionBody(MIGRATION_0021, "public.recover_damaged_inventory_atomic");
    expect(recoverBlock).not.toContain("'operations'");

    const writeoffBlock = extractFunctionBody(MIGRATION_0021, "public.write_off_damaged_inventory_atomic");
    expect(writeoffBlock).not.toContain("'operations'");
  });

  it("M21-01: canonicalizes and SHA-256 hashes fingerprints without raw serial arrays and keeps lookup before locks", () => {
    // Helper exists with SHA-256 hex digest and empty search_path
    expect(MIGRATION_0021).toContain("CREATE OR REPLACE FUNCTION private.hash_inventory_fingerprint");
    expect(MIGRATION_0021).toContain("pg_catalog.sha256(pg_catalog.convert_to(");
    expect(MIGRATION_0021).toContain("ALTER FUNCTION private.hash_inventory_fingerprint(text) OWNER TO postgres;");
    expect(MIGRATION_0021).toContain("REVOKE ALL ON FUNCTION private.hash_inventory_fingerprint(text) FROM PUBLIC;");

    // Migration 0019 + 0020 helpers remain untouched
    expect(MIGRATION_0019).toContain("pg_catalog.length(target_fingerprint) <= 4096");
    expect(MIGRATION_0020).toContain("CREATE OR REPLACE FUNCTION private.build_inventory_serial_fingerprint");

    // Dispatch, Direct Transfer, and Receive must exclude raw serials from v_fp_* and run idempotency BEFORE locks
    for (const fnName of [
      "public.dispatch_warehouse_transfer_atomic",
      "public.transfer_inventory_direct_atomic",
    ]) {
      const body = extractFunctionBody(MIGRATION_0021, fnName);
      const fpSection = body.slice(body.indexOf("v_fp_lines :="), body.indexOf("lookup_inventory_idempotency"));
      expect(fpSection).toContain("'serialFp', v_serial_fp");
      expect(fpSection).not.toContain("'serials'");
      expect(fpSection).toContain("private.hash_inventory_fingerprint(");
      expect(fpSection).toContain("p_source_warehouse_id");
      expect(fpSection).toContain("p_destination_warehouse_id");
      expect(body.indexOf("lookup_inventory_idempotency")).toBeLessThan(
        body.indexOf("acquire_inventory_balance_lock")
      );
    }

    const receiveBody = extractFunctionBody(MIGRATION_0021, "public.receive_warehouse_transfer_atomic");
    const receiveFpSection = receiveBody.slice(
      receiveBody.indexOf("v_fp_receipts :="),
      receiveBody.indexOf("lookup_inventory_idempotency")
    );
    expect(receiveFpSection).toContain("'goodFp', v_good_fp");
    expect(receiveFpSection).toContain("'dmgFp', v_dmg_fp");
    expect(receiveFpSection).not.toContain("'goodSerials'");
    expect(receiveFpSection).not.toContain("'dmgSerials'");
    expect(receiveFpSection).toContain("private.hash_inventory_fingerprint(");
    expect(receiveFpSection).toContain("p_transfer_id");
    expect(receiveBody.indexOf("lookup_inventory_idempotency")).toBeLessThan(
      receiveBody.indexOf("acquire_inventory_transfer_lock")
    );
    expect(receiveBody.indexOf("acquire_inventory_transfer_lock")).toBeLessThan(
      receiveBody.indexOf("acquire_inventory_balance_lock")
    );

    // Every remaining Migration 0021 RPC also hashes via hash_inventory_fingerprint before locks
    for (const fnName of [
      "public.cancel_warehouse_transfer_atomic",
      "public.mark_inventory_damaged_atomic",
      "public.request_damage_recovery_review_atomic",
      "public.cancel_damage_recovery_request_atomic",
      "public.reject_damage_recovery_request_atomic",
      "public.recover_damaged_inventory_atomic",
      "public.write_off_damaged_inventory_atomic",
    ]) {
      const body = extractFunctionBody(MIGRATION_0021, fnName);
      expect(body).toContain("private.hash_inventory_fingerprint(");
      expect(body.indexOf("lookup_inventory_idempotency")).toBeLessThan(
        body.indexOf("acquire_inventory_balance_lock")
      );
    }
  });

  it("M21-01: verifies canonical equivalence, sensitivity, and 64-char SHA-256 bound invariants", () => {
    const hOrder1 = canonicalTransferHash([
      "wh-src",
      "wh-dst",
      "Replenish",
      null,
      [{ productId: "p1", qty: "3.000", serialFp: canonicalSerialFp(["inv-001", "INV-002", "INV-003"]), notes: null }],
    ]);
    const hOrder2 = canonicalTransferHash([
      "wh-src",
      "wh-dst",
      "Replenish",
      null,
      [{ productId: "p1", qty: "3.000", serialFp: canonicalSerialFp(["INV-003", " inv-002 ", "INV-001"]), notes: null }],
    ]);
    expect(hOrder1).toBe(hOrder2);
    expect(hOrder1).toHaveLength(64);

    // Changing serial selection, quantity, warehouse, or good-vs-damaged disposition changes hash
    const hDiffSerial = canonicalTransferHash([
      "wh-src",
      "wh-dst",
      "Replenish",
      null,
      [{ productId: "p1", qty: "3.000", serialFp: canonicalSerialFp(["INV-001", "INV-002", "INV-999"]), notes: null }],
    ]);
    const hDiffQty = canonicalTransferHash([
      "wh-src",
      "wh-dst",
      "Replenish",
      null,
      [{ productId: "p1", qty: "4.000", serialFp: canonicalSerialFp(["INV-001", "INV-002", "INV-003"]), notes: null }],
    ]);
    const hDiffWh = canonicalTransferHash([
      "wh-src",
      "wh-other",
      "Replenish",
      null,
      [{ productId: "p1", qty: "3.000", serialFp: canonicalSerialFp(["INV-001", "INV-002", "INV-003"]), notes: null }],
    ]);
    expect(hDiffSerial).not.toBe(hOrder1);
    expect(hDiffQty).not.toBe(hOrder1);
    expect(hDiffWh).not.toBe(hOrder1);

    // Receipt goodFp vs dmgFp are independently fingerprinted
    const hRecvGood = canonicalTransferHash([
      "trf-1",
      null,
      [{ lineId: "l1", goodQty: "1.000", dmgQty: "1.000", goodFp: canonicalSerialFp(["SN-1"]), dmgFp: canonicalSerialFp(["SN-2"]) }],
    ]);
    const hRecvSwapped = canonicalTransferHash([
      "trf-1",
      null,
      [{ lineId: "l1", goodQty: "1.000", dmgQty: "1.000", goodFp: canonicalSerialFp(["SN-2"]), dmgFp: canonicalSerialFp(["SN-1"]) }],
    ]);
    expect(hRecvSwapped).not.toBe(hRecvGood);

    // Maximum permitted batch of 10,000 serials stays fixed at 64 chars (<= 4096 DB constraint)
    const tenThousandSerials = Array.from({ length: 10000 }, (_, i) => `PANEL-2026-SERIAL-${i.toString().padStart(5, "0")}`);
    const largeFp = canonicalTransferHash([
      "wh-src",
      "wh-dst",
      "Large solar shipment",
      "Max batch notes",
      [{ productId: "p1", qty: "10000.000", serialFp: canonicalSerialFp(tenThousandSerials), notes: null }],
    ]);
    expect(largeFp).toHaveLength(64);
    expect(largeFp.length).toBeLessThanOrEqual(4096);
  });

  it("M21-03: enforces bounds-checked safe_unit_cost_inr across movement cost writes", () => {
    expect(MIGRATION_0021).toContain("CREATE OR REPLACE FUNCTION private.safe_unit_cost_inr");
    expect(MIGRATION_0021).toContain("USING ERRCODE = '22023';");
    for (const fnName of [
      "private.settle_warehouse_transfer_line_stock",
      "public.mark_inventory_damaged_atomic",
      "public.recover_damaged_inventory_atomic",
      "public.write_off_damaged_inventory_atomic",
    ]) {
      expect(extractFunctionBody(MIGRATION_0021, fnName)).toContain("private.safe_unit_cost_inr(");
    }
  });

  it("keeps operational idempotency RLS and response payloads free of financial/valuation metrics", () => {
    const policySection = (
      MIGRATION_0021.split("CREATE POLICY inventory_action_idempotency_select_scoped")[1] ?? ""
    ).split("-- ----------------------------------------------------------------------------")[0] ?? "";
    expect(policySection).toContain("actor_user_id = auth.uid()");
    expect(policySection).not.toContain("'damage_recovery',");
    expect(policySection).not.toContain("'damage_writeoff'");
    expect(policySection).not.toContain("'damage_recovery_reject'");

    const operationalBody = (
      MIGRATION_0021.split("CREATE OR REPLACE FUNCTION public.dispatch_warehouse_transfer_atomic")[1] ?? ""
    ).split("CREATE OR REPLACE FUNCTION public.reject_damage_recovery_request_atomic")[0] ?? "";
    expect(operationalBody).not.toContain("'usableValueAfterInr'");
    expect(operationalBody).not.toContain("'avgUnitCostAfterInr'");
    expect(operationalBody).not.toContain("'recoveredValueInr'");
    expect(operationalBody).not.toContain("'writeoffExpenseInr'");
    expect(operationalBody).not.toContain("'impairmentLossInr'");
  });

  it("M21-02: repairs verification SQL fixtures and includes all single-session & multi-session coverage", () => {
    // Repaired fixture schemas & named opening-stock RPC args
    expect(VERIFICATION_0021).toContain("public.create_company_workspace");
    expect(VERIFICATION_0021).toContain("'sales_executive'");
    expect(VERIFICATION_0021).toContain("joined_at");
    expect(VERIFICATION_0021).toContain("unit_of_measure");
    expect(VERIFICATION_0021).toContain("'dc_cable'");
    expect(VERIFICATION_0021).toContain("'hybrid_inverter'");
    expect(VERIFICATION_0021).toContain("p_serial_numbers =>");
    expect(VERIFICATION_0021).not.toContain("'branch'");
    expect(VERIFICATION_0021).not.toContain("'project_site'");
    expect(VERIFICATION_0021).not.toMatch(/'sales'\s*,\s*'active'/);

    // Narrow SQLSTATE handling & deferred checks
    expect(VERIFICATION_0021).toContain("swaffy.confirm_staging_test");
    expect(VERIFICATION_0021).toContain("GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;");
    expect(VERIFICATION_0021).toContain("SET CONSTRAINTS ALL IMMEDIATE;");

    // Expanded coverage
    expect(VERIFICATION_0021).toContain("Batch 1 of 3");
    expect(VERIFICATION_0021).toContain("Batch 3 of 3");
    expect(VERIFICATION_0021).toContain("FAIL 2D-10");
    expect(VERIFICATION_0021).toContain("FAIL 3C-replay");
    expect(VERIFICATION_0021).toContain("FAIL 3F-replay");
    expect(VERIFICATION_0021).toContain("FAIL 4C-1");
    expect(VERIFICATION_0021).toContain("FAIL 4E-2");
    expect(VERIFICATION_0021).toContain("FAIL 5F");
    expect(VERIFICATION_0021).toContain("Test 6A");
    expect(VERIFICATION_0021).toContain("Test 6B");
    expect(VERIFICATION_0021).toContain("Test 6C");
    expect(VERIFICATION_0021).toContain("ROLLBACK;");
  });
});
