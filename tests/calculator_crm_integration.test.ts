import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { mockRevalidatePath, mockState } = vi.hoisted(() => ({
  mockRevalidatePath: vi.fn(),
  mockState: {
    user: { id: "11111111-1111-4111-8111-111111111111", email: "sales@solar.in" },
    role: "sales_executive" as string,
    companyId: "22222222-2222-4222-8222-222222222222",
    businessType: "both" as "residential" | "commercial" | "both",
    leadExists: true,
    surveyRow: null as { id: string; lead_id: string } | null,
    existingActivityRow: null as { metadata: Record<string, unknown> } | null,
    insertCalcResult: {
      data: { id: "33333333-3333-4333-8333-333333333333" },
      error: null as { message: string } | null,
    },
    deleteCalcResult: {
      data: {
        id: "33333333-3333-4333-8333-333333333333",
        lead_id: "44444444-4444-4444-8444-444444444444",
      } as { id: string; lead_id: string | null } | null,
      error: null as { message: string } | null,
    },
    insertedCalculations: [] as Array<Record<string, unknown>>,
    insertedActivities: [] as Array<Record<string, unknown>>,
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
        name: "Swaffy Test Solar",
        businessType: mockState.businessType,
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
                    data: { calculator_defaults: null },
                    error: null,
                  }),
                };
              },
            };
          },
        };
      }

      if (table === "leads") {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      maybeSingle: async () => ({
                        data: mockState.leadExists
                          ? { id: "44444444-4444-4444-8444-444444444444" }
                          : null,
                        error: null,
                      }),
                    };
                  },
                };
              },
            };
          },
        };
      }

      if (table === "site_surveys") {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      maybeSingle: async () => ({
                        data: mockState.surveyRow,
                        error: null,
                      }),
                    };
                  },
                };
              },
            };
          },
        };
      }

      if (table === "lead_activities") {
        return {
          select() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      eq() {
                        return {
                          limit() {
                            return {
                              maybeSingle: async () => ({
                                data: mockState.existingActivityRow,
                                error: null,
                              }),
                            };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
          insert: async (payload: Record<string, unknown>) => {
            mockState.insertedActivities.push(payload);
            return { error: null };
          },
        };
      }

      if (table === "solar_calculations") {
        return {
          insert(payload: Record<string, unknown>) {
            mockState.insertedCalculations.push(payload);
            return {
              select() {
                return {
                  single: async () => mockState.insertCalcResult,
                };
              },
            };
          },
          delete() {
            return {
              eq() {
                return {
                  eq() {
                    return {
                      select() {
                        return {
                          maybeSingle: async () => mockState.deleteCalcResult,
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }

      throw new Error(`Unexpected mocked table: ${table}`);
    },
  })),
}));

import {
  deleteSolarCalculationAction,
  saveSolarCalculationAction,
} from "@/lib/calculator/actions";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import { buildCalculatorPrefillFromCrm } from "@/lib/calculator/prefill";
import { parseSavedCalculationRow } from "@/lib/calculator/snapshot";
import type { Tables } from "@/types/database";

const LEAD_UUID = "44444444-4444-4444-8444-444444444444";
const SURVEY_UUID = "55555555-5555-4555-8555-555555555555";
const OTHER_LEAD_UUID = "66666666-6666-4666-8666-666666666666";
const TOKEN_UUID = "77777777-7777-4777-8777-777777777777";
const CALC_UUID = "33333333-3333-4333-8333-333333333333";

const SAMPLE_RESIDENTIAL_INPUT = {
  segment: "residential" as const,
  inputMode: "bill" as const,
  monthlyBillInr: 5500,
  energyTariffPerKwh: 8,
  monthlyFixedChargeInr: 150,
  applyPmSuryaGharSubsidy: true,
};

describe("Stage 3.2 CRM prefill and saved calculation snapshots", () => {
  it("prefills only valid CRM fields and latest non-cancelled survey without fabricating missing fields", () => {
    const prefill = buildCalculatorPrefillFromCrm({
      companyBusinessType: "both",
      lead: {
        id: LEAD_UUID,
        customer_name: "Ananya Sharma",
        city: "Jaipur",
        state: "Rajasthan",
        requirement_type: "residential",
        monthly_bill_inr: 6400,
        monthly_consumption_kwh: null,
        expected_capacity_kw: 5,
      },
      surveysForLead: [
        {
          id: "cancelled-survey",
          lead_id: LEAD_UUID,
          status: "cancelled",
          site_address: "Old Plot",
          roof_type: "tin_shed",
          available_roof_area_sqft: 999,
          sanctioned_load_kw: 15,
        },
        {
          id: SURVEY_UUID,
          lead_id: LEAD_UUID,
          status: "approved",
          site_address: "C-Scheme, Jaipur",
          roof_type: "rcc_flat",
          available_roof_area_sqft: 620,
          sanctioned_load_kw: 5,
        },
      ],
      residentialDefaults: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
      commercialDefaults: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
    });

    expect(prefill.leadId).toBe(LEAD_UUID);
    expect(prefill.surveyId).toBe(SURVEY_UUID);
    expect(prefill.resolvedSegment).toBe("residential");
    expect(prefill.segmentMismatchWithCompany).toBe(false);
    expect(prefill.residentialValues.monthlyBillInr).toBe("6400");
    expect(prefill.residentialValues.monthlyConsumptionKwh).toBe("");
    expect(prefill.residentialValues.availableRoofAreaSqft).toBe("620");
    expect(prefill.residentialValues.sanctionedLoadKw).toBe("5");
    expect(prefill.prefilledFieldLabels).toContain("Monthly bill");
    expect(prefill.prefilledFieldLabels).toContain("Survey roof area");
    expect(prefill.prefilledFieldLabels).not.toContain(
      "Monthly consumption (kWh)"
    );
  });

  it("enforces company business type over mismatched lead segment", () => {
    const prefill = buildCalculatorPrefillFromCrm({
      companyBusinessType: "residential",
      requestedSegment: "commercial",
      lead: {
        id: LEAD_UUID,
        customer_name: "Factory Lead",
        city: "Surat",
        state: "Gujarat",
        requirement_type: "commercial",
        monthly_bill_inr: null,
        monthly_consumption_kwh: 12000,
        expected_capacity_kw: null,
      },
      surveysForLead: [],
      residentialDefaults: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
      commercialDefaults: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
    });

    expect(prefill.resolvedSegment).toBe("residential");
    expect(prefill.segmentMismatchWithCompany).toBe(true);
    expect(prefill.residentialValues.inputMode).toBe("kwh");
    expect(prefill.residentialValues.monthlyConsumptionKwh).toBe("12000");
  });

  it("parses persisted calculation rows with fallback title and delete capability", () => {
    const row: Tables<"solar_calculations"> = {
      id: CALC_UUID,
      company_id: "22222222-2222-4222-8222-222222222222",
      lead_id: LEAD_UUID,
      survey_id: SURVEY_UUID,
      segment: "residential",
      title: null,
      inputs: { segment: "residential", monthlyBillInr: 5500 },
      assumptions: { costPerKwInr: 60000 },
      outputs: {
        sizing: {
          recommendedSystemKw: 5.5,
          estimatedPanelCount: 10,
          requiredRoofAreaSqft: 440,
        },
        generation: { annualGenerationYear1Kwh: 7920 },
        financials: {
          grossCostInr: 330000,
          subsidyInr: 78000,
          netCostInr: 252000,
          year1AnnualSavingsInr: 63360,
          fiveYearSavingsInr: 310000,
          twentyFiveYearSavingsInr: 1450000,
          paybackYears: 3.98,
        },
      },
      created_by: "11111111-1111-4111-8111-111111111111",
      created_at: "2026-12-09T10:00:00Z",
      updated_at: "2026-12-09T10:00:00Z",
    };

    const parsed = parseSavedCalculationRow(row, {
      createdByName: "Rohan Patel",
      canDelete: true,
    });

    expect(parsed.displayTitle).toBe("5.5 kW Residential Assessment");
    expect(parsed.summary.recommendedSystemKw).toBe(5.5);
    expect(parsed.summary.netCostInr).toBe(252000);
    expect(parsed.summary.paybackYears).toBe(3.98);
    expect(parsed.createdByName).toBe("Rohan Patel");
    expect(parsed.canDelete).toBe(true);
  });
});

describe("Stage 3.2 server action security, calculation integrity, and activity logging", () => {
  beforeEach(() => {
    mockRevalidatePath.mockClear();
    mockState.role = "sales_executive";
    mockState.businessType = "both";
    mockState.leadExists = true;
    mockState.surveyRow = null;
    mockState.existingActivityRow = null;
    mockState.insertCalcResult = {
      data: { id: CALC_UUID },
      error: null,
    };
    mockState.deleteCalcResult = {
      data: { id: CALC_UUID, lead_id: LEAD_UUID },
      error: null,
    };
    mockState.insertedCalculations = [];
    mockState.insertedActivities = [];
  });

  it("saves standalone calculation without lead and recalculates outputs strictly server-side", async () => {
    const res = await saveSolarCalculationAction({
      title: "Standalone Home Quote",
      leadId: null,
      surveyId: null,
      submissionToken: TOKEN_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
      // Attempted tampered client outputs should never be persisted
      outputs: { financials: { netCostInr: 1, subsidyInr: 999999 } },
    });

    expect(res).toMatchObject({ status: "ok", id: CALC_UUID });
    expect(mockState.insertedCalculations).toHaveLength(1);
    expect(mockState.insertedActivities).toHaveLength(0);

    const saved = mockState.insertedCalculations[0] as {
      lead_id: string | null;
      outputs: { financials: { netCostInr: number; subsidyInr: number } };
    };
    expect(saved.lead_id).toBeNull();
    expect(saved.outputs.financials.netCostInr).toBeGreaterThan(1000);
    expect(saved.outputs.financials.subsidyInr).toBeLessThanOrEqual(78000);
  });

  it("saves lead + matching survey calculation and logs a lead activity note strictly after success", async () => {
    mockState.surveyRow = { id: SURVEY_UUID, lead_id: LEAD_UUID };

    const res = await saveSolarCalculationAction({
      title: "Phase 1 Roof Quote",
      leadId: LEAD_UUID,
      surveyId: SURVEY_UUID,
      submissionToken: TOKEN_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });

    expect(res.status).toBe("ok");
    expect(mockState.insertedCalculations).toHaveLength(1);
    expect(mockState.insertedActivities).toHaveLength(1);
    expect(mockState.insertedActivities[0]?.activity_type).toBe("note_added");
    expect(String(mockState.insertedActivities[0]?.summary)).toContain(
      "Solar calculation saved:"
    );
    expect(
      (mockState.insertedActivities[0]?.metadata as Record<string, unknown>)
        ?.submission_token
    ).toBe(TOKEN_UUID);
    expect(mockRevalidatePath).toHaveBeenCalledWith(`/leads/${LEAD_UUID}`);
  });

  it("deduplicates repeated saves sharing the same submissionToken without creating duplicate activity", async () => {
    mockState.existingActivityRow = {
      metadata: {
        calculation_id: CALC_UUID,
        submission_token: TOKEN_UUID,
      },
    };

    const res = await saveSolarCalculationAction({
      title: "Retry Quote",
      leadId: LEAD_UUID,
      submissionToken: TOKEN_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });

    expect(res).toMatchObject({ status: "ok", id: CALC_UUID });
    expect(mockState.insertedCalculations).toHaveLength(0);
    expect(mockState.insertedActivities).toHaveLength(0);
  });

  it("never logs a lead activity when persisting solar_calculations fails", async () => {
    mockState.insertCalcResult = {
      data: null as unknown as { id: string },
      error: { message: "new row violates row-level security policy" },
    };

    const res = await saveSolarCalculationAction({
      leadId: LEAD_UUID,
      submissionToken: TOKEN_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });

    expect(res.status).toBe("error");
    expect(mockState.insertedActivities).toHaveLength(0);
  });

  it("rejects inaccessible or cross-company leads and mismatched lead-survey pairs", async () => {
    mockState.leadExists = false;
    const crossLead = await saveSolarCalculationAction({
      leadId: LEAD_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });
    expect(crossLead.status).toBe("error");
    expect(mockState.insertedCalculations).toHaveLength(0);

    mockState.leadExists = true;
    mockState.surveyRow = { id: SURVEY_UUID, lead_id: OTHER_LEAD_UUID };
    const mismatchSurvey = await saveSolarCalculationAction({
      leadId: LEAD_UUID,
      surveyId: SURVEY_UUID,
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });
    expect(mismatchSurvey.status).toBe("error");
    expect(mismatchSurvey.message).toContain("does not belong");
    expect(mockState.insertedCalculations).toHaveLength(0);
  });

  it("rejects mismatched business type segment and unauthorized user roles", async () => {
    mockState.businessType = "residential";
    const wrongSegment = await saveSolarCalculationAction({
      calculationInput: {
        segment: "commercial",
        inputMode: "kwh",
        monthlyConsumptionKwh: 10000,
        energyTariffPerKwh: 9.5,
      },
    });
    expect(wrongSegment.status).toBe("error");
    expect(mockState.insertedCalculations).toHaveLength(0);

    mockState.businessType = "both";
    mockState.role = "viewer";
    const unauthorizedSave = await saveSolarCalculationAction({
      calculationInput: SAMPLE_RESIDENTIAL_INPUT,
    });
    expect(unauthorizedSave.status).toBe("error");
    expect(mockState.insertedCalculations).toHaveLength(0);

    const unauthorizedDelete = await deleteSolarCalculationAction(CALC_UUID);
    expect(unauthorizedDelete.status).toBe("error");
  });

  it("handles delete rejection cleanly and validates calculation UUID", async () => {
    const badId = await deleteSolarCalculationAction("not-a-uuid");
    expect(badId.status).toBe("error");

    mockState.deleteCalcResult = { data: null, error: null };
    const denied = await deleteSolarCalculationAction(CALC_UUID);
    expect(denied.status).toBe("error");
    expect(denied.message).toContain("permission");

    mockState.deleteCalcResult = {
      data: { id: CALC_UUID, lead_id: LEAD_UUID },
      error: null,
    };
    const allowed = await deleteSolarCalculationAction(CALC_UUID);
    expect(allowed.status).toBe("ok");
    expect(mockRevalidatePath).toHaveBeenCalledWith(`/leads/${LEAD_UUID}`);
  });
});
