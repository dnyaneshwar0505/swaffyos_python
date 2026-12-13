import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/inventory",
}));

import { InventorySubNav } from "@/components/inventory/InventorySubNav";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import {
  MovementDirectionBadge,
  StockHealthBadge,
} from "@/components/ui/StatusBadge";
import {
  buildInventoryFilterUrl,
  buildMovementFilterUrl,
  buildWarehouseFilterUrl,
  parseInventoryDashboardSearchParams,
  parseMovementListSearchParams,
  parseUrlIntegerParam,
  parseWarehouseListSearchParams,
} from "@/lib/inventory/filters";
import {
  getInventoryDashboardData,
  listCompanyInventoryMovements,
  listCompanyWarehouses,
} from "@/lib/inventory/queries";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import { AuthorizationError } from "@/lib/permissions/guards";
import { resolveWorkspaceNavGroups } from "@/lib/workspace/navigation";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";
import type { Database } from "@/types/database";
import type { SupabaseClient } from "@supabase/supabase-js";

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  user: "22222222-2222-4222-8222-222222222222",
  whMain: "33333333-3333-4333-8333-333333333333",
  whSite: "44444444-4444-4444-8444-444444444444",
  prodPanel: "55555555-5555-4555-8555-555555555555",
  prodInverter: "66666666-6666-4666-8666-666666666666",
  mov1: "77777777-7777-4777-8777-777777777777",
  mov2: "88888888-8888-4888-8888-888888888888",
  proj1: "99999999-9999-4999-8999-999999999999",
};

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

interface MockTableResult {
  data: unknown;
  error: { message: string; code?: string } | null;
  count?: number | null;
}

function createMockSupabase(tableResults: Record<string, MockTableResult>) {
  const fromCalls: string[] = [];
  const companyFilters: Array<{ table: string; companyId: unknown }> = [];

  const buildChain = (table: string) => {
    const result = tableResults[table] ?? { data: [], error: null, count: 0 };
    const chain = {
      select: vi.fn(() => chain),
      eq: vi.fn((col: string, val: unknown) => {
        if (col === "company_id") {
          companyFilters.push({ table, companyId: val });
        }
        return chain;
      }),
      in: vi.fn(() => chain),
      gte: vi.fn(() => chain),
      lte: vi.fn(() => chain),
      or: vi.fn(() => chain),
      order: vi.fn(() => chain),
      range: vi.fn(() => Promise.resolve(result)),
      then: (
        onFulfilled?: (val: MockTableResult) => unknown,
        onRejected?: (err: unknown) => unknown
      ) => Promise.resolve(result).then(onFulfilled, onRejected),
    };
    return chain;
  };

  const client = {
    from: vi.fn((table: string) => {
      fromCalls.push(table);
      return buildChain(table);
    }),
  } as unknown as SupabaseClient<Database>;

  return { client, fromCalls, companyFilters };
}

const SAMPLE_TABLES: Record<string, MockTableResult> = {
  warehouses: {
    data: [
      {
        id: IDS.whMain,
        company_id: IDS.company,
        name: "Pune Central Depot",
        code: "PUNE-01",
        warehouse_type: "main",
        address: "Plot 14, Chakan MIDC",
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
    ],
    error: null,
  },
  company_products: {
    data: [
      {
        id: IDS.prodPanel,
        name: "550W Mono PERC Half-Cut",
        sku: "MONO_550",
        category: "solar_panel",
        product_type: "physical_goods",
        brand: "Waaree",
        model_number: "WSM-550",
        unit_of_measure: "panel",
        is_archived: false,
      },
      {
        id: IDS.prodInverter,
        name: "5.5kW Hybrid Inverter",
        sku: "INV-5.5KW",
        category: "inverter",
        product_type: "physical_goods",
        brand: "Sungrow",
        model_number: "SH5.5RS",
        unit_of_measure: "unit",
        is_archived: false,
      },
    ],
    error: null,
  },
  inventory_balances: {
    data: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodPanel,
        on_hand_qty: 100,
        reserved_qty: 20,
        damaged_qty: 2,
        reorder_level: 30,
        last_movement_at: "2026-12-10T10:00:00Z",
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        warehouse_id: IDS.whSite,
        company_product_id: IDS.prodPanel,
        on_hand_qty: 15,
        reserved_qty: 5,
        damaged_qty: 0,
        reorder_level: 20, // available 10 <= 20 -> low stock
        last_movement_at: "2026-12-10T11:00:00Z",
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3",
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodInverter,
        on_hand_qty: 5,
        reserved_qty: 5,
        damaged_qty: 0,
        reorder_level: 2, // available 0 -> out of stock
        last_movement_at: "2026-12-10T12:00:00Z",
      },
    ],
    error: null,
  },
  inventory_valuations: {
    data: [
      {
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodPanel,
        usable_value_inr: 1_200_000,
        avg_unit_cost_inr: 12_000,
        damaged_cost_basis_inr: 24_000,
        cumulative_writeoff_inr: 5_000,
        cumulative_impairment_inr: 2_500,
      },
      {
        warehouse_id: IDS.whSite,
        company_product_id: IDS.prodPanel,
        usable_value_inr: 180_000,
        avg_unit_cost_inr: 12_000,
        damaged_cost_basis_inr: 0,
        cumulative_writeoff_inr: 0,
        cumulative_impairment_inr: 0,
      },
      {
        warehouse_id: IDS.whMain,
        company_product_id: IDS.prodInverter,
        usable_value_inr: 250_000,
        avg_unit_cost_inr: 50_000,
        damaged_cost_basis_inr: 0,
        cumulative_writeoff_inr: 0,
        cumulative_impairment_inr: 0,
      },
    ],
    error: null,
  },
  inventory_movements: {
    data: [
      {
        id: IDS.mov1,
        company_product_id: IDS.prodPanel,
        warehouse_id: IDS.whMain,
        source_warehouse_id: IDS.whMain,
        destination_warehouse_id: IDS.whSite,
        movement_type: "warehouse_transfer_out",
        quantity: 15,
        project_id: null,
        reference_type: "transfer",
        reference_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        reason: "Dispatch for Nashik site",
        notes: null,
        created_at: "2026-12-10T10:30:00Z",
      },
      {
        id: IDS.mov2,
        company_product_id: IDS.prodInverter,
        warehouse_id: IDS.whMain,
        source_warehouse_id: null,
        destination_warehouse_id: null,
        movement_type: "project_issue",
        quantity: 2,
        project_id: IDS.proj1,
        reference_type: "project",
        reference_id: IDS.proj1,
        reason: "Site installation issue",
        notes: "Phase 1 dispatch",
        created_at: "2026-12-10T09:00:00Z",
      },
    ],
    count: 2,
    error: null,
  },
  inventory_movement_costs: {
    data: [
      {
        movement_id: IDS.mov1,
        unit_cost_inr: 12_000,
        usable_value_before_inr: 1_380_000,
        usable_value_after_inr: 1_200_000,
        usable_value_delta_inr: -180_000,
        damaged_basis_delta_inr: 0,
        writeoff_expense_inr: 0,
        impairment_loss_inr: 0,
        currency_code: "INR",
      },
    ],
    error: null,
  },
  projects: {
    data: [
      {
        id: IDS.proj1,
        project_number: "PRJ-2026-0042",
        project_name: "Kulkarni Rooftop 10kW",
      },
    ],
    error: null,
  },
};

describe("Milestone 3.1.2.6 — Inventory Workspace Queries, Filters & Navigation", () => {
  it("parses and validates URL pagination and filter parameters before Zod validation", () => {
    expect(parseUrlIntegerParam(undefined, 1)).toBe(1);
    expect(parseUrlIntegerParam("", 20)).toBe(20);
    expect(parseUrlIntegerParam("3", 1)).toBe(3);
    expect(parseUrlIntegerParam("-2", 1)).toBe(-2);
    expect(Number.isNaN(parseUrlIntegerParam("abc", 1))).toBe(true);

    const parsedDash = parseInventoryDashboardSearchParams({
      q: "MONO_550",
      page: "2",
      category: "solar_panel",
      health: "low_stock",
    });
    expect(parsedDash).toEqual({
      page: 2,
      pageSize: 20,
      warehouseId: null,
      category: "solar_panel",
      health: "low_stock",
      query: "MONO_550",
    });

    const parsedWh = parseWarehouseListSearchParams({
      q: "5.5kW",
      status: "all",
      type: "site",
    });
    expect(parsedWh).toEqual({
      status: "all",
      warehouseType: "site",
      query: "5.5kW",
    });

    const parsedMov = parseMovementListSearchParams({
      q: "Dispatch",
      page: "4",
      movementType: "project_issue",
      dateFrom: "2026-12-01",
      dateTo: "2026-12-10",
    });
    expect(parsedMov.page).toBe(4);
    expect(parsedMov.movementType).toBe("project_issue");
    expect(parsedMov.dateFrom).toBe("2026-12-01");

    expect(
      buildInventoryFilterUrl({ q: "MONO_550", health: "low_stock", page: 2 })
    ).toBe("/inventory?q=MONO_550&health=low_stock&page=2");
    expect(
      buildWarehouseFilterUrl({ q: "Pune", status: "all", type: "main" })
    ).toBe("/inventory/warehouses?q=Pune&status=all&type=main");
    expect(
      buildMovementFilterUrl({ warehouseId: IDS.whMain, page: 3 })
    ).toBe(`/inventory/movements?warehouseId=${IDS.whMain}&page=3`);
  });

  it("gates Inventory navigation strictly to roles with inventory:read_balances", () => {
    for (const allowedRole of [
      "owner",
      "company_admin",
      "operations",
      "finance",
    ] as const) {
      const hrefs = resolveWorkspaceNavGroups(allowedRole).flatMap((g) =>
        g.items.map((i) => i.href)
      );
      expect(hrefs).toContain("/inventory");
    }

    for (const blockedRole of [
      "project_manager",
      "sales_manager",
      "sales_executive",
      "surveyor",
      "service",
    ] as const) {
      const hrefs = resolveWorkspaceNavGroups(blockedRole).flatMap((g) =>
        g.items.map((i) => i.href)
      );
      expect(hrefs).not.toContain("/inventory");
    }
  });

  it("blocks project managers and unauthorized roles from Inventory queries without querying Supabase", async () => {
    for (const blockedRole of [
      "project_manager",
      "sales_manager",
      "service",
    ] as const) {
      const mock = createMockSupabase(SAMPLE_TABLES);
      await expect(
        getInventoryDashboardData(makeContext(blockedRole), {}, { supabase: mock.client })
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        listCompanyWarehouses(makeContext(blockedRole), {}, { supabase: mock.client })
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        listCompanyInventoryMovements(makeContext(blockedRole), {}, { supabase: mock.client })
      ).rejects.toBeInstanceOf(AuthorizationError);
      expect(mock.fromCalls).toHaveLength(0);
    }
  });

  it("never queries or exposes confidential valuation/cost columns to operations role", async () => {
    const mock = createMockSupabase(SAMPLE_TABLES);
    const opsCtx = makeContext("operations");

    const dash = await getInventoryDashboardData(opsCtx, {}, { supabase: mock.client });
    expect(dash.errorMessage).toBeNull();
    expect(dash.migrationPending).toBe(false);
    expect(dash.capabilities.canReadBalances).toBe(true);
    expect(dash.capabilities.canReadValuation).toBe(false);
    expect(dash.valuationSummary).toBeNull();
    expect(mock.fromCalls).not.toContain("inventory_valuations");

    // Operational stock aggregation remains exact without double-counting
    expect(dash.metrics).toEqual({
      trackedStockRowsCount: 3,
      trackedProductCount: 2,
      activeWarehouseCount: 2,
      totalOnHandQty: 120,
      totalReservedQty: 30,
      totalAvailableQty: 90,
      totalDamagedQty: 2,
      lowStockRowCount: 1,
      outOfStockRowCount: 1,
      damagedRowCount: 1,
      reservationOverflowRowCount: 0,
    });
    for (const prod of dash.productSummaries) {
      expect(prod.totalUsableValueInr).toBeNull();
      expect(prod.avgUnitCostInr).toBeNull();
      expect(prod.totalDamagedCostBasisInr).toBeNull();
    }

    const movs = await listCompanyInventoryMovements(opsCtx, {}, { supabase: mock.client });
    expect(movs.errorMessage).toBeNull();
    expect(movs.items).toHaveLength(2);
    expect(mock.fromCalls).not.toContain("inventory_movement_costs");
    for (const item of movs.items) {
      expect(item.costSnapshot).toBeNull();
    }

    // Tenant filter verified on all dispatched queries
    expect(mock.companyFilters.length).toBeGreaterThan(0);
    for (const cf of mock.companyFilters) {
      expect(cf.companyId).toBe(IDS.company);
    }
  });

  it("loads exact product-wise valuation and movement cost snapshots for authorized finance/owner roles", async () => {
    const mock = createMockSupabase(SAMPLE_TABLES);
    const finCtx = makeContext("finance");

    const dash = await getInventoryDashboardData(finCtx, {}, { supabase: mock.client });
    expect(dash.capabilities.canReadValuation).toBe(true);
    expect(mock.fromCalls).toContain("inventory_valuations");
    expect(dash.valuationSummary).toEqual({
      totalUsableValueInr: 1_630_000,
      totalDamagedCostBasisInr: 24_000,
      totalCumulativeWriteoffInr: 5_000,
      totalCumulativeImpairmentInr: 2_500,
      valuedRowCount: 3,
    });

    const panelSummary = dash.productSummaries.find(
      (p) => p.companyProductId === IDS.prodPanel
    );
    expect(panelSummary?.warehouseCount).toBe(2);
    expect(panelSummary?.totalOnHandQty).toBe(115);
    expect(panelSummary?.totalAvailableQty).toBe(90);
    expect(panelSummary?.totalUsableValueInr).toBe(1_380_000);
    expect(panelSummary?.avgUnitCostInr).toBe(12_000);

    const whList = await listCompanyWarehouses(finCtx, {}, { supabase: mock.client });
    expect(whList.totalCount).toBe(2);
    expect(whList.activeCount).toBe(2);
    expect(whList.items.find((w) => w.id === IDS.whMain)?.stockedProductCount).toBe(2);
    expect(whList.items.find((w) => w.id === IDS.whSite)?.stockedProductCount).toBe(1);

    const movs = await listCompanyInventoryMovements(finCtx, {}, { supabase: mock.client });
    expect(mock.fromCalls).toContain("inventory_movement_costs");
    expect(movs.items[0]?.costSnapshot?.unitCostInr).toBe(12_000);
    expect(movs.items[0]?.costSnapshot?.usableValueDeltaInr).toBe(-180_000);
    expect(movs.items[1]?.projectNumber).toBe("PRJ-2026-0042");
    expect(movs.items[1]?.costSnapshot).toBeNull();
  });

  it("gracefully surfaces migration-pending and bad-pagination errors without fake metrics", async () => {
    const pendingMock = createMockSupabase({
      warehouses: {
        data: null,
        error: {
          message: "Could not find the table 'public.warehouses' in the schema cache",
          code: "PGRST205",
        },
      },
      inventory_balances: { data: [], error: null },
      company_products: { data: [], error: null },
    });

    const opsCtx = makeContext("operations");
    const dashPending = await getInventoryDashboardData(opsCtx, {}, { supabase: pendingMock.client });
    expect(dashPending.migrationPending).toBe(true);
    expect(dashPending.errorMessage).toBeNull();
    expect(dashPending.valuationSummary).toBeNull();
    expect(dashPending.metrics.trackedStockRowsCount).toBe(0);

    const whPending = await listCompanyWarehouses(opsCtx, {}, { supabase: pendingMock.client });
    expect(whPending.migrationPending).toBe(true);

    const movPending = await listCompanyInventoryMovements(opsCtx, {}, { supabase: pendingMock.client });
    expect(movPending.migrationPending).toBe(true);

    // Invalid URL pagination parameter rejected before queries
    const badPageMock = createMockSupabase(SAMPLE_TABLES);
    const badPageRes = await getInventoryDashboardData(
      opsCtx,
      parseInventoryDashboardSearchParams({ page: "not-a-number" }),
      { supabase: badPageMock.client }
    );
    expect(badPageRes.migrationPending).toBe(false);
    expect(badPageRes.errorMessage).toBeTruthy();
    expect(badPageMock.fromCalls).toHaveLength(0);
  });

  it("renders Inventory sub-navigation, status badges, and active workspace shell cleanly", () => {
    const html = renderToStaticMarkup(
      createElement(
        WorkspaceShell,
        {
          workspace: makeWorkspace("operations"),
          activeNav: "inventory",
        } as ComponentProps<typeof WorkspaceShell>,
        createElement(
          "div",
          null,
          createElement(InventorySubNav, { activeTab: "warehouses" }),
          createElement(StockHealthBadge, { status: "low_stock" }),
          createElement(MovementDirectionBadge, { direction: "out" })
        )
      )
    );

    expect(html).toContain("Stock Overview");
    expect(html).toContain("Warehouses");
    expect(html).toContain("Stock Movements");
    expect(html).toContain("Low Stock");
    expect(html).toContain("Outflow");
  });
});
