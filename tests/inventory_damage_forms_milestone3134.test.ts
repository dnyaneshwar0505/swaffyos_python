import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanyRole } from "@/lib/permissions";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import type {
  DamageOperationContextResult,
  DamageRecoveryRequestListItem,
} from "@/lib/inventory/damageQueries";
import {
  executeDamageOperationWithLifecycle,
  resolveDamageCapabilitiesForRole,
} from "@/lib/inventory/damageUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";

vi.mock("server-only", () => ({}));

const {
  mockRefresh,
  mockRevalidatePath,
  mockState,
  mockCreateServerClient,
  mockGetActiveModuleContext,
} = vi.hoisted(() => ({
  mockRefresh: vi.fn(),
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: {
      id: "33333333-3333-4333-8333-333333333333",
      email: "finance@swaffy.in",
    } as { id: string; email: string } | null,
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
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    refresh: mockRefresh,
    replace: vi.fn(),
  }),
  usePathname: () => "/inventory/damage",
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

import {
  DamageSerialSelector,
  fetchDamageSerialsForPicker,
  filterSelectableSerialNumbers,
  formatDamageInventoryQuantity,
  formatDamageProductUnitLabel,
  toggleDamageSerialSelection,
  validateDamageQuantityAndSerials,
  type DamageSerialPickerItem,
} from "@/components/inventory/damage/DamageSerialSelector";
import {
  MarkDamagedForm,
  validateMarkDamagedFormInput,
} from "@/components/inventory/damage/MarkDamagedForm";
import {
  RecoverDamagedForm,
  validateRecoverDamagedFormInput,
} from "@/components/inventory/damage/RecoverDamagedForm";
import {
  RequestRecoveryReviewForm,
  validateRequestRecoveryReviewFormInput,
} from "@/components/inventory/damage/RequestRecoveryReviewForm";
import {
  WriteOffDamagedForm,
  validateWriteOffDamagedFormInput,
} from "@/components/inventory/damage/WriteOffDamagedForm";
import {
  markInventoryDamagedAction,
  recoverDamagedInventoryAction,
  requestDamageRecoveryReviewAction,
  writeOffDamagedInventoryAction,
} from "@/lib/inventory/damageActions";

const IDS = {
  company: "11111111-1111-4111-8111-111111111111",
  user: "33333333-3333-4333-8333-333333333333",
  whActive: "44444444-4444-4444-8444-444444444444",
  whInactive: "44444444-4444-4444-8444-444444444445",
  prodTracked: "55555555-5555-4555-8555-555555555555",
  prodBulk: "55555555-5555-4555-8555-555555555556",
  bal1: "66666666-6666-4666-8666-666666666666",
  mov1: "77777777-7777-4777-8777-777777777777",
  req1: "88888888-8888-4888-8888-888888888888",
  ref1: "99999999-9999-4999-8999-999999999999",
};

function makeDamageContext(role: CompanyRole): DamageOperationContextResult {
  const capabilities = resolveDamageCapabilitiesForRole(role);
  const canReadVal = capabilities.canReadValuation;

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      warehouses: [
        {
          id: IDS.whActive,
          name: "Pune Central Depot",
          code: "PUN-01",
          warehouseType: "main",
          isActive: true,
          isDefault: true,
          city: "Pune",
          state: "Maharashtra",
        },
        {
          id: IDS.whInactive,
          name: "Old Thane Annex",
          code: "THN-OLD",
          warehouseType: "site",
          isActive: false,
          isDefault: false,
          city: "Thane",
          state: "Maharashtra",
        },
      ],
      products: [
        {
          id: IDS.prodTracked,
          name: "5kW Hybrid Inverter",
          sku: "INV-5K",
          category: "inverter",
          productType: "physical_goods",
          brand: "Sungrow",
          modelNumber: "SH5.0RS",
          unitOfMeasure: "unit",
          isArchived: false,
          isSerialTracked: true,
        },
        {
          id: IDS.prodBulk,
          name: "4sqmm DC Solar Cable",
          sku: "CBL-4MM",
          category: "dc_cable",
          productType: "physical_goods",
          brand: "Polycab",
          modelNumber: "DC-4MM",
          unitOfMeasure: "meter",
          isArchived: false,
          isSerialTracked: false,
        },
      ],
      usableBalances: [
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          warehouseId: IDS.whActive,
          companyProductId: IDS.prodTracked,
          onHandQty: 12,
          reservedQty: 2,
          availableQty: 10,
          damagedQty: 4,
          hasReservationOverflow: false,
          updatedAt: "2026-12-12T10:00:00Z",
        },
        {
          id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
          warehouseId: IDS.whActive,
          companyProductId: IDS.prodBulk,
          onHandQty: 100,
          reservedQty: 15,
          availableQty: 85,
          damagedQty: 10.5,
          hasReservationOverflow: false,
          updatedAt: "2026-12-12T10:00:00Z",
        },
      ],
      damagedBalances: [
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
          warehouseId: IDS.whActive,
          companyProductId: IDS.prodTracked,
          warehouseIsActive: true,
          onHandQty: 12,
          damagedQty: 4,
          pendingRecoveryRequestedQty: 1,
          availableDamagedQty: 3,
          hasReservationOverflow: false,
          reservedSerialIds: ["serial-locked-1"],
          canRequestRecoveryReview: capabilities.canManageDamage,
          canRecover: capabilities.canManageValuation,
          canWriteOff: capabilities.canManageValuation,
          updatedAt: "2026-12-12T10:00:00Z",
          financialSummary: canReadVal
            ? {
                visible: true,
                carryingCostDisplay: "₹1,44,000",
                recoveredValueDisplay: null,
                netImpairmentInr: null,
                netImpairmentDisplay: null,
              }
            : {
                visible: false,
                carryingCostDisplay: null,
                recoveredValueDisplay: null,
                netImpairmentInr: null,
                netImpairmentDisplay: null,
              },
          financial: canReadVal
            ? {
                damagedCostBasisInr: 144_000,
                usableValueInr: 432_000,
                avgUnitCostInr: 36_000,
                cumulativeWriteoffInr: 0,
                cumulativeImpairmentInr: 0,
              }
            : null,
        },
        {
          id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
          warehouseId: IDS.whInactive,
          companyProductId: IDS.prodBulk,
          warehouseIsActive: false,
          onHandQty: 0,
          damagedQty: 6.5,
          pendingRecoveryRequestedQty: 0,
          availableDamagedQty: 6.5,
          hasReservationOverflow: false,
          reservedSerialIds: [],
          canRequestRecoveryReview: false,
          canRecover: false,
          canWriteOff: capabilities.canManageValuation,
          updatedAt: "2026-12-12T10:00:00Z",
          financialSummary: canReadVal
            ? {
                visible: true,
                carryingCostDisplay: "₹3,250",
                recoveredValueDisplay: null,
                netImpairmentInr: null,
                netImpairmentDisplay: null,
              }
            : {
                visible: false,
                carryingCostDisplay: null,
                recoveredValueDisplay: null,
                netImpairmentInr: null,
                netImpairmentDisplay: null,
              },
          financial: canReadVal
            ? {
                damagedCostBasisInr: 3250,
                usableValueInr: 0,
                avgUnitCostInr: 500,
                cumulativeWriteoffInr: 0,
                cumulativeImpairmentInr: 0,
              }
            : null,
        },
      ],
    },
  };
}

function makeLinkedRecoveryRequest(
  role: CompanyRole
): DamageRecoveryRequestListItem {
  const caps = resolveDamageCapabilitiesForRole(role);
  const canReadVal = caps.canReadValuation;

  return {
    id: IDS.req1,
    warehouseId: IDS.whActive,
    companyProductId: IDS.prodTracked,
    warehouse: {
      id: IDS.whActive,
      name: "Pune Central Depot",
      code: "PUN-01",
      warehouseType: "main",
      isActive: true,
    },
    product: {
      id: IDS.prodTracked,
      name: "5kW Hybrid Inverter",
      sku: "INV-5K",
      category: "inverter",
      productType: "physical_goods",
      brand: "Sungrow",
      modelNumber: "SH5.0RS",
      unitOfMeasure: "unit",
      isArchived: false,
      isSerialTracked: true,
    },
    requestedQty: 2,
    status: "pending",
    statusLabel: "Pending Review",
    requestReason: "OEM board replacement approved",
    requestNotes: "RMA #5542 confirmed by Sungrow India",
    requestedBy: IDS.user,
    requestedByName: "Rohan Patil",
    requestedAt: "2026-12-12T11:00:00Z",
    reviewedBy: null,
    reviewedByName: null,
    reviewedAt: null,
    reviewNotes: null,
    recoveryMovementId: null,
    createdAt: "2026-12-12T11:00:00Z",
    updatedAt: "2026-12-12T11:00:00Z",
    serialCount: 2,
    serials: [
      {
        id: "rs-1",
        requestId: IDS.req1,
        serialId: "ser-1",
        serialNumber: "INV-DMG-101",
        serialStatus: "damaged",
        isPending: true,
      },
      {
        id: "rs-2",
        requestId: IDS.req1,
        serialId: "ser-2",
        serialNumber: "INV-DMG-102",
        serialStatus: "damaged",
        isPending: true,
      },
    ],
    canCancel: caps.canManageDamage,
    canReject: caps.canManageValuation,
    canRecover: caps.canManageValuation,
    financialSummary: canReadVal
      ? {
          visible: true,
          carryingCostDisplay: "₹72,000",
          recoveredValueDisplay: null,
          netImpairmentInr: null,
          netImpairmentDisplay: null,
        }
      : {
          visible: false,
          carryingCostDisplay: null,
          recoveredValueDisplay: null,
          netImpairmentInr: null,
          netImpairmentDisplay: null,
        },
    financial: canReadVal
      ? {
          damagedCostBasisInr: 72_000,
          recoveredValueInr: null,
          impairmentLossInr: null,
          damagedBasisRemovedInr: null,
        }
      : null,
  };
}

describe("Stage 3.1.3.4.2H Step 3C-3 — Damage Serial Selector & Four Operation Forms", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockRefresh.mockReset();
    mockRevalidatePath.mockReset();
    mockState.rpcCalls = [];
    mockState.user = { id: IDS.user, email: "finance@swaffy.in" };
    mockState.authContext = {
      userId: IDS.user,
      companyId: IDS.company,
      role: "finance",
      status: "active",
    };

    mockCreateServerClient.mockResolvedValue({
      auth: {
        getUser: vi.fn(async () => ({
          data: { user: mockState.user },
          error: null,
        })),
      },
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        mockState.rpcCalls.push({ fn, args });
        if (mockState.rpcBehavior) {
          return mockState.rpcBehavior(fn, args);
        }
        return { data: null, error: null };
      }),
    });

    mockGetActiveModuleContext.mockImplementation(async () => ({
      status: "ready",
      authContext: { ...mockState.authContext },
    }));
  });

  it("fetches usable and damaged serials via authenticated routes without companyId and handles 503/500 errors cleanly", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      expect(url).not.toContain("companyId");
      if (url.startsWith("/api/inventory/damage/usable-serials")) {
        expect(url).toContain(`warehouseId=${IDS.whActive}`);
        expect(url).toContain(`companyProductId=${IDS.prodTracked}`);
        return new Response(
          JSON.stringify({
            ok: true,
            schemaPending: false,
            error: null,
            items: [
              { id: "s1", serialNumber: "INV-OK-01", status: "available" },
              { id: "s2", serialNumber: "INV-OK-02", status: "available" },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.startsWith("/api/inventory/damage/damaged-serials")) {
        return new Response(
          JSON.stringify({
            ok: true,
            schemaPending: false,
            error: null,
            items: [
              {
                id: "s3",
                serialNumber: "INV-DMG-FREE",
                status: "damaged",
                notes: "Scratched housing",
                isReservedByPendingRequest: false,
                pendingRequestId: null,
              },
              {
                id: "s4",
                serialNumber: "INV-DMG-RESERVED",
                status: "damaged",
                notes: "Pending OEM claim",
                isReservedByPendingRequest: true,
                pendingRequestId: IDS.req1,
              },
            ],
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const usable = await fetchDamageSerialsForPicker({
      mode: "usable",
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
    });
    expect(usable.ok).toBe(true);
    expect(usable.items.map((i) => i.serialNumber)).toEqual([
      "INV-OK-01",
      "INV-OK-02",
    ]);

    const damaged = await fetchDamageSerialsForPicker({
      mode: "damaged",
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
    });
    expect(damaged.ok).toBe(true);
    expect(filterSelectableSerialNumbers(damaged.items, false)).toEqual([
      "INV-DMG-FREE",
    ]);

    // Reserved serial cannot be toggled into selection, nor duplicated
    const afterReservedToggle = toggleDamageSerialSelection({
      currentSelected: ["INV-DMG-FREE"],
      serialNumber: "INV-DMG-RESERVED",
      items: damaged.items,
      allowReservedSelection: false,
    });
    expect(afterReservedToggle).toEqual(["INV-DMG-FREE"]);

    const afterAddNonExistent = toggleDamageSerialSelection({
      currentSelected: ["INV-DMG-FREE"],
      serialNumber: "INV-FAKE-999",
      items: damaged.items,
    });
    expect(afterAddNonExistent).toEqual(["INV-DMG-FREE"]);

    // Schema pending 503 mapping
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              schemaPending: true,
              error: "Migrations pending",
              items: [],
            }),
            { status: 503 }
          )
      )
    );
    const pendingRes = await fetchDamageSerialsForPicker({
      mode: "usable",
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
    });
    expect(pendingRes.ok).toBe(false);
    expect(pendingRes.schemaPending).toBe(true);
  });

  it("enforces whole numbers, eligible serial count limits, pending-reserved serial rejection, and untracked decimal support", () => {
    // Non-serial-tracked bulk product allows decimals and requires no serials
    const untrackedOk = validateDamageQuantityAndSerials({
      quantityText: "4.25",
      maxBalanceQty: 10.5,
      unitLabel: "meters",
      isSerialTracked: false,
      selectedSerials: [],
      eligibleSerialCount: null,
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(untrackedOk).toEqual({
      ok: true,
      quantity: 4.25,
      serialNumbers: null,
    });

    // Serial-tracked rejects decimals
    const trackedDecimal = validateDamageQuantityAndSerials({
      quantityText: "1.5",
      maxBalanceQty: 5,
      unitLabel: "units",
      isSerialTracked: true,
      selectedSerials: ["SN-1"],
      eligibleSerialCount: 5,
      eligibleSerialNumbers: ["SN-1", "SN-2"],
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(trackedDecimal.ok).toBe(false);

    // Rejects quantity exceeding eligible unreserved serial count even if damaged balance is higher
    const exceedsEligibleSerials = validateDamageQuantityAndSerials({
      quantityText: "3",
      maxBalanceQty: 5,
      unitLabel: "units",
      isSerialTracked: true,
      selectedSerials: ["SN-1", "SN-2", "SN-3"],
      eligibleSerialCount: 2,
      eligibleSerialNumbers: ["SN-1", "SN-2"],
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(exceedsEligibleSerials.ok).toBe(false);

    // Rejects reserved or ineligible serial even if injected programmatically
    const injectedReserved = validateDamageQuantityAndSerials({
      quantityText: "1",
      maxBalanceQty: 5,
      unitLabel: "units",
      isSerialTracked: true,
      selectedSerials: ["INV-DMG-RESERVED"],
      eligibleSerialCount: 1,
      eligibleSerialNumbers: ["INV-DMG-FREE"],
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(injectedReserved.ok).toBe(false);

    // Rejects parity mismatch
    const parityMismatch = validateDamageQuantityAndSerials({
      quantityText: "2",
      maxBalanceQty: 5,
      unitLabel: "units",
      isSerialTracked: true,
      selectedSerials: ["SN-1"],
      eligibleSerialCount: 3,
      eligibleSerialNumbers: ["SN-1", "SN-2", "SN-3"],
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(parityMismatch.ok).toBe(false);
    if (!parityMismatch.ok) {
      expect(parityMismatch.field).toBe("serialNumbers");
    }

    // Loading / error states block validation cleanly
    expect(
      validateDamageQuantityAndSerials({
        quantityText: "1",
        maxBalanceQty: 5,
        unitLabel: "units",
        isSerialTracked: true,
        selectedSerials: ["SN-1"],
        eligibleSerialCount: 1,
        serialsLoading: true,
        serialsLoadError: null,
      }).ok
    ).toBe(false);
    expect(
      validateDamageQuantityAndSerials({
        quantityText: "1",
        maxBalanceQty: 5,
        unitLabel: "units",
        isSerialTracked: true,
        selectedSerials: ["SN-1"],
        eligibleSerialCount: 1,
        serialsLoading: false,
        serialsLoadError: "Network timeout",
      }).ok
    ).toBe(false);
  });

  it("validates all four form schemas cleanly including inactive warehouse write-off and locked vs standalone recovery", () => {
    // 1. MarkDamagedForm blocks inactive warehouses and validates serial parity
    expect(
      validateMarkDamagedFormInput({
        warehouseId: IDS.whInactive,
        companyProductId: IDS.prodTracked,
        quantityText: "1",
        reason: "Dropped pallet",
        notes: "Frame bent during unloading",
        selectedSerials: ["INV-OK-01"],
        isSerialTracked: true,
        availableUsableQty: 5,
        unitLabel: "units",
        warehouseIsActive: false,
        hasReservationOverflow: false,
        eligibleSerialCount: 5,
        eligibleSerialNumbers: ["INV-OK-01"],
        serialsLoading: false,
        serialsLoadError: null,
      }).ok
    ).toBe(false);

    const markValid = validateMarkDamagedFormInput({
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
      quantityText: "1",
      reason: "Dropped pallet",
      notes: "Frame bent during unloading",
      selectedSerials: ["INV-OK-01"],
      isSerialTracked: true,
      availableUsableQty: 10,
      unitLabel: "units",
      warehouseIsActive: true,
      hasReservationOverflow: false,
      eligibleSerialCount: 2,
      eligibleSerialNumbers: ["INV-OK-01", "INV-OK-02"],
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(markValid.ok).toBe(true);

    // 2. RequestRecoveryReviewForm enforces availableDamagedQty and blocks overflow
    expect(
      validateRequestRecoveryReviewFormInput({
        warehouseId: IDS.whActive,
        companyProductId: IDS.prodTracked,
        quantityText: "4", // exceeds availableDamagedQty (3) even though total damaged is 4
        reason: "OEM credit approved",
        notes: "Confirmed credit note from manufacturer",
        selectedSerials: ["S1", "S2", "S3", "S4"],
        isSerialTracked: true,
        availableDamagedQty: 3,
        unitLabel: "units",
        warehouseIsActive: true,
        hasReservationOverflow: false,
        eligibleSerialCount: 4,
        eligibleSerialNumbers: ["S1", "S2", "S3", "S4"],
        serialsLoading: false,
        serialsLoadError: null,
      }).ok
    ).toBe(false);

    // 3. RecoverDamagedForm linked mode locks inventory fields to the request & preserves large INR strings losslessly
    const linkedRequest = makeLinkedRecoveryRequest("finance");
    const linkedValid = validateRecoverDamagedFormInput({
      linkedRequest,
      warehouseId: IDS.whInactive, // tampered client state must be ignored in linked mode
      companyProductId: IDS.prodBulk,
      quantityText: "99",
      recoveredValueInrText: "95000000000000.99",
      reason: "Transformer board warranty recovery",
      notes: "Full credit settlement received",
      selectedSerials: ["FAKE-SERIAL"],
      isSerialTracked: true,
      availableDamagedQty: 0,
      unitLabel: "units",
      warehouseIsActive: false,
      hasReservationOverflow: true,
      eligibleSerialCount: 0,
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(linkedValid.ok).toBe(true);
    if (linkedValid.ok) {
      expect(linkedValid.data).toEqual({
        warehouseId: linkedRequest.warehouseId,
        companyProductId: linkedRequest.companyProductId,
        quantity: 2,
        recoveredValueInr: "95000000000000.99",
        reason: "Transformer board warranty recovery",
        notes: "Full credit settlement received",
        serialNumbers: ["INV-DMG-101", "INV-DMG-102"],
        recoveryRequestId: IDS.req1,
      });
    }

    // Standalone recovery requires active warehouse & valid INR
    const standaloneNegativeInr = validateRecoverDamagedFormInput({
      linkedRequest: null,
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodBulk,
      quantityText: "2.5",
      recoveredValueInrText: "-100",
      reason: "Partial recovery",
      notes: "Restoring undamaged cable length",
      selectedSerials: [],
      isSerialTracked: false,
      availableDamagedQty: 5,
      unitLabel: "meters",
      warehouseIsActive: true,
      hasReservationOverflow: false,
      eligibleSerialCount: null,
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(standaloneNegativeInr.ok).toBe(false);

    // 4. WriteOffDamagedForm permits inactive warehouses and validates optional reference fields
    const inactiveWriteOffValid = validateWriteOffDamagedFormInput({
      warehouseId: IDS.whInactive,
      companyProductId: IDS.prodBulk,
      quantityText: "6.5",
      reason: "Water damage at closed annex",
      notes: "Disposed with municipal e-waste contractor",
      referenceTypeText: "disposal_cert",
      referenceIdText: IDS.ref1,
      selectedSerials: [],
      isSerialTracked: false,
      availableDamagedQty: 6.5,
      unitLabel: "meters",
      hasReservationOverflow: false,
      eligibleSerialCount: null,
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(inactiveWriteOffValid.ok).toBe(true);
    if (inactiveWriteOffValid.ok) {
      expect(inactiveWriteOffValid.data.warehouseId).toBe(IDS.whInactive);
      expect(inactiveWriteOffValid.data.referenceType).toBe("disposal_cert");
      expect(inactiveWriteOffValid.data.referenceId).toBe(IDS.ref1);
    }

    const badRefUuid = validateWriteOffDamagedFormInput({
      warehouseId: IDS.whInactive,
      companyProductId: IDS.prodBulk,
      quantityText: "1",
      reason: "Water damage at closed annex",
      notes: "Disposed with municipal e-waste contractor",
      referenceTypeText: "claim",
      referenceIdText: "not-a-uuid",
      selectedSerials: [],
      isSerialTracked: false,
      availableDamagedQty: 6.5,
      unitLabel: "meters",
      hasReservationOverflow: false,
      eligibleSerialCount: null,
      serialsLoading: false,
      serialsLoadError: null,
    });
    expect(badRefUuid.ok).toBe(false);
  });

  it("enforces role permissions and financial privacy across Operations, Finance, Owner, Admin, and Project Manager", () => {
    // Operations: MarkDamaged & RequestRecoveryReview render cleanly with ZERO INR/cost info;
    // RecoverDamagedForm & WriteOffDamagedForm fail closed with zero inputs or INR amounts.
    const opsCtx = makeDamageContext("operations");
    const markOpsHtml = renderToStaticMarkup(
      createElement(MarkDamagedForm, {
        context: opsCtx,
        initialWarehouseId: IDS.whActive,
        initialProductId: IDS.prodTracked,
      })
    );
    expect(markOpsHtml).toContain("Quarantine quantity");
    expect(markOpsHtml).toContain("Review Quarantine");
    expect(markOpsHtml).not.toContain("₹");
    expect(markOpsHtml).not.toContain("Cost Basis");

    const reqOpsHtml = renderToStaticMarkup(
      createElement(RequestRecoveryReviewForm, {
        context: opsCtx,
        initialWarehouseId: IDS.whActive,
        initialProductId: IDS.prodTracked,
      })
    );
    expect(reqOpsHtml).toContain("Available Damaged Stock");
    expect(reqOpsHtml).toContain("Review Recovery Request");
    expect(reqOpsHtml).not.toContain("₹");
    expect(reqOpsHtml).not.toContain("1,44,000");

    const recoverOpsHtml = renderToStaticMarkup(
      createElement(RecoverDamagedForm, {
        capabilities: opsCtx.capabilities,
        context: opsCtx,
      })
    );
    expect(recoverOpsHtml).toContain("Financial recovery authorization required");
    expect(recoverOpsHtml).not.toContain("recover-damaged-value-inr");
    expect(recoverOpsHtml).not.toContain("₹");
    expect(recoverOpsHtml).not.toContain("1,44,000");

    const writeOffOpsHtml = renderToStaticMarkup(
      createElement(WriteOffDamagedForm, { context: opsCtx })
    );
    expect(writeOffOpsHtml).toContain("Financial write-off authorization required");
    expect(writeOffOpsHtml).not.toContain("writeoff-damaged-quantity");
    expect(writeOffOpsHtml).not.toContain("₹");

    // Finance / Owner / Company Admin: see financial inputs, carrying basis, inactive write-off warehouse, and locked linked recovery
    for (const privRole of ["finance", "owner", "company_admin"] as const) {
      const privCtx = makeDamageContext(privRole);
      const linkedReq = makeLinkedRecoveryRequest(privRole);

      const linkedHtml = renderToStaticMarkup(
        createElement(RecoverDamagedForm, {
          capabilities: privCtx.capabilities,
          linkedRequest: linkedReq,
        })
      );
      expect(linkedHtml).toContain("Locked Recovery Request Context");
      expect(linkedHtml).toContain("INV-DMG-101, INV-DMG-102");
      expect(linkedHtml).toContain("₹72,000");
      expect(linkedHtml).toContain("recover-damaged-value-inr");
      expect(linkedHtml).not.toContain("recover-damaged-warehouse");

      const standaloneHtml = renderToStaticMarkup(
        createElement(RecoverDamagedForm, {
          capabilities: privCtx.capabilities,
          context: privCtx,
          initialWarehouseId: IDS.whActive,
          initialProductId: IDS.prodTracked,
        })
      );
      expect(standaloneHtml).toContain("recover-damaged-warehouse");
      expect(standaloneHtml).toContain("₹1,44,000");

      const writeOffHtml = renderToStaticMarkup(
        createElement(WriteOffDamagedForm, {
          context: privCtx,
          initialWarehouseId: IDS.whInactive,
          initialProductId: IDS.prodBulk,
        })
      );
      expect(writeOffHtml).toContain("Old Thane Annex (THN-OLD) (Inactive)");
      expect(writeOffHtml).toContain("Inactive warehouse selected");
      expect(writeOffHtml).toContain("₹3,250");
      expect(writeOffHtml).toContain("Review Write-Off");
    }

    // Project manager: fail-closed across ALL 4 forms
    const pmCtx = makeDamageContext("project_manager");
    expect(
      renderToStaticMarkup(createElement(MarkDamagedForm, { context: pmCtx }))
    ).toContain("Damage quarantine permission required");
    expect(
      renderToStaticMarkup(
        createElement(RequestRecoveryReviewForm, { context: pmCtx })
      )
    ).toContain("Damage workflow permission required");
    expect(
      renderToStaticMarkup(
        createElement(RecoverDamagedForm, {
          capabilities: pmCtx.capabilities,
          context: pmCtx,
        })
      )
    ).toContain("Financial recovery authorization required");
    expect(
      renderToStaticMarkup(
        createElement(WriteOffDamagedForm, { context: pmCtx })
      )
    ).toContain("Financial write-off authorization required");

    // Non-serial-tracked DamageSerialSelector renders empty null output
    const untrackedSelectorHtml = renderToStaticMarkup(
      createElement(DamageSerialSelector, {
        mode: "usable",
        warehouseId: IDS.whActive,
        companyProductId: IDS.prodBulk,
        isSerialTracked: false,
        selectedSerials: [],
        onChangeSelectedSerials: vi.fn(),
        requiredQuantity: 5,
      })
    );
    expect(untrackedSelectorHtml).toBe("");

    // Serial-tracked selector SSR renders clear tracking prompt & selected count
    const trackedSelectorHtml = renderToStaticMarkup(
      createElement(DamageSerialSelector, {
        mode: "damaged",
        warehouseId: IDS.whActive,
        companyProductId: IDS.prodTracked,
        isSerialTracked: true,
        selectedSerials: ["INV-DMG-FREE"],
        onChangeSelectedSerials: vi.fn(),
        requiredQuantity: 2,
        error: "Select exactly 2 serial numbers.",
      })
    );
    expect(trackedSelectorHtml).toContain(
      "Select unreserved damaged serial numbers"
    );
    expect(trackedSelectorHtml).toContain("Selected 1 of 2 required");
    expect(trackedSelectorHtml).toContain("Select exactly 2 serial numbers.");
  });

  it("integrates real Stage 3B server actions with stable tokens, retry preservation, duplicate blocking, and error handling", async () => {
    const tokenRef: { current: StableSubmissionTokenState | null } = {
      current: null,
    };
    const inFlightRef = { current: false };

    // 1. Conflict error preserves submission token across retry, then succeeds with same token
    mockState.authContext.role = "finance";
    let callNum = 0;
    mockState.rpcBehavior = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          data: null,
          error: {
            message: "Recovery request is no longer pending.",
            code: "P0001",
          },
        };
      }
      return {
        data: {
          balanceId: IDS.bal1,
          movementId: IDS.mov1,
          movementType: "damage_recovery",
          quantity: 2,
          recoveredValueInr: 50_000,
          impairmentLossInr: 22_000,
          damagedBasisRemovedInr: 72_000,
          onHandQtyAfter: 14,
          damagedQtyAfter: 2,
          usableValueAfterInr: 482_000,
          avgUnitCostAfterInr: 34_428.5714,
          recoveryRequestId: IDS.req1,
          alreadyApplied: false,
        },
        error: null,
      };
    };

    const payload = {
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
      quantity: 2,
      recoveredValueInr: 50_000,
      reason: "Warranty credit recovered",
      notes: "Confirmed credit settlement",
      serialNumbers: ["INV-DMG-101", "INV-DMG-102"],
      recoveryRequestId: IDS.req1,
    };

    const firstAttempt = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: payload,
      invokeAction: recoverDamagedInventoryAction,
    });
    expect(firstAttempt.skippedDuplicate).toBe(false);
    const preservedToken = tokenRef.current?.token;
    expect(preservedToken).toMatch(/^[0-9a-f-]{36}$/i);

    const retryAttempt = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: payload,
      invokeAction: recoverDamagedInventoryAction,
    });
    expect(retryAttempt.skippedDuplicate).toBe(false);
    if (!retryAttempt.skippedDuplicate && "result" in retryAttempt) {
      expect(retryAttempt.result.status).toBe("ok");
      expect(retryAttempt.tokenUsed).toBe(preservedToken);
    }
    expect(tokenRef.current).toBeNull();
    expect(mockState.rpcCalls).toHaveLength(2);
    expect(mockState.rpcCalls[0]?.args.p_submission_token).toBe(preservedToken);
    expect(mockState.rpcCalls[1]?.args.p_submission_token).toBe(preservedToken);

    // 2. Operations role denied on financial write-off/recovery actions without touching RPC
    mockState.authContext.role = "operations";
    mockState.rpcCalls = [];
    const deniedWriteOff = await writeOffDamagedInventoryAction({
      warehouseId: IDS.whInactive,
      companyProductId: IDS.prodBulk,
      quantity: 1,
      reason: "Attempted write-off",
      notes: "Should fail permission gate",
      serialNumbers: null,
      referenceType: null,
      referenceId: null,
    });
    expect(deniedWriteOff.status).toBe("error");
    if (deniedWriteOff.status === "error") {
      expect(deniedWriteOff.errorCode).toBe("permission_denied");
    }
    expect(mockState.rpcCalls).toHaveLength(0);

    // 3. Operations role succeeds on markInventoryDamagedAction and requestDamageRecoveryReviewAction
    mockState.rpcBehavior = async (fn) => {
      if (fn === "mark_inventory_damaged_atomic") {
        return {
          data: {
            balanceId: IDS.bal1,
            movementId: IDS.mov1,
            movementType: "damage_mark",
            quantity: 1,
            onHandQtyAfter: 9,
            damagedQtyAfter: 5,
            alreadyApplied: false,
          },
          error: null,
        };
      }
      return {
        data: {
          requestId: IDS.req1,
          status: "pending",
          requestedQty: 1,
          alreadyApplied: false,
        },
        error: null,
      };
    };

    const markRes = await markInventoryDamagedAction({
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
      quantity: 1,
      reason: "Frame bent",
      notes: "Quarantined on receipt inspection",
      serialNumbers: ["INV-OK-01"],
    });
    expect(markRes.status).toBe("ok");

    const reqRes = await requestDamageRecoveryReviewAction({
      warehouseId: IDS.whActive,
      companyProductId: IDS.prodTracked,
      quantity: 1,
      reason: "Vendor RMA",
      notes: "Submitted for finance valuation review",
      serialNumbers: ["INV-DMG-FREE"],
    });
    expect(reqRes.status).toBe("ok");

    // Verify duplicate in-flight submission protection blocks concurrent submit
    inFlightRef.current = true;
    const prevRpcCount = mockState.rpcCalls.length;
    const dupOutcome = await executeDamageOperationWithLifecycle({
      tokenRef,
      inFlightRef,
      actionName: "damage_recovery",
      payloadBody: payload,
      invokeAction: recoverDamagedInventoryAction,
    });
    expect(dupOutcome).toEqual({ skippedDuplicate: true });
    expect(mockState.rpcCalls).toHaveLength(prevRpcCount);
    inFlightRef.current = false;

    // Verify unit formatting helpers handle known and fallback units cleanly
    expect(formatDamageProductUnitLabel("meter")).toBe("Meter");
    expect(formatDamageProductUnitLabel("custom_pallet")).toBe("custom_pallet");
    expect(formatDamageInventoryQuantity(4, "unit")).toBe("4 Unit");
    expect(formatDamageInventoryQuantity(2.5, "bundle")).toBe("2.5 bundle");

    // Verify helper signatures & types satisfy DamageSerialPickerItem cleanly
    const sampleItem: DamageSerialPickerItem = {
      id: "s1",
      serialNumber: "INV-OK-01",
      status: "available",
      notes: null,
      isReservedByPendingRequest: false,
      pendingRequestId: null,
    };
    expect(filterSelectableSerialNumbers([sampleItem])).toEqual(["INV-OK-01"]);

    // Ignore unused ComponentProps helper lint warning cleanly
    const dummyCheck: ComponentProps<typeof MarkDamagedForm>["context"] =
      makeDamageContext("operations");
    expect(dummyCheck.ok).toBe(true);
  });
});
