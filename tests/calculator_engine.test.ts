import { describe, expect, it } from "vitest";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
  calculateCommercialSolar,
  calculatePmSuryaGharSubsidy,
  calculateResidentialSolar,
  calculateSolarAssessment,
  floorToNearestStep,
  formatINR,
  formatLakhs,
  roundToNearestStep,
} from "@/lib/calculator";

describe("calculator numeric and rounding utilities", () => {
  it("rounds and floors cleanly to step increments", () => {
    expect(roundToNearestStep(4.1666, 0.5)).toBe(4.0);
    expect(roundToNearestStep(4.25, 0.5)).toBe(4.5);
    expect(floorToNearestStep(3.9, 0.5)).toBe(3.5);
    expect(floorToNearestStep(4.0, 0.5)).toBe(4.0);
    expect(roundToNearestStep(Number.NaN, 0.5)).toBe(0);
  });

  it("formats INR and Lakhs/Crores without negative or NaN artifacts", () => {
    expect(formatINR(162000)).toBe("₹1,62,000");
    expect(formatLakhs(216000)).toBe("₹2.16L");
    expect(formatLakhs(12500000)).toBe("₹1.25 Cr");
    expect(formatINR(Number.NaN)).toBe("₹0");
  });
});

describe("PM Surya Ghar residential subsidy rules", () => {
  it("calculates central subsidy slabs accurately and caps at ₹78,000", () => {
    expect(calculatePmSuryaGharSubsidy(0)).toBe(0);
    expect(calculatePmSuryaGharSubsidy(1.0)).toBe(30000);
    expect(calculatePmSuryaGharSubsidy(2.0)).toBe(60000);
    expect(calculatePmSuryaGharSubsidy(2.5)).toBe(69000);
    expect(calculatePmSuryaGharSubsidy(3.0)).toBe(78000);
    expect(calculatePmSuryaGharSubsidy(5.0)).toBe(78000);
    expect(calculatePmSuryaGharSubsidy(50.0)).toBe(78000);
  });

  it("allows disabling residential subsidy when consumer is ineligible", () => {
    const result = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 4000,
      applyPmSuryaGharSubsidy: false,
    });

    expect(result.sizing.recommendedSystemKw).toBe(4.0);
    expect(result.financials.grossCostInr).toBe(240000);
    expect(result.financials.subsidyInr).toBe(0);
    expect(result.financials.netCostInr).toBe(240000);
    expect(result.assumptions.subsidyEligible).toBe(false);
  });
});

describe("residential solar calculation engine", () => {
  it("matches bill-based and kWh-based sizing when consumption aligns", () => {
    const byBill = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 4000,
    });

    const byKwh = calculateResidentialSolar({
      segment: "residential",
      inputMode: "kwh",
      monthlyConsumptionKwh: 500,
    });

    expect(byBill.assumptions.energyTariffPerKwh).toBe(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.energyTariffPerKwh
    );
    expect(byBill.consumption.estimatedMonthlyConsumptionKwh).toBe(500);
    expect(byBill.sizing.recommendedSystemKw).toBe(4.0);
    expect(byBill.sizing.recommendedSystemKw).toBe(byKwh.sizing.recommendedSystemKw);
    expect(byBill.financials.grossCostInr).toBe(240000);
    expect(byBill.financials.subsidyInr).toBe(78000);
    expect(byBill.financials.netCostInr).toBe(162000);
    expect(byBill.sizing.requiredRoofAreaSqft).toBe(400);
    expect(byBill.sizing.estimatedPanelCount).toBe(8); // ceil(4000 / 550)
    // 4 kW generates 480 units/mo (5760/yr), capped at 500 units/mo (6000/yr) -> 5760 * 8 = 46,080
    expect(byBill.financials.year1AnnualSavingsInr).toBe(46080);
    expect(byBill.financials.paybackYears).toBe(3.5);
  });

  it("fixes the old annual savings bug above maxSystemKw (clamped at 10 kW)", () => {
    const highBill = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 25000,
    });

    const extremeBill = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 100000,
    });

    // Both clamp to 10.0 kW -> max Year 1 generation = 10 * 120 * 12 = 14,400 kWh -> max savings = ₹1,15,200
    expect(highBill.sizing.recommendedSystemKw).toBe(10.0);
    expect(extremeBill.sizing.recommendedSystemKw).toBe(10.0);
    expect(highBill.financials.year1AnnualSavingsInr).toBe(115200);
    expect(extremeBill.financials.year1AnnualSavingsInr).toBe(115200);
    // Must NEVER report the old buggy 25000*12*0.9 = 270000 or 100000*12*0.9 = 1080000
    expect(highBill.financials.year1AnnualSavingsInr).toBeLessThan(120000);
    expect(highBill.financials.paybackYears).toBeGreaterThan(4.0);
  });

  it("respects manual capacity override and recalculates generation-grounded savings", () => {
    const manualSmall = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 8000, // 1000 units/mo -> uncapped 8.5 kW
      manualCapacityKw: 3.0,
    });

    expect(manualSmall.sizing.isManualOverride).toBe(true);
    expect(manualSmall.sizing.uncappedRecommendedKw).toBe(8.5);
    expect(manualSmall.sizing.recommendedSystemKw).toBe(3.0);
    expect(manualSmall.generation.annualGenerationYear1Kwh).toBe(4320); // 3 * 120 * 12
    expect(manualSmall.financials.year1AnnualSavingsInr).toBe(34560); // 4320 * 8
    expect(manualSmall.financials.grossCostInr).toBe(180000);
    expect(manualSmall.financials.subsidyInr).toBe(78000);
    expect(manualSmall.financials.netCostInr).toBe(102000);
  });

  it("constrains capacity by available roof area and flags sanctioned load overrun", () => {
    const constrained = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 8000, // needs ~8.5 kW (850 sq ft)
      availableRoofAreaSqft: 390, // max 3.5 kW at 100 sq ft/kW
      sanctionedLoadKw: 3.0,
    });

    expect(constrained.sizing.roofMaxCapacityKw).toBe(3.5);
    expect(constrained.sizing.recommendedSystemKw).toBe(3.5);
    expect(constrained.sizing.isRoofConstrained).toBe(true);
    expect(constrained.sizing.exceedsSanctionedLoad).toBe(true);
    expect(constrained.warnings.map((w) => w.code)).toContain("ROOF_AREA_CONSTRAINED");
    expect(constrained.warnings.map((w) => w.code)).toContain("EXCEEDS_SANCTIONED_LOAD");

    const manualTooLarge = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 4000,
      availableRoofAreaSqft: 250, // max 2.5 kW
      manualCapacityKw: 4.0,
    });
    expect(manualTooLarge.sizing.recommendedSystemKw).toBe(4.0);
    expect(manualTooLarge.warnings.map((w) => w.code)).toContain(
      "MANUAL_EXCEEDS_ROOF_AREA"
    );
  });

  it("excludes monthly fixed meter charges from offsettable energy consumption and savings", () => {
    const withFixed = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 4500,
      monthlyFixedChargeInr: 500, // 4000 energy spend -> 500 kWh/mo
    });

    expect(withFixed.consumption.monthlyFixedOrDemandChargeInr).toBe(500);
    expect(withFixed.consumption.monthlyBillableEnergySpendInr).toBe(4000);
    expect(withFixed.consumption.estimatedMonthlyConsumptionKwh).toBe(500);
    expect(withFixed.sizing.recommendedSystemKw).toBe(4.0);
    // Annual savings cannot exceed billable annual energy spend (4000*12 = 48000)
    expect(withFixed.financials.year1AnnualSavingsInr).toBe(46080);
  });
});

describe("commercial solar calculation engine", () => {
  it("applies zero PM Surya Ghar subsidy and uses commercial defaults", () => {
    const commercial = calculateCommercialSolar({
      segment: "commercial",
      monthlyConsumptionKwh: 12000, // 12,000 / 120 = 100 kW
      monthlyFixedDemandChargeInr: 15000,
      contractDemandOrSanctionedLoadKw: 120,
      availableRoofAreaSqft: 10000,
      roofType: "tin_shed",
    });

    expect(commercial.assumptions.energyTariffPerKwh).toBe(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.energyTariffPerKwh
    );
    expect(commercial.assumptions.costPerKwInr).toBe(50000);
    expect(commercial.assumptions.roofAreaPerKwSqft).toBe(80);
    expect(commercial.assumptions.selfConsumptionRatioPct).toBe(80);
    expect(commercial.assumptions.subsidyEligible).toBe(false);
    expect(commercial.sizing.recommendedSystemKw).toBe(100);
    expect(commercial.sizing.requiredRoofAreaSqft).toBe(8000);
    expect(commercial.sizing.exceedsSanctionedLoad).toBe(false);
    expect(commercial.financials.subsidyInr).toBe(0);
    expect(commercial.financials.grossCostInr).toBe(5000000);
    expect(commercial.financials.netCostInr).toBe(5000000);

    // 100 kW * 120 * 12 = 144,000 kWh/yr; 80% self-consumed = 115,200 kWh @ ₹9.50 = ₹10,94,400
    // 20% exported = 28,800 kWh @ ₹0 default = ₹0
    expect(commercial.generation.annualGenerationYear1Kwh).toBe(144000);
    expect(commercial.generation.year1SelfConsumedOrOffsetKwh).toBe(115200);
    expect(commercial.generation.year1ExportedOrSurplusKwh).toBe(28800);
    expect(commercial.financials.year1AnnualSavingsInr).toBe(1094400);
    expect(commercial.warnings.map((w) => w.code)).toContain(
      "ZERO_EXPORT_CREDIT_APPLIED"
    );
  });

  it("credits exported commercial power only at configurable exportTariffPerKwh", () => {
    const withExportTariff = calculateSolarAssessment({
      segment: "commercial",
      monthlyConsumptionKwh: 12000, // 100 kW -> 144,000 kWh/yr
      selfConsumptionRatioPct: 75, // 108,000 self-consumed, 36,000 exported
      energyTariffPerKwh: 10,
      exportTariffPerKwh: 3,
    });

    expect(withExportTariff.generation.year1SelfConsumedOrOffsetKwh).toBe(108000);
    expect(withExportTariff.generation.year1ExportedOrSurplusKwh).toBe(36000);
    // 108,000 * 10 + 36,000 * 3 = 1,080,000 + 108,000 = 1,188,000
    expect(withExportTariff.financials.year1AnnualSavingsInr).toBe(1188000);
  });

  it("excludes demand charges when deriving consumption from commercial bill", () => {
    const fromBill = calculateCommercialSolar({
      segment: "commercial",
      inputMode: "bill",
      monthlyBillInr: 115000,
      monthlyFixedDemandChargeInr: 20000, // ₹95,000 energy charges @ ₹9.50 = 10,000 kWh/mo -> 83.3 kW -> 83 kW
    });

    expect(fromBill.consumption.monthlyBillableEnergySpendInr).toBe(95000);
    expect(fromBill.consumption.estimatedMonthlyConsumptionKwh).toBe(10000);
    expect(fromBill.sizing.recommendedSystemKw).toBe(83);
  });
});

describe("degradation, zero inputs, extreme inputs, and null payback", () => {
  it("models 0.5% annual degradation across 25 years monotonically", () => {
    const result = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 6000,
    });

    expect(result.timeline).toHaveLength(25);
    const year1 = result.timeline[0]!;
    const year2 = result.timeline[1]!;
    const year25 = result.timeline[24]!;

    expect(year1.degradationFactor).toBe(1);
    expect(year2.annualGenerationKwh).toBeCloseTo(
      year1.annualGenerationKwh * 0.995,
      1
    );
    expect(year25.annualGenerationKwh).toBeLessThan(year2.annualGenerationKwh);
    expect(result.financials.fiveYearSavingsInr).toBe(
      result.timeline[4]!.cumulativeSavingsInr
    );
    expect(result.financials.twentyFiveYearSavingsInr).toBe(
      year25.cumulativeSavingsInr
    );
  });

  it("handles zero inputs and zero savings safely with null payback and no NaN/Infinity", () => {
    const zeroBill = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: 0,
    });

    expect(zeroBill.sizing.recommendedSystemKw).toBe(0);
    expect(zeroBill.financials.grossCostInr).toBe(0);
    expect(zeroBill.financials.year1AnnualSavingsInr).toBe(0);
    expect(zeroBill.financials.paybackYears).toBeNull();
    expect(zeroBill.warnings.map((w) => w.code)).toContain("ZERO_CONSUMPTION_INPUT");

    // Manual override with zero savings must still return null payback (no division by zero)
    const zeroSavingsOverride = calculateCommercialSolar({
      segment: "commercial",
      monthlyConsumptionKwh: 0,
      manualCapacityKw: 20,
      exportTariffPerKwh: 0,
    });

    expect(zeroSavingsOverride.sizing.recommendedSystemKw).toBe(20);
    expect(zeroSavingsOverride.financials.grossCostInr).toBe(1000000);
    expect(zeroSavingsOverride.financials.year1AnnualSavingsInr).toBe(0);
    expect(zeroSavingsOverride.financials.paybackYears).toBeNull();
    expect(zeroSavingsOverride.warnings.map((w) => w.code)).toContain(
      "NO_SAVINGS_GENERATED"
    );
  });

  it("clamps negative, NaN, and extreme inputs safely without negative financial outputs", () => {
    const invalidInputs = calculateResidentialSolar({
      segment: "residential",
      inputMode: "bill",
      monthlyBillInr: -5000,
      energyTariffPerKwh: Number.NaN,
      monthlyFixedChargeInr: -200,
    });

    expect(invalidInputs.consumption.monthlyBillInr).toBe(0);
    expect(invalidInputs.financials.grossCostInr).toBe(0);
    expect(invalidInputs.financials.netCostInr).toBe(0);
    expect(invalidInputs.financials.paybackYears).toBeNull();

    const hugeCommercial = calculateCommercialSolar({
      segment: "commercial",
      inputMode: "bill",
      monthlyBillInr: 50000000, // ₹5 Cr/mo
      maxSystemKw: 2000,
    });

    expect(hugeCommercial.sizing.recommendedSystemKw).toBe(2000);
    expect(Number.isFinite(hugeCommercial.financials.year1AnnualSavingsInr)).toBe(
      true
    );
    expect(Number.isFinite(hugeCommercial.financials.twentyFiveYearSavingsInr)).toBe(
      true
    );
    expect(hugeCommercial.financials.subsidyInr).toBe(0);
    expect(hugeCommercial.financials.paybackYears).not.toBeNull();
  });
});
