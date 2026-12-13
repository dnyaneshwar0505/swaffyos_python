import { z } from "zod";
import type {
  CommercialCalculatorDefaults,
  ResidentialCalculatorDefaults,
} from "@/lib/calculator/types";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import type { Json } from "@/types/database";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nullablePositiveNumber = (max: number, label: string) =>
  z
    .number()
    .finite(`${label} must be finite.`)
    .positive(`${label} must be greater than 0.`)
    .max(max, `${label} exceeds allowed maximum.`)
    .nullable()
    .optional();

const nullableNonNegativeNumber = (max: number, label: string) =>
  z
    .number()
    .finite(`${label} must be finite.`)
    .min(0, `${label} cannot be negative.`)
    .max(max, `${label} exceeds allowed maximum.`)
    .nullable()
    .optional();

const nullableBoundedNumber = (min: number, max: number, label: string) =>
  z
    .number()
    .finite(`${label} must be finite.`)
    .min(min, `${label} must be at least ${min}.`)
    .max(max, `${label} exceeds allowed maximum (${max}).`)
    .nullable()
    .optional();

export const residentialCalculationInputSchema = z
  .object({
    segment: z.literal("residential"),
    inputMode: z.enum(["bill", "kwh"]).optional(),
    monthlyBillInr: nullableNonNegativeNumber(10000000, "Monthly bill"),
    monthlyConsumptionKwh: nullableNonNegativeNumber(1000000, "Monthly consumption"),
    energyTariffPerKwh: nullableNonNegativeNumber(100, "Energy tariff"),
    monthlyFixedChargeInr: nullableNonNegativeNumber(100000, "Fixed charge"),
    manualCapacityKw: nullablePositiveNumber(100, "Manual capacity override"),
    availableRoofAreaSqft: nullableNonNegativeNumber(1000000, "Available roof area"),
    sanctionedLoadKw: nullableNonNegativeNumber(1000, "Sanctioned load"),
    panelWattageW: nullableBoundedNumber(100, 2000, "Panel wattage"),
    generationFactorKwhPerKwMonth: nullableBoundedNumber(
      30,
      300,
      "Generation factor"
    ),
    costPerKwInr: nullableNonNegativeNumber(500000, "Cost per kW"),
    roofAreaPerKwSqft: nullableBoundedNumber(20, 500, "Roof area per kW"),
    minSystemKw: nullableNonNegativeNumber(50, "Min system kW"),
    maxSystemKw: nullablePositiveNumber(100, "Max system kW"),
    stepKw: nullableBoundedNumber(0.1, 10, "Step kW"),
    applyPmSuryaGharSubsidy: z.boolean().optional(),
    exportTariffPerKwh: nullableNonNegativeNumber(50, "Export tariff"),
    annualDegradationPct: nullableNonNegativeNumber(5, "Annual degradation %"),
  })
  .refine(
    (val) =>
      val.minSystemKw == null ||
      val.maxSystemKw == null ||
      val.maxSystemKw >= val.minSystemKw,
    {
      message: "Max system capacity must be >= min system capacity.",
      path: ["maxSystemKw"],
    }
  );

export const commercialCalculationInputSchema = z
  .object({
    segment: z.literal("commercial"),
    inputMode: z.enum(["bill", "kwh"]).optional(),
    monthlyBillInr: nullableNonNegativeNumber(100000000, "Monthly bill"),
    monthlyConsumptionKwh: nullableNonNegativeNumber(10000000, "Monthly consumption"),
    energyTariffPerKwh: nullableNonNegativeNumber(100, "Energy tariff"),
    monthlyFixedDemandChargeInr: nullableNonNegativeNumber(
      50000000,
      "Fixed/demand charge"
    ),
    contractDemandOrSanctionedLoadKw: nullableNonNegativeNumber(
      50000,
      "Contract demand"
    ),
    roofType: z
      .enum(["rcc_flat", "tin_shed", "ground_mount", "carport", "other"])
      .optional(),
    availableRoofAreaSqft: nullableNonNegativeNumber(10000000, "Available roof area"),
    manualCapacityKw: nullablePositiveNumber(10000, "Manual capacity override"),
    minSystemKw: nullableNonNegativeNumber(1000, "Min system kW"),
    maxSystemKw: nullablePositiveNumber(10000, "Max system kW"),
    stepKw: nullableBoundedNumber(0.5, 100, "Step kW"),
    selfConsumptionRatioPct: nullableNonNegativeNumber(100, "Self-consumption %"),
    exportTariffPerKwh: nullableNonNegativeNumber(50, "Export tariff"),
    panelWattageW: nullableBoundedNumber(100, 2000, "Panel wattage"),
    generationFactorKwhPerKwMonth: nullableBoundedNumber(
      30,
      300,
      "Generation factor"
    ),
    costPerKwInr: nullableNonNegativeNumber(500000, "Cost per kW"),
    roofAreaPerKwSqft: nullableBoundedNumber(20, 500, "Roof area per kW"),
    annualDegradationPct: nullableNonNegativeNumber(5, "Annual degradation %"),
  })
  .refine(
    (val) =>
      val.minSystemKw == null ||
      val.maxSystemKw == null ||
      val.maxSystemKw >= val.minSystemKw,
    {
      message: "Max system capacity must be >= min system capacity.",
      path: ["maxSystemKw"],
    }
  );

export const saveSolarCalculationSchema = z.object({
  title: z
    .string()
    .trim()
    .max(160, "Title must be 160 characters or fewer.")
    .transform((v) => (v === "" ? null : v))
    .nullable()
    .optional(),
  leadId: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || UUID_PATTERN.test(v), "Invalid lead ID.")
    .nullable()
    .optional(),
  surveyId: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || UUID_PATTERN.test(v), "Invalid survey ID.")
    .nullable()
    .optional(),
  submissionToken: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || UUID_PATTERN.test(v), "Invalid submission token.")
    .nullable()
    .optional(),
  calculationInput: z.discriminatedUnion("segment", [
    residentialCalculationInputSchema,
    commercialCalculationInputSchema,
  ]),
});

export const residentialDefaultsSchema = z
  .object({
    energyTariffPerKwh: z.number().finite().min(0).max(100),
    generationFactorKwhPerKwMonth: z.number().finite().min(30).max(300),
    costPerKwInr: z.number().finite().min(0).max(500000),
    roofAreaPerKwSqft: z.number().finite().min(20).max(500),
    panelWattageW: z.number().finite().min(100).max(2000),
    minSystemKw: z.number().finite().min(0.5).max(50),
    maxSystemKw: z.number().finite().min(1).max(100),
    stepKw: z.number().finite().min(0.1).max(10),
    annualDegradationPct: z.number().finite().min(0).max(5),
    exportTariffPerKwh: z.number().finite().min(0).max(50),
    subsidy: z
      .object({
        tier1CapKw: z.number().finite().min(0).max(10),
        tier1RatePerKwInr: z.number().finite().min(0).max(100000),
        tier2CapKw: z.number().finite().min(0).max(10),
        tier2RatePerKwInr: z.number().finite().min(0).max(100000),
        maxCentralSubsidyInr: z.number().finite().min(0).max(500000),
        eligibilityDisclaimer: z
          .string()
          .trim()
          .min(10, "Eligibility note must be at least 10 characters.")
          .max(400, "Eligibility note must be 400 characters or fewer.")
          .optional(),
      })
      .refine((s) => s.tier2CapKw >= s.tier1CapKw, {
        message: "Tier 2 capacity cap must be >= Tier 1 capacity cap.",
        path: ["tier2CapKw"],
      }),
  })
  .refine((val) => val.maxSystemKw >= val.minSystemKw, {
    message: "Residential maxSystemKw must be >= minSystemKw.",
    path: ["maxSystemKw"],
  });

export const commercialDefaultsSchema = z
  .object({
    energyTariffPerKwh: z.number().finite().min(0).max(100),
    generationFactorKwhPerKwMonth: z.number().finite().min(30).max(300),
    costPerKwInr: z.number().finite().min(0).max(500000),
    roofAreaPerKwSqft: z.number().finite().min(20).max(500),
    panelWattageW: z.number().finite().min(100).max(2000),
    minSystemKw: z.number().finite().min(1).max(1000),
    maxSystemKw: z.number().finite().min(1).max(10000),
    stepKw: z.number().finite().min(0.5).max(100),
    defaultSelfConsumptionPct: z.number().finite().min(0).max(100),
    annualDegradationPct: z.number().finite().min(0).max(5),
    exportTariffPerKwh: z.number().finite().min(0).max(50),
  })
  .refine((val) => val.maxSystemKw >= val.minSystemKw, {
    message: "Commercial maxSystemKw must be >= minSystemKw.",
    path: ["maxSystemKw"],
  });

export const companyCalculatorDefaultsSchema = z.object({
  residential: residentialDefaultsSchema,
  commercial: commercialDefaultsSchema,
});

export const updateSegmentCalculatorDefaultsSchema = z.discriminatedUnion(
  "segment",
  [
    z.object({
      segment: z.literal("residential"),
      defaults: residentialDefaultsSchema,
    }),
    z.object({
      segment: z.literal("commercial"),
      defaults: commercialDefaultsSchema,
    }),
  ]
);

export type ResidentialDefaultsConfigInput = z.infer<
  typeof residentialDefaultsSchema
>;
export type CommercialDefaultsConfigInput = z.infer<
  typeof commercialDefaultsSchema
>;

export type CompanyCalculatorDefaultsInput = z.infer<
  typeof companyCalculatorDefaultsSchema
>;

export interface ResolvedCompanyCalculatorDefaults {
  residential: ResidentialCalculatorDefaults;
  commercial: CommercialCalculatorDefaults;
}

/**
 * Extracts the editable baseline defaults object matching the system schema,
 * useful for forms and storage normalization.
 */
export function buildSystemCalculatorDefaultsPayload(): CompanyCalculatorDefaultsInput {
  return {
    residential: {
      energyTariffPerKwh: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.energyTariffPerKwh,
      generationFactorKwhPerKwMonth:
        DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.generationFactorKwhPerKwMonth,
      costPerKwInr: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.costPerKwInr,
      roofAreaPerKwSqft: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.roofAreaPerKwSqft,
      panelWattageW: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.panelWattageW,
      minSystemKw: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.minSystemKw,
      maxSystemKw: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.maxSystemKw,
      stepKw: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.stepKw,
      annualDegradationPct:
        DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.annualDegradationPct,
      exportTariffPerKwh: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.exportTariffPerKwh,
      subsidy: {
        tier1CapKw: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.tier1CapKw,
        tier1RatePerKwInr:
          DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.tier1RatePerKwInr,
        tier2CapKw: DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.tier2CapKw,
        tier2RatePerKwInr:
          DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.tier2RatePerKwInr,
        maxCentralSubsidyInr:
          DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.maxCentralSubsidyInr,
        eligibilityDisclaimer:
          DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy.eligibilityDisclaimer,
      },
    },
    commercial: {
      energyTariffPerKwh: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.energyTariffPerKwh,
      generationFactorKwhPerKwMonth:
        DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.generationFactorKwhPerKwMonth,
      costPerKwInr: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.costPerKwInr,
      roofAreaPerKwSqft: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaPerKwSqft,
      panelWattageW: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.panelWattageW,
      minSystemKw: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.minSystemKw,
      maxSystemKw: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.maxSystemKw,
      stepKw: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.stepKw,
      defaultSelfConsumptionPct:
        DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.defaultSelfConsumptionPct,
      annualDegradationPct:
        DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.annualDegradationPct,
      exportTariffPerKwh: DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.exportTariffPerKwh,
    },
  };
}

function areSegmentDefaultsEqual<T extends Record<string, unknown>>(
  a: T,
  b: T
): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Checks whether persisted defaults differ from system fallback defaults per segment.
 */
export function detectCustomCalculatorDefaultSegments(
  rawJson: Json | null | undefined
): {
  hasCustomResidential: boolean;
  hasCustomCommercial: boolean;
} {
  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    return { hasCustomResidential: false, hasCustomCommercial: false };
  }

  const record = rawJson as Record<string, unknown>;
  const system = buildSystemCalculatorDefaultsPayload();

  const resParsed = residentialDefaultsSchema.safeParse(record.residential);
  const comParsed = commercialDefaultsSchema.safeParse(record.commercial);

  const hasCustomResidential = resParsed.success
    ? !areSegmentDefaultsEqual(
        {
          ...resParsed.data,
          subsidy: {
            ...system.residential.subsidy,
            ...resParsed.data.subsidy,
          },
        },
        system.residential
      )
    : false;

  const hasCustomCommercial = comParsed.success
    ? !areSegmentDefaultsEqual(comParsed.data, system.commercial)
    : false;

  return { hasCustomResidential, hasCustomCommercial };
}

/**
 * Safely merges persisted `company_settings.calculator_defaults` JSONB with
 * provisional defaults without risking missing fields or invalid overrides.
 * Supports independent per-segment overrides cleanly.
 */
export function resolveCompanyCalculatorDefaults(
  rawJson: Json | null | undefined
): ResolvedCompanyCalculatorDefaults {
  const base: ResolvedCompanyCalculatorDefaults = {
    residential: {
      ...DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
      subsidy: { ...DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.subsidy },
    },
    commercial: {
      ...DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
      roofAreaByTypeSqftPerKw: {
        ...DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaByTypeSqftPerKw,
      },
    },
  };

  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    return base;
  }

  const record = rawJson as Record<string, unknown>;
  const resParsed = residentialDefaultsSchema.safeParse(record.residential);
  const comParsed = commercialDefaultsSchema.safeParse(record.commercial);

  if (resParsed.success) {
    base.residential = {
      ...base.residential,
      ...resParsed.data,
      subsidy: {
        ...base.residential.subsidy,
        ...resParsed.data.subsidy,
      },
    };
  }

  if (comParsed.success) {
    const configuredRoofArea = comParsed.data.roofAreaPerKwSqft;
    const defaultCommercialRoofArea =
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaPerKwSqft;
    const roofAreaRatio =
      defaultCommercialRoofArea > 0
        ? configuredRoofArea / defaultCommercialRoofArea
        : 1;

    base.commercial = {
      ...base.commercial,
      ...comParsed.data,
      roofAreaByTypeSqftPerKw: {
        rcc_flat: Math.round(
          DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaByTypeSqftPerKw.rcc_flat *
            roofAreaRatio
        ),
        tin_shed: configuredRoofArea,
        ground_mount: Math.round(
          DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaByTypeSqftPerKw
            .ground_mount * roofAreaRatio
        ),
        carport: Math.round(
          DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.roofAreaByTypeSqftPerKw.carport *
            roofAreaRatio
        ),
        other: configuredRoofArea,
      },
    };
  }

  return base;
}
