export type CalculatorSegment = "residential" | "commercial";

export type ConsumptionInputMode = "bill" | "kwh";

export type CommercialRoofType =
  | "rcc_flat"
  | "tin_shed"
  | "ground_mount"
  | "carport"
  | "other";

export interface PmSuryaGharSubsidyConfig {
  schemeName: string;
  tier1CapKw: number;
  tier1RatePerKwInr: number;
  tier2CapKw: number;
  tier2RatePerKwInr: number;
  maxCentralSubsidyInr: number;
  eligibilityDisclaimer: string;
}

export interface ResidentialCalculatorDefaults {
  segment: "residential";
  energyTariffPerKwh: number;
  generationFactorKwhPerKwMonth: number;
  costPerKwInr: number;
  roofAreaPerKwSqft: number;
  panelWattageW: number;
  minSystemKw: number;
  maxSystemKw: number;
  stepKw: number;
  annualDegradationPct: number;
  exportTariffPerKwh: number;
  co2KgPerKwh: number;
  co2KgPerTreePerYear: number;
  subsidy: PmSuryaGharSubsidyConfig;
}

export interface CommercialCalculatorDefaults {
  segment: "commercial";
  energyTariffPerKwh: number;
  generationFactorKwhPerKwMonth: number;
  costPerKwInr: number;
  roofAreaPerKwSqft: number;
  roofAreaByTypeSqftPerKw: Record<CommercialRoofType, number>;
  panelWattageW: number;
  minSystemKw: number;
  maxSystemKw: number;
  stepKw: number;
  defaultSelfConsumptionPct: number;
  annualDegradationPct: number;
  exportTariffPerKwh: number;
  dcToAcRatio: number;
  co2KgPerKwh: number;
  co2KgPerTreePerYear: number;
}

export interface ResidentialCalculationInput {
  segment: "residential";
  inputMode?: ConsumptionInputMode;
  monthlyBillInr?: number | null;
  monthlyConsumptionKwh?: number | null;
  energyTariffPerKwh?: number | null;
  monthlyFixedChargeInr?: number | null;
  manualCapacityKw?: number | null;
  availableRoofAreaSqft?: number | null;
  sanctionedLoadKw?: number | null;
  panelWattageW?: number | null;
  generationFactorKwhPerKwMonth?: number | null;
  costPerKwInr?: number | null;
  roofAreaPerKwSqft?: number | null;
  minSystemKw?: number | null;
  maxSystemKw?: number | null;
  stepKw?: number | null;
  applyPmSuryaGharSubsidy?: boolean;
  exportTariffPerKwh?: number | null;
  annualDegradationPct?: number | null;
}

export interface CommercialCalculationInput {
  segment: "commercial";
  inputMode?: ConsumptionInputMode;
  monthlyBillInr?: number | null;
  monthlyConsumptionKwh?: number | null;
  energyTariffPerKwh?: number | null;
  monthlyFixedDemandChargeInr?: number | null;
  contractDemandOrSanctionedLoadKw?: number | null;
  roofType?: CommercialRoofType;
  availableRoofAreaSqft?: number | null;
  manualCapacityKw?: number | null;
  minSystemKw?: number | null;
  maxSystemKw?: number | null;
  stepKw?: number | null;
  selfConsumptionRatioPct?: number | null;
  exportTariffPerKwh?: number | null;
  panelWattageW?: number | null;
  generationFactorKwhPerKwMonth?: number | null;
  costPerKwInr?: number | null;
  roofAreaPerKwSqft?: number | null;
  annualDegradationPct?: number | null;
}

export type SolarCalculationInput =
  | ResidentialCalculationInput
  | CommercialCalculationInput;

export interface YearlySolarProjection {
  year: number;
  degradationFactor: number;
  annualGenerationKwh: number;
  selfConsumedKwh: number;
  exportedKwh: number;
  annualEnergySavingsInr: number;
  cumulativeSavingsInr: number;
  cumulativeGridEnergySpendWithoutSolarInr: number;
  cumulativeNetPositionInr: number;
  isBreakEven: boolean;
}

export type CalculatorWarningCode =
  | "ROOF_AREA_CONSTRAINED"
  | "MANUAL_EXCEEDS_ROOF_AREA"
  | "EXCEEDS_SANCTIONED_LOAD"
  | "CAPACITY_OUTSIDE_CONFIGURED_LIMITS"
  | "ZERO_CONSUMPTION_INPUT"
  | "NO_SAVINGS_GENERATED"
  | "PAYBACK_EXCEEDS_25_YEARS"
  | "ZERO_EXPORT_CREDIT_APPLIED"
  | "EXPORT_TARIFF_DISCOM_VERIFY"
  | "COMMERCIAL_SELF_CONSUMPTION_ASSUMPTION"
  | "MISSING_SITE_SURVEY_DATA"
  | "SUBSIDY_ELIGIBILITY_UNCONFIRMED";

export interface CalculatorWarning {
  code: CalculatorWarningCode;
  severity?: "warning" | "info";
  message: string;
}

export interface AppliedCalculationAssumptions {
  segment: CalculatorSegment;
  inputModeResolved: ConsumptionInputMode;
  energyTariffPerKwh: number;
  exportTariffPerKwh: number;
  generationFactorKwhPerKwMonth: number;
  costPerKwInr: number;
  roofAreaPerKwSqft: number;
  panelWattageW: number;
  minSystemKw: number;
  maxSystemKw: number;
  stepKw: number;
  annualDegradationPct: number;
  selfConsumptionRatioPct: number | null;
  subsidyRequested: boolean;
  subsidyEligible: boolean;
  isProvisionalBenchmark: true;
}

export interface SolarCalculationResult {
  segment: CalculatorSegment;
  assumptions: AppliedCalculationAssumptions;
  consumption: {
    monthlyBillInr: number;
    monthlyFixedOrDemandChargeInr: number;
    monthlyBillableEnergySpendInr: number;
    estimatedMonthlyConsumptionKwh: number;
    annualConsumptionKwh: number;
  };
  sizing: {
    uncappedRecommendedKw: number;
    roofMaxCapacityKw: number | null;
    recommendedSystemKw: number;
    isManualOverride: boolean;
    isRoofConstrained: boolean;
    exceedsSanctionedLoad: boolean;
    sanctionedLoadKw: number | null;
    estimatedPanelCount: number;
    estimatedInverterKw: number;
    requiredRoofAreaSqft: number;
    availableRoofAreaSqft: number | null;
  };
  generation: {
    monthlyGenerationYear1Kwh: number;
    annualGenerationYear1Kwh: number;
    year1SelfConsumedOrOffsetKwh: number;
    year1ExportedOrSurplusKwh: number;
    lifetime25YearGenerationKwh: number;
  };
  financials: {
    grossCostInr: number;
    subsidyInr: number;
    netCostInr: number;
    year1AnnualSavingsInr: number;
    fiveYearSavingsInr: number;
    twentyFiveYearSavingsInr: number;
    twentyFiveYearNetGainInr: number;
    breaksEvenWithin25Years: boolean;
    paybackYears: number | null;
  };
  environment: {
    year1Co2SavedKg: number;
    lifetime25YearCo2SavedTonnes: number;
    equivalentTreesYear1: number;
  };
  timeline: YearlySolarProjection[];
  warnings: CalculatorWarning[];
  disclaimers: string[];
}
