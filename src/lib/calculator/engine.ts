import {
  CALCULATOR_STANDARD_DISCLAIMERS,
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "./defaults";
import type {
  AppliedCalculationAssumptions,
  CalculatorSegment,
  CalculatorWarning,
  CommercialCalculationInput,
  CommercialCalculatorDefaults,
  ConsumptionInputMode,
  PmSuryaGharSubsidyConfig,
  ResidentialCalculationInput,
  ResidentialCalculatorDefaults,
  SolarCalculationInput,
  SolarCalculationResult,
  YearlySolarProjection,
} from "./types";

const PROJECTION_YEARS = 25;
const FIVE_YEAR_WINDOW = 5;
const MAX_PAYBACK_SEARCH_YEARS = 100;

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.min(max, Math.max(min, value));
}

export function roundToNearestStep(value: number, step = 0.5): number {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(step) || step <= 0) {
    return 0;
  }
  const inv = 1 / step;
  return Math.round((value + Number.EPSILON) * inv) / inv;
}

export function floorToNearestStep(value: number, step = 0.5): number {
  if (!Number.isFinite(value) || value <= 0 || !Number.isFinite(step) || step <= 0) {
    return 0;
  }
  const inv = 1 / step;
  return Math.floor(value * inv + 1e-9) / inv;
}

export function formatINR(amount: number, includeSymbol = true): string {
  if (!Number.isFinite(amount)) {
    return includeSymbol ? "₹0" : "0";
  }
  const rounded = Math.round(Math.max(0, amount));
  const formatted = new Intl.NumberFormat("en-IN", {
    maximumFractionDigits: 0,
  }).format(rounded);
  return includeSymbol ? `₹${formatted}` : formatted;
}

export function formatLakhs(amount: number, includeSymbol = true): string {
  if (!Number.isFinite(amount)) {
    return includeSymbol ? "₹0" : "0";
  }
  const safe = Math.max(0, amount);
  const prefix = includeSymbol ? "₹" : "";

  if (safe >= 10000000) {
    return `${prefix}${(safe / 10000000).toFixed(2)} Cr`;
  }
  if (safe >= 100000) {
    return `${prefix}${(safe / 100000).toFixed(2)}L`;
  }
  return formatINR(safe, includeSymbol);
}

function toNonNegative(value: number | null | undefined, fallback = 0): number {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, value);
}

function toPositiveOrDefault(
  value: number | null | undefined,
  fallback: number
): number {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function toOptionalNonNegative(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, value);
}

function toOptionalPositive(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return value;
}

/**
 * Calculates indicative PM Surya Ghar Central Financial Assistance for residential systems.
 * Commercial systems always receive 0 subsidy.
 */
export function calculatePmSuryaGharSubsidy(
  systemKw: number,
  subsidyConfig: PmSuryaGharSubsidyConfig = DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy
): number {
  if (!Number.isFinite(systemKw) || systemKw <= 0) {
    return 0;
  }

  const tier1Cap = Math.max(0, subsidyConfig.tier1CapKw);
  const tier2Cap = Math.max(tier1Cap, subsidyConfig.tier2CapKw);
  const tier1Rate = Math.max(0, subsidyConfig.tier1RatePerKwInr);
  const tier2Rate = Math.max(0, subsidyConfig.tier2RatePerKwInr);
  const maxSubsidy = Math.max(0, subsidyConfig.maxCentralSubsidyInr);

  let rawSubsidy = 0;
  if (systemKw <= tier1Cap) {
    rawSubsidy = systemKw * tier1Rate;
  } else if (systemKw <= tier2Cap) {
    rawSubsidy = tier1Cap * tier1Rate + (systemKw - tier1Cap) * tier2Rate;
  } else {
    rawSubsidy = tier1Cap * tier1Rate + (tier2Cap - tier1Cap) * tier2Rate;
  }

  return Math.round(Math.min(Math.max(0, rawSubsidy), maxSubsidy));
}

function resolveConsumption(options: {
  inputMode?: ConsumptionInputMode;
  monthlyBillInr?: number | null;
  monthlyConsumptionKwh?: number | null;
  monthlyFixedOrDemandChargeInr?: number | null;
  energyTariffPerKwh: number;
}): {
  inputModeResolved: ConsumptionInputMode;
  monthlyBillInr: number;
  monthlyFixedOrDemandChargeInr: number;
  monthlyBillableEnergySpendInr: number;
  estimatedMonthlyConsumptionKwh: number;
  annualConsumptionKwh: number;
} {
  const hasKwh =
    options.monthlyConsumptionKwh !== null &&
    options.monthlyConsumptionKwh !== undefined &&
    Number.isFinite(options.monthlyConsumptionKwh);

  const inputModeResolved: ConsumptionInputMode =
    options.inputMode ?? (hasKwh && options.monthlyBillInr == null ? "kwh" : "bill");

  const fixedCharge = toNonNegative(options.monthlyFixedOrDemandChargeInr, 0);

  if (inputModeResolved === "kwh") {
    const monthlyKwh = toNonNegative(options.monthlyConsumptionKwh, 0);
    const billableEnergySpend = Math.round(monthlyKwh * options.energyTariffPerKwh);
    const explicitBill = toOptionalNonNegative(options.monthlyBillInr);
    const resolvedBill =
      explicitBill !== null
        ? Math.round(explicitBill)
        : Math.round(billableEnergySpend + fixedCharge);

    return {
      inputModeResolved,
      monthlyBillInr: resolvedBill,
      monthlyFixedOrDemandChargeInr: Math.round(fixedCharge),
      monthlyBillableEnergySpendInr: billableEnergySpend,
      estimatedMonthlyConsumptionKwh: Math.round(monthlyKwh * 100) / 100,
      annualConsumptionKwh: monthlyKwh * 12,
    };
  }

  const rawBill = Math.round(toNonNegative(options.monthlyBillInr, 0));
  const billableEnergySpend = Math.max(0, rawBill - fixedCharge);
  const monthlyKwh =
    options.energyTariffPerKwh > 0
      ? billableEnergySpend / options.energyTariffPerKwh
      : 0;

  return {
    inputModeResolved,
    monthlyBillInr: rawBill,
    monthlyFixedOrDemandChargeInr: Math.round(fixedCharge),
    monthlyBillableEnergySpendInr: Math.round(billableEnergySpend),
    estimatedMonthlyConsumptionKwh: Math.round(monthlyKwh * 100) / 100,
    annualConsumptionKwh: monthlyKwh * 12,
  };
}

function splitAnnualEnergyUsage(
  segment: CalculatorSegment,
  annualGenerationKwh: number,
  annualConsumptionKwh: number,
  selfConsumptionRatioPct: number | null
): { selfConsumedKwh: number; exportedKwh: number } {
  const safeGen = Math.max(0, annualGenerationKwh);
  const safeConsumption = Math.max(0, annualConsumptionKwh);

  if (safeGen <= 0) {
    return { selfConsumedKwh: 0, exportedKwh: 0 };
  }

  if (segment === "residential") {
    const selfConsumedKwh =
      safeConsumption > 0 ? Math.min(safeGen, safeConsumption) : 0;
    const exportedKwh = Math.max(0, safeGen - selfConsumedKwh);
    return { selfConsumedKwh, exportedKwh };
  }

  const ratio = clampNumber(selfConsumptionRatioPct ?? 80, 0, 100) / 100;
  const rawSelfConsumed = safeGen * ratio;
  const selfConsumedKwh =
    safeConsumption > 0 ? Math.min(rawSelfConsumed, safeConsumption) : 0;
  const exportedKwh = Math.max(0, safeGen - selfConsumedKwh);
  return { selfConsumedKwh, exportedKwh };
}

function runCoreCalculation(params: {
  segment: CalculatorSegment;
  consumption: ReturnType<typeof resolveConsumption>;
  assumptions: AppliedCalculationAssumptions;
  manualCapacityKw: number | null;
  availableRoofAreaSqft: number | null;
  sanctionedLoadKw: number | null;
  dcToAcRatio: number;
  co2KgPerKwh: number;
  co2KgPerTreePerYear: number;
  subsidyAmountFn: (kw: number) => number;
  extraDisclaimers: string[];
}): SolarCalculationResult {
  const {
    segment,
    consumption,
    assumptions,
    manualCapacityKw,
    availableRoofAreaSqft,
    sanctionedLoadKw,
    dcToAcRatio,
    co2KgPerKwh,
    co2KgPerTreePerYear,
    subsidyAmountFn,
    extraDisclaimers,
  } = params;

  const warnings: CalculatorWarning[] = [];

  if (
    consumption.estimatedMonthlyConsumptionKwh <= 0 &&
    manualCapacityKw === null
  ) {
    const fixedAbsorbedWholeBill =
      consumption.monthlyBillInr > 0 &&
      consumption.monthlyFixedOrDemandChargeInr >= consumption.monthlyBillInr;

    warnings.push({
      code: "ZERO_CONSUMPTION_INPUT",
      severity: "warning",
      message: fixedAbsorbedWholeBill
        ? "Monthly fixed/demand charges meet or exceed the entered electricity bill, leaving ₹0 offsettable energy spend. Enter kWh consumption or a capacity override."
        : "Electricity consumption is zero; enter a monthly bill or kWh usage (or specify a manual capacity override) to size a system.",
    });
  }

  // 1. Recommended sizing from energy consumption
  const rawRecommendedKw =
    consumption.estimatedMonthlyConsumptionKwh > 0
      ? consumption.estimatedMonthlyConsumptionKwh /
      assumptions.generationFactorKwhPerKwMonth
      : 0;

  const uncappedRecommendedKw =
    rawRecommendedKw > 0
      ? clampNumber(
        roundToNearestStep(rawRecommendedKw, assumptions.stepKw),
        assumptions.minSystemKw,
        assumptions.maxSystemKw
      )
      : 0;

  // 2. Roof area constraint
  const roofMaxCapacityKw =
    availableRoofAreaSqft !== null
      ? floorToNearestStep(
        availableRoofAreaSqft / assumptions.roofAreaPerKwSqft,
        assumptions.stepKw
      )
      : null;

  const isManualOverride = manualCapacityKw !== null;
  let recommendedSystemKw = uncappedRecommendedKw;
  let isRoofConstrained = false;

  if (isManualOverride) {
    const roundedManualKw = roundToNearestStep(
      manualCapacityKw,
      assumptions.stepKw
    );
    recommendedSystemKw = clampNumber(
      roundedManualKw,
      0,
      assumptions.maxSystemKw
    );

    if (manualCapacityKw > assumptions.maxSystemKw) {
      warnings.push({
        code: "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
        severity: "warning",
        message: `Manual capacity (${manualCapacityKw.toFixed(1)} kW) exceeds the configured maximum limit (${assumptions.maxSystemKw.toFixed(1)} kW) and was capped at ${recommendedSystemKw.toFixed(1)} kW.`,
      });
    } else if (
      recommendedSystemKw > 0 &&
      recommendedSystemKw < assumptions.minSystemKw
    ) {
      warnings.push({
        code: "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
        severity: "warning",
        message: `Selected ${recommendedSystemKw.toFixed(1)} kW capacity is below the configured minimum system size (${assumptions.minSystemKw.toFixed(1)} kW).`,
      });
    }

    if (roofMaxCapacityKw !== null && recommendedSystemKw > roofMaxCapacityKw) {
      isRoofConstrained = true;
      warnings.push({
        code: "MANUAL_EXCEEDS_ROOF_AREA",
        severity: "warning",
        message: `Selected ${recommendedSystemKw.toFixed(1)} kW capacity exceeds the estimated ${roofMaxCapacityKw.toFixed(1)} kW limit for ${availableRoofAreaSqft} sq.ft. of available roof area.`,
      });
    }
  } else if (
    roofMaxCapacityKw !== null &&
    uncappedRecommendedKw > roofMaxCapacityKw
  ) {
    recommendedSystemKw = roofMaxCapacityKw;
    isRoofConstrained = true;
    warnings.push({
      code: "ROOF_AREA_CONSTRAINED",
      severity: "warning",
      message: `System capacity was capped at ${roofMaxCapacityKw.toFixed(1)} kW to fit within ${availableRoofAreaSqft} sq.ft. of available roof space.`,
    });
    if (recommendedSystemKw < assumptions.minSystemKw) {
      warnings.push({
        code: "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
        severity: "warning",
        message: `Roof-constrained capacity (${recommendedSystemKw.toFixed(1)} kW) is below the configured minimum system size (${assumptions.minSystemKw.toFixed(1)} kW).`,
      });
    }
  } else if (rawRecommendedKw > assumptions.maxSystemKw) {
    warnings.push({
      code: "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
      severity: "info",
      message: `Unconstrained consumption demand (~${rawRecommendedKw.toFixed(1)} kW) exceeds the configured maximum auto-size limit (${assumptions.maxSystemKw.toFixed(1)} kW); estimate is capped at ${assumptions.maxSystemKw.toFixed(1)} kW.`,
    });
  } else if (
    rawRecommendedKw > 0 &&
    roundToNearestStep(rawRecommendedKw, assumptions.stepKw) <
    assumptions.minSystemKw
  ) {
    warnings.push({
      code: "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
      severity: "info",
      message: `Estimated demand was rounded up to the configured minimum system size (${assumptions.minSystemKw.toFixed(1)} kW).`,
    });
  }

  // 3. Sanctioned load / contract demand check
  const exceedsSanctionedLoad =
    sanctionedLoadKw !== null && recommendedSystemKw > sanctionedLoadKw;
  if (exceedsSanctionedLoad && sanctionedLoadKw !== null) {
    warnings.push({
      code: "EXCEEDS_SANCTIONED_LOAD",
      severity: "warning",
      message: `Recommended ${recommendedSystemKw.toFixed(1)} kW exceeds sanctioned load / contract demand (${sanctionedLoadKw} kW). Load enhancement or DISCOM approval may be required.`,
    });
  }

  // 3b. Missing site survey inputs advisory
  if (
    recommendedSystemKw > 0 &&
    (availableRoofAreaSqft === null || sanctionedLoadKw === null)
  ) {
    const missingFields = [
      availableRoofAreaSqft === null ? "available roof area" : null,
      sanctionedLoadKw === null
        ? segment === "commercial"
          ? "contract demand"
          : "sanctioned load"
        : null,
    ]
      .filter(Boolean)
      .join(" and ");

    warnings.push({
      code: "MISSING_SITE_SURVEY_DATA",
      severity: "info",
      message: `Site survey data missing (${missingFields}). Conduct a physical site survey to verify shadow-free roof space, structural suitability, electrical compliance, and utility limits.`,
    });
  }

  // 4. Physical plant specifications
  const estimatedPanelCount =
    recommendedSystemKw > 0
      ? Math.ceil((recommendedSystemKw * 1000) / assumptions.panelWattageW)
      : 0;
  const estimatedInverterKw =
    recommendedSystemKw > 0
      ? Math.round((recommendedSystemKw / dcToAcRatio) * 10) / 10
      : 0;
  const requiredRoofAreaSqft = Math.round(
    recommendedSystemKw * assumptions.roofAreaPerKwSqft
  );

  // 5. Financial cost & subsidy
  const grossCostInr = Math.round(
    recommendedSystemKw * assumptions.costPerKwInr
  );
  const subsidyInr =
    assumptions.subsidyEligible && recommendedSystemKw > 0
      ? Math.min(grossCostInr, subsidyAmountFn(recommendedSystemKw))
      : 0;
  const netCostInr = Math.max(0, grossCostInr - subsidyInr);

  if (segment === "residential" && subsidyInr > 0) {
    warnings.push({
      code: "SUBSIDY_ELIGIBILITY_UNCONFIRMED",
      severity: "info",
      message:
        "Indicative residential subsidy is not pre-approved or guaranteed; customer eligibility depends on residential meter category, DCR modules, DISCOM feasibility, and MNRE portal approval.",
    });
  }

  // 6. Generation & multi-year projections (with annual degradation)
  const monthlyGenerationYear1Kwh =
    Math.round(
      recommendedSystemKw * assumptions.generationFactorKwhPerKwMonth * 100
    ) / 100;
  const annualGenerationYear1Kwh = monthlyGenerationYear1Kwh * 12;

  const year1Split = splitAnnualEnergyUsage(
    segment,
    annualGenerationYear1Kwh,
    consumption.annualConsumptionKwh,
    assumptions.selfConsumptionRatioPct
  );

  if (segment === "commercial" && recommendedSystemKw > 0) {
    warnings.push({
      code: "COMMERCIAL_SELF_CONSUMPTION_ASSUMPTION",
      severity: "info",
      message: `Commercial savings assume ${assumptions.selfConsumptionRatioPct ?? 80}% daytime self-consumption. Verify actual daytime plant/building load profile before finalizing commercial ROI.`,
    });
  }

  if (recommendedSystemKw > 0 && year1Split.exportedKwh > 0) {
    if (assumptions.exportTariffPerKwh === 0) {
      warnings.push({
        code: "ZERO_EXPORT_CREDIT_APPLIED",
        severity: "info",
        message:
          "Surplus or exported solar generation is valued at ₹0/kWh because no export feed-in tariff was specified.",
      });
    } else {
      warnings.push({
        code: "EXPORT_TARIFF_DISCOM_VERIFY",
        severity: "info",
        message: `Exported surplus (${Math.round(
          year1Split.exportedKwh
        ).toLocaleString(
          "en-IN"
        )} kWh in Year 1) is valued at ₹${assumptions.exportTariffPerKwh}/kWh. Confirm applicable net-metering or banking rates with the local DISCOM.`,
      });
    }
  }

  const annualGridEnergyBillWithoutSolarInr = Math.round(
    consumption.monthlyBillableEnergySpendInr * 12
  );

  const timeline: YearlySolarProjection[] = [];
  let cumulativeSavingsInr = 0;
  let lifetime25YearGenerationKwh = 0;

  for (let year = 1; year <= PROJECTION_YEARS; year++) {
    const degradationFactor = Math.pow(
      1 - assumptions.annualDegradationPct / 100,
      year - 1
    );
    const annualGenerationKwh =
      Math.round(annualGenerationYear1Kwh * degradationFactor * 100) / 100;
    lifetime25YearGenerationKwh += annualGenerationKwh;

    const split = splitAnnualEnergyUsage(
      segment,
      annualGenerationKwh,
      consumption.annualConsumptionKwh,
      assumptions.selfConsumptionRatioPct
    );

    const annualEnergySavingsInr = Math.round(
      split.selfConsumedKwh * assumptions.energyTariffPerKwh +
      split.exportedKwh * assumptions.exportTariffPerKwh
    );

    cumulativeSavingsInr += annualEnergySavingsInr;

    timeline.push({
      year,
      degradationFactor: Number(degradationFactor.toFixed(4)),
      annualGenerationKwh,
      selfConsumedKwh: Math.round(split.selfConsumedKwh),
      exportedKwh: Math.round(split.exportedKwh),
      annualEnergySavingsInr,
      cumulativeSavingsInr,
      cumulativeGridEnergySpendWithoutSolarInr:
        annualGridEnergyBillWithoutSolarInr * year,
      cumulativeNetPositionInr: Math.max(0, cumulativeSavingsInr - netCostInr),
      isBreakEven:
        netCostInr === 0
          ? annualEnergySavingsInr > 0
          : cumulativeSavingsInr >= netCostInr,
    });
  }

  const year1AnnualSavingsInr = timeline[0]?.annualEnergySavingsInr ?? 0;
  const fiveYearSavingsInr =
    timeline[FIVE_YEAR_WINDOW - 1]?.cumulativeSavingsInr ?? 0;
  const twentyFiveYearSavingsInr = cumulativeSavingsInr;
  const twentyFiveYearNetGainInr = Math.max(
    0,
    twentyFiveYearSavingsInr - netCostInr
  );
  const breaksEvenWithin25Years =
    year1AnnualSavingsInr > 0 && cumulativeSavingsInr >= netCostInr;

  // 7. Payback period (null when savings === 0)
  let paybackYears: number | null = null;

  if (year1AnnualSavingsInr <= 0) {
    paybackYears = null;
    if (recommendedSystemKw > 0) {
      warnings.push({
        code: "NO_SAVINGS_GENERATED",
        severity: "warning",
        message:
          "Annual savings are ₹0 under the current inputs and tariff assumptions; payback period is unavailable.",
      });
    }
  } else if (netCostInr <= 0) {
    paybackYears = 0;
  } else {
    const breakEvenIndex = timeline.findIndex(
      (item) => item.cumulativeSavingsInr >= netCostInr
    );

    if (breakEvenIndex >= 0) {
      const prevCum =
        breakEvenIndex === 0
          ? 0
          : (timeline[breakEvenIndex - 1]?.cumulativeSavingsInr ?? 0);
      const currSavings = timeline[breakEvenIndex]?.annualEnergySavingsInr ?? 0;
      const fraction =
        currSavings > 0 ? (netCostInr - prevCum) / currSavings : 1;
      paybackYears = Number((breakEvenIndex + fraction).toFixed(1));
    } else {
      // Continue extending degraded annual savings beyond 25 years up to bound
      let runningCum = cumulativeSavingsInr;
      let resolvedYear: number | null = null;
      for (let yr = PROJECTION_YEARS + 1; yr <= MAX_PAYBACK_SEARCH_YEARS; yr++) {
        const deg = Math.pow(
          1 - assumptions.annualDegradationPct / 100,
          yr - 1
        );
        const gen = annualGenerationYear1Kwh * deg;
        const split = splitAnnualEnergyUsage(
          segment,
          gen,
          consumption.annualConsumptionKwh,
          assumptions.selfConsumptionRatioPct
        );
        const yrSavings =
          split.selfConsumedKwh * assumptions.energyTariffPerKwh +
          split.exportedKwh * assumptions.exportTariffPerKwh;
        if (yrSavings <= 0) {
          break;
        }
        const prevCum = runningCum;
        runningCum += yrSavings;
        if (runningCum >= netCostInr) {
          resolvedYear = Number(
            (yr - 1 + (netCostInr - prevCum) / yrSavings).toFixed(1)
          );
          break;
        }
      }
      paybackYears =
        resolvedYear ??
        Number((netCostInr / year1AnnualSavingsInr).toFixed(1));
      warnings.push({
        code: "PAYBACK_EXCEEDS_25_YEARS",
        severity: "warning",
        message:
          "Under current cost and tariff inputs, capital payback extends beyond the 25-year projection window.",
      });
    }
  }

  // 8. Environmental metrics
  const year1Co2SavedKg = Math.round(annualGenerationYear1Kwh * co2KgPerKwh);
  const lifetime25YearCo2SavedTonnes = Number(
    ((lifetime25YearGenerationKwh * co2KgPerKwh) / 1000).toFixed(1)
  );
  const equivalentTreesYear1 = Math.round(
    year1Co2SavedKg / co2KgPerTreePerYear
  );

  return {
    segment,
    assumptions,
    consumption,
    sizing: {
      uncappedRecommendedKw,
      roofMaxCapacityKw,
      recommendedSystemKw,
      isManualOverride,
      isRoofConstrained,
      exceedsSanctionedLoad,
      sanctionedLoadKw,
      estimatedPanelCount,
      estimatedInverterKw,
      requiredRoofAreaSqft,
      availableRoofAreaSqft,
    },
    generation: {
      monthlyGenerationYear1Kwh: Math.round(monthlyGenerationYear1Kwh),
      annualGenerationYear1Kwh: Math.round(annualGenerationYear1Kwh),
      year1SelfConsumedOrOffsetKwh: Math.round(
        year1Split.selfConsumedKwh
      ),
      year1ExportedOrSurplusKwh: Math.round(year1Split.exportedKwh),
      lifetime25YearGenerationKwh: Math.round(lifetime25YearGenerationKwh),
    },
    financials: {
      grossCostInr,
      subsidyInr,
      netCostInr,
      year1AnnualSavingsInr,
      fiveYearSavingsInr,
      twentyFiveYearSavingsInr,
      twentyFiveYearNetGainInr,
      breaksEvenWithin25Years,
      paybackYears,
    },
    environment: {
      year1Co2SavedKg,
      lifetime25YearCo2SavedTonnes,
      equivalentTreesYear1,
    },
    timeline,
    warnings,
    disclaimers: [...CALCULATOR_STANDARD_DISCLAIMERS, ...extraDisclaimers],
  };
}

/**
 * Pure Residential Solar Calculation Path.
 */
export function calculateResidentialSolar(
  input: ResidentialCalculationInput,
  companyDefaults: ResidentialCalculatorDefaults = DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
): SolarCalculationResult {
  const energyTariffPerKwh =
    input.energyTariffPerKwh !== undefined && input.energyTariffPerKwh !== null
      ? toNonNegative(input.energyTariffPerKwh, companyDefaults.energyTariffPerKwh)
      : companyDefaults.energyTariffPerKwh;

  const exportTariffPerKwh = toNonNegative(
    input.exportTariffPerKwh,
    companyDefaults.exportTariffPerKwh
  );
  const generationFactor = toPositiveOrDefault(
    input.generationFactorKwhPerKwMonth,
    companyDefaults.generationFactorKwhPerKwMonth
  );
  const costPerKwInr = toNonNegative(
    input.costPerKwInr,
    companyDefaults.costPerKwInr
  );
  const roofAreaPerKwSqft = toPositiveOrDefault(
    input.roofAreaPerKwSqft,
    companyDefaults.roofAreaPerKwSqft
  );
  const panelWattageW = toPositiveOrDefault(
    input.panelWattageW,
    companyDefaults.panelWattageW
  );
  const stepKw = toPositiveOrDefault(input.stepKw, companyDefaults.stepKw);
  const minSystemKw = toNonNegative(
    input.minSystemKw,
    companyDefaults.minSystemKw
  );
  const maxSystemKw = Math.max(
    minSystemKw,
    toPositiveOrDefault(input.maxSystemKw, companyDefaults.maxSystemKw)
  );
  const annualDegradationPct = clampNumber(
    toNonNegative(
      input.annualDegradationPct,
      companyDefaults.annualDegradationPct
    ),
    0,
    5
  );

  const consumption = resolveConsumption({
    inputMode: input.inputMode,
    monthlyBillInr: input.monthlyBillInr,
    monthlyConsumptionKwh: input.monthlyConsumptionKwh,
    monthlyFixedOrDemandChargeInr: input.monthlyFixedChargeInr,
    energyTariffPerKwh,
  });

  const subsidyRequested = input.applyPmSuryaGharSubsidy !== false;

  const assumptions: AppliedCalculationAssumptions = {
    segment: "residential",
    inputModeResolved: consumption.inputModeResolved,
    energyTariffPerKwh,
    exportTariffPerKwh,
    generationFactorKwhPerKwMonth: generationFactor,
    costPerKwInr,
    roofAreaPerKwSqft,
    panelWattageW,
    minSystemKw,
    maxSystemKw,
    stepKw,
    annualDegradationPct,
    selfConsumptionRatioPct: null,
    subsidyRequested,
    subsidyEligible: subsidyRequested,
    isProvisionalBenchmark: true,
  };

  return runCoreCalculation({
    segment: "residential",
    consumption,
    assumptions,
    manualCapacityKw: toOptionalPositive(input.manualCapacityKw),
    availableRoofAreaSqft: toOptionalNonNegative(input.availableRoofAreaSqft),
    sanctionedLoadKw: toOptionalNonNegative(input.sanctionedLoadKw),
    dcToAcRatio: 1.1,
    co2KgPerKwh: companyDefaults.co2KgPerKwh,
    co2KgPerTreePerYear: companyDefaults.co2KgPerTreePerYear,
    subsidyAmountFn: (kw) =>
      calculatePmSuryaGharSubsidy(kw, companyDefaults.subsidy),
    extraDisclaimers: subsidyRequested
      ? [companyDefaults.subsidy.eligibilityDisclaimer]
      : [],
  });
}

/**
 * Pure Commercial & Industrial Solar Calculation Path.
 * Always enforces 0 PM Surya Ghar central subsidy.
 */
export function calculateCommercialSolar(
  input: CommercialCalculationInput,
  companyDefaults: CommercialCalculatorDefaults = DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
): SolarCalculationResult {
  const energyTariffPerKwh =
    input.energyTariffPerKwh !== undefined && input.energyTariffPerKwh !== null
      ? toNonNegative(input.energyTariffPerKwh, companyDefaults.energyTariffPerKwh)
      : companyDefaults.energyTariffPerKwh;

  const exportTariffPerKwh = toNonNegative(
    input.exportTariffPerKwh,
    companyDefaults.exportTariffPerKwh
  );
  const generationFactor = toPositiveOrDefault(
    input.generationFactorKwhPerKwMonth,
    companyDefaults.generationFactorKwhPerKwMonth
  );
  const costPerKwInr = toNonNegative(
    input.costPerKwInr,
    companyDefaults.costPerKwInr
  );

  const defaultAreaForRoof =
    input.roofType && companyDefaults.roofAreaByTypeSqftPerKw[input.roofType]
      ? companyDefaults.roofAreaByTypeSqftPerKw[input.roofType]
      : companyDefaults.roofAreaPerKwSqft;

  const roofAreaPerKwSqft = toPositiveOrDefault(
    input.roofAreaPerKwSqft,
    defaultAreaForRoof
  );
  const panelWattageW = toPositiveOrDefault(
    input.panelWattageW,
    companyDefaults.panelWattageW
  );
  const stepKw = toPositiveOrDefault(input.stepKw, companyDefaults.stepKw);
  const minSystemKw = toNonNegative(
    input.minSystemKw,
    companyDefaults.minSystemKw
  );
  const maxSystemKw = Math.max(
    minSystemKw,
    toPositiveOrDefault(input.maxSystemKw, companyDefaults.maxSystemKw)
  );
  const selfConsumptionRatioPct = clampNumber(
    input.selfConsumptionRatioPct !== undefined &&
      input.selfConsumptionRatioPct !== null &&
      Number.isFinite(input.selfConsumptionRatioPct)
      ? input.selfConsumptionRatioPct
      : companyDefaults.defaultSelfConsumptionPct,
    0,
    100
  );
  const annualDegradationPct = clampNumber(
    toNonNegative(
      input.annualDegradationPct,
      companyDefaults.annualDegradationPct
    ),
    0,
    5
  );

  // Commercial supports monthly kWh and/or bill; prefers kWh when provided unless bill mode explicit.
  const hasExplicitKwh =
    input.monthlyConsumptionKwh !== null &&
    input.monthlyConsumptionKwh !== undefined &&
    Number.isFinite(input.monthlyConsumptionKwh);

  const resolvedMode: ConsumptionInputMode =
    input.inputMode ?? (hasExplicitKwh ? "kwh" : "bill");

  const consumption = resolveConsumption({
    inputMode: resolvedMode,
    monthlyBillInr: input.monthlyBillInr,
    monthlyConsumptionKwh: input.monthlyConsumptionKwh,
    monthlyFixedOrDemandChargeInr: input.monthlyFixedDemandChargeInr,
    energyTariffPerKwh,
  });

  const assumptions: AppliedCalculationAssumptions = {
    segment: "commercial",
    inputModeResolved: consumption.inputModeResolved,
    energyTariffPerKwh,
    exportTariffPerKwh,
    generationFactorKwhPerKwMonth: generationFactor,
    costPerKwInr,
    roofAreaPerKwSqft,
    panelWattageW,
    minSystemKw,
    maxSystemKw,
    stepKw,
    annualDegradationPct,
    selfConsumptionRatioPct,
    subsidyRequested: false,
    subsidyEligible: false,
    isProvisionalBenchmark: true,
  };

  return runCoreCalculation({
    segment: "commercial",
    consumption,
    assumptions,
    manualCapacityKw: toOptionalPositive(input.manualCapacityKw),
    availableRoofAreaSqft: toOptionalNonNegative(input.availableRoofAreaSqft),
    sanctionedLoadKw: toOptionalNonNegative(
      input.contractDemandOrSanctionedLoadKw
    ),
    dcToAcRatio: companyDefaults.dcToAcRatio,
    co2KgPerKwh: companyDefaults.co2KgPerKwh,
    co2KgPerTreePerYear: companyDefaults.co2KgPerTreePerYear,
    subsidyAmountFn: () => 0,
    extraDisclaimers: [
      "Commercial and industrial rooftop installations are ineligible for residential PM Surya Ghar central subsidy (₹0 subsidy applied).",
    ],
  });
}

/**
 * Unified dispatcher supporting both residential and commercial solar assessments.
 */
export function calculateSolarAssessment(
  input: SolarCalculationInput
): SolarCalculationResult {
  if (input.segment === "commercial") {
    return calculateCommercialSolar(input);
  }
  return calculateResidentialSolar(input);
}
