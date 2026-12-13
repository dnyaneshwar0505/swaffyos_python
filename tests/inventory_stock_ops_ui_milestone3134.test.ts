/**
 * STAGE 3.1.3.4.2D — BASIC STOCK OPERATIONS UI, API & LIFECYCLE TESTS
 *
 * NOTE ON TEST SCOPE:
 * - React components are exercised with `react-dom/server` (`renderToStaticMarkup`)
 *   alongside pure UI state/controller modules and real Stage 3.1.3.4.2C Server
 *   Actions against mocked Supabase SSR/RPC backends.
 * - Authenticated API route handlers (`GET /api/inventory/opening-stock-eligibility`
 *   and `GET /api/inventory/available-serials`) are tested directly with mocked
 *   Supabase SSR sessions and workspace membership resolution.
 * - Live browser DOM event loops and live PostgreSQL RLS/triggers require E2E /
 *   staging deployment verification.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANY_ROLES, hasPermission, type CompanyRole } from "@/lib/permissions";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import type {
  InventoryCapabilities,
  OpeningStockEligibilityResult,
  StockOperationsContextResult,
  StockOperationSerialListResult,
} from "@/lib/inventory/queries";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";

vi.mock("server-only", () => ({}));

const {
  mockRefresh,
  mockRevalidatePath,
  mockState,
  mockCreateServerClient,
  mockGetActiveModuleContext,
  mockCheckOpeningStockEligibility,
  mockListAvailableSerials,
} = vi.hoisted(() => ({
  mockRefresh: vi.fn(),
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "user-1", email: "finance@swaffy.in" } as {
      id: string;
      email: string;
    } | null,
    authError: null as { message: string } | null,
    moduleContextStatus: "ready" as "ready" | "needs_onboarding" | "error",
    authContext: {
      userId: "33333333-3333-4333-8333-333333333333",
      companyId: "11111111-1111-4111-8111-111111111111",
      role: "finance" as CompanyRole,
      status: "active" as WorkspaceAuthorizationContext["status"],
    },
    rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
    rpcBehavior: null as
      | ((
          fn: string,
          args: Record<string, unknown>
        ) => Promise<{
          data: unknown;
          error: { message: string; code?: string } | null;
        }>)
      | null,
  },
  mockCreateServerClient: vi.fn(),
  mockGetActiveModuleContext: vi.fn(),
  mockCheckOpeningStockEligibility: vi.fn(),
  mockListAvailableSerials: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: mockRefresh,
    replace: vi.fn(),
  }),
  usePathname: () => "/inventory",
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: mockCreateServerClient,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: mockGetActiveModuleContext,
}));

vi.mock("@/lib/inventory/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/inventory/queries")>();
  return {
    ...actual,
    checkOpeningStockEligibility: mockCheckOpeningStockEligibility,
    listAvailableSerialsForAdjustmentOut: mockListAvailableSerials,
  };
});

import { GET as getAvailableSerialsRoute } from "@/app/api/inventory/available-serials/route";
import { GET as getOpeningEligibilityRoute } from "@/app/api/inventory/opening-stock-eligibility/route";
import { NegativeStockAdjustmentForm } from "@/components/inventory/NegativeStockAdjustmentForm";
import { OpeningStockForm } from "@/components/inventory/OpeningStockForm";
import { PositiveStockAdjustmentForm } from "@/components/inventory/PositiveStockAdjustmentForm";
import { ReorderLevelForm } from "@/components/inventory/ReorderLevelForm";
import { StockOperationConfirmation } from "@/components/inventory/StockOperationConfirmation";
import { StockOperationsPanel } from "@/components/inventory/StockOperationsPanel";
import {
  recordNegativeStockAdjustmentAction,
  recordOpeningStockAction,
  recordPositiveStockAdjustmentAction,
  setInventoryReorderLevelAction,
} from "@/lib/inventory/actions";
import {
  canDisplayValuationUi,
  evaluateOpeningStockEligibility,
  executeStockOperationWithLifecycle,
  getAvailableStockOperations,
  validateNegativeAdjustmentForm,
  validateOpeningStockForm,
  validatePositiveAdjustmentForm,
  validateReorderLevelForm,
} from "@/lib/inventory/stockOperationsUi";

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  user: "33333333-3333-4333-8333-333333333333",
  whMain: "44444444-4444-4444-8444-444444444444",
  whSite: "55555555-5555-4555-8555-555555555555",
  prodTracked: "66666666-6666-4666-8666-666666666666",
  prodUntracked: "77777777-7777-4777-8777-777777777777",
  prodArchived: "88888888-8888-4888-8888-888888888888",
  balTracked: "99999999-9999-4999-8999-999999999999",
  mov1: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
};

function capabilitiesForRole(role: CompanyRole): InventoryCapabilities {
  return {
    canReadBalances: hasPermission(role, "inventory:read_balances"),
    canReadValuation: hasPermission(role, "inventory:read_valuation"),
    canManageWarehouses: hasPermission(role, "inventory:manage_warehouses"),
    canManageValuation: hasPermission(role, "inventory:manage_valuation"),
    canManageReorderLevels: hasPermission(
      role,
      "inventory:manage_reorder_levels"
    ),
    canManageFinancialStock: hasPermission(
      role,
      "inventory:manage_financial_stock"
    ),
    canManageTransfers: hasPermission(role, "inventory:manage_transfers"),
    canManageDamage: hasPermission(role, "inventory:manage_damage"),
  };
}

function buildContext(
  role: CompanyRole,
  overrides: Partial<StockOperationsContextResult> = {}
): StockOperationsContextResult {
  return {
    warehouses: [
      {
        id: IDS.whMain,
        name: "Main Pune Depot",
        code: "PNQ-01",
        warehouseType: "main",
        isDefault: true,
        isActive: true,
      },
      {
        id: IDS.whSite,
        name: "Nashik Site Store",
        code: "NSK-02",
        warehouseType: "site",
        isDefault: false,
        isActive: true,
      },
    ],
    products: [
      {
        id: IDS.prodTracked,
        name: "545W Mono PERC Panel",
        sku: "SP-545M",
        category: "solar_panel",
        productType: "equipment",
        brand: "SunPeak",
        modelNumber: "SP545",
        unitOfMeasure: "piece",
        isArchived: false,
        isSerialTracked: true,
      },
      {
        id: IDS.prodUntracked,
        name: "4mm DC Solar Cable",
        sku: "CBL-4MM",
        category: "dc_cable",
        productType: "electrical_component",
        brand: "WireGrid",
        modelNumber: "WG-4",
        unitOfMeasure: "meter",
        isArchived: false,
        isSerialTracked: false,
      },
      {
        id: IDS.prodArchived,
        name: "Legacy 330W Panel",
        sku: "SP-330",
        category: "solar_panel",
        productType: "equipment",
        brand: "OldSun",
        modelNumber: "OS330",
        unitOfMeasure: "piece",
        isArchived: true,
        isSerialTracked: false,
      },
    ],
    balances: [
      {
        balanceId: IDS.balTracked,
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodTracked,
        onHandQty: 25,
        reservedQty: 10,
        availableQty: 15,
        damagedQty: 2,
        reorderLevel: 8,
        hasBalanceRecord: true,
        hasReservationOverflow: false,
        lastMovementAt: "2026-12-10T11:30:00Z",
      },
    ],
    migrationPending: false,
    errorMessage: null,
    capabilities: capabilitiesForRole(role),
    ...overrides,
  };
}

beforeEach(() => {
  mockRefresh.mockReset();
  mockRevalidatePath.mockReset();
  mockState.rpcCalls = [];
  mockState.rpcBehavior = null;
  mockState.user = { id: IDS.user, email: "finance@swaffy.in" };
  mockState.authError = null;
  mockState.moduleContextStatus = "ready";
  mockState.authContext = {
    userId: IDS.user,
    companyId: IDS.company,
    role: "finance",
    status: "active",
  };

  mockCreateServerClient.mockImplementation(async () => ({
    auth: {
      getUser: async () => ({
        data: { user: mockState.user },
        error: mockState.authError,
      }),
    },
    rpc: async (fn: string, args: Record<string, unknown>) => {
      mockState.rpcCalls.push({ fn, args });
      if (mockState.rpcBehavior) {
        return mockState.rpcBehavior(fn, args);
      }
      return { data: null, error: null };
    },
  }));

  mockGetActiveModuleContext.mockImplementation(async () => {
    if (mockState.moduleContextStatus === "needs_onboarding") {
      return { status: "needs_onboarding" };
    }
    if (mockState.moduleContextStatus === "error") {
      return { status: "error", message: "Workspace error" };
    }
    return {
      status: "ready",
      authContext: mockState.authContext,
    };
  });

  mockCheckOpeningStockEligibility.mockReset();
  mockListAvailableSerials.mockReset();
});

describe("Stage 3.1.3.4.2D — Basic Stock Operations UI", () => {
  describe("9-role visibility & financial UI gating", () => {
    it("exposes exact operation tabs across all 9 workspace roles", () => {
      const matrix: Record<CompanyRole, string[]> = {
        owner: [
          "set_reorder_level",
          "opening_stock",
          "stock_adjustment_in",
          "stock_adjustment_out",
        ],
        company_admin: [
          "set_reorder_level",
          "opening_stock",
          "stock_adjustment_in",
          "stock_adjustment_out",
        ],
        finance: [
          "set_reorder_level",
          "opening_stock",
          "stock_adjustment_in",
          "stock_adjustment_out",
        ],
        operations: ["set_reorder_level"],
        project_manager: [],
        sales_manager: [],
        sales_executive: [],
        surveyor: [],
        service: [],
      };

      for (const role of COMPANY_ROLES) {
        const ops = getAvailableStockOperations(capabilitiesForRole(role)).map(
          (o) => o.id
        );
        expect(ops).toEqual(matrix[role]);

        const html = renderToStaticMarkup(
          createElement(StockOperationsPanel, { context: buildContext(role) })
        );
        if (matrix[role].length === 0) {
          expect(html).toBe("");
        } else if (role === "operations") {
          expect(html).toContain("Reorder Level");
          expect(html).not.toContain("Opening Stock");
          expect(html).not.toContain("Positive Adjustment");
          expect(html).not.toContain("Negative Adjustment");
          expect(html).not.toMatch(/unit cost|usable value|write-off expense/i);
        } else {
          expect(html).toContain("Reorder Level");
          expect(html).toContain("Opening Stock");
          expect(html).toContain("Positive Adjustment");
          expect(html).toContain("Negative Adjustment");
        }
      }
    });

    it("hides financial cost inputs and placeholders whenever inventory:read_valuation is false", () => {
      const noValuationCtx = buildContext("finance", {
        capabilities: {
          ...capabilitiesForRole("finance"),
          canReadValuation: false,
        },
      });
      expect(canDisplayValuationUi(noValuationCtx.capabilities)).toBe(false);

      const openingHtml = renderToStaticMarkup(
        createElement(OpeningStockForm, {
          context: noValuationCtx,
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodTracked,
          onSwitchToPositiveAdjustment: vi.fn(),
          onSuccess: vi.fn(),
        })
      );
      expect(openingHtml).not.toContain("Opening unit cost (INR)");
      expect(openingHtml).not.toContain("Enter explicit INR unit cost");
      expect(openingHtml).toContain("Valuation permission required");

      const adjInHtml = renderToStaticMarkup(
        createElement(PositiveStockAdjustmentForm, {
          context: noValuationCtx,
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodTracked,
          onSuccess: vi.fn(),
        })
      );
      expect(adjInHtml).not.toContain("Enter explicit INR unit cost");
      expect(adjInHtml).toContain("Valuation permission required");
    });

    it("renders single active form, serial inputs only for serial-tracked SKUs, available-vs-reserved clarity, confirmation card, and empty/pending states", () => {
      const trackedOpening = renderToStaticMarkup(
        createElement(OpeningStockForm, {
          context: buildContext("finance"),
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodTracked,
          onSwitchToPositiveAdjustment: vi.fn(),
          onSuccess: vi.fn(),
        })
      );
      expect(trackedOpening).toContain("Opening unit cost (INR)");
      expect(trackedOpening).toContain("Serial numbers");

      const untrackedOpening = renderToStaticMarkup(
        createElement(OpeningStockForm, {
          context: buildContext("finance"),
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodUntracked,
          onSwitchToPositiveAdjustment: vi.fn(),
          onSuccess: vi.fn(),
        })
      );
      expect(untrackedOpening).not.toContain('id="opening-serials"');

      const adjOutHtml = renderToStaticMarkup(
        createElement(NegativeStockAdjustmentForm, {
          context: buildContext("finance"),
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodTracked,
          onSuccess: vi.fn(),
        })
      );
      expect(adjOutHtml).toContain("On-Hand Quantity");
      expect(adjOutHtml).toContain("25 Piece");
      expect(adjOutHtml).toContain("Reserved (Locked)");
      expect(adjOutHtml).toContain("10 Piece");
      expect(adjOutHtml).toContain("Cannot be adjusted out");
      expect(adjOutHtml).toContain("Available to Remove");
      expect(adjOutHtml).toContain("15 Piece");
      expect(adjOutHtml).toContain("Select available serial numbers");

      const confirmHtml = renderToStaticMarkup(
        createElement(StockOperationConfirmation, {
          tone: "destructive",
          title: "Confirm permanent stock reduction",
          description: "Verify warehouse, product, and quantity.",
          details: [
            { label: "Warehouse", value: "Main Pune Depot" },
            { label: "Product", value: "545W Mono PERC Panel" },
            { label: "Quantity to Remove", value: "3 pcs" },
          ],
          confirmLabel: "Confirm & Remove Stock",
          loadingText: "Removing stock...",
          isSubmitting: false,
          onConfirm: vi.fn(),
          onCancel: vi.fn(),
        })
      );
      expect(confirmHtml).toContain("Confirm permanent stock reduction");
      expect(confirmHtml).toContain("Main Pune Depot");
      expect(confirmHtml).toContain("3 pcs");
      expect(confirmHtml).toContain("Confirm &amp; Remove Stock");

      const reorderHtml = renderToStaticMarkup(
        createElement(ReorderLevelForm, {
          context: buildContext("operations"),
          initialWarehouseId: IDS.whMain,
          initialProductId: IDS.prodTracked,
          onSuccess: vi.fn(),
        })
      );
      expect(reorderHtml).toContain("Current Threshold");
      expect(reorderHtml).toContain("8 Piece");
      expect(reorderHtml).toContain("Clear Threshold");

      const pendingHtml = renderToStaticMarkup(
        createElement(StockOperationsPanel, {
          context: buildContext("finance", { migrationPending: true }),
        })
      );
      expect(pendingHtml).toContain("pending deployment");

      const noWarehousesHtml = renderToStaticMarkup(
        createElement(StockOperationsPanel, {
          context: buildContext("finance", { warehouses: [] }),
        })
      );
      expect(noWarehousesHtml).toContain("No warehouses available");
    });
  });

  describe("authenticated GET endpoints for opening-stock eligibility and serials", () => {
    it("rejects unauthenticated, non-member, and unauthorized roles with 401/403 without leaking data", async () => {
      mockState.user = null;
      const unauthRes = await getOpeningEligibilityRoute(
        new Request(
          `https://app.test/api/inventory/opening-stock-eligibility?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodUntracked}`
        )
      );
      expect(unauthRes.status).toBe(401);

      mockState.user = { id: IDS.user, email: "ops@swaffy.in" };
      mockState.moduleContextStatus = "needs_onboarding";
      const noWorkspaceRes = await getAvailableSerialsRoute(
        new Request(
          `https://app.test/api/inventory/available-serials?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodTracked}`
        )
      );
      expect(noWorkspaceRes.status).toBe(403);

      mockState.moduleContextStatus = "ready";
      for (const deniedRole of ["operations", "project_manager", "sales_executive"] as const) {
        mockState.authContext.role = deniedRole;
        const r1 = await getOpeningEligibilityRoute(
          new Request(
            `https://app.test/api/inventory/opening-stock-eligibility?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodUntracked}`
          )
        );
        const r2 = await getAvailableSerialsRoute(
          new Request(
            `https://app.test/api/inventory/available-serials?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodTracked}`
          )
        );
        expect(r1.status).toBe(403);
        expect(r2.status).toBe(403);
      }
      expect(mockCheckOpeningStockEligibility).not.toHaveBeenCalled();
      expect(mockListAvailableSerials).not.toHaveBeenCalled();
    });

    it("delegates authenticated finance/admin/owner requests to frozen server queries", async () => {
      mockState.authContext.role = "finance";
      const eligibilityPayload: OpeningStockEligibilityResult = {
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUntracked,
        status: "eligible",
        hasExistingMovements: false,
        hasNonZeroBalance: false,
        hasBalanceRecord: false,
        isWarehouseActive: true,
        isProductArchived: false,
        isSerialTracked: false,
        migrationPending: false,
        errorMessage: null,
      };
      mockCheckOpeningStockEligibility.mockResolvedValue(eligibilityPayload);

      const eligRes = await getOpeningEligibilityRoute(
        new Request(
          `https://app.test/api/inventory/opening-stock-eligibility?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodUntracked}`
        )
      );
      expect(eligRes.status).toBe(200);
      expect(await eligRes.json()).toEqual(eligibilityPayload);
      expect(mockCheckOpeningStockEligibility).toHaveBeenCalledWith(
        mockState.authContext,
        { warehouseId: IDS.whMain, companyProductId: IDS.prodUntracked }
      );

      const serialPayload: StockOperationSerialListResult = {
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodTracked,
        isSerialTracked: true,
        serials: [
          {
            id: "s-1",
            serialNumber: "SP545-001",
            warehouseId: IDS.whMain,
            createdAt: "2026-12-10T10:00:00Z",
          },
        ],
        migrationPending: false,
        errorMessage: null,
      };
      mockListAvailableSerials.mockResolvedValue(serialPayload);

      const serialRes = await getAvailableSerialsRoute(
        new Request(
          `https://app.test/api/inventory/available-serials?warehouseId=${IDS.whMain}&companyProductId=${IDS.prodTracked}`
        )
      );
      expect(serialRes.status).toBe(200);
      expect(await serialRes.json()).toEqual(serialPayload);
    });
  });

  describe("client validation, available-vs-reserved enforcement & eligibility state machine", () => {
    it("handles Opening Stock eligible, ineligible, unknown, migration-pending, and stale selection races", () => {
      const eligibleEval = evaluateOpeningStockEligibility(
        {
          phase: "resolved",
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          fetchError: null,
          result: {
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodUntracked,
            status: "eligible",
            hasExistingMovements: false,
            hasNonZeroBalance: false,
            hasBalanceRecord: false,
            isWarehouseActive: true,
            isProductArchived: false,
            isSerialTracked: false,
            migrationPending: false,
            errorMessage: null,
          },
        },
        IDS.whMain,
        IDS.prodUntracked
      );
      expect(eligibleEval.state).toBe("eligible");
      expect(eligibleEval.canSubmit).toBe(true);

      // Ineligible because prior movements exist -> blocks submit & suggests +Adjustment
      const ineligibleMovEval = evaluateOpeningStockEligibility(
        {
          phase: "resolved",
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodTracked,
          fetchError: null,
          result: {
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodTracked,
            status: "ineligible",
            hasExistingMovements: true,
            hasNonZeroBalance: true,
            hasBalanceRecord: true,
            isWarehouseActive: true,
            isProductArchived: false,
            isSerialTracked: true,
            migrationPending: false,
            errorMessage:
              "Opening stock cannot be recorded because stock movements already exist.",
          },
        },
        IDS.whMain,
        IDS.prodTracked
      );
      expect(ineligibleMovEval.state).toBe("ineligible");
      expect(ineligibleMovEval.canSubmit).toBe(false);
      expect(ineligibleMovEval.suggestPositiveAdjustment).toBe(true);

      // Unknown without migrationPending -> never shown as eligible; allows RPC-authoritative attempt
      const unknownEval = evaluateOpeningStockEligibility(
        {
          phase: "resolved",
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          fetchError: null,
          result: {
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodUntracked,
            status: "unknown",
            hasExistingMovements: null,
            hasNonZeroBalance: null,
            hasBalanceRecord: null,
            isWarehouseActive: true,
            isProductArchived: false,
            isSerialTracked: false,
            migrationPending: false,
            errorMessage: "Temporary database read error.",
          },
        },
        IDS.whMain,
        IDS.prodUntracked
      );
      expect(unknownEval.state).toBe("unknown");
      expect(unknownEval.canSubmit).toBe(true);
      expect(unknownEval.headline).not.toMatch(/eligible/i);

      // Unknown with migrationPending -> strictly disables submit
      const unknownPendingEval = evaluateOpeningStockEligibility(
        {
          phase: "resolved",
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          fetchError: null,
          result: {
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodUntracked,
            status: "unknown",
            hasExistingMovements: null,
            hasNonZeroBalance: null,
            hasBalanceRecord: null,
            isWarehouseActive: true,
            isProductArchived: false,
            isSerialTracked: false,
            migrationPending: true,
            errorMessage: null,
          },
        },
        IDS.whMain,
        IDS.prodUntracked
      );
      expect(unknownPendingEval.state).toBe("unknown");
      expect(unknownPendingEval.migrationPending).toBe(true);
      expect(unknownPendingEval.canSubmit).toBe(false);

      // Stale eligibility from previous warehouse selection must NEVER apply to new selection
      const staleIgnored = evaluateOpeningStockEligibility(
        {
          phase: "resolved",
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          fetchError: null,
          result: {
            warehouseId: IDS.whMain,
            companyProductId: IDS.prodUntracked,
            status: "eligible",
            hasExistingMovements: false,
            hasNonZeroBalance: false,
            hasBalanceRecord: false,
            isWarehouseActive: true,
            isProductArchived: false,
            isSerialTracked: false,
            migrationPending: false,
            errorMessage: null,
          },
        },
        IDS.whSite,
        IDS.prodUntracked
      );
      expect(staleIgnored.state).toBe("loading");
      expect(staleIgnored.canSubmit).toBe(false);
    });

    it("enforces Zod validation, serial count parity, and available-vs-reserved caps", () => {
      // Reorder clear (null) vs invalid negative
      const cleared = validateReorderLevelForm({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodTracked,
        reorderLevelText: "   ",
        reason: "",
      });
      expect(cleared).toEqual({
        ok: true,
        data: {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodTracked,
          reorderLevel: null,
          reason: null,
        },
      });
      expect(
        validateReorderLevelForm({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodTracked,
          reorderLevelText: "-2",
          reason: "",
        }).ok
      ).toBe(false);

      // Opening stock serial-tracked count check
      const badSerialCount = validateOpeningStockForm({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodTracked,
        quantityText: "2",
        unitCostInrText: "11000",
        reason: "",
        notes: "",
        serialsText: "SP-001",
        isSerialTracked: true,
      });
      expect(badSerialCount.ok).toBe(false);
      if (!badSerialCount.ok) {
        expect(badSerialCount.fieldErrors.serialNumbers).toMatch(/exactly 2/i);
      }

      // Positive adjustment negative unit cost blocked
      expect(
        validatePositiveAdjustmentForm({
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          quantityText: "5",
          unitCostInrText: "-10",
          reason: "Audit surplus",
          notes: "Found extra spool",
          serialsText: "",
          isSerialTracked: false,
        }).ok
      ).toBe(false);

      // Negative adjustment blocks dipping into reserved stock (onHand=25, reserved=10, available=15, requested=16)
      const reservedViolation = validateNegativeAdjustmentForm({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUntracked,
        quantityText: "16",
        reason: "Shrinkage",
        notes: "Count variance in bay A",
        selectedSerials: [],
        isSerialTracked: false,
        availableQty: 15,
        unitLabel: "pcs",
      });
      expect(reservedViolation.ok).toBe(false);
      if (!reservedViolation.ok) {
        expect(reservedViolation.message).toMatch(/Reserved stock cannot be removed/i);
      }

      // Valid negative adjustment on tracked product requires exact available serial count
      const validNeg = validateNegativeAdjustmentForm({
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodTracked,
        quantityText: "2",
        reason: "Broken during move",
        notes: "Forklift hit pallet #3",
        selectedSerials: ["SP545-001", "SP545-002"],
        isSerialTracked: true,
        availableQty: 15,
        unitLabel: "pcs",
      });
      expect(validNeg.ok).toBe(true);
    });
  });

  describe("submission token lifecycle & Server Action integration", () => {
    it("reuses identical token on retry/network failure/error, rotates on edit, blocks simultaneous duplicate clicks, and clears only on status=ok", async () => {
      const tokenRef = { current: null as StableSubmissionTokenState | null };
      const inFlightRef = { current: false };
      mockState.authContext.role = "finance";

      const basePayload = {
        warehouseId: IDS.whMain,
        companyProductId: IDS.prodUntracked,
        quantity: 5,
        unitCostInr: 120,
        reason: null,
        notes: null,
        serialNumbers: null,
      };

      // 1. Network throw keeps token intact
      const attempt1 = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "opening_stock",
        payloadBody: basePayload,
        invokeAction: async () => {
          throw new Error("Simulated offline error");
        },
      });
      expect(attempt1.skippedDuplicate).toBe(false);
      expect("networkError" in attempt1).toBe(true);
      const tokenAfterNetworkFailure = tokenRef.current?.token;
      expect(tokenAfterNetworkFailure).toMatch(/^[0-9a-f-]{36}$/i);

      // 2. Retry with identical payload & real Server Action returning DB error keeps exact same token
      mockState.rpcBehavior = async () => ({
        data: null,
        error: { message: "transient db timeout" },
      });
      const attempt2 = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "opening_stock",
        payloadBody: basePayload,
        invokeAction: recordOpeningStockAction,
      });
      expect(attempt2.skippedDuplicate).toBe(false);
      if (!attempt2.skippedDuplicate && "result" in attempt2) {
        expect(attempt2.result.status).toBe("error");
        expect(attempt2.tokenUsed).toBe(tokenAfterNetworkFailure);
      }
      expect(tokenRef.current?.token).toBe(tokenAfterNetworkFailure);
      expect(mockState.rpcCalls[0]?.args.p_submission_token).toBe(
        tokenAfterNetworkFailure
      );

      // 3. Edit payload rotates to a fresh token BEFORE dispatching
      const editedPayload = { ...basePayload, quantity: 6 };
      mockState.rpcBehavior = async () => ({
        data: {
          balanceId: IDS.balTracked,
          movementId: IDS.mov1,
          movementType: "opening_stock",
          quantity: 6,
          unitCostInr: 120,
          usableValueAfterInr: 720,
          avgUnitCostAfterInr: 120,
          alreadyApplied: false,
        },
        error: null,
      });

      const attempt3 = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "opening_stock",
        payloadBody: editedPayload,
        invokeAction: recordOpeningStockAction,
      });
      expect(attempt3.skippedDuplicate).toBe(false);
      if (!attempt3.skippedDuplicate && "result" in attempt3) {
        expect(attempt3.result.status).toBe("ok");
        expect(attempt3.tokenUsed).not.toBe(tokenAfterNetworkFailure);
      }
      // Confirmed status === "ok" clears token state completely
      expect(tokenRef.current).toBeNull();

      // 4. Simultaneous duplicate submission while inFlight is blocked cleanly without changing token
      let resolveSlowRpc!: (val: { data: unknown; error: null }) => void;
      let markRpcEntered!: () => void;
      const rpcEntered = new Promise<void>((resolve) => {
        markRpcEntered = resolve;
      });
      mockState.rpcCalls = [];
      mockState.rpcBehavior = () => {
        markRpcEntered();
        return new Promise((resolve) => {
          resolveSlowRpc = resolve;
        });
      };

      const firstPromise = executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "set_reorder_level",
        payloadBody: {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          reorderLevel: 12,
          reason: null,
        },
        invokeAction: setInventoryReorderLevelAction,
      });

      const duplicateAttempt = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "set_reorder_level",
        payloadBody: {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodUntracked,
          reorderLevel: 12,
          reason: null,
        },
        invokeAction: setInventoryReorderLevelAction,
      });
      expect(duplicateAttempt).toEqual({ skippedDuplicate: true });
      await rpcEntered;
      expect(mockState.rpcCalls).toHaveLength(1);

      resolveSlowRpc({
        data: {
          balanceId: IDS.balTracked,
          auditLogId: null,
          previousReorderLevel: null,
          newReorderLevel: 12,
          changed: true,
          alreadyApplied: false,
        },
        error: null,
      });
      const firstOutcome = await firstPromise;
      expect(firstOutcome.skippedDuplicate).toBe(false);
      expect(tokenRef.current).toBeNull();
    });

    it("wires Positive and Negative stock adjustment actions end-to-end with exact RPC payloads", async () => {
      const tokenRef = { current: null as StableSubmissionTokenState | null };
      const inFlightRef = { current: false };
      mockState.authContext.role = "owner";

      mockState.rpcBehavior = async (fn) => {
        if (fn === "record_stock_adjustment_in_atomic") {
          return {
            data: {
              balanceId: IDS.balTracked,
              movementId: IDS.mov1,
              quantity: 3,
              qtyAfter: 28,
              unitCostInr: 9500,
              usableValueAfterInr: 266000,
              avgUnitCostAfterInr: 9500,
              alreadyApplied: false,
            },
            error: null,
          };
        }
        return {
          data: {
            balanceId: IDS.balTracked,
            movementId: IDS.mov1,
            quantity: 2,
            qtyAfter: 26,
            unitCostAppliedInr: 9500,
            writeoffExpenseInr: 19000,
            usableValueAfterInr: 247000,
            avgUnitCostAfterInr: 9500,
            alreadyApplied: false,
          },
          error: null,
        };
      };

      const adjIn = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "stock_adjustment_in",
        payloadBody: {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodTracked,
          quantity: 3,
          unitCostInr: 9500,
          reason: "Cycle surplus",
          notes: "Found 3 panels in staging rack",
          serialNumbers: ["SP-A1", "SP-A2", "SP-A3"],
        },
        invokeAction: recordPositiveStockAdjustmentAction,
      });
      expect(adjIn.skippedDuplicate).toBe(false);
      if (!adjIn.skippedDuplicate && "result" in adjIn) {
        expect(adjIn.result.status).toBe("ok");
      }
      expect(mockState.rpcCalls[0]?.fn).toBe("record_stock_adjustment_in_atomic");
      expect(tokenRef.current).toBeNull();

      const adjOut = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "stock_adjustment_out",
        payloadBody: {
          warehouseId: IDS.whMain,
          companyProductId: IDS.prodTracked,
          quantity: 2,
          reason: "Verified shrinkage",
          notes: "Physical count shortage on bay B",
          serialNumbers: ["SP-A1", "SP-A2"],
        },
        invokeAction: recordNegativeStockAdjustmentAction,
      });
      expect(adjOut.skippedDuplicate).toBe(false);
      if (!adjOut.skippedDuplicate && "result" in adjOut) {
        expect(adjOut.result.status).toBe("ok");
      }
      expect(mockState.rpcCalls[1]?.fn).toBe("record_stock_adjustment_out_atomic");
      expect(tokenRef.current).toBeNull();
    });
  });
});
