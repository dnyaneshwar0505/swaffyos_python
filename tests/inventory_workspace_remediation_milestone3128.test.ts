import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";
import type { Database } from "@/types/database";

const mockAuthState = vi.hoisted(() => ({
  userId: "22222222-2222-4222-8222-222222222222",
  companyId: "11111111-1111-4111-8111-111111111111",
  role: "operations" as WorkspaceAuthorizationContext["role"],
  supabase: null as SupabaseClient<Database> | null,
}));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/inventory",
  useRouter: () => ({
    push: vi.fn(),
    refresh: vi.fn(),
    replace: vi.fn(),
  }),
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));
vi.mock("@/lib/auth/actions", () => ({
  signOutAction: vi.fn(async () => {}),
}));
vi.mock("@/lib/auth/session", () => ({
  requireAuthenticatedUser: vi.fn(async () => ({
    id: mockAuthState.userId,
    email: "asha@suryagrid.in",
  })),
}));
vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: vi.fn(async () => ({
    status: "ready" as const,
    workspace: makeWorkspace(mockAuthState.role),
    authContext: makeContext(mockAuthState.role),
  })),
}));
vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => mockAuthState.supabase),
}));

import InventoryPage from "@/app/inventory/page";
import StockMovementsPage from "@/app/inventory/movements/page";
import WarehousesPage from "@/app/inventory/warehouses/page";
import {
  buildInventoryFilterUrl,
  buildMovementFilterUrl,
  parseInventoryDashboardSearchParams,
  parseMovementListSearchParams,
} from "@/lib/inventory/filters";
import {
  getInventoryDashboardData,
  listCompanyInventoryMovements,
  listCompanyWarehouses,
} from "@/lib/inventory/queries";

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  otherCompany: "99999999-9999-4999-8999-999999999990",
  user: "22222222-2222-4222-8222-222222222222",
  whMain: "33333333-3333-4333-8333-333333333333",
  whSite: "44444444-4444-4444-8444-444444444444",
  whInactive: "44444444-4444-4444-8444-444444444445",
  proj1: "88888888-8888-4888-8888-888888888881",
  proj2: "88888888-8888-4888-8888-888888888882",
};

function makeUuid(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function makeContext(
  role: WorkspaceAuthorizationContext["role"]
): WorkspaceAuthorizationContext {
  return {
    userId: IDS.user,
    companyId: IDS.company,
    role,
    status: "active",
  };
}

function makeWorkspace(
  role: WorkspaceAuthorizationContext["role"]
): ActiveWorkspaceSummary {
  return {
    company: {
      id: IDS.company,
      name: "SuryaGrid Energy Pvt Ltd",
      slug: "suryagrid-energy",
      businessType: "both",
      logoUrl: null,
      primaryColor: null,
      createdAt: "2026-12-01T00:00:00Z",
    },
    membership: {
      role,
      joinedAt: "2026-12-01T00:00:00Z",
    },
    settings: {
      currencyCode: "INR",
      timezone: "Asia/Kolkata",
      contact: {
        defaultSegment: "commercial",
        contactEmail: "team@suryagrid.in",
        contactPhone: "9876543210",
        city: "Pune",
        state: "Maharashtra",
      },
    },
    profile: {
      id: IDS.user,
      fullName: "Asha Kulkarni",
      email: "asha@suryagrid.in",
      phone: "9876543210",
      emailConfirmedAt: "2026-12-01T00:00:00Z",
    },
  };
}

type DbRow = Record<string, unknown>;

interface MockDbFailure {
  table: string;
  atFrom?: number;
  error: { message: string; code?: string };
}

/**
 * Filter- and range-aware PostgREST simulator enforcing `max_rows = 1000`
 * (mirroring `supabase/config.jsonc`) so >1,000-row truncation bugs are caught.
 */
function createFilterAwareSupabase(
  tables: Record<string, DbRow[]>,
  options: { failure?: MockDbFailure } = {}
) {
  const fromCalls: string[] = [];
  const orCalls: Array<{ table: string; expr: string }> = [];
  const rangeCalls: Array<{ table: string; from: number; to: number }> = [];
  const companyFilters: Array<{ table: string; value: unknown }> = [];

  function matchesOrClause(row: DbRow, clause: string): boolean {
    const ilikeIdx = clause.indexOf(".ilike.");
    if (ilikeIdx !== -1) {
      const col = clause.slice(0, ilikeIdx);
      const rawPattern = clause.slice(ilikeIdx + 7);
      const unwrapped = rawPattern
        .replace(/^%/, "")
        .replace(/%$/, "")
        .replace(/\\([%_\\])/g, "$1")
        .toLowerCase();
      const val = String(row[col] ?? "").toLowerCase();
      return val.includes(unwrapped);
    }
    const inIdx = clause.indexOf(".in.(");
    if (inIdx !== -1 && clause.endsWith(")")) {
      const col = clause.slice(0, inIdx);
      const ids = clause.slice(inIdx + 5, -1).split(",");
      return ids.includes(String(row[col] ?? ""));
    }
    return true;
  }

  const buildChain = (table: string) => {
    const eqFilters: Array<[string, unknown]> = [];
    const inFilters: Array<[string, unknown[]]> = [];
    const gteFilters: Array<[string, string]> = [];
    const lteFilters: Array<[string, string]> = [];
    const orExprs: string[] = [];
    const orders: Array<{ col: string; ascending: boolean }> = [];
    let wantCount = false;

    const execute = (from?: number, to?: number) => {
      if (
        options.failure &&
        options.failure.table === table &&
        (options.failure.atFrom === undefined || options.failure.atFrom === from)
      ) {
        return Promise.resolve({
          data: null,
          count: null,
          error: options.failure.error,
        });
      }

      let rows = [...(tables[table] ?? [])];

      for (const [col, val] of eqFilters) {
        rows = rows.filter((r) => r[col] === val);
      }
      for (const [col, vals] of inFilters) {
        rows = rows.filter((r) => vals.includes(r[col]));
      }
      for (const [col, val] of gteFilters) {
        rows = rows.filter((r) => String(r[col] ?? "") >= val);
      }
      for (const [col, val] of lteFilters) {
        rows = rows.filter((r) => String(r[col] ?? "") <= val);
      }
      for (const expr of orExprs) {
        // Split top-level clauses safely around `.ilike.` or `.in.(...)`
        const clauses: string[] = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i < expr.length; i++) {
          const ch = expr[i];
          if (ch === "(") depth += 1;
          else if (ch === ")") depth = Math.max(0, depth - 1);
          else if (ch === "," && depth === 0) {
            clauses.push(expr.slice(start, i));
            start = i + 1;
          }
        }
        clauses.push(expr.slice(start));
        rows = rows.filter((r) => clauses.some((c) => matchesOrClause(r, c)));
      }

      if (orders.length > 0) {
        rows.sort((a, b) => {
          for (const ord of orders) {
            const av = a[ord.col];
            const bv = b[ord.col];
            if (av === bv) continue;
            if (av === undefined || av === null) return ord.ascending ? 1 : -1;
            if (bv === undefined || bv === null) return ord.ascending ? -1 : 1;
            let cmp = 0;
            if (typeof av === "boolean" && typeof bv === "boolean") {
              cmp = Number(av) - Number(bv);
            } else {
              cmp = String(av).localeCompare(String(bv));
            }
            if (cmp !== 0) return ord.ascending ? cmp : -cmp;
          }
          return 0;
        });
      }

      const totalCount = rows.length;
      let sliced: DbRow[];
      if (from !== undefined && to !== undefined) {
        // PostgREST caps any single page at max_rows = 1000
        const boundedTo = Math.min(to, from + 999);
        sliced = rows.slice(from, boundedTo + 1);
      } else {
        sliced = rows.slice(0, 1000);
      }

      return Promise.resolve({
        data: sliced,
        count: wantCount ? totalCount : null,
        error: null,
      });
    };

    const chain = {
      select: vi.fn((_cols: string, opts?: { count?: string }) => {
        if (opts?.count === "exact") {
          wantCount = true;
        }
        return chain;
      }),
      eq: vi.fn((col: string, val: unknown) => {
        if (col === "company_id") {
          companyFilters.push({ table, value: val });
        }
        eqFilters.push([col, val]);
        return chain;
      }),
      in: vi.fn((col: string, vals: unknown[]) => {
        inFilters.push([col, vals]);
        return chain;
      }),
      gte: vi.fn((col: string, val: string) => {
        gteFilters.push([col, val]);
        return chain;
      }),
      lte: vi.fn((col: string, val: string) => {
        lteFilters.push([col, val]);
        return chain;
      }),
      or: vi.fn((expr: string) => {
        orCalls.push({ table, expr });
        orExprs.push(expr);
        return chain;
      }),
      order: vi.fn((col: string, opts?: { ascending?: boolean }) => {
        orders.push({ col, ascending: opts?.ascending ?? true });
        return chain;
      }),
      range: vi.fn((from: number, to: number) => {
        rangeCalls.push({ table, from, to });
        return execute(from, to);
      }),
      then: (
        onFulfilled?: (val: unknown) => unknown,
        onRejected?: (err: unknown) => unknown
      ) => execute().then(onFulfilled, onRejected),
    };
    return chain;
  };

  const client = {
    from: vi.fn((table: string) => {
      fromCalls.push(table);
      return buildChain(table);
    }),
  } as unknown as SupabaseClient<Database>;

  return { client, fromCalls, orCalls, rangeCalls, companyFilters };
}

function buildLargeDataset(count: number) {
  const warehouses: DbRow[] = [
    {
      id: IDS.whMain,
      company_id: IDS.company,
      name: "Pune Central Depot",
      code: "PUNE-01",
      warehouse_type: "main",
      address: "Plot 14, Chakan",
      city: "Pune",
      state: "Maharashtra",
      pin_code: "410501",
      is_default: true,
      is_active: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    },
    {
      id: IDS.whSite,
      company_id: IDS.company,
      name: "Nashik Site Store",
      code: "NSK-SITE",
      warehouse_type: "site",
      address: null,
      city: "Nashik",
      state: "Maharashtra",
      pin_code: "422001",
      is_default: false,
      is_active: true,
      created_at: "2026-12-02T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    },
    {
      id: IDS.whInactive,
      company_id: IDS.company,
      name: "Nagpur Old Store",
      code: "NGP-OLD",
      warehouse_type: "site",
      address: null,
      city: "Nagpur",
      state: "Maharashtra",
      pin_code: "440001",
      is_default: false,
      is_active: false,
      created_at: "2026-12-03T00:00:00Z",
      updated_at: "2026-12-03T00:00:00Z",
    },
  ];

  const products: DbRow[] = [];
  const balances: DbRow[] = [];
  const valuations: DbRow[] = [];

  for (let i = 1; i <= count; i++) {
    const prodId = makeUuid("55555555", i);
    const balId = makeUuid("66666666", i);
    const warehouseId = i % 2 === 0 ? IDS.whSite : IDS.whMain;
    products.push({
      id: prodId,
      company_id: IDS.company,
      name: `SOLAR Module ${String(i).padStart(4, "0")}`,
      sku: `SOLAR_${i}`,
      category: i % 5 === 0 ? "hybrid_inverter" : "solar_panel",
      product_type: "physical_goods",
      brand: "Waaree",
      model_number: `M-${i}`,
      unit_of_measure: "panel",
      is_archived: false,
    });
    balances.push({
      id: balId,
      company_id: IDS.company,
      warehouse_id: warehouseId,
      company_product_id: prodId,
      on_hand_qty: 10,
      reserved_qty: 2,
      damaged_qty: i <= 10 ? 1 : 0,
      reorder_level: i <= 5 ? 8 : 2, // first 5 have avail 8 <= 8 -> low stock
      last_movement_at: "2026-12-10T10:00:00Z",
    });
    valuations.push({
      id: makeUuid("77777777", i),
      company_id: IDS.company,
      warehouse_id: warehouseId,
      company_product_id: prodId,
      usable_value_inr: 1000,
      avg_unit_cost_inr: 100,
      damaged_cost_basis_inr: i <= 10 ? 50 : 0,
      cumulative_writeoff_inr: 10,
      cumulative_impairment_inr: 5,
    });
  }

  return {
    warehouses,
    company_products: products,
    inventory_balances: balances,
    inventory_valuations: valuations,
  };
}

describe("Milestone 3.1.2.8 — Batch Pagination, Filter Preservation & Audit Coverage", () => {
  beforeEach(() => {
    mockAuthState.role = "operations";
    mockAuthState.supabase = null;
  });

  describe("Finding M-1 & Dashboard completeness", () => {
    it("returns an explicit clean empty structure when a tenant has zero balances", async () => {
      const mock = createFilterAwareSupabase({
        warehouses: [],
        inventory_balances: [],
        company_products: [],
        inventory_valuations: [],
      });
      const res = await getInventoryDashboardData(
        makeContext("operations"),
        {},
        { supabase: mock.client }
      );
      expect(res.errorMessage).toBeNull();
      expect(res.migrationPending).toBe(false);
      expect(res.productSummaries).toEqual([]);
      expect(res.attentionRows).toEqual([]);
      expect(res.totalProductCount).toBe(0);
      expect(res.totalPages).toBe(0);
      expect(res.page).toBe(1);
      expect(res.valuationSummary).toBeNull();
    });

    it("paginates across >1,000 products, balances, and valuations without silent PostgREST truncation", async () => {
      const large = buildLargeDataset(1_250);
      const finMock = createFilterAwareSupabase(large);

      const dash = await getInventoryDashboardData(
        makeContext("finance"),
        { page: 63, pageSize: 20 },
        { supabase: finMock.client }
      );

      expect(dash.errorMessage).toBeNull();
      expect(dash.metrics.trackedStockRowsCount).toBe(1_250);
      expect(dash.metrics.trackedProductCount).toBe(1_250);
      expect(dash.metrics.totalOnHandQty).toBe(12_500);
      expect(dash.metrics.totalReservedQty).toBe(2_500);
      expect(dash.metrics.totalAvailableQty).toBe(10_000);
      expect(dash.metrics.totalDamagedQty).toBe(10);
      expect(dash.metrics.lowStockRowCount).toBe(5);
      expect(dash.totalPages).toBe(63);
      expect(dash.page).toBe(63);
      expect(dash.productSummaries).toHaveLength(10);
      expect(dash.valuationSummary).toEqual({
        totalUsableValueInr: 1_250_000,
        totalDamagedCostBasisInr: 500,
        totalCumulativeWriteoffInr: 12_500,
        totalCumulativeImpairmentInr: 6_250,
        valuedRowCount: 1_250,
      });

      // Verify second batch (from = 1000) was queried for balances, products, valuations
      expect(
        finMock.rangeCalls.some(
          (c) => c.table === "inventory_balances" && c.from === 1000
        )
      ).toBe(true);
      expect(
        finMock.rangeCalls.some(
          (c) => c.table === "company_products" && c.from === 1000
        )
      ).toBe(true);
      expect(
        finMock.rangeCalls.some(
          (c) => c.table === "inventory_valuations" && c.from === 1000
        )
      ).toBe(true);

      // Operations user on the same >1,000-row dataset never touches inventory_valuations
      const opsMock = createFilterAwareSupabase(large);
      const opsDash = await getInventoryDashboardData(
        makeContext("operations"),
        {},
        { supabase: opsMock.client }
      );
      expect(opsDash.metrics.trackedStockRowsCount).toBe(1_250);
      expect(opsDash.valuationSummary).toBeNull();
      expect(opsMock.fromCalls).not.toContain("inventory_valuations");
    });

    it("applies warehouse, category, stock health, and search filters accurately across multi-warehouse products", async () => {
      const prod1 = makeUuid("55555555", 1);
      const prod2 = makeUuid("55555555", 2);
      const tables = {
        warehouses: buildLargeDataset(0).warehouses,
        company_products: [
          {
            id: prod1,
            company_id: IDS.company,
            name: "550W Mono Panel",
            sku: "MONO_550",
            category: "solar_panel",
            product_type: "physical_goods",
            brand: "Waaree",
            model_number: "W550",
            unit_of_measure: "panel",
            is_archived: false,
          },
          {
            id: prod2,
            company_id: IDS.company,
            name: "5.5kW Hybrid Inverter",
            sku: "INV_5.5KW",
            category: "hybrid_inverter",
            product_type: "physical_goods",
            brand: "Sungrow",
            model_number: "SG5.5",
            unit_of_measure: "unit",
            is_archived: false,
          },
        ],
        inventory_balances: [
          {
            id: makeUuid("66666666", 1),
            company_id: IDS.company,
            warehouse_id: IDS.whMain,
            company_product_id: prod1,
            on_hand_qty: 50,
            reserved_qty: 10,
            damaged_qty: 0,
            reorder_level: 10,
            last_movement_at: null,
          },
          {
            id: makeUuid("66666666", 2),
            company_id: IDS.company,
            warehouse_id: IDS.whSite,
            company_product_id: prod1,
            on_hand_qty: 10,
            reserved_qty: 5,
            damaged_qty: 1,
            reorder_level: 6, // low_stock (5 <= 6)
            last_movement_at: null,
          },
          {
            id: makeUuid("66666666", 3),
            company_id: IDS.company,
            warehouse_id: IDS.whMain,
            company_product_id: prod2,
            on_hand_qty: 8,
            reserved_qty: 8,
            damaged_qty: 0,
            reorder_level: 2, // out_of_stock
            last_movement_at: null,
          },
        ],
      };

      const whFiltered = await getInventoryDashboardData(
        makeContext("operations"),
        { warehouseId: IDS.whSite },
        { supabase: createFilterAwareSupabase(tables).client }
      );
      expect(whFiltered.metrics.trackedStockRowsCount).toBe(1);
      expect(whFiltered.metrics.totalAvailableQty).toBe(5);

      const catFiltered = await getInventoryDashboardData(
        makeContext("operations"),
        { category: "hybrid_inverter" },
        { supabase: createFilterAwareSupabase(tables).client }
      );
      expect(catFiltered.metrics.trackedProductCount).toBe(1);
      expect(catFiltered.productSummaries[0]?.companyProductId).toBe(prod2);

      const healthFiltered = await getInventoryDashboardData(
        makeContext("operations"),
        { health: "low_stock" },
        { supabase: createFilterAwareSupabase(tables).client }
      );
      expect(healthFiltered.metrics.trackedStockRowsCount).toBe(1);
      expect(healthFiltered.productSummaries[0]?.companyProductId).toBe(prod1);

      const searchFiltered = await getInventoryDashboardData(
        makeContext("operations"),
        { query: "MONO_550" },
        { supabase: createFilterAwareSupabase(tables).client }
      );
      expect(searchFiltered.metrics.trackedProductCount).toBe(1);
      expect(searchFiltered.productSummaries[0]?.totalOnHandQty).toBe(60);
      expect(searchFiltered.productSummaries[0]?.warehouseCount).toBe(2);
    });

    it("aborts and returns an error rather than partial KPIs if a later pagination batch fails", async () => {
      const large = buildLargeDataset(1_200);
      const failingMock = createFilterAwareSupabase(large, {
        failure: {
          table: "inventory_balances",
          atFrom: 1000,
          error: { message: "connection terminated unexpectedly" },
        },
      });

      const dash = await getInventoryDashboardData(
        makeContext("finance"),
        {},
        { supabase: failingMock.client }
      );

      expect(dash.errorMessage).toBeTruthy();
      expect(dash.metrics.trackedStockRowsCount).toBe(0);
      expect(dash.productSummaries).toEqual([]);
      expect(dash.valuationSummary).toBeNull();
    });
  });

  describe("Finding L-3 & Warehouse batch counts", () => {
    it("handles empty warehouses, >1,000 balance rows, .or() search, workspace-wide counts, and errors", async () => {
      const emptyRes = await listCompanyWarehouses(
        makeContext("operations"),
        {},
        {
          supabase: createFilterAwareSupabase({
            warehouses: [],
            inventory_balances: [],
          }).client,
        }
      );
      expect(emptyRes.items).toEqual([]);
      expect(emptyRes.totalCount).toBe(0);
      expect(emptyRes.activeCount).toBe(0);
      expect(emptyRes.inactiveCount).toBe(0);

      const large = buildLargeDataset(1_250);
      const countMock = createFilterAwareSupabase(large);

      // Filter to active only across 1,250 balance rows: items active (2), inactiveCount remains 1
      const activeOnlyWh = await listCompanyWarehouses(
        makeContext("operations"),
        { status: "active" },
        { supabase: countMock.client }
      );
      expect(activeOnlyWh.errorMessage).toBeNull();
      expect(activeOnlyWh.items).toHaveLength(2);
      expect(activeOnlyWh.items.find((w) => w.id === IDS.whMain)?.stockedProductCount).toBe(625);
      expect(activeOnlyWh.items.find((w) => w.id === IDS.whSite)?.stockedProductCount).toBe(625);
      expect(activeOnlyWh.activeCount).toBe(2);
      expect(activeOnlyWh.inactiveCount).toBe(1);
      expect(
        countMock.rangeCalls.some(
          (c) => c.table === "inventory_balances" && c.from === 1000
        )
      ).toBe(true);

      // Search + status filter: .or() runs cleanly while workspace activeCount=2 & inactiveCount=1 remain intact
      const searchMock = createFilterAwareSupabase(large);
      const filteredWh = await listCompanyWarehouses(
        makeContext("operations"),
        { status: "active", query: "Pune" },
        { supabase: searchMock.client }
      );
      expect(filteredWh.errorMessage).toBeNull();
      expect(filteredWh.items).toHaveLength(1);
      expect(filteredWh.items[0]?.id).toBe(IDS.whMain);
      expect(filteredWh.activeCount).toBe(2);
      expect(filteredWh.inactiveCount).toBe(1);
      expect(
        searchMock.orCalls.some(
          (c) =>
            c.table === "warehouses" &&
            c.expr ===
              "name.ilike.%Pune%,code.ilike.%Pune%,city.ilike.%Pune%,state.ilike.%Pune%"
        )
      ).toBe(true);

      // Balance error fails cleanly without returning partial counts
      const errMock = createFilterAwareSupabase(large, {
        failure: {
          table: "inventory_balances",
          atFrom: 1000,
          error: { message: "statement timeout" },
        },
      });
      const errRes = await listCompanyWarehouses(
        makeContext("operations"),
        { status: "active" },
        { supabase: errMock.client }
      );
      expect(errRes.errorMessage).toBeTruthy();
      expect(errRes.items).toEqual([]);
      expect(errRes.activeCount).toBe(0);
      expect(errRes.inactiveCount).toBe(0);
    });
  });

  describe("Findings L-1, L-2 & Scalable Movement Search", () => {
    it("supports empty datasets, all filters, projectId, >50 product search, offset pagination, and clamping", async () => {
      const baseTables = buildLargeDataset(65); // 65 products matching "SOLAR" (> 50!)
      const movements: DbRow[] = [];
      for (let i = 1; i <= 65; i++) {
        movements.push({
          id: makeUuid("99999999", i),
          company_id: IDS.company,
          company_product_id: makeUuid("55555555", i),
          warehouse_id: i % 2 === 0 ? IDS.whSite : IDS.whMain,
          source_warehouse_id: null,
          destination_warehouse_id: null,
          movement_type: i % 3 === 0 ? "project_issue" : "grn_receipt",
          quantity: 4,
          project_id: i === 65 ? IDS.proj1 : null,
          reference_type: "grn",
          reference_id: null,
          reason: `Batch ${i}`,
          notes: null,
          created_at: `2026-12-${String((i % 28) + 1).padStart(2, "0")}T10:00:00Z`,
        });
      }

      const fullTables = {
        ...baseTables,
        inventory_movements: movements,
        inventory_movement_costs: [],
        projects: [
          {
            id: IDS.proj1,
            company_id: IDS.company,
            project_number: "PRJ-001",
            project_name: "Alpha Solar",
          },
        ],
      };

      // Empty result check
      const emptyRes = await listCompanyInventoryMovements(
        makeContext("operations"),
        { projectId: IDS.proj2 },
        { supabase: createFilterAwareSupabase(fullTables).client }
      );
      expect(emptyRes.items).toEqual([]);
      expect(emptyRes.totalCount).toBe(0);
      expect(emptyRes.totalPages).toBe(0);
      expect(emptyRes.page).toBe(1);

      // >50 matching products search ("SOLAR") returns ALL 65 movements across chunks
      const largeSearchMock = createFilterAwareSupabase(fullTables);
      const searchPage1 = await listCompanyInventoryMovements(
        makeContext("operations"),
        { query: "SOLAR", page: 1, pageSize: 20 },
        { supabase: largeSearchMock.client }
      );
      expect(searchPage1.errorMessage).toBeNull();
      expect(searchPage1.totalCount).toBe(65);
      expect(searchPage1.totalPages).toBe(4);
      expect(searchPage1.items).toHaveLength(20);
      expect(searchPage1.page).toBe(1);

      // Project filter, warehouse filter, date range & movementType filters
      const filteredRes = await listCompanyInventoryMovements(
        makeContext("operations"),
        {
          warehouseId: IDS.whMain,
          movementType: "grn_receipt",
          dateFrom: "2026-12-02",
          dateTo: "2026-12-10",
          page: 2,
          pageSize: 5,
        },
        { supabase: createFilterAwareSupabase(fullTables).client }
      );
      expect(filteredRes.errorMessage).toBeNull();
      expect(filteredRes.page).toBe(2);
      expect(filteredRes.items.length).toBeGreaterThan(0);

      const projFiltered = await listCompanyInventoryMovements(
        makeContext("operations"),
        { projectId: IDS.proj1 },
        { supabase: createFilterAwareSupabase(fullTables).client }
      );
      expect(projFiltered.totalCount).toBe(1);
      expect(projFiltered.items[0]?.projectNumber).toBe("PRJ-001");

      // Out-of-range page clamps smoothly to last valid page when rows exist
      const clampedRes = await listCompanyInventoryMovements(
        makeContext("operations"),
        { page: 99, pageSize: 20 },
        { supabase: createFilterAwareSupabase(fullTables).client }
      );
      expect(clampedRes.totalCount).toBe(65);
      expect(clampedRes.totalPages).toBe(4);
      expect(clampedRes.page).toBe(4);
      expect(clampedRes.items).toHaveLength(5);

      // Failure in later >50 chunk returns error cleanly
      const failingSearchMock = createFilterAwareSupabase(fullTables, {
        failure: {
          table: "inventory_movements",
          error: { message: "upstream timeout" },
        },
      });
      const failedSearch = await listCompanyInventoryMovements(
        makeContext("operations"),
        { query: "SOLAR" },
        { supabase: failingSearchMock.client }
      );
      expect(failedSearch.errorMessage).toBeTruthy();
      expect(failedSearch.items).toEqual([]);

      // URL filter builders preserve pageSize & projectId
      expect(
        buildInventoryFilterUrl({ q: "MONO_550", page: 2, pageSize: 10 })
      ).toBe("/inventory?q=MONO_550&page=2&pageSize=10");
      expect(
        buildMovementFilterUrl({
          projectId: IDS.proj1,
          page: 3,
          pageSize: 10,
          dateFrom: "2026-12-01",
        })
      ).toBe(
        `/inventory/movements?projectId=${IDS.proj1}&dateFrom=2026-12-01&page=3&pageSize=10`
      );
      expect(
        parseInventoryDashboardSearchParams({ pageSize: "10" }).pageSize
      ).toBe(10);
      expect(
        parseMovementListSearchParams({ projectId: IDS.proj1, pageSize: "10" })
      ).toMatchObject({ projectId: IDS.proj1, pageSize: 10 });
    });
  });

  describe("Direct RSC page authorization, filters & state rendering", () => {
    it("blocks project_manager on all three direct routes without issuing inventory queries", async () => {
      mockAuthState.role = "project_manager";
      const pmMock = createFilterAwareSupabase(buildLargeDataset(2));
      mockAuthState.supabase = pmMock.client;

      const invHtml = renderToStaticMarkup(
        await InventoryPage({ searchParams: Promise.resolve({}) })
      );
      const whHtml = renderToStaticMarkup(
        await WarehousesPage({ searchParams: Promise.resolve({}) })
      );
      const movHtml = renderToStaticMarkup(
        await StockMovementsPage({ searchParams: Promise.resolve({}) })
      );

      expect(invHtml).toContain("Inventory workspace access restricted");
      expect(whHtml).toContain("Warehouse access restricted");
      expect(movHtml).toContain("Stock movement ledger access restricted");
      expect(pmMock.fromCalls).toHaveLength(0);
    });

    it("preserves projectId & pageSize on StockMovementsPage and distinguishes filtered-empty vs migration-pending", async () => {
      mockAuthState.role = "operations";
      const emptyMovMock = createFilterAwareSupabase({
        ...buildLargeDataset(2),
        inventory_movements: [],
      });
      mockAuthState.supabase = emptyMovMock.client;

      const filteredEmptyHtml = renderToStaticMarkup(
        await StockMovementsPage({
          searchParams: Promise.resolve({
            projectId: IDS.proj1,
            pageSize: "10",
          }),
        })
      );
      expect(filteredEmptyHtml).toContain(
        `name="projectId" value="${IDS.proj1}"`
      );
      expect(filteredEmptyHtml).toContain('name="pageSize" value="10"');
      expect(filteredEmptyHtml).toContain(
        "No stock movements match these filters"
      );

      // Pagination links on /inventory preserve non-default pageSize
      const large = buildLargeDataset(25);
      mockAuthState.supabase = createFilterAwareSupabase(large).client;
      const invPaginatedHtml = renderToStaticMarkup(
        await InventoryPage({
          searchParams: Promise.resolve({ pageSize: "10", page: "1" }),
        })
      );
      expect(invPaginatedHtml).toContain("page=2&amp;pageSize=10");

      // Migration pending renders distinct setup banner rather than empty state
      mockAuthState.supabase = createFilterAwareSupabase(
        {},
        {
          failure: {
            table: "warehouses",
            error: {
              message:
                "Could not find the table 'public.warehouses' in the schema cache",
              code: "PGRST205",
            },
          },
        }
      ).client;
      const pendingHtml = renderToStaticMarkup(
        await InventoryPage({ searchParams: Promise.resolve({}) })
      );
      expect(pendingHtml).toContain(
        "Inventory database foundation pending deployment"
      );
    });
  });
});
