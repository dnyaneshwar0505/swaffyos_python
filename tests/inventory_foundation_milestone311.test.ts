import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { COMPANY_ROLES, hasPermission } from "@/lib/permissions";
import type {
  InventoryMovementType,
  Tables,
  TablesInsert,
  TablesUpdate,
  WarehouseType,
} from "@/types/database";

const MIGRATION_0018 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261211000018_inventory_foundation.sql"
  ),
  "utf8"
);

/**
 * NOTE ON TEST SCOPE:
 * These unit tests verify static SQL invariants, TypeScript schema/ledger
 * contracts, and role-permission alignment for Migration 0018.
 * Live PostgreSQL, RLS policy enforcement, and trigger execution remain
 * unverified until Migration 0018 is applied to a real PostgreSQL instance.
 */
describe("Milestone 3.1.1 — Migration 0018 Inventory Foundation", () => {
  it("enables and forces RLS with REVOKE ALL across all five inventory tables", () => {
    const tables = [
      "public.warehouses",
      "public.inventory_balances",
      "public.inventory_movements",
      "public.inventory_valuations",
      "public.inventory_movement_costs",
    ];

    for (const table of tables) {
      expect(MIGRATION_0018).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
      expect(MIGRATION_0018).toContain(
        `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0018).toContain(
        `ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`
      );
      expect(MIGRATION_0018).toContain(
        `REVOKE ALL ON ${table} FROM PUBLIC, anon, authenticated;`
      );
    }
  });

  it("enforces tenant-scoped composite foreign keys and strict precision types", () => {
    // Warehouses & operational balances composite FKs
    expect(MIGRATION_0018).toContain(
      "CONSTRAINT warehouses_company_id_id_unique UNIQUE (company_id, id)"
    );
    expect(MIGRATION_0018).toContain(
      "CONSTRAINT inventory_balances_company_wh_prod_unique\n    UNIQUE (company_id, warehouse_id, company_product_id)"
    );
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, warehouse_id)\n    REFERENCES public.warehouses(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, company_product_id)\n    REFERENCES public.company_products(company_id, id)\n    ON DELETE RESTRICT"
    );

    // Movements composite FKs (product, warehouse, source/destination transfer warehouses, project)
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, source_warehouse_id)\n    REFERENCES public.warehouses(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, destination_warehouse_id)\n    REFERENCES public.warehouses(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, project_id)\n    REFERENCES public.projects(company_id, id)\n    ON DELETE RESTRICT"
    );

    // Financial valuation linked strictly 1:1 to company/warehouse/product balance
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, warehouse_id, company_product_id)\n    REFERENCES public.inventory_balances(company_id, warehouse_id, company_product_id)\n    ON DELETE RESTRICT"
    );

    // Movement cost snapshots linked 1:1 to company-scoped inventory_movements
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, movement_id)\n    REFERENCES public.inventory_movements(company_id, id)\n    ON DELETE RESTRICT"
    );
    expect(MIGRATION_0018).toContain(
      "FOREIGN KEY (company_id, source_issue_movement_id)\n    REFERENCES public.inventory_movements(company_id, id)\n    ON DELETE RESTRICT"
    );

    // Approved numeric precisions
    expect(MIGRATION_0018).toContain("on_hand_qty numeric(12, 3)");
    expect(MIGRATION_0018).toContain("reserved_qty numeric(12, 3)");
    expect(MIGRATION_0018).toContain("damaged_qty numeric(12, 3)");
    expect(MIGRATION_0018).toContain("usable_value_inr numeric(16, 2)");
    expect(MIGRATION_0018).toContain("avg_unit_cost_inr numeric(16, 4)");
    expect(MIGRATION_0018).toContain("damaged_cost_basis_inr numeric(16, 2)");
    expect(MIGRATION_0018).toContain("cumulative_writeoff_inr numeric(16, 2)");
    expect(MIGRATION_0018).toContain("cumulative_impairment_inr numeric(16, 2)");
  });

  it("keeps purchase costs and financial valuations out of operational inventory tables", () => {
    const balancesBlockMatch = MIGRATION_0018.match(
      /CREATE TABLE IF NOT EXISTS public\.inventory_balances[\s\S]*?\);/
    );
    const movementsBlockMatch = MIGRATION_0018.match(
      /CREATE TABLE IF NOT EXISTS public\.inventory_movements[\s\S]*?\);/
    );

    expect(balancesBlockMatch).not.toBeNull();
    expect(movementsBlockMatch).not.toBeNull();

    for (const operationalDdl of [
      balancesBlockMatch![0],
      movementsBlockMatch![0],
    ]) {
      // Operational tables must contain zero financial valuation/cost columns
      expect(operationalDdl).not.toMatch(
        /\b\w*(purchase_cost|unit_cost|value_inr|avg_unit_cost|cost_basis|writeoff_expense|impairment_loss|supplier_credit)\w*\b/i
      );
      expect(operationalDdl).not.toMatch(/\bnumeric\(16,\s*[24]\)/i);
    }
  });

  it("enforces non-negative quantity, reserved <= on_hand, positive movement qty, and non-negative valuation checks", () => {
    expect(MIGRATION_0018).toContain("CHECK (on_hand_qty >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (reserved_qty >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (damaged_qty >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (reserved_qty <= on_hand_qty)");
    expect(MIGRATION_0018).toContain("CHECK (quantity > 0)");
    expect(MIGRATION_0018).toContain("source_warehouse_id <> destination_warehouse_id");

    // Valuation & cost snapshot non-negative + mathematical closure constraints
    expect(MIGRATION_0018).toContain("CHECK (usable_value_inr >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (avg_unit_cost_inr >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (damaged_cost_basis_inr >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (cumulative_writeoff_inr >= 0)");
    expect(MIGRATION_0018).toContain("CHECK (cumulative_impairment_inr >= 0)");
    expect(MIGRATION_0018).toContain(
      "CHECK (usable_value_after_inr - usable_value_before_inr = usable_value_delta_inr)"
    );
    expect(MIGRATION_0018).toContain(
      "CHECK (damaged_basis_after_inr - damaged_basis_before_inr = damaged_basis_delta_inr)"
    );
    expect(MIGRATION_0018).toContain(
      "CHECK (NOT (writeoff_expense_inr > 0 AND impairment_loss_inr > 0))"
    );
  });

  it("blocks direct client writes on balances/ledgers/valuations and makes ledgers append-only", () => {
    // Only SELECT granted on balances, movements, valuations, movement_costs
    for (const table of [
      "public.inventory_balances",
      "public.inventory_movements",
      "public.inventory_valuations",
      "public.inventory_movement_costs",
    ]) {
      expect(MIGRATION_0018).toContain(`GRANT SELECT ON ${table} TO authenticated;`);
      expect(MIGRATION_0018).not.toContain(`GRANT INSERT ON ${table}`);
      expect(MIGRATION_0018).not.toContain(`GRANT UPDATE ON ${table}`);
      expect(MIGRATION_0018).not.toContain(`GRANT DELETE ON ${table}`);
    }

    // Warehouses grants column-level INSERT & UPDATE only (never DELETE or audit-column UPDATE)
    expect(MIGRATION_0018).toContain("GRANT SELECT ON public.warehouses TO authenticated;");
    expect(MIGRATION_0018).toContain("GRANT INSERT (");
    expect(MIGRATION_0018).toContain("GRANT UPDATE (");
    expect(MIGRATION_0018).not.toContain("GRANT UPDATE ON public.warehouses");
    expect(MIGRATION_0018).not.toContain("GRANT DELETE ON public.warehouses");

    // Append-only trigger guards on movements and movement_costs
    expect(MIGRATION_0018).toContain(
      "Inventory movement records are append-only and immutable."
    );
    expect(MIGRATION_0018).toContain(
      "Inventory movement cost snapshots are append-only and immutable."
    );
    expect(MIGRATION_0018).toContain(
      "BEFORE INSERT OR UPDATE OR DELETE ON public.inventory_movements"
    );
    expect(MIGRATION_0018).toContain(
      "BEFORE INSERT OR UPDATE OR DELETE ON public.inventory_movement_costs"
    );
  });

  it("restricts confidential valuation tables away from operations, project_manager, service, sales, and surveyor", () => {
    // SQL RLS check: inventory_valuations & inventory_movement_costs allow ONLY owner, company_admin, finance
    for (const policyName of [
      "inventory_valuations_select_financial_only",
      "inventory_movement_costs_select_financial_only",
    ]) {
      const policyBlockMatch = MIGRATION_0018.match(
        new RegExp(`CREATE POLICY ${policyName}[\\s\\S]*?;`)
      );
      expect(policyBlockMatch).not.toBeNull();
      const sql = policyBlockMatch![0];
      expect(sql).toContain("ARRAY['owner', 'company_admin', 'finance']");
      for (const excludedRole of [
        "operations",
        "project_manager",
        "service",
        "sales_manager",
        "sales_executive",
        "surveyor",
      ]) {
        expect(sql).not.toContain(`'${excludedRole}'`);
      }
    }

    // Operational balances & movements exclude PM, service, sales, surveyor
    for (const policyName of [
      "warehouses_select_scoped",
      "inventory_balances_select_scoped",
      "inventory_movements_select_scoped",
    ]) {
      const policyBlockMatch = MIGRATION_0018.match(
        new RegExp(`CREATE POLICY ${policyName}[\\s\\S]*?;`)
      );
      expect(policyBlockMatch).not.toBeNull();
      const sql = policyBlockMatch![0];
      expect(sql).toContain(
        "ARRAY['owner', 'company_admin', 'operations', 'finance']"
      );
      expect(sql).not.toContain("'project_manager'");
    }

    // TypeScript ROLE_PERMISSIONS alignment across all 9 roles
    for (const role of COMPANY_ROLES) {
      const isFinancial =
        role === "owner" || role === "company_admin" || role === "finance";
      const isInventoryOperator =
        isFinancial || role === "operations";
      const isWarehouseViewer =
        isInventoryOperator || role === "project_manager";

      expect(hasPermission(role, "inventory:read_valuation")).toBe(isFinancial);
      expect(hasPermission(role, "inventory:manage_valuation")).toBe(
        isFinancial
      );
      expect(hasPermission(role, "inventory:read_balances")).toBe(
        isInventoryOperator
      );
      expect(hasPermission(role, "inventory:read_availability")).toBe(
        isWarehouseViewer
      );
      expect(hasPermission(role, "inventory:manage_warehouses")).toBe(
        role === "owner" || role === "company_admin" || role === "operations"
      );
    }
  });

  it("provisions default warehouses with narrow conflict targeting and protects defaults atomically", () => {
    expect(MIGRATION_0018).toContain(
      "CREATE OR REPLACE FUNCTION private.provision_default_company_warehouse"
    );
    expect(MIGRATION_0018).toContain(
      "ON CONFLICT (company_id) WHERE is_default DO NOTHING;"
    );
    expect(MIGRATION_0018).not.toContain("\n      ON CONFLICT DO NOTHING;");
    expect(MIGRATION_0018).toContain(
      "CREATE TRIGGER trg_companies_provision_default_warehouse\n  AFTER INSERT ON public.companies"
    );
    expect(MIGRATION_0018).toContain(
      "CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_single_default_idx\n  ON public.warehouses (company_id)\n  WHERE is_default;"
    );
    expect(MIGRATION_0018).toContain(
      "CREATE CONSTRAINT TRIGGER trg_warehouses_verify_default_invariant\n  AFTER INSERT OR UPDATE OR DELETE ON public.warehouses\n  DEFERRABLE INITIALLY DEFERRED"
    );
    expect(MIGRATION_0018).toContain(
      "CREATE OR REPLACE FUNCTION public.set_default_warehouse_atomic("
    );
    expect(MIGRATION_0018).toContain(
      "Only company owners or admins may change default status or warehouse type."
    );

    // Must never insert fabricated stock balances, movements, or valuations in 0018
    expect(MIGRATION_0018).not.toMatch(/INSERT INTO public\.inventory_balances/i);
    expect(MIGRATION_0018).not.toMatch(/INSERT INTO public\.inventory_movements/i);
    expect(MIGRATION_0018).not.toMatch(/INSERT INTO public\.inventory_valuations/i);
    expect(MIGRATION_0018).not.toMatch(
      /INSERT INTO public\.inventory_movement_costs/i
    );
  });

  it("enforces transfer pairing, recovery conservation, source-issue provenance, balance/valuation sync, and removes premature movement types", () => {
    // MEDIUM-1: deferred transfer pair trigger + cross-company protection
    expect(MIGRATION_0018).toContain(
      "CREATE CONSTRAINT TRIGGER trg_inventory_movements_verify_transfer_pair\n  AFTER INSERT ON public.inventory_movements\n  DEFERRABLE INITIALLY DEFERRED"
    );
    expect(MIGRATION_0018).toContain(
      "ON public.inventory_movements (transfer_group_id, movement_type)"
    );
    expect(MIGRATION_0018).toContain("cannot span multiple companies");

    // MEDIUM-3A/B/C/D: recovery conservation, source_issue checks, balance/valuation reconciliation, qty snapshots
    expect(MIGRATION_0018).toContain(
      "CONSTRAINT inventory_movement_costs_recovery_conservation_chk"
    );
    expect(MIGRATION_0018).toContain(
      "CONSTRAINT inventory_movement_costs_source_issue_not_self_chk"
    );
    expect(MIGRATION_0018).toContain(
      "source_issue_movement_id must reference a project_issue movement for the same company, product, and project."
    );
    expect(MIGRATION_0018).toContain(
      "CREATE CONSTRAINT TRIGGER trg_inventory_balances_verify_valuation\n  AFTER INSERT OR UPDATE ON public.inventory_balances\n  DEFERRABLE INITIALLY DEFERRED"
    );
    expect(MIGRATION_0018).toContain(
      "CREATE CONSTRAINT TRIGGER trg_inventory_valuations_verify_balance\n  AFTER INSERT OR UPDATE OR DELETE ON public.inventory_valuations\n  DEFERRABLE INITIALLY DEFERRED"
    );

    // LOW-1 audit closure: stock_adjustment_out write-off conservation & intact other rules
    expect(MIGRATION_0018).toContain(
      "IF v_mov.movement_type = 'stock_adjustment_out'\n       AND NEW.writeoff_expense_inr <> (-NEW.usable_value_delta_inr) THEN"
    );
    expect(MIGRATION_0018).toContain(
      "ELSIF v_mov.movement_type <> 'stock_adjustment_out' AND NEW.writeoff_expense_inr <> 0 THEN"
    );
    expect(MIGRATION_0018).toContain(
      "IF v_mov.movement_type = 'damage_writeoff'\n       AND NEW.writeoff_expense_inr <> (-NEW.damaged_basis_delta_inr) THEN"
    );

    // LOW-2: premature movement types removed from DDL, warehouse_id NOT NULL, reference pairing check
    expect(MIGRATION_0018).not.toMatch(/'project_install'|'project_uninstall'/);
    expect(MIGRATION_0018).toContain("warehouse_id uuid NOT NULL");
    expect(MIGRATION_0018).toContain(
      "CONSTRAINT inventory_movements_ref_pair_chk\n    CHECK (reference_id IS NULL OR reference_type IS NOT NULL)"
    );

    // LOW-3 / LOW-2 audit closure: verification SQL assertions present
    const verificationSqlPath = path.resolve(
      import.meta.dirname,
      "./security/inventory_0018_verification.sql"
    );
    expect(fs.existsSync(verificationSqlPath)).toBe(true);
    const verificationSql = fs.readFileSync(verificationSqlPath, "utf8");
    expect(verificationSql).toContain("swaffy.confirm_staging_test");
    expect(verificationSql).toContain("ROLLBACK;");
    expect(verificationSql).toContain("'project_return_damaged'");
    expect(verificationSql).toContain("'damage_writeoff'");
    expect(verificationSql).toContain("'stock_adjustment_out'");
    expect(verificationSql).toContain("DELETE FROM public.inventory_valuations");
    expect(verificationSql).toContain("DELETE FROM public.inventory_balances");
  });

  it("aligns database TypeScript contracts including RPC-only Insert/Update restrictions", () => {
    const warehouseTypes: WarehouseType[] = ["main", "site", "transit"];
    const movementTypes: InventoryMovementType[] = [
      "opening_stock",
      "grn_receipt",
      "project_issue",
      "project_return_good",
      "project_return_damaged",
      "supplier_return_usable",
      "supplier_return_damaged",
      "warehouse_transfer_out",
      "warehouse_transfer_in",
      "stock_adjustment_in",
      "stock_adjustment_out",
      "damage_mark",
      "damage_recovery",
      "damage_writeoff",
    ];

    expect(warehouseTypes).toHaveLength(3);
    expect(movementTypes).toHaveLength(14);

    // Type-level compile verification for Table Row / Insert / Update contracts
    const sampleWarehouse: Tables<"warehouses"> = {
      id: "00000000-0000-4000-8000-000000000001",
      company_id: "00000000-0000-4000-8000-000000000002",
      name: "Main Warehouse",
      code: "MAIN",
      warehouse_type: "main",
      address: null,
      city: null,
      state: null,
      pin_code: null,
      is_default: true,
      is_active: true,
      created_by: null,
      updated_by: null,
      created_at: "2026-12-11T00:00:00Z",
      updated_at: "2026-12-11T00:00:00Z",
    };
    const warehouseInsert: TablesInsert<"warehouses"> = {
      company_id: sampleWarehouse.company_id,
      name: "Site Store 1",
      warehouse_type: "site",
    };
    const warehouseUpdate: TablesUpdate<"warehouses"> = {
      name: "Site Store Alpha",
      is_active: true,
    };

    type BalanceInsertIsNever = TablesInsert<"inventory_balances"> extends never
      ? true
      : false;
    type MovementUpdateIsNever = TablesUpdate<"inventory_movements"> extends never
      ? true
      : false;
    type ValuationInsertIsNever = TablesInsert<"inventory_valuations"> extends never
      ? true
      : false;
    type CostUpdateIsNever = TablesUpdate<"inventory_movement_costs"> extends never
      ? true
      : false;

    const typeContracts: [
      BalanceInsertIsNever,
      MovementUpdateIsNever,
      ValuationInsertIsNever,
      CostUpdateIsNever,
    ] = [true, true, true, true];

    expect(sampleWarehouse.is_default).toBe(true);
    expect(warehouseInsert.warehouse_type).toBe("site");
    expect(warehouseUpdate.is_active).toBe(true);
    expect(typeContracts).toEqual([true, true, true, true]);
  });

  it("keeps migrations 0001–0017 strictly intact with no premature procurement tables in 0018", () => {
    const migrationsDir = path.resolve(
      import.meta.dirname,
      "../supabase/migrations"
    );
    const files = fs.readdirSync(migrationsDir).sort();
    expect(files.length).toBeGreaterThanOrEqual(18);
    expect(files[17]).toBe("20261211000018_inventory_foundation.sql");

    // Must not introduce future PO/GRN/supplier-return/project-material tables yet
    expect(MIGRATION_0018).not.toMatch(
      /CREATE TABLE IF NOT EXISTS public\.(purchase_orders|goods_receipts|supplier_returns|project_material_requirements|inventory_serial_units)/i
    );
  });
});
