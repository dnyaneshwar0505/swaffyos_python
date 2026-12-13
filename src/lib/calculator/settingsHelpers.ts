import { DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG } from "@/lib/calculator/defaults";
import type {
  CommercialCalculatorDefaults,
  ResidentialCalculatorDefaults,
} from "@/lib/calculator/types";
import {
  commercialDefaultsSchema,
  residentialDefaultsSchema,
  type CommercialDefaultsConfigInput,
  type ResidentialDefaultsConfigInput,
} from "@/schemas/calculator";

export interface ResidentialDefaultsFormValues {
  energyTariffPerKwh: string;
  generationFactorKwhPerKwMonth: string;
  costPerKwInr: string;
  roofAreaPerKwSqft: string;
  panelWattageW: string;
  minSystemKw: string;
  maxSystemKw: string;
  stepKw: string;
  annualDegradationPct: string;
  exportTariffPerKwh: string;
  tier1CapKw: string;
  tier1RatePerKwInr: string;
  tier2CapKw: string;
  tier2RatePerKwInr: string;
  maxCentralSubsidyInr: string;
  eligibilityDisclaimer: string;
}

export interface CommercialDefaultsFormValues {
  energyTariffPerKwh: string;
  generationFactorKwhPerKwMonth: string;
  costPerKwInr: string;
  roofAreaPerKwSqft: string;
  panelWattageW: string;
  minSystemKw: string;
  maxSystemKw: string;
  stepKw: string;
  defaultSelfConsumptionPct: string;
  annualDegradationPct: string;
  exportTariffPerKwh: string;
}

export function createResidentialDefaultsFormValues(
  defaults: ResidentialCalculatorDefaults
): ResidentialDefaultsFormValues {
  return {
    energyTariffPerKwh: String(defaults.energyTariffPerKwh),
    generationFactorKwhPerKwMonth: String(
      defaults.generationFactorKwhPerKwMonth
    ),
    costPerKwInr: String(defaults.costPerKwInr),
    roofAreaPerKwSqft: String(defaults.roofAreaPerKwSqft),
    panelWattageW: String(defaults.panelWattageW),
    minSystemKw: String(defaults.minSystemKw),
    maxSystemKw: String(defaults.maxSystemKw),
    stepKw: String(defaults.stepKw),
    annualDegradationPct: String(defaults.annualDegradationPct),
    exportTariffPerKwh: String(defaults.exportTariffPerKwh),
    tier1CapKw: String(defaults.subsidy.tier1CapKw),
    tier1RatePerKwInr: String(defaults.subsidy.tier1RatePerKwInr),
    tier2CapKw: String(defaults.subsidy.tier2CapKw),
    tier2RatePerKwInr: String(defaults.subsidy.tier2RatePerKwInr),
    maxCentralSubsidyInr: String(defaults.subsidy.maxCentralSubsidyInr),
    eligibilityDisclaimer: defaults.subsidy.eligibilityDisclaimer,
  };
}

export function createCommercialDefaultsFormValues(
  defaults: CommercialCalculatorDefaults
): CommercialDefaultsFormValues {
  return {
    energyTariffPerKwh: String(defaults.energyTariffPerKwh),
    generationFactorKwhPerKwMonth: String(
      defaults.generationFactorKwhPerKwMonth
    ),
    costPerKwInr: String(defaults.costPerKwInr),
    roofAreaPerKwSqft: String(defaults.roofAreaPerKwSqft),
    panelWattageW: String(defaults.panelWattageW),
    minSystemKw: String(defaults.minSystemKw),
    maxSystemKw: String(defaults.maxSystemKw),
    stepKw: String(defaults.stepKw),
    defaultSelfConsumptionPct: String(defaults.defaultSelfConsumptionPct),
    annualDegradationPct: String(defaults.annualDegradationPct),
    exportTariffPerKwh: String(defaults.exportTariffPerKwh),
  };
}

function parseRequiredNumber(
  raw: string,
  key: string,
  label: string,
  errors: Record<string, string>
): number {
  const trimmed = raw.trim();
  if (trimmed === "") {
    errors[key] = `${label} is required.`;
    return Number.NaN;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    errors[key] = `${label} must be a valid number.`;
    return Number.NaN;
  }
  return num;
}

export function validateResidentialDefaultsForm(
  values: ResidentialDefaultsFormValues
):
  | { ok: true; data: ResidentialDefaultsConfigInput }
  | { ok: false; fieldErrors: Record<string, string>; message: string } {
  const fieldErrors: Record<string, string> = {};

  const candidate = {
    energyTariffPerKwh: parseRequiredNumber(
      values.energyTariffPerKwh,
      "energyTariffPerKwh",
      "Electricity tariff",
      fieldErrors
    ),
    generationFactorKwhPerKwMonth: parseRequiredNumber(
      values.generationFactorKwhPerKwMonth,
      "generationFactorKwhPerKwMonth",
      "Monthly generation per kW",
      fieldErrors
    ),
    costPerKwInr: parseRequiredNumber(
      values.costPerKwInr,
      "costPerKwInr",
      "Installation cost per kW",
      fieldErrors
    ),
    roofAreaPerKwSqft: parseRequiredNumber(
      values.roofAreaPerKwSqft,
      "roofAreaPerKwSqft",
      "Roof area per kW",
      fieldErrors
    ),
    panelWattageW: parseRequiredNumber(
      values.panelWattageW,
      "panelWattageW",
      "Default panel wattage",
      fieldErrors
    ),
    minSystemKw: parseRequiredNumber(
      values.minSystemKw,
      "minSystemKw",
      "Minimum capacity",
      fieldErrors
    ),
    maxSystemKw: parseRequiredNumber(
      values.maxSystemKw,
      "maxSystemKw",
      "Maximum capacity",
      fieldErrors
    ),
    stepKw: parseRequiredNumber(
      values.stepKw,
      "stepKw",
      "Capacity increment",
      fieldErrors
    ),
    annualDegradationPct: parseRequiredNumber(
      values.annualDegradationPct,
      "annualDegradationPct",
      "Annual degradation",
      fieldErrors
    ),
    exportTariffPerKwh: parseRequiredNumber(
      values.exportTariffPerKwh,
      "exportTariffPerKwh",
      "Export credit",
      fieldErrors
    ),
    subsidy: {
      tier1CapKw: parseRequiredNumber(
        values.tier1CapKw,
        "subsidy.tier1CapKw",
        "Tier 1 capacity cap",
        fieldErrors
      ),
      tier1RatePerKwInr: parseRequiredNumber(
        values.tier1RatePerKwInr,
        "subsidy.tier1RatePerKwInr",
        "Tier 1 rate",
        fieldErrors
      ),
      tier2CapKw: parseRequiredNumber(
        values.tier2CapKw,
        "subsidy.tier2CapKw",
        "Tier 2 capacity cap",
        fieldErrors
      ),
      tier2RatePerKwInr: parseRequiredNumber(
        values.tier2RatePerKwInr,
        "subsidy.tier2RatePerKwInr",
        "Tier 2 rate",
        fieldErrors
      ),
      maxCentralSubsidyInr: parseRequiredNumber(
        values.maxCentralSubsidyInr,
        "subsidy.maxCentralSubsidyInr",
        "Maximum central subsidy",
        fieldErrors
      ),
      eligibilityDisclaimer:
        values.eligibilityDisclaimer.trim() ||
        DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.eligibilityDisclaimer,
    },
  };

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      fieldErrors,
      message: "Please fix highlighted invalid or empty numeric fields.",
    };
  }

  const parsed = residentialDefaultsSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const pathKey = issue.path.join(".");
      if (pathKey && !fieldErrors[pathKey]) {
        fieldErrors[pathKey] = issue.message;
      }
    }
    return {
      ok: false,
      fieldErrors,
      message:
        parsed.error.issues[0]?.message ??
        "Residential calculator defaults contain out-of-range values.",
    };
  }

  return { ok: true, data: parsed.data };
}

export function validateCommercialDefaultsForm(
  values: CommercialDefaultsFormValues
):
  | { ok: true; data: CommercialDefaultsConfigInput }
  | { ok: false; fieldErrors: Record<string, string>; message: string } {
  const fieldErrors: Record<string, string> = {};

  const candidate = {
    energyTariffPerKwh: parseRequiredNumber(
      values.energyTariffPerKwh,
      "energyTariffPerKwh",
      "Electricity tariff",
      fieldErrors
    ),
    generationFactorKwhPerKwMonth: parseRequiredNumber(
      values.generationFactorKwhPerKwMonth,
      "generationFactorKwhPerKwMonth",
      "Monthly generation per kW",
      fieldErrors
    ),
    costPerKwInr: parseRequiredNumber(
      values.costPerKwInr,
      "costPerKwInr",
      "Installation cost per kW",
      fieldErrors
    ),
    roofAreaPerKwSqft: parseRequiredNumber(
      values.roofAreaPerKwSqft,
      "roofAreaPerKwSqft",
      "Roof area per kW",
      fieldErrors
    ),
    panelWattageW: parseRequiredNumber(
      values.panelWattageW,
      "panelWattageW",
      "Default panel wattage",
      fieldErrors
    ),
    minSystemKw: parseRequiredNumber(
      values.minSystemKw,
      "minSystemKw",
      "Minimum capacity",
      fieldErrors
    ),
    maxSystemKw: parseRequiredNumber(
      values.maxSystemKw,
      "maxSystemKw",
      "Maximum capacity",
      fieldErrors
    ),
    stepKw: parseRequiredNumber(
      values.stepKw,
      "stepKw",
      "Capacity increment",
      fieldErrors
    ),
    defaultSelfConsumptionPct: parseRequiredNumber(
      values.defaultSelfConsumptionPct,
      "defaultSelfConsumptionPct",
      "Default self-consumption",
      fieldErrors
    ),
    annualDegradationPct: parseRequiredNumber(
      values.annualDegradationPct,
      "annualDegradationPct",
      "Annual degradation",
      fieldErrors
    ),
    exportTariffPerKwh: parseRequiredNumber(
      values.exportTariffPerKwh,
      "exportTariffPerKwh",
      "Export credit",
      fieldErrors
    ),
  };

  if (Object.keys(fieldErrors).length > 0) {
    return {
      ok: false,
      fieldErrors,
      message: "Please fix highlighted invalid or empty numeric fields.",
    };
  }

  const parsed = commercialDefaultsSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const pathKey = issue.path.join(".");
      if (pathKey && !fieldErrors[pathKey]) {
        fieldErrors[pathKey] = issue.message;
      }
    }
    return {
      ok: false,
      fieldErrors,
      message:
        parsed.error.issues[0]?.message ??
        "Commercial calculator defaults contain out-of-range values.",
    };
  }

  return { ok: true, data: parsed.data };
}
