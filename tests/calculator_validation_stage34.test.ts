import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "11111111-1111-4111-8111-111111111111", email: "eng@solar.in" },
    role: "sales_executive" as string,
    companyId: "22222222-2222-4222-8222-222222222222",
    storedDefaults: null as Record<string, unknown> | null,
    insertedSnapshots: [] as Array<Record<string, unknown>>,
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
        name: "Swaffy Validation Co",
        businessType: "both",
      },
      membership: {
        id: "mem-1",
        role: mockState.role,
        status: "active",
      },
    },
    authContext: {
      userId: mockState.user.id,
      companyId: mockState.companyId,
      role: mockState.role,
      status: "active",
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
      if (table === "company_settings") {
        return {
          select() {
            return {
              eq() {
                return {
                  maybeSingle: async () => ({
                    data: { calculator_defaults: mockState.storedDefaults },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }
      if (table === "solar_calculations") {
        return {
          insert(payload: Record<string, unknown>) {
            mockState.insertedSnapshots.push(payload);
            return {
              select() {
                return {
                  single: async () => ({
                    data: { id: "99999999-9999-4999-8999-999999999999" },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  })),
}));

import { saveSolarCalculationAction } from "@/lib/calculator/actions";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import {
  calculateCommercialSolar,
  calculatePmSuryaGharSubsidy,
  calculateResidentialSolar,
} from "@/lib/calculator/engine";
import {
  createInitialCommercialFormValues,
  createInitialResidentialFormValues,
  evaluateCommercialForm,
  evaluateResidentialForm,
} from "@/lib/calculator/workspaceHelpers";
import {
  buildSystemCalculatorDefaultsPayload,
  commercialCalculationInputSchema,
  residentialCalculationInputSchema,
  resolveCompanyCalculatorDefaults,
} from "@/schemas/calculator";
import type { Json } from "@/types/database";

describe("Stage 3.4 input schema and UI validation rigor", () => {
  it("rejects unrealistic panel wattage (< 100W), inverted min/max capacities, and out-of-range inputs", () => {
    expect(
      residentialCalculationInputSchema.safeParse({
        segment: "residential",
        inputMode: "bill",
        monthlyBillInr: 4000,
        panelWattageW: 50,
      }).success
    ).toBe(false);

    expect(
      commercialCalculationInputSchema.safeParse({
        segment: "commercial",
        inputMode: "kwh",
        monthlyConsumptionKwh: 5000,
        panelWattageW: 2500,
      }).success
    ).toBe(false);

    expect(
      residentialCalculationInputSchema.safeParse({
        segment: "residential",
        inputMode: "bill",
        monthlyBillInr: 4000,
        minSystemKw: 10,
        maxSystemKw: 5,
      }).success
    ).toBe(false);

    expect(
      commercialCalculationInputSchema.safeParse({
        segment: "commercial",
        inputMode: "kwh",
        monthlyConsumptionKwh: 5000,
        exportTariffPerKwh: -1,
      }).success
    ).toBe(false);
  });

  it("does not silently substitute defaults when user clears required UI benchmark fields", () => {
    const resInit = createInitialResidentialFormValues(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    const clearedTariff = evaluateResidentialForm(
      { ...resInit, monthlyBillInr: "5000", energyTariffPerKwh: "" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(clearedTariff.status).toBe("invalid");
    expect(clearedTariff.fieldErrors.energyTariffPerKwh).toBeDefined();

    const clearedWattage = evaluateResidentialForm(
      { ...resInit, monthlyBillInr: "5000", panelWattageW: "" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(clearedWattage.status).toBe("invalid");
    expect(clearedWattage.fieldErrors.panelWattageW).toBeDefined();

    const comInit = createInitialCommercialFormValues(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    const clearedSelfConsumption = evaluateCommercialForm(
      {
        ...comInit,
        monthlyConsumptionKwh: "10000",
        selfConsumptionRatioPct: "",
      },
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    expect(clearedSelfConsumption.status).toBe("invalid");
    expect(
      clearedSelfConsumption.fieldErrors.selfConsumptionRatioPct
    ).toBeDefined();
  });
});

describe("Stage 3.4 calculation accuracy, continuity, and engineering warnings", () => {
  it("keeps custom tiered subsidy continuous above Tier 2 cap and never exceeds gross installation cost", () => {
    const customSubsidyConfig = {
      ...DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy,
      tier1CapKw: 2,
      tier1RatePerKwInr: 10000, // 20,000
      tier2CapKw: 3,
      tier2RatePerKwInr: 5000, // 25,000 cumulative
      maxCentralSubsidyInr: 78000,
    };

    expect(calculatePmSuryaGharSubsidy(3, customSubsidyConfig)).toBe(25000);
    // Above Tier 2 cap must remain continuous (25,000), not jump abruptly to 78,000
    expect(calculatePmSuryaGharSubsidy(5, customSubsidyConfig)).toBe(25000);

    // Subsidy must never exceed installation cost even when costPerKw is very low
    const lowCostSystem = calculateResidentialSolar(
      {
        segment: "residential",
        inputMode: "kwh",
        monthlyConsumptionKwh: 300, // 2.5 kW
        costPerKwInr: 10000, // Gross cost = 25,000 < 69,000 PM Surya Ghar
      },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(lowCostSystem.financials.grossCostInr).toBe(25000);
    expect(lowCostSystem.financials.subsidyInr).toBe(25000);
    expect(lowCostSystem.financials.netCostInr).toBe(0);
  });

  it("reports fixed/demand charge exceeding monthly bill clearly and returns null payback when savings are zero", () => {
    const absorbedBill = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 500,
      monthlyFixedChargeInr: 600,
    });

    expect(absorbedBill.consumption.estimatedMonthlyConsumptionKwh).toBe(0);
    expect(absorbedBill.sizing.recommendedSystemKw).toBe(0);
    expect(absorbedBill.financials.paybackYears).toBeNull();
    const zeroWarn = absorbedBill.warnings.find(
      (w) => w.code === "ZERO_CONSUMPTION_INPUT"
    );
    expect(zeroWarn?.message).toContain("fixed/demand charges");
  });

  it("emits engineering limits, missing survey, self-consumption, export credit, and unconfirmed subsidy warnings accurately", () => {
    const cappedManual = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 5000,
      manualCapacityKw: 15, // exceeds residential 10 kW maxSystemKw
    });

    expect(cappedManual.sizing.recommendedSystemKw).toBe(10);
    const codes = cappedManual.warnings.map((w) => w.code);
    expect(codes).toContain("CAPACITY_OUTSIDE_CONFIGURED_LIMITS");
    expect(codes).toContain("MISSING_SITE_SURVEY_DATA");
    expect(codes).toContain("SUBSIDY_ELIGIBILITY_UNCONFIRMED");

    // Non-certification scope disclaimers explicitly warn about structural, electrical, and grid approvals
    const disclaimerText = cappedManual.disclaimers.join(" ").toLowerCase();
    expect(disclaimerText).toContain("structural");
    expect(disclaimerText).toContain("electrical");
    expect(disclaimerText).toContain("grid");

    const comWithExport = calculateCommercialSolar({
      segment: "commercial",
      inputMode: "kwh",
      monthlyConsumptionKwh: 12000,
      selfConsumptionRatioPct: 75,
      exportTariffPerKwh: 3.2,
      availableRoofAreaSqft: 10000,
      contractDemandOrSanctionedLoadKw: 120,
    });

    const comCodes = comWithExport.warnings.map((w) => w.code);
    expect(comCodes).toContain("COMMERCIAL_SELF_CONSUMPTION_ASSUMPTION");
    expect(comCodes).toContain("EXPORT_TARIFF_DISCOM_VERIFY");
    expect(comCodes).not.toContain("MISSING_SITE_SURVEY_DATA");
  });

  it("guarantees exact parity between browser form evaluation and server-side saveSolarCalculationAction recalculation", async () => {
    mockState.insertedSnapshots = [];
    const customDefaultsJson = {
      residential: {
        ...buildSystemCalculatorDefaultsPayload().residential,
        energyTariffPerKwh: 9.25,
        costPerKwInr: 56000,
      },
      commercial: buildSystemCalculatorDefaultsPayload().commercial,
    };
    mockState.storedDefaults = customDefaultsJson;

    const resolvedDefaults = resolveCompanyCalculatorDefaults(
      customDefaultsJson as Json
    );
    const initialForm = createInitialResidentialFormValues(
      resolvedDefaults.residential
    );
    const browserEval = evaluateResidentialForm(
      {
        ...initialForm,
        monthlyBillInr: "6500",
        availableRoofAreaSqft: "600",
        sanctionedLoadKw: "6",
      },
      resolvedDefaults.residential
    );

    expect(browserEval.status).toBe("valid");
    expect(browserEval.parsedInput).not.toBeNull();
    expect(browserEval.result).not.toBeNull();

    const actionRes = await saveSolarCalculationAction({
      title: "Parity Verification Quote",
      calculationInput: browserEval.parsedInput,
    });

    expect(actionRes.status).toBe("ok");
    expect(mockState.insertedSnapshots).toHaveLength(1);

    const storedOutputs = mockState.insertedSnapshots[0]?.outputs as {
      consumption: unknown;
      sizing: unknown;
      generation: unknown;
      financials: unknown;
      environment: unknown;
      warnings: unknown;
    };

    expect(storedOutputs.consumption).toEqual(browserEval.result?.consumption);
    expect(storedOutputs.sizing).toEqual(browserEval.result?.sizing);
    expect(storedOutputs.generation).toEqual(browserEval.result?.generation);
    expect(storedOutputs.financials).toEqual(browserEval.result?.financials);
    expect(storedOutputs.environment).toEqual(browserEval.result?.environment);
    expect(storedOutputs.warnings).toEqual(browserEval.result?.warnings);
  });
});
