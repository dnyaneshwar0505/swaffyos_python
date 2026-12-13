/**
 * MOCKED INVENTORY STOCK-OPERATIONS QUERY & ACTION TESTS (Stage 3.1.3.4.2C)
 *
 * NOTE ON TEST SCOPE:
 * - Queries and server actions here run against an in-memory TypeScript simulation
 *   of Supabase PostgREST + RPC calls.
 * - They verify authorization gates, Zod validation, exact Migration 0020 RPC
 *   signatures/arguments, tenant scoping, financial privacy, error classification,
 *   submission-token passing, and cache revalidation.
 * - Live PostgreSQL RLS, triggers, and multi-session locking remain unverified until
 *   Migrations 0018–0021 are deployed to staging and verified with PostgreSQL scripts.
 */
import fs from "node:fs";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANY_ROLES, type CompanyRole } from "@/lib/permissions";
import {
  AuthorizationError,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { createClientSubmissionToken } from "@/lib/utils/submissionToken";
import type { Database } from "@/types/database";

vi.mock("server-only", () => ({}));

const {
  mockRevalidatePath,
  mockState,
  mockCreateServerClient,
  mockGetActiveModuleContext,
} = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "user-1", email: "ops@example.com" } as {
      id: string;
      email: string;
    } | null,
    authError: null as { message: string } | null,
    moduleContextStatus: "ready" as "ready" | "needs_onboarding" | "error",
    authContext: {
      userId: "user-1",
      companyId: "company-a",
      role: "finance" as CompanyRole,
      status: "active" as WorkspaceAuthorizationContext["status"],
    },
    hasPermissionOverride: null as
      | ((role: CompanyRole, permission: string) => boolean)
      | null,
    queriedTables: [] as string[],
    queryLogs: [] as Array<{
      table: string;
      limit: number | null;
      eqFilters: Array<[string, unknown]>;
    }>,
    tableErrors: {} as Record<
      string,
      { message: string; code?: string } | null
    >,
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    rpcResponder: null as
      | ((
          fn: string,
          args: Record<string, unknown>
        ) => {
          data: unknown;
          error: { message: string; code?: string } | null;
        })
      | null,
    tables: {
      warehouses: [] as Array<Record<string, unknown>>,
      company_products: [] as Array<Record<string, unknown>>,
      inventory_balances: [] as Array<Record<string, unknown>>,
      inventory_movements: [] as Array<Record<string, unknown>>,
      inventory_serial_numbers: [] as Array<Record<string, unknown>>,
      inventory_valuations: [] as Array<Record<string, unknown>>,
      inventory_movement_costs: [] as Array<Record<string, unknown>>,
    } as Record<string, Array<Record<string, unknown>>>,
  },
  mockCreateServerClient: vi.fn(),
  mockGetActiveModuleContext: vi.fn(),
}));

vi.mock("@/lib/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/permissions")>();
  return {
    ...actual,
    hasPermission: (...args: Parameters<typeof actual.hasPermission>) => {
      if (mockState.hasPermissionOverride) {
        return mockState.hasPermissionOverride(args[0], args[1]);
      }
      return actual.hasPermission(...args);
    },
  };
});

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateServerClient,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

import {
  recordNegativeStockAdjustmentAction,
  recordOpeningStockAction,
  recordPositiveStockAdjustmentAction,
  setInventoryReorderLevelAction,
} from "@/lib/inventory/actions";
import {
  checkOpeningStockEligibility,
  getInventoryDashboardData,
  getStockOperationsContext,
  listAvailableSerialsForAdjustmentOut,
} from "@/lib/inventory/queries";

const IDS = {
  companyA: "11111111-1111-4111-8111-111111111111",
  companyB: "22222222-2222-4222-8222-222222222222",
  user1: "33333333-3333-4333-8333-333333333333",
  whMain: "44444444-4444-4444-8444-444444444444",
  whInactive: "55555555-5555-4555-8555-555555555555",
  whCompanyB: "66666666-6666-4666-8666-666666666666",
  prodStocked: "77777777-7777-4777-8777-777777777777",
  prodUnstockedTracked: "88888888-8888-4888-8888-888888888888",
  prodArchived: "99999999-9999-4999-8999-999999999999",
  prodCompanyB: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  bal1: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  mov1: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};

function makeAuthContext(
  role: CompanyRole,
  companyId = IDS.companyA,
  status: WorkspaceAuthorizationContext["status"] = "active"
): WorkspaceAuthorizationContext {
  return {
    userId: IDS.user1,
    companyId,
    role,
    status,
  };
}

function createMockSupabase(): SupabaseClient<Database> {
  function createBuilder(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    const eqFilters: Array<[string, unknown]> = [];
    const orders: Array<{ column: string; ascending: boolean }> = [];
    let rangeWindow: { from: number; to: number } | null = null;
    let limitCount: number | null = null;
    let mode: "many" | "maybeSingle" = "many";

    const execute = () => {
      mockState.queryLogs.push({
        table,
        limit: limitCount,
        eqFilters: [...eqFilters],
      });
      const tableError = mockState.tableErrors[table];
      if (tableError) {
        return { data: null, error: tableError };
      }

      const source = [...(mockState.tables[table] ?? [])];
      let filtered = source.filter((row) => filters.every((fn) => fn(row)));
      if (orders.length > 0) {
        filtered = [...filtered].sort((a, b) => {
          for (const ord of orders) {
            const av = a[ord.column];
            const bv = b[ord.column];
            if (av === bv) continue;
            if (typeof av === "boolean" && typeof bv === "boolean") {
              const cmp = av === bv ? 0 : av ? 1 : -1;
              return ord.ascending ? cmp : -cmp;
            }
            const as = String(av ?? "");
            const bs = String(bv ?? "");
            const cmp = as < bs ? -1 : as > bs ? 1 : 0;
            return ord.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }
      if (mode === "maybeSingle") {
        return { data: filtered[0] ?? null, error: null };
      }
      if (rangeWindow) {
        return {
          data: filtered.slice(rangeWindow.from, rangeWindow.to + 1),
          error: null,
        };
      }
      if (limitCount !== null) {
        return {
          data: filtered.slice(0, limitCount),
          error: null,
        };
      }
      return { data: filtered, error: null };
    };

    const builder = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        eqFilters.push([col, val]);
        filters.push((row) => row[col] === val);
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orders.push({ column: col, ascending: opts?.ascending ?? true });
        return builder;
      },
      limit: (count: number) => {
        limitCount = count;
        return Promise.resolve(execute());
      },
      range: (from: number, to: number) => {
        rangeWindow = { from, to };
        return Promise.resolve(execute());
      },
      maybeSingle: () => {
        mode = "maybeSingle";
        return Promise.resolve(execute());
      },
      then: (resolve: (val: unknown) => unknown) =>
        Promise.resolve(execute()).then(resolve),
    };

    return builder;
  }

  return {
    auth: {
      getUser: async () => ({
        data: { user: mockState.user },
        error: mockState.authError,
      }),
    },
    from: (table: string) => {
      mockState.queriedTables.push(table);
      return createBuilder(table);
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      mockState.rpcCalls.push({ fn, args });
      if (mockState.rpcResponder) {
        return mockState.rpcResponder(fn, args);
      }
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient<Database>;
}

beforeEach(() => {
  mockRevalidatePath.mockReset();
  mockState.queriedTables = [];
  mockState.queryLogs = [];
  mockState.tableErrors = {};
  mockState.hasPermissionOverride = null;
  mockState.rpcCalls = [];
  mockState.rpcResponder = null;
  mockState.user = { id: IDS.user1, email: "ops@example.com" };
  mockState.authError = null;
  mockState.moduleContextStatus = "ready";
  mockState.authContext = makeAuthContext("finance");

  mockState.tables = {
    warehouses: [
      {
        id: IDS.whMain,
        company_id: IDS.companyA,
        name: "Main Solar Depot",
        code: "MAIN",
        warehouse_type: "main",
        is_default: true,
        is_active: true,
      },
      {
        id: IDS.whInactive,
        company_id: IDS.companyA,
        name: "Closed Yard",
        code: "OLD",
        warehouse_type: "site",
        is_default: false,
        is_active: false,
      },
      {
        id: IDS.whCompanyB,
        company_id: IDS.companyB,
        name: "Foreign Tenant Warehouse",
        code: "FOR",
        warehouse_type: "main",
        is_default: true,
        is_active: true,
      },
    ],
    company_products: [
      {
        id: IDS.prodStocked,
        company_id: IDS.companyA,
        name: "545W Mono PERC Panel",
        sku: "PNL-545",
        category: "solar_panel",
        product_type: "hardware",
        brand: "SunPeak",
        model_number: "SP-545",
        unit_of_measure: "pcs",
        is_archived: false,
        is_serial_tracked: true,
      },
      {
        id: IDS.prodUnstockedTracked,
        company_id: IDS.companyA,
        name: "10kW Hybrid Inverter",
        sku: "INV-10K",
        category: "inverter",
        product_type: "hardware",
        brand: "VoltGrid",
        model_number: "VG-10H",
        unit_of_measure: "pcs",
        is_archived: false,
        is_serial_tracked: true,
      },
      {
        id: IDS.prodArchived,
        company_id: IDS.companyA,
        name: "Legacy 330W Poly Panel",
        sku: "PNL-330",
        category: "solar_panel",
        product_type: "hardware",
        brand: "OldSun",
        model_number: "OS-330",
        unit_of_measure: "pcs",
        is_archived: true,
        is_serial_tracked: false,
      },
      {
        id: IDS.prodCompanyB,
        company_id: IDS.companyB,
        name: "Company B Secret SKU",
        sku: "B-SEC",
        category: "inverter",
        product_type: "hardware",
        brand: "OtherCo",
        model_number: "OC-1",
        unit_of_measure: "pcs",
        is_archived: false,
        is_serial_tracked: true,
      },
    ],
    inventory_balances: [
      {
        id: IDS.bal1,
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        on_hand_qty: 20,
        reserved_qty: 4,
        damaged_qty: 1,
        reorder_level: 5,
        last_movement_at: "2026-12-10T10:00:00Z",
      },
      {
        id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        company_id: IDS.companyB,
        warehouse_id: IDS.whCompanyB,
        company_product_id: IDS.prodCompanyB,
        on_hand_qty: 99,
        reserved_qty: 0,
        damaged_qty: 0,
        reorder_level: 10,
        last_movement_at: "2026-12-10T10:00:00Z",
      },
    ],
    inventory_movements: [
      {
        id: IDS.mov1,
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
      },
      {
        id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        company_id: IDS.companyB,
        warehouse_id: IDS.whCompanyB,
        company_product_id: IDS.prodCompanyB,
      },
    ],
    inventory_serial_numbers: [
      {
        id: "s1",
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        serial_number: "SP545-002",
        status: "available",
        created_at: "2026-12-10T10:00:00Z",
      },
      {
        id: "s2",
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        serial_number: "SP545-001",
        status: "available",
        created_at: "2026-12-10T09:00:00Z",
      },
      {
        id: "s3",
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        serial_number: "SP545-RES",
        status: "reserved",
        created_at: "2026-12-10T09:00:00Z",
      },
      {
        id: "s4",
        company_id: IDS.companyA,
        warehouse_id: IDS.whInactive,
        company_product_id: IDS.prodStocked,
        serial_number: "SP545-OTHER-WH",
        status: "available",
        created_at: "2026-12-10T09:00:00Z",
      },
      {
        id: "s5",
        company_id: IDS.companyB,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        serial_number: "SP545-TENANT-B",
        status: "available",
        created_at: "2026-12-10T09:00:00Z",
      },
    ],
    inventory_valuations: [
      {
        id: "v1",
        company_id: IDS.companyA,
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodStocked,
        usable_value_inr: 240_000,
        avg_unit_cost_inr: 12_000,
        damaged_cost_basis_inr: 12_000,
        cumulative_writeoff_inr: 0,
        cumulative_impairment_inr: 0,
      },
    ],
    inventory_movement_costs: [],
  };

  mockCreateServerClient.mockImplementation(async () => createMockSupabase());
  mockGetActiveModuleContext.mockImplementation(async () => {
    if (mockState.moduleContextStatus !== "ready") {
      return {
        status: mockState.moduleContextStatus,
        message: "Active company workspace membership is required.",
      };
    }
    return {
      status: "ready",
      authContext: mockState.authContext,
    };
  });
});

describe("Milestone 3.1.3.4.2C — Stage A Queries and Server Actions", () => {
  describe("operational queries and financial privacy", () => {
    it("exposes unstocked products, isSerialTracked, archived flags, and operational balances without scanning inventory_movements", async () => {
      // Simulate a failing or huge movement history — getStockOperationsContext must NOT scan movements
      mockState.tableErrors.inventory_movements = {
        message: "movements table should never be queried by getStockOperationsContext",
      };
      const supabase = createMockSupabase();
      const res = await getStockOperationsContext(makeAuthContext("operations"), {
        supabase,
      });

      expect(res.errorMessage).toBeNull();
      expect(res.migrationPending).toBe(false);

      // Zero financial queries and zero full-table movement scans dispatched
      expect(mockState.queriedTables).not.toContain("inventory_valuations");
      expect(mockState.queriedTables).not.toContain("inventory_movement_costs");
      expect(mockState.queriedTables).not.toContain("inventory_movements");

      // Cross-company warehouses/products/balances excluded
      expect(res.warehouses.map((w) => w.id)).toEqual([IDS.whMain, IDS.whInactive]);
      expect(res.products.map((p) => p.id)).toContain(IDS.prodUnstockedTracked);
      expect(res.products.map((p) => p.id)).not.toContain(IDS.prodCompanyB);

      const unstocked = res.products.find((p) => p.id === IDS.prodUnstockedTracked);
      expect(unstocked?.isSerialTracked).toBe(true);
      expect(unstocked?.isArchived).toBe(false);

      const archived = res.products.find((p) => p.id === IDS.prodArchived);
      expect(archived?.isArchived).toBe(true);
      expect(archived?.isSerialTracked).toBe(false);

      // Healthy operational balance included (available = 20 - 4 = 16)
      expect(res.balances).toEqual([
        {
          balanceId: IDS.bal1,
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          onHandQty: 20,
          reservedQty: 4,
          availableQty: 16,
          damagedQty: 1,
          reorderLevel: 5,
          hasBalanceRecord: true,
          hasReservationOverflow: false,
          lastMovementAt: "2026-12-10T10:00:00Z",
        },
      ]);
    });

    it("propagates migration-pending errors safely in getStockOperationsContext and listAvailableSerialsForAdjustmentOut", async () => {
      mockState.tableErrors.inventory_balances = {
        code: "42P01",
        message: 'relation "public.inventory_balances" does not exist',
      };
      const ctxRes = await getStockOperationsContext(makeAuthContext("operations"), {
        supabase: createMockSupabase(),
      });
      expect(ctxRes.migrationPending).toBe(true);
      expect(ctxRes.warehouses).toEqual([]);
      expect(ctxRes.balances).toEqual([]);
      expect(ctxRes.errorMessage).toBeNull();

      mockState.tableErrors = {
        inventory_balances: {
          message: "connection timeout reading inventory_balances",
        },
      };
      const nonMigrationErrCtx = await getStockOperationsContext(
        makeAuthContext("operations"),
        { supabase: createMockSupabase() }
      );
      expect(nonMigrationErrCtx.migrationPending).toBe(false);
      expect(nonMigrationErrCtx.errorMessage).toBeTruthy();

      mockState.tableErrors = {
        inventory_serial_numbers: {
          code: "PGRST205",
          message: "Could not find the table 'public.inventory_serial_numbers' in the schema cache",
        },
      };
      const serialRes = await listAvailableSerialsForAdjustmentOut(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodStocked },
        { supabase: createMockSupabase() }
      );
      expect(serialRes.migrationPending).toBe(true);
      expect(serialRes.serials).toEqual([]);
      expect(serialRes.errorMessage).toBeNull();
    });

    it("checks opening-stock eligibility on demand with indexed limit(1) and distinguishes eligible, ineligible, and unknown", async () => {
      const supabase = createMockSupabase();

      // 1. Eligible unstocked active pair with zero movements
      const eligible = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(eligible).toEqual({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        status: "eligible",
        hasExistingMovements: false,
        hasNonZeroBalance: false,
        hasBalanceRecord: false,
        isWarehouseActive: true,
        isProductArchived: false,
        isSerialTracked: true,
        migrationPending: false,
        errorMessage: null,
      });

      const movLog = mockState.queryLogs.find(
        (entry) => entry.table === "inventory_movements"
      );
      expect(movLog?.limit).toBe(1);
      expect(movLog?.eqFilters).toContainEqual(["company_id", IDS.companyA]);
      expect(movLog?.eqFilters).toContainEqual(["warehouse_id", IDS.whMain]);
      expect(movLog?.eqFilters).toContainEqual([
        "company_product_id",
        IDS.prodUnstockedTracked,
      ]);

      // 2. Existing non-zero balance / movements -> ineligible
      const stocked = await checkOpeningStockEligibility(
        makeAuthContext("owner"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodStocked },
        { supabase }
      );
      expect(stocked.status).toBe("ineligible");
      expect(stocked.hasExistingMovements).toBe(true);
      expect(stocked.hasNonZeroBalance).toBe(true);

      // 3. Inactive warehouse -> ineligible
      const inactiveWh = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: IDS.whInactive, companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(inactiveWh.status).toBe("ineligible");
      expect(inactiveWh.isWarehouseActive).toBe(false);

      // 4. Archived product -> ineligible
      const archivedProd = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodArchived },
        { supabase }
      );
      expect(archivedProd.status).toBe("ineligible");
      expect(archivedProd.isProductArchived).toBe(true);

      // 5. Cross-tenant warehouse -> ineligible
      const crossTenant = await checkOpeningStockEligibility(
        makeAuthContext("owner"),
        { warehouseId: IDS.whCompanyB, companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(crossTenant.status).toBe("ineligible");
      expect(crossTenant.errorMessage).toMatch(/not found/i);

      // 6. Failed movement lookup -> unknown & hasExistingMovements === null (never false/eligible!)
      mockState.tableErrors.inventory_movements = {
        code: "42P01",
        message: 'relation "public.inventory_movements" does not exist',
      };
      const unknownOnMovError = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(unknownOnMovError.status).toBe("unknown");
      expect(unknownOnMovError.hasExistingMovements).toBeNull();
      expect(unknownOnMovError.migrationPending).toBe(true);
      expect(unknownOnMovError.errorMessage).toBeNull();

      // Non-migration DB error also surfaces unknown + sanitized message without raw table names
      mockState.tableErrors.inventory_movements = {
        message: "deadlock or unexpected error on public.inventory_movements",
      };
      const unknownDbErr = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(unknownDbErr.status).toBe("unknown");
      expect(unknownDbErr.hasExistingMovements).toBeNull();
      expect(unknownDbErr.migrationPending).toBe(false);
      expect(unknownDbErr.errorMessage).toBeTruthy();
      expect(unknownDbErr.errorMessage).not.toContain(
        "public.inventory_movements"
      );
      mockState.tableErrors = {};

      // 7. Invalid UUID inputs -> unknown & non-eligible
      const invalidUuid = await checkOpeningStockEligibility(
        makeAuthContext("finance"),
        { warehouseId: "not-a-uuid", companyProductId: IDS.prodUnstockedTracked },
        { supabase }
      );
      expect(invalidUuid.status).toBe("unknown");
      expect(invalidUuid.hasExistingMovements).toBeNull();

      // 8. Unauthorized roles blocked from advisory check
      await expect(
        checkOpeningStockEligibility(
          makeAuthContext("operations"),
          { warehouseId: IDS.whMain, companyProductId: IDS.prodUnstockedTracked },
          { supabase }
        )
      ).rejects.toThrowError(AuthorizationError);
    });

    it("gates financial valuation queries behind canReadValuation in dashboard queries and never queries valuations in stock-ops context", async () => {
      const opsSupabase = createMockSupabase();
      await getStockOperationsContext(makeAuthContext("finance"), {
        supabase: opsSupabase,
      });
      expect(mockState.queriedTables).not.toContain("inventory_valuations");
      expect(mockState.queriedTables).not.toContain("inventory_movement_costs");

      mockState.queriedTables = [];
      const opsDash = await getInventoryDashboardData(makeAuthContext("operations"), {}, {
        supabase: createMockSupabase(),
      });
      expect(opsDash.valuationSummary).toBeNull();
      expect(mockState.queriedTables).not.toContain("inventory_valuations");

      mockState.queriedTables = [];
      const finDash = await getInventoryDashboardData(makeAuthContext("finance"), {}, {
        supabase: createMockSupabase(),
      });
      expect(finDash.valuationSummary).not.toBeNull();
      expect(mockState.queriedTables).toContain("inventory_valuations");
    });

    it("scopes available adjustment-out serials strictly to company, warehouse, product, status='available', and authorized roles", async () => {
      const supabase = createMockSupabase();

      const finRes = await listAvailableSerialsForAdjustmentOut(
        makeAuthContext("finance"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodStocked },
        { supabase }
      );
      expect(finRes.errorMessage).toBeNull();
      expect(finRes.isSerialTracked).toBe(true);
      expect(finRes.serials.map((s) => s.serialNumber)).toEqual([
        "SP545-001",
        "SP545-002",
      ]);

      // Untracked product returns empty serials cleanly
      const untrackedRes = await listAvailableSerialsForAdjustmentOut(
        makeAuthContext("owner"),
        { warehouseId: IDS.whMain, companyProductId: IDS.prodArchived },
        { supabase }
      );
      expect(untrackedRes.isSerialTracked).toBe(false);
      expect(untrackedRes.serials).toEqual([]);

      // Foreign company warehouse blocked cleanly
      const crossTenantRes = await listAvailableSerialsForAdjustmentOut(
        makeAuthContext("owner"),
        { warehouseId: IDS.whCompanyB, companyProductId: IDS.prodStocked },
        { supabase }
      );
      expect(crossTenantRes.serials).toEqual([]);
      expect(crossTenantRes.errorMessage).toMatch(/not found/i);

      // Operations & PM blocked from negative-adjustment serial queries
      await expect(
        listAvailableSerialsForAdjustmentOut(
          makeAuthContext("operations"),
          { warehouseId: IDS.whMain, companyProductId: IDS.prodStocked },
          { supabase }
        )
      ).rejects.toThrowError(AuthorizationError);

      await expect(
        listAvailableSerialsForAdjustmentOut(
          makeAuthContext("project_manager"),
          { warehouseId: IDS.whMain, companyProductId: IDS.prodStocked },
          { supabase }
        )
      ).rejects.toThrowError(AuthorizationError);
    });

    it("rejects unauthorized roles from getStockOperationsContext", async () => {
      const supabase = createMockSupabase();
      const denied: CompanyRole[] = [
        "project_manager",
        "sales_manager",
        "sales_executive",
        "surveyor",
        "service",
      ];
      for (const role of denied) {
        await expect(
          getStockOperationsContext(makeAuthContext(role), { supabase })
        ).rejects.toThrowError(AuthorizationError);
      }
    });
  });

  describe("server actions — contracts, permissions, idempotency, and security", () => {
    it("setInventoryReorderLevelAction permits operations/finance/admin/owner, passes exact RPC args, and supports clear (null)", async () => {
      const token = createClientSubmissionToken();
      mockState.authContext = makeAuthContext("operations");
      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          auditLogId: "audit-1",
          previousReorderLevel: 5,
          newReorderLevel: null,
          changed: true,
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await setInventoryReorderLevelAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        reorderLevel: "",
        reason: "Seasonal clearance",
        submissionToken: token,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.data.newReorderLevel).toBeNull();
        expect(res.alreadyApplied).toBe(false);
      }
      expect(mockState.rpcCalls).toEqual([
        {
          fn: "set_inventory_reorder_level_atomic",
          args: {
            p_company_id: IDS.companyA,
            p_warehouse_id: IDS.whMain,
            p_company_product_id: IDS.prodStocked,
            p_reorder_level: null,
            p_reason: "Seasonal clearance",
            p_submission_token: token,
          },
        },
      ]);
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory");
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory/warehouses");
    });

    it("recordOpeningStockAction validates inputs, invokes record_opening_stock_atomic, handles idempotent replay, and revalidates paths", async () => {
      const token = createClientSubmissionToken();
      mockState.authContext = makeAuthContext("company_admin");
      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          movementId: IDS.mov1,
          movementType: "opening_stock",
          quantity: 2,
          unitCostInr: 15000,
          usableValueAfterInr: 30000,
          avgUnitCostAfterInr: 15000,
          alreadyApplied: true,
        },
        error: null,
      });

      const res = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 2,
        unitCostInr: 15000,
        serialNumbers: ["VG-001", "VG-002"],
        submissionToken: token,
      });

      expect(res.status).toBe("ok");
      if (res.status === "ok") {
        expect(res.alreadyApplied).toBe(true);
        expect(res.data.unitCostInr).toBe(15000);
        expect(res.data.usableValueAfterInr).toBe(30000);
      }
      expect(mockState.rpcCalls[0]).toEqual({
        fn: "record_opening_stock_atomic",
        args: {
          p_company_id: IDS.companyA,
          p_warehouse_id: IDS.whMain,
          p_company_product_id: IDS.prodUnstockedTracked,
          p_quantity: 2,
          p_unit_cost_inr: 15000,
          p_serial_numbers: ["VG-001", "VG-002"],
          p_reason: undefined,
          p_notes: null,
          p_submission_token: token,
        },
      });
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory/movements");

      // Invalid unit cost rejected before DB
      mockState.rpcCalls = [];
      const badRes = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 2,
        unitCostInr: -1,
      });
      expect(badRes.status).toBe("validation_error");
      expect(mockState.rpcCalls).toHaveLength(0);
    });

    it("recordPositiveStockAdjustmentAction requires reason/notes and explicit non-negative unit cost", async () => {
      mockState.authContext = makeAuthContext("finance");
      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          movementId: IDS.mov1,
          movementType: "stock_adjustment_in",
          quantity: 5,
          unitCostInr: 0,
          qtyAfter: 25,
          usableValueAfterInr: 240000,
          avgUnitCostAfterInr: 9600,
          alreadyApplied: false,
        },
        error: null,
      });

      const res = await recordPositiveStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 5,
        unitCostInr: 0,
        reason: "Audit surplus",
        notes: "Physical cycle count confirmed 5 extra modules in bay B.",
      });

      expect(res.status).toBe("ok");
      expect(mockState.rpcCalls[0]?.fn).toBe("record_stock_adjustment_in_atomic");
      expect(mockState.rpcCalls[0]?.args.p_submission_token).toMatch(
        /^[0-9a-f-]{36}$/i
      );

      // Missing mandatory notes fails validation before RPC
      mockState.rpcCalls = [];
      const missingNotes = await recordPositiveStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 5,
        unitCostInr: 1000,
        reason: "Audit",
        notes: "ok",
      });
      expect(missingNotes.status).toBe("validation_error");
      expect(mockState.rpcCalls).toHaveLength(0);
    });

    it("recordNegativeStockAdjustmentAction relies on SQL authority and maps SQL stock/serial failures safely", async () => {
      mockState.authContext = makeAuthContext("owner");
      mockState.rpcResponder = () => ({
        data: null,
        error: {
          message: "Adjusted quantity exceeds available unreserved stock.",
          code: "22023",
        },
      });

      const errRes = await recordNegativeStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 17,
        reason: "Count shrinkage",
        notes: "Audit found 17 missing panels in main rack.",
      });

      expect(errRes.status).toBe("error");
      if (errRes.status === "error") {
        expect(errRes.errorCode).toBe("validation_error");
        expect(errRes.message).toMatch(/available unreserved stock/i);
      }

      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          movementId: IDS.mov1,
          movementType: "stock_adjustment_out",
          quantity: 1,
          unitCostAppliedInr: 12000,
          writeoffExpenseInr: 12000,
          qtyAfter: 19,
          usableValueAfterInr: 228000,
          avgUnitCostAfterInr: 12000,
          alreadyApplied: false,
        },
        error: null,
      });

      const okRes = await recordNegativeStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 1,
        reason: "Count shrinkage",
        notes: "Confirmed missing serial SP545-001 during Q4 audit.",
        serialNumbers: ["SP545-001"],
      });
      expect(okRes.status).toBe("ok");
      if (okRes.status === "ok") {
        expect(okRes.data.qtyAfter).toBe(19);
        expect(okRes.data.writeoffExpenseInr).toBe(12000);
      }
      expect(mockRevalidatePath).toHaveBeenCalledWith("/inventory/movements");
    });

    it("denies operations from opening stock & adjustments and denies non-inventory roles across all 4 actions", async () => {
      mockState.authContext = makeAuthContext("operations");

      const openingDenied = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 5,
        unitCostInr: 1000,
      });
      const adjInDenied = await recordPositiveStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 5,
        unitCostInr: 1000,
        reason: "Adjustment",
        notes: "Detailed reason notes here.",
      });
      const adjOutDenied = await recordNegativeStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 1,
        reason: "Adjustment",
        notes: "Detailed reason notes here.",
      });

      for (const res of [openingDenied, adjInDenied, adjOutDenied]) {
        expect(res.status).toBe("error");
        if (res.status === "error") {
          expect(res.errorCode).toBe("permission_denied");
        }
      }
      expect(mockState.rpcCalls).toHaveLength(0);

      // Non-authorized roles rejected across all 4 actions
      for (const role of COMPANY_ROLES) {
        const canFinancial =
          role === "owner" || role === "company_admin" || role === "finance";
        const canReorder = canFinancial || role === "operations";

        mockState.authContext = makeAuthContext(role);
        mockState.rpcResponder = () => ({
          data: {
            balanceId: IDS.bal1,
            movementId: IDS.mov1,
            quantity: 1,
            qtyAfter: 1,
            changed: true,
            alreadyApplied: false,
          },
          error: null,
        });

        const reorderRes = await setInventoryReorderLevelAction({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          reorderLevel: 5,
        });
        expect(reorderRes.status).toBe(canReorder ? "ok" : "error");
        if (!canReorder && reorderRes.status === "error") {
          expect(reorderRes.errorCode).toBe("permission_denied");
        }

        const openingRes = await recordOpeningStockAction({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUnstockedTracked,
          quantity: 1,
          unitCostInr: 100,
        });
        expect(openingRes.status).toBe(canFinancial ? "ok" : "error");
      }
    });

    it("ignores client-supplied companyId/actorId, fails closed on missing auth/workspace, and uses no admin/direct writes", async () => {
      // Spoofed companyId & actorId in rawInput must never override authContext
      mockState.authContext = makeAuthContext("finance", IDS.companyA);
      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          auditLogId: null,
          previousReorderLevel: 5,
          newReorderLevel: 8,
          changed: true,
          alreadyApplied: false,
        },
        error: null,
      });

      const spoofInput = {
        companyId: IDS.companyB,
        actorId: "spoofed-actor",
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        reorderLevel: 8,
      } as unknown as Parameters<typeof setInventoryReorderLevelAction>[0];

      await setInventoryReorderLevelAction(spoofInput);
      expect(mockState.rpcCalls[0]?.args.p_company_id).toBe(IDS.companyA);
      expect(mockState.rpcCalls[0]?.args).not.toHaveProperty("p_actor_id");
      expect(mockState.rpcCalls[0]?.args).not.toHaveProperty("actorId");

      // Unauthenticated user fails closed
      mockState.rpcCalls = [];
      mockState.user = null;
      const unauth = await setInventoryReorderLevelAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        reorderLevel: 8,
      });
      expect(unauth.status).toBe("error");
      if (unauth.status === "error") {
        expect(unauth.errorCode).toBe("permission_denied");
      }
      expect(mockState.rpcCalls).toHaveLength(0);

      // Inactive workspace fails closed
      mockState.user = { id: IDS.user1, email: "ops@example.com" };
      mockState.moduleContextStatus = "needs_onboarding";
      const noWorkspace = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 2,
        unitCostInr: 100,
      });
      expect(noWorkspace.status).toBe("error");
      expect(mockState.rpcCalls).toHaveLength(0);

      // Static security scan on actions.ts & queries.ts: zero service-role, direct writes, or injectable action deps
      const actionsSource = fs.readFileSync(
        path.resolve(import.meta.dirname, "../src/lib/inventory/actions.ts"),
        "utf8"
      );
      const queriesSource = fs.readFileSync(
        path.resolve(import.meta.dirname, "../src/lib/inventory/queries.ts"),
        "utf8"
      );
      for (const src of [actionsSource, queriesSource]) {
        expect(src).not.toContain("createSupabaseAdminClient");
        expect(src).not.toContain("service_role");
        expect(src).not.toMatch(/\.from\([^)]+\)\s*\.\s*(insert|update|delete|upsert)\b/);
      }
      expect(actionsSource).not.toContain("InventoryActionDeps");
      expect(actionsSource).not.toMatch(/\bdeps\s*\??\s*:/);
    });

    it("ignores forged client-injected authContext/supabase second arguments on all 4 server actions (H-1)", async () => {
      const forgedRpc = vi.fn(async () => ({ data: {}, error: null }));
      const forgedSecondArg = {
        authContext: makeAuthContext("owner", IDS.companyB),
        supabase: {
          auth: {
            getUser: async () => ({
              data: { user: { id: "forged-user", email: "evil@example.com" } },
              error: null,
            }),
          },
          rpc: forgedRpc,
        },
      };

      // 1. Unauthenticated session cannot be bypassed with forged owner context
      mockState.user = null;
      const unauthReorder = await (
        setInventoryReorderLevelAction as unknown as (
          input: Parameters<typeof setInventoryReorderLevelAction>[0],
          extra: unknown
        ) => ReturnType<typeof setInventoryReorderLevelAction>
      )(
        {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          reorderLevel: 10,
        },
        forgedSecondArg
      );
      expect(unauthReorder.status).toBe("error");
      if (unauthReorder.status === "error") {
        expect(unauthReorder.errorCode).toBe("permission_denied");
      }

      // 2. Unauthorized server role cannot be escalated with forged owner context across financial actions
      mockState.user = { id: IDS.user1, email: "ops@example.com" };
      mockState.authContext = makeAuthContext("operations", IDS.companyA);
      const opsOpening = await (
        recordOpeningStockAction as unknown as (
          input: Parameters<typeof recordOpeningStockAction>[0],
          extra: unknown
        ) => ReturnType<typeof recordOpeningStockAction>
      )(
        {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUnstockedTracked,
          quantity: 1,
          unitCostInr: 100,
        },
        forgedSecondArg
      );
      const opsAdjIn = await (
        recordPositiveStockAdjustmentAction as unknown as (
          input: Parameters<typeof recordPositiveStockAdjustmentAction>[0],
          extra: unknown
        ) => ReturnType<typeof recordPositiveStockAdjustmentAction>
      )(
        {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          quantity: 1,
          unitCostInr: 100,
          reason: "Stock count surplus",
          notes: "Audit check",
        },
        forgedSecondArg
      );
      const opsAdjOut = await (
        recordNegativeStockAdjustmentAction as unknown as (
          input: Parameters<typeof recordNegativeStockAdjustmentAction>[0],
          extra: unknown
        ) => ReturnType<typeof recordNegativeStockAdjustmentAction>
      )(
        {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          quantity: 1,
          reason: "Audit shortage",
          notes: "Shortage on rack 2",
        },
        forgedSecondArg
      );

      for (const r of [opsOpening, opsAdjIn, opsAdjOut]) {
        expect(r.status).toBe("error");
        if (r.status === "error") {
          expect(r.errorCode).toBe("permission_denied");
        }
      }
      expect(mockState.rpcCalls).toHaveLength(0);
      expect(forgedRpc).not.toHaveBeenCalled();

      // 3. Authorized companyA user cannot redirect p_company_id or client to forged companyB
      mockState.authContext = makeAuthContext("finance", IDS.companyA);
      mockState.rpcResponder = () => ({
        data: {
          balanceId: IDS.bal1,
          auditLogId: null,
          previousReorderLevel: 5,
          newReorderLevel: 12,
          changed: true,
          alreadyApplied: false,
        },
        error: null,
      });
      const reorderRes = await (
        setInventoryReorderLevelAction as unknown as (
          input: Parameters<typeof setInventoryReorderLevelAction>[0],
          extra: unknown
        ) => ReturnType<typeof setInventoryReorderLevelAction>
      )(
        {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          reorderLevel: 12,
        },
        forgedSecondArg
      );
      expect(reorderRes.status).toBe("ok");
      expect(mockState.rpcCalls).toHaveLength(1);
      expect(mockState.rpcCalls[0]?.args.p_company_id).toBe(IDS.companyA);
      expect(forgedRpc).not.toHaveBeenCalled();
    });

    it("handles 23505 idempotency conflicts, replay flags, and exact submission tokens cleanly", async () => {
      const explicitToken = createClientSubmissionToken();
      mockState.authContext = makeAuthContext("finance", IDS.companyA);

      // Conflict on reused token with altered payload (23505 — matches Migration 0019 RAISES)
      mockState.rpcResponder = () => ({
        data: null,
        error: {
          code: "23505",
          message: `Submission token ${explicitToken} has already been used for a different inventory action or parameters.`,
        },
      });
      const conflictRes = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 10,
        unitCostInr: 4500,
        submissionToken: explicitToken,
      });
      expect(conflictRes).toEqual({
        status: "error",
        errorCode: "conflict",
        isMigrationPending: false,
        message:
          "This submission token was already used for a different inventory action or parameters.",
      });
      expect(mockState.rpcCalls[0]?.args.p_submission_token).toBe(explicitToken);
      expect(mockRevalidatePath).not.toHaveBeenCalled();

      // Replay confirmation returns alreadyApplied: true and safe message
      mockState.rpcResponder = (fn) => {
        if (fn === "adjust_inventory_stock_out_atomic") {
          return {
            data: {
              balanceId: IDS.bal1,
              movementId: IDS.mov1,
              movementType: "stock_adjustment_out",
              quantity: 2,
              qtyAfter: 18,
              changed: false,
              alreadyApplied: true,
              avgUnitCostBeforeInr: 4000,
              usableValueAfterInr: 72000,
              cogsDeltaInr: 8000,
            },
            error: null,
          };
        }
        return {
          data: {
            balanceId: IDS.bal1,
            movementId: IDS.mov1,
            quantity: 5,
            qtyAfter: 25,
            changed: false,
            alreadyApplied: true,
            unitCostInr: 4000,
            usableValueAfterInr: 100000,
            avgUnitCostAfterInr: 4000,
          },
          error: null,
        };
      };

      const replayIn = await recordPositiveStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 5,
        unitCostInr: 4000,
        reason: "Found stock",
        notes: "Bay B2",
        submissionToken: explicitToken,
      });
      expect(replayIn.status).toBe("ok");
      if (replayIn.status === "ok") {
        expect(replayIn.alreadyApplied).toBe(true);
        expect(replayIn.data.alreadyApplied).toBe(true);
      }

      const replayOut = await recordNegativeStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 2,
        reason: "Broken frame",
        notes: "Discarded",
        submissionToken: explicitToken,
      });
      expect(replayOut.status).toBe("ok");
      if (replayOut.status === "ok") {
        expect(replayOut.alreadyApplied).toBe(true);
        expect(replayOut.data.alreadyApplied).toBe(true);
      }
    });

    it("propagates 42P01, 42883, and PGRST205 migration-pending errors safely across all 4 actions", async () => {
      mockState.authContext = makeAuthContext("finance", IDS.companyA);
      const pendingErrors = [
        { code: "42P01", message: 'relation "public.inventory_action_idempotency" does not exist' },
        { code: "42883", message: "function public.record_opening_stock_atomic does not exist" },
        { code: "PGRST205", message: "Could not find the function in the schema cache" },
      ];

      for (const dbErr of pendingErrors) {
        mockState.rpcResponder = () => ({ data: null, error: dbErr });
        mockRevalidatePath.mockReset();

        const results = await Promise.all([
          setInventoryReorderLevelAction({
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodStocked,
            reorderLevel: 5,
          }),
          recordOpeningStockAction({
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodUnstockedTracked,
            quantity: 1,
            unitCostInr: 100,
          }),
          recordPositiveStockAdjustmentAction({
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodStocked,
            quantity: 1,
            unitCostInr: 100,
            reason: "Count",
            notes: "Cycle check",
          }),
          recordNegativeStockAdjustmentAction({
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodStocked,
            quantity: 1,
            reason: "Loss",
            notes: "Cycle check",
          }),
        ]);

        for (const res of results) {
          expect(res.status).toBe("error");
          if (res.status === "error") {
            expect(res.errorCode).toBe("migration_pending");
            expect(res.isMigrationPending).toBe(true);
            expect(res.message).not.toContain("public.");
            expect(res.message).not.toContain("record_opening_stock_atomic");
          }
        }
        expect(mockRevalidatePath).not.toHaveBeenCalled();
      }
    });

    it("rejects malformed or partial RPC payloads without claiming success or revalidating", async () => {
      mockState.authContext = makeAuthContext("finance", IDS.companyA);
      const malformedPayloads: unknown[] = [
        null,
        "unexpected-string",
        [],
        {},
        { balanceId: IDS.bal1 },
        { balanceId: IDS.bal1, movementId: IDS.mov1, quantity: "NaN" },
      ];

      for (const badPayload of malformedPayloads) {
        mockState.rpcResponder = () => ({ data: badPayload, error: null });
        mockRevalidatePath.mockReset();

        if (
          !badPayload ||
          typeof badPayload !== "object" ||
          Array.isArray(badPayload) ||
          !("balanceId" in badPayload)
        ) {
          const reorder = await setInventoryReorderLevelAction({
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodStocked,
            reorderLevel: 5,
          });
          expect(reorder).toEqual({
            status: "error",
            errorCode: "unexpected",
            isMigrationPending: false,
            message: "Reorder level update returned an unexpected server response.",
          });
          expect(mockRevalidatePath).not.toHaveBeenCalled();
        }

        const opening = await recordOpeningStockAction({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUnstockedTracked,
          quantity: 1,
          unitCostInr: 100,
        });
        expect(opening.status).toBe("error");
        if (opening.status === "error") {
          expect(opening.errorCode).toBe("unexpected");
          expect(opening.isMigrationPending).toBe(false);
        }

        const adjIn = await recordPositiveStockAdjustmentAction({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          quantity: 1,
          unitCostInr: 100,
          reason: "Count",
          notes: "Cycle check",
        });
        expect(adjIn.status).toBe("error");
        if (adjIn.status === "error") {
          expect(adjIn.errorCode).toBe("unexpected");
        }

        const adjOut = await recordNegativeStockAdjustmentAction({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodStocked,
          quantity: 1,
          reason: "Damage",
          notes: "Cracked glass",
        });
        expect(adjOut.status).toBe("error");
        if (adjOut.status === "error") {
          expect(adjOut.errorCode).toBe("unexpected");
        }
        expect(mockRevalidatePath).not.toHaveBeenCalled();
      }
    });

    it("scrubs financial fields whenever caller lacks inventory:read_valuation across Opening Stock, +Adj, and -Adj", async () => {
      mockState.authContext = makeAuthContext("finance", IDS.companyA);
      mockState.hasPermissionOverride = (_role, permission) => {
        if (permission === "inventory:manage_financial_stock") return true;
        if (permission === "inventory:read_valuation") return false;
        return false;
      };

      mockState.rpcResponder = (fn) => {
        if (fn === "record_opening_stock_atomic") {
          return {
            data: {
              balanceId: IDS.bal1,
              movementId: IDS.mov1,
              movementType: "opening_stock",
              quantity: 10,
              qtyAfter: 10,
              changed: true,
              alreadyApplied: false,
              unitCostInr: 4500,
              usableValueAfterInr: 45000,
              avgUnitCostAfterInr: 4500,
            },
            error: null,
          };
        }
        if (fn === "adjust_inventory_stock_in_atomic") {
          return {
            data: {
              balanceId: IDS.bal1,
              movementId: IDS.mov1,
              movementType: "stock_adjustment_in",
              quantity: 4,
              qtyAfter: 24,
              changed: true,
              alreadyApplied: false,
              unitCostInr: 4600,
              usableValueAfterInr: 110400,
              avgUnitCostAfterInr: 4600,
            },
            error: null,
          };
        }
        return {
          data: {
            balanceId: IDS.bal1,
            movementId: IDS.mov1,
            movementType: "stock_adjustment_out",
            quantity: 2,
            qtyAfter: 18,
            changed: true,
            alreadyApplied: false,
            unitCostAppliedInr: 4500,
            writeoffExpenseInr: 9000,
            usableValueAfterInr: 81000,
            avgUnitCostAfterInr: 4500,
          },
          error: null,
        };
      };

      const opening = await recordOpeningStockAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUnstockedTracked,
        quantity: 10,
        unitCostInr: 4500,
      });
      expect(opening.status).toBe("ok");
      if (opening.status === "ok") {
        expect(opening.data.unitCostInr).toBeNull();
        expect(opening.data.usableValueAfterInr).toBeNull();
        expect(opening.data.avgUnitCostAfterInr).toBeNull();
      }

      const adjIn = await recordPositiveStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 4,
        unitCostInr: 4600,
        reason: "Found stock",
        notes: "Audit",
      });
      expect(adjIn.status).toBe("ok");
      if (adjIn.status === "ok") {
        expect(adjIn.data.unitCostInr).toBeNull();
        expect(adjIn.data.usableValueAfterInr).toBeNull();
        expect(adjIn.data.avgUnitCostAfterInr).toBeNull();
      }

      const adjOut = await recordNegativeStockAdjustmentAction({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodStocked,
        quantity: 2,
        reason: "Scrap",
        notes: "Audit",
      });
      expect(adjOut.status).toBe("ok");
      if (adjOut.status === "ok") {
        expect(adjOut.data.unitCostAppliedInr).toBeNull();
        expect(adjOut.data.writeoffExpenseInr).toBeNull();
        expect(adjOut.data.usableValueAfterInr).toBeNull();
        expect(adjOut.data.avgUnitCostAfterInr).toBeNull();
      }
    });
  });
});
