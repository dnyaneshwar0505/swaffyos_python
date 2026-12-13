import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "11111111-1111-4111-8111-111111111111", email: "admin@solar.in" },
    role: "company_admin" as string,
    status: "active" as "active" | "suspended",
    companyId: "22222222-2222-4222-8222-222222222222",
    businessType: "both" as "residential" | "commercial" | "both",
    storedCalculatorDefaults: null as Record<string, unknown> | null,
    updatedPayloads: [] as Array<Record<string, unknown>>,
    updateError: null as { message: string } | null,
  },
}));

vi.mock("next/cache", () => ({
  revalidatePath: mockRevalidatePath,
}));

vi.mock("@/lib/leads/queries", () => ({
  getActiveModuleContext: vi.fn(async () => ({
    status: "ready",
    workspace: {
      company: {
        id: mockState.companyId,
        name: "Swaffy Solar Test Co",
        businessType: mockState.businessType,
      },
      membership: {
        id: "mem-admin",
        role: mockState.role,
        status: mockState.status,
      },
    },
    authContext: {
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: mockState.role,
      status: mockState.status,
    },
  })),
}));

vi.mock("@/lib/supabase/server", () => ({
  createSupabaseServerClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({
        data: { user: mockState.user },
        error: null,
      }),
    },
    from(table: string) {
      if (table !== "company_settings") {
        throw new Error(`Unexpected table access: ${table}`);
      }
      return {
        select() {
          return {
            eq() {
              return {
                maybeSingle: async () => ({
                  data: {
                    id: "settings-1",
                    calculator_defaults: mockState.storedCalculatorDefaults,
                  },
                  error: null,
                }),
              };
            },
          };
        },
        update(payload: Record<string, unknown>) {
          mockState.updatedPayloads.push(payload);
          return {
            eq() {
              return {
                select() {
                  return {
                    maybeSingle: async () => ({
                      data: mockState.updateError ? null : { id: "settings-1" },
                      error: mockState.updateError,
                    }),
                  };
                },
              };
            },
          };
        },
      };
    },
  })),
}));

import { isProtectedRoute } from "@/lib/auth/redirect";
import {
  resetCompanyCalculatorDefaultsAction,
  updateSegmentCalculatorDefaultsAction,
} from "@/lib/calculator/actions";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import {
  calculateCommercialSolar,
  calculateResidentialSolar,
} from "@/lib/calculator/engine";
import {
  createCommercialDefaultsFormValues,
  createResidentialDefaultsFormValues,
  validateCommercialDefaultsForm,
  validateResidentialDefaultsForm,
} from "@/lib/calculator/settingsHelpers";
import { parseSavedCalculationRow } from "@/lib/calculator/snapshot";
import {
  buildSystemCalculatorDefaultsPayload,
  detectCustomCalculatorDefaultSegments,
  resolveCompanyCalculatorDefaults,
} from "@/schemas/calculator";
import type { Json, Tables } from "@/types/database";

describe("Stage 3.3 calculator settings routes, validation, and segment fallback", () => {
  it("marks /settings/calculator as a protected route requiring authentication", () => {
    expect(isProtectedRoute("/settings/calculator")).toBe(true);
    expect(isProtectedRoute("/settings")).toBe(true);
  });

  it("distinguishes custom company overrides from system defaults per segment", () => {
    const noneCustom = detectCustomCalculatorDefaultSegments(null);
    expect(noneCustom).toEqual({
      hasCustomResidential: false,
      hasCustomCommercial: false,
    });

    const system = buildSystemCalculatorDefaultsPayload();
    const resOnlyCustom = detectCustomCalculatorDefaultSegments({
      residential: { ...system.residential, energyTariffPerKwh: 9.2 },
      commercial: system.commercial,
    });
    expect(resOnlyCustom).toEqual({
      hasCustomResidential: true,
      hasCustomCommercial: false,
    });

    const comOnlyCustom = detectCustomCalculatorDefaultSegments({
      residential: system.residential,
      commercial: { ...system.commercial, costPerKwInr: 46000 },
    });
    expect(comOnlyCustom).toEqual({
      hasCustomResidential: false,
      hasCustomCommercial: true,
    });
  });

  it("scales commercial roof-type areas cleanly when roofAreaPerKwSqft is customized", () => {
    const system = buildSystemCalculatorDefaultsPayload();
    const resolved = resolveCompanyCalculatorDefaults({
      residential: system.residential,
      commercial: { ...system.commercial, roofAreaPerKwSqft: 100 },
    } as Json);

    expect(resolved.commercial.roofAreaPerKwSqft).toBe(100);
    expect(resolved.commercial.roofAreaByTypeSqftPerKw.tin_shed).toBe(100);
    expect(resolved.commercial.roofAreaByTypeSqftPerKw.rcc_flat).toBe(119);
  });

  it("validates residential and commercial settings forms and rejects invalid bounds", () => {
    const resForm = createResidentialDefaultsFormValues(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(validateResidentialDefaultsForm(resForm).ok).toBe(true);

    const negativeTariff = validateResidentialDefaultsForm({
      ...resForm,
      energyTariffPerKwh: "-1",
    });
    expect(negativeTariff.ok).toBe(false);

    const invertedCapacity = validateResidentialDefaultsForm({
      ...resForm,
      minSystemKw: "8",
      maxSystemKw: "5",
    });
    expect(invertedCapacity.ok).toBe(false);

    const invertedSubsidyTiers = validateResidentialDefaultsForm({
      ...resForm,
      tier1CapKw: "4",
      tier2CapKw: "2",
    });
    expect(invertedSubsidyTiers.ok).toBe(false);

    const comForm = createCommercialDefaultsFormValues(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    expect(validateCommercialDefaultsForm(comForm).ok).toBe(true);

    const badSelfConsumption = validateCommercialDefaultsForm({
      ...comForm,
      defaultSelfConsumptionPct: "120",
    });
    expect(badSelfConsumption.ok).toBe(false);
  });
});

describe("Stage 3.3 calculator defaults permissions, independent segment saves, and snapshot immutability", () => {
  beforeEach(() => {
    mockRevalidatePath.mockClear();
    mockState.role = "company_admin";
    mockState.status = "active";
    mockState.businessType = "both";
    mockState.storedCalculatorDefaults = null;
    mockState.updatedPayloads = [];
    mockState.updateError = null;
  });

  it("rejects updates and resets from non-admin and suspended roles server-side", async () => {
    const system = buildSystemCalculatorDefaultsPayload();

    for (const deniedRole of [
      "sales_manager",
      "sales_executive",
      "surveyor",
      "project_manager",
      "finance",
    ]) {
      mockState.role = deniedRole;
      const saveRes = await updateSegmentCalculatorDefaultsAction({
        segment: "residential",
        defaults: system.residential,
      });
      expect(saveRes.status).toBe("error");

      const resetRes = await resetCompanyCalculatorDefaultsAction("residential");
      expect(resetRes.status).toBe("error");
    }

    mockState.role = "owner";
    mockState.status = "suspended";
    const suspendedRes = await updateSegmentCalculatorDefaultsAction({
      segment: "residential",
      defaults: system.residential,
    });
    expect(suspendedRes.status).toBe("error");
    expect(mockState.updatedPayloads).toHaveLength(0);
  });

  it("allows owner and company_admin to save segments independently without overwriting sibling overrides", async () => {
    const system = buildSystemCalculatorDefaultsPayload();
    mockState.role = "owner";
    mockState.storedCalculatorDefaults = {
      residential: system.residential,
      commercial: {
        ...system.commercial,
        energyTariffPerKwh: 11.2,
        costPerKwInr: 44000,
      },
    };

    const res = await updateSegmentCalculatorDefaultsAction({
      segment: "residential",
      defaults: {
        ...system.residential,
        energyTariffPerKwh: 9.0,
        costPerKwInr: 58000,
      },
    });

    expect(res.status).toBe("ok");
    expect(mockState.updatedPayloads).toHaveLength(1);
    const written = mockState.updatedPayloads[0]?.calculator_defaults as {
      residential: { energyTariffPerKwh: number; costPerKwInr: number };
      commercial: { energyTariffPerKwh: number; costPerKwInr: number };
    };
    expect(written.residential.energyTariffPerKwh).toBe(9.0);
    expect(written.residential.costPerKwInr).toBe(58000);
    // Sibling commercial overrides must remain intact
    expect(written.commercial.energyTariffPerKwh).toBe(11.2);
    expect(written.commercial.costPerKwInr).toBe(44000);
    expect(mockRevalidatePath).toHaveBeenCalledWith("/calculator");
    expect(mockRevalidatePath).toHaveBeenCalledWith("/settings/calculator");
  });

  it("rejects saving commercial settings inside a residential-only company workspace", async () => {
    const system = buildSystemCalculatorDefaultsPayload();
    mockState.businessType = "residential";

    const res = await updateSegmentCalculatorDefaultsAction({
      segment: "commercial",
      defaults: system.commercial,
    });

    expect(res.status).toBe("error");
    expect(mockState.updatedPayloads).toHaveLength(0);
  });

  it("resets one segment cleanly while preserving sibling customization, and clears to null when both return to default", async () => {
    const system = buildSystemCalculatorDefaultsPayload();
    mockState.storedCalculatorDefaults = {
      residential: { ...system.residential, energyTariffPerKwh: 9.5 },
      commercial: { ...system.commercial, energyTariffPerKwh: 11.0 },
    };

    const resetResOnly =
      await resetCompanyCalculatorDefaultsAction("residential");
    expect(resetResOnly.status).toBe("ok");
    const afterResReset = mockState.updatedPayloads[0]
      ?.calculator_defaults as {
      residential: { energyTariffPerKwh: number };
      commercial: { energyTariffPerKwh: number };
    };
    expect(afterResReset.residential.energyTariffPerKwh).toBe(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.energyTariffPerKwh
    );
    expect(afterResReset.commercial.energyTariffPerKwh).toBe(11.0);

    // Now when only residential is customized and residential resets, DB column clears to null
    mockState.storedCalculatorDefaults = {
      residential: { ...system.residential, energyTariffPerKwh: 9.5 },
      commercial: system.commercial,
    };
    const clearToNull = await resetCompanyCalculatorDefaultsAction("residential");
    expect(clearToNull.status).toBe("ok");
    expect(mockState.updatedPayloads[1]?.calculator_defaults).toBeNull();
  });

  it("applies updated company defaults to new calculations without mutating historical snapshots", () => {
    const historicalRow: Tables<"solar_calculations"> = {
      id: "33333333-3333-4333-8333-333333333333",
      company_id: mockState.companyId,
      lead_id: null,
      survey_id: null,
      segment: "residential",
      title: "Historical Quote",
      inputs: {
        segment: "residential",
        inputMode: "bill",
        monthlyBillInr: 4000,
      },
      assumptions: {
        energyTariffPerKwh: 8,
        costPerKwInr: 60000,
      },
      outputs: {
        sizing: { recommendedSystemKw: 4.0 },
        generation: { annualGenerationYear1Kwh: 5760 },
        financials: {
          grossCostInr: 240000,
          subsidyInr: 78000,
          netCostInr: 162000,
          year1AnnualSavingsInr: 46080,
          paybackYears: 3.5,
        },
      },
      created_by: mockState.user.id,
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-01T10:00:00Z",
    };

    const customCompanyDefaults = resolveCompanyCalculatorDefaults({
      residential: {
        ...buildSystemCalculatorDefaultsPayload().residential,
        costPerKwInr: 55000,
        energyTariffPerKwh: 9,
      },
      commercial: {
        ...buildSystemCalculatorDefaultsPayload().commercial,
        costPerKwInr: 45000,
        defaultSelfConsumptionPct: 85,
      },
    } as Json);

    const newResCalc = calculateResidentialSolar(
      { segment: "residential", inputMode: "bill", monthlyBillInr: 4500 },
      customCompanyDefaults.residential
    );
    expect(newResCalc.assumptions.costPerKwInr).toBe(55000);
    expect(newResCalc.assumptions.energyTariffPerKwh).toBe(9);

    const newComCalc = calculateCommercialSolar(
      {
        segment: "commercial",
        inputMode: "kwh",
        monthlyConsumptionKwh: 12000,
      },
      customCompanyDefaults.commercial
    );
    expect(newComCalc.assumptions.costPerKwInr).toBe(45000);
    expect(newComCalc.assumptions.selfConsumptionRatioPct).toBe(85);

    const parsedHistorical = parseSavedCalculationRow(historicalRow);
    expect(parsedHistorical.assumptionsRecord.costPerKwInr).toBe(60000);
    expect(parsedHistorical.summary.netCostInr).toBe(162000);
  });
});
