import {
  calculateCommercialSolar,
  calculateResidentialSolar,
} from "@/lib/calculator/engine";
import type {
  CalculatorSegment,
  CommercialCalculationInput,
  CommercialCalculatorDefaults,
  CommercialRoofType,
  ConsumptionInputMode,
  ResidentialCalculationInput,
  ResidentialCalculatorDefaults,
  SolarCalculationResult,
} from "@/lib/calculator/types";
import type { BusinessType } from "@/lib/permissions/roles";
import {
  commercialCalculationInputSchema,
  residentialCalculationInputSchema,
} from "@/schemas/calculator";

export interface ResidentialFormValues {
  inputMode: ConsumptionInputMode;
  monthlyBillInr: string;
  monthlyConsumptionKwh: string;
  energyTariffPerKwh: string;
  monthlyFixedChargeInr: string;
  availableRoofAreaSqft: string;
  sanctionedLoadKw: string;
  panelWattageW: string;
  manualCapacityKw: string;
  exportTariffPerKwh: string;
  applyPmSuryaGharSubsidy: boolean;
}

export interface CommercialFormValues {
  inputMode: ConsumptionInputMode;
  monthlyConsumptionKwh: string;
  monthlyBillInr: string;
  energyTariffPerKwh: string;
  monthlyFixedDemandChargeInr: string;
  contractDemandOrSanctionedLoadKw: string;
  roofType: CommercialRoofType;
  availableRoofAreaSqft: string;
  selfConsumptionRatioPct: string;
  exportTariffPerKwh: string;
  panelWattageW: string;
  manualCapacityKw: string;
}

export interface CalculatorEvaluationResult<TInput> {
  status: "incomplete" | "invalid" | "valid";
  fieldErrors: Record<string, string>;
  result: SolarCalculationResult | null;
  parsedInput: TInput | null;
}

export function resolveAvailableSegments(
  businessType: BusinessType
): CalculatorSegment[] {
  if (businessType === "residential") {
    return ["residential"];
  }
  if (businessType === "commercial") {
    return ["commercial"];
  }
  return ["residential", "commercial"];
}

export function resolveInitialSegment(
  businessType: BusinessType,
  requestedSegment?: string | null
): CalculatorSegment {
  if (businessType === "residential") {
    return "residential";
  }
  if (businessType === "commercial") {
    return "commercial";
  }
  return requestedSegment === "commercial" ? "commercial" : "residential";
}

export function createInitialResidentialFormValues(
  defaults: ResidentialCalculatorDefaults
): ResidentialFormValues {
  return {
    inputMode: "bill",
    monthlyBillInr: "",
    monthlyConsumptionKwh: "",
    energyTariffPerKwh: String(defaults.energyTariffPerKwh),
    monthlyFixedChargeInr: "0",
    availableRoofAreaSqft: "",
    sanctionedLoadKw: "",
    panelWattageW: String(defaults.panelWattageW),
    manualCapacityKw: "",
    exportTariffPerKwh: String(defaults.exportTariffPerKwh),
    applyPmSuryaGharSubsidy: true,
  };
}

export function createInitialCommercialFormValues(
  defaults: CommercialCalculatorDefaults
): CommercialFormValues {
  return {
    inputMode: "kwh",
    monthlyConsumptionKwh: "",
    monthlyBillInr: "",
    energyTariffPerKwh: String(defaults.energyTariffPerKwh),
    monthlyFixedDemandChargeInr: "0",
    contractDemandOrSanctionedLoadKw: "",
    roofType: "tin_shed",
    availableRoofAreaSqft: "",
    selfConsumptionRatioPct: String(defaults.defaultSelfConsumptionPct),
    exportTariffPerKwh: String(defaults.exportTariffPerKwh),
    panelWattageW: String(defaults.panelWattageW),
    manualCapacityKw: "",
  };
}

function parseOptionalNumericField(
  raw: string,
  fieldKey: string,
  fieldErrors: Record<string, string>
): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return null;
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    fieldErrors[fieldKey] = "Enter a valid number.";
    return null;
  }

  return parsed;
}

function parseRequiredNumericField(
  raw: string,
  fieldKey: string,
  label: string,
  fieldErrors: Record<string, string>
): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") {
    fieldErrors[fieldKey] = `${label} is required.`;
    return null;
  }

  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    fieldErrors[fieldKey] = "Enter a valid number.";
    return null;
  }

  return parsed;
}

export function evaluateResidentialForm(
  values: ResidentialFormValues,
  defaults: ResidentialCalculatorDefaults
): CalculatorEvaluationResult<ResidentialCalculationInput> {
  const fieldErrors: Record<string, string> = {};

  const monthlyBillInr = parseOptionalNumericField(
    values.monthlyBillInr,
    "monthlyBillInr",
    fieldErrors
  );
  const monthlyConsumptionKwh = parseOptionalNumericField(
    values.monthlyConsumptionKwh,
    "monthlyConsumptionKwh",
    fieldErrors
  );
  const energyTariffPerKwh = parseRequiredNumericField(
    values.energyTariffPerKwh,
    "energyTariffPerKwh",
    "Energy tariff",
    fieldErrors
  );
  const monthlyFixedChargeInr = parseOptionalNumericField(
    values.monthlyFixedChargeInr,
    "monthlyFixedChargeInr",
    fieldErrors
  );
  const availableRoofAreaSqft = parseOptionalNumericField(
    values.availableRoofAreaSqft,
    "availableRoofAreaSqft",
    fieldErrors
  );
  const sanctionedLoadKw = parseOptionalNumericField(
    values.sanctionedLoadKw,
    "sanctionedLoadKw",
    fieldErrors
  );
  const panelWattageW = parseRequiredNumericField(
    values.panelWattageW,
    "panelWattageW",
    "Panel wattage",
    fieldErrors
  );
  const manualCapacityKw = parseOptionalNumericField(
    values.manualCapacityKw,
    "manualCapacityKw",
    fieldErrors
  );
  const exportTariffPerKwh = parseRequiredNumericField(
    values.exportTariffPerKwh,
    "exportTariffPerKwh",
    "Export credit rate",
    fieldErrors
  );

  if (Object.keys(fieldErrors).length > 0) {
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const primaryFieldKey =
    values.inputMode === "bill" ? "monthlyBillInr" : "monthlyConsumptionKwh";
  const primaryValue =
    values.inputMode === "bill" ? monthlyBillInr : monthlyConsumptionKwh;

  if (primaryValue === null && manualCapacityKw === null) {
    return {
      status: "incomplete",
      fieldErrors: {},
      result: null,
      parsedInput: null,
    };
  }

  if (
    primaryValue !== null &&
    primaryValue === 0 &&
    (manualCapacityKw === null || manualCapacityKw <= 0)
  ) {
    fieldErrors[primaryFieldKey] =
      values.inputMode === "bill"
        ? "Enter a monthly electricity bill greater than ₹0 or specify a capacity override."
        : "Enter monthly consumption greater than 0 kWh or specify a capacity override.";
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  if (
    values.inputMode === "bill" &&
    energyTariffPerKwh !== null &&
    energyTariffPerKwh <= 0 &&
    manualCapacityKw === null
  ) {
    fieldErrors.energyTariffPerKwh =
      "Energy tariff must be greater than ₹0/kWh to calculate usage from a bill.";
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const candidate: ResidentialCalculationInput = {
    segment: "residential",
    inputMode: values.inputMode,
    monthlyBillInr,
    monthlyConsumptionKwh,
    energyTariffPerKwh,
    monthlyFixedChargeInr,
    availableRoofAreaSqft,
    sanctionedLoadKw,
    panelWattageW,
    manualCapacityKw,
    exportTariffPerKwh,
    applyPmSuryaGharSubsidy: values.applyPmSuryaGharSubsidy,
  };

  const parsed = residentialCalculationInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      if (!fieldErrors[key]) {
        fieldErrors[key] = issue.message;
      }
    }
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const result = calculateResidentialSolar(parsed.data, defaults);
  return {
    status: "valid",
    fieldErrors: {},
    result,
    parsedInput: parsed.data,
  };
}

export function evaluateCommercialForm(
  values: CommercialFormValues,
  defaults: CommercialCalculatorDefaults
): CalculatorEvaluationResult<CommercialCalculationInput> {
  const fieldErrors: Record<string, string> = {};

  const monthlyConsumptionKwh = parseOptionalNumericField(
    values.monthlyConsumptionKwh,
    "monthlyConsumptionKwh",
    fieldErrors
  );
  const monthlyBillInr = parseOptionalNumericField(
    values.monthlyBillInr,
    "monthlyBillInr",
    fieldErrors
  );
  const energyTariffPerKwh = parseRequiredNumericField(
    values.energyTariffPerKwh,
    "energyTariffPerKwh",
    "Energy tariff",
    fieldErrors
  );
  const monthlyFixedDemandChargeInr = parseOptionalNumericField(
    values.monthlyFixedDemandChargeInr,
    "monthlyFixedDemandChargeInr",
    fieldErrors
  );
  const contractDemandOrSanctionedLoadKw = parseOptionalNumericField(
    values.contractDemandOrSanctionedLoadKw,
    "contractDemandOrSanctionedLoadKw",
    fieldErrors
  );
  const availableRoofAreaSqft = parseOptionalNumericField(
    values.availableRoofAreaSqft,
    "availableRoofAreaSqft",
    fieldErrors
  );
  const selfConsumptionRatioPct = parseRequiredNumericField(
    values.selfConsumptionRatioPct,
    "selfConsumptionRatioPct",
    "Self-consumption %",
    fieldErrors
  );
  const exportTariffPerKwh = parseRequiredNumericField(
    values.exportTariffPerKwh,
    "exportTariffPerKwh",
    "Export credit rate",
    fieldErrors
  );
  const panelWattageW = parseRequiredNumericField(
    values.panelWattageW,
    "panelWattageW",
    "Panel wattage",
    fieldErrors
  );
  const manualCapacityKw = parseOptionalNumericField(
    values.manualCapacityKw,
    "manualCapacityKw",
    fieldErrors
  );

  if (Object.keys(fieldErrors).length > 0) {
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const primaryFieldKey =
    values.inputMode === "kwh" ? "monthlyConsumptionKwh" : "monthlyBillInr";
  const primaryValue =
    values.inputMode === "kwh" ? monthlyConsumptionKwh : monthlyBillInr;

  if (primaryValue === null && manualCapacityKw === null) {
    return {
      status: "incomplete",
      fieldErrors: {},
      result: null,
      parsedInput: null,
    };
  }

  if (
    primaryValue !== null &&
    primaryValue === 0 &&
    (manualCapacityKw === null || manualCapacityKw <= 0)
  ) {
    fieldErrors[primaryFieldKey] =
      values.inputMode === "kwh"
        ? "Enter monthly consumption greater than 0 kWh or specify a capacity override."
        : "Enter a monthly bill greater than ₹0 or specify a capacity override.";
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  if (
    values.inputMode === "bill" &&
    energyTariffPerKwh !== null &&
    energyTariffPerKwh <= 0 &&
    manualCapacityKw === null
  ) {
    fieldErrors.energyTariffPerKwh =
      "Energy tariff must be greater than ₹0/kWh to calculate usage from a bill.";
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const candidate: CommercialCalculationInput = {
    segment: "commercial",
    inputMode: values.inputMode,
    monthlyConsumptionKwh,
    monthlyBillInr,
    energyTariffPerKwh,
    monthlyFixedDemandChargeInr,
    contractDemandOrSanctionedLoadKw,
    roofType: values.roofType,
    availableRoofAreaSqft,
    selfConsumptionRatioPct,
    exportTariffPerKwh,
    panelWattageW,
    manualCapacityKw,
  };

  const parsed = commercialCalculationInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      if (!fieldErrors[key]) {
        fieldErrors[key] = issue.message;
      }
    }
    return {
      status: "invalid",
      fieldErrors,
      result: null,
      parsedInput: null,
    };
  }

  const result = calculateCommercialSolar(parsed.data, defaults);
  return {
    status: "valid",
    fieldErrors: {},
    result,
    parsedInput: parsed.data,
  };
}
