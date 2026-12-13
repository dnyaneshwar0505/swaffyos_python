import { z } from "zod";
import { isValidMediaUrl } from "@/lib/utils/validation";
import type {
  Json,
  ProductCategory,
  ProductSegmentCompatibility,
  ProductType,
  ProductUnitOfMeasure,
} from "@/types/database";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

export const PRODUCT_CATEGORIES: readonly ProductCategory[] = [
  "solar_panel",
  "on_grid_inverter",
  "hybrid_inverter",
  "off_grid_inverter",
  "battery",
  "mounting_structure",
  "dc_cable",
  "ac_cable",
  "dcdb",
  "acdb",
  "earthing",
  "lightning_protection",
  "solar_accessory",
  "installation_material",
] as const;

export const PRODUCT_TYPES: readonly ProductType[] = [
  "equipment",
  "electrical_component",
  "accessory",
  "consumable",
  "service_package",
] as const;

export const PRODUCT_UNITS: readonly ProductUnitOfMeasure[] = [
  "piece",
  "panel",
  "unit",
  "set",
  "meter",
  "coil",
  "kit",
  "watt",
  "kw",
  "lot",
] as const;

export const PRODUCT_SEGMENTS: readonly ProductSegmentCompatibility[] = [
  "residential",
  "commercial",
  "both",
] as const;

export const PRODUCT_CATEGORY_LABELS: Record<ProductCategory, string> = {
  solar_panel: "Solar Panels",
  on_grid_inverter: "On-Grid Inverters",
  hybrid_inverter: "Hybrid Inverters",
  off_grid_inverter: "Off-Grid Inverters",
  battery: "Batteries & Storage",
  mounting_structure: "Mounting Structures",
  dc_cable: "DC Cables",
  ac_cable: "AC Cables",
  dcdb: "DCDB",
  acdb: "ACDB",
  earthing: "Earthing Equipment",
  lightning_protection: "Lightning Protection",
  solar_accessory: "Solar Accessories",
  installation_material: "Installation Materials",
};

export const PRODUCT_TYPE_LABELS: Record<ProductType, string> = {
  equipment: "Core Equipment",
  electrical_component: "Electrical / BOS Component",
  accessory: "Accessory",
  consumable: "Consumable / Material",
  service_package: "Service Package",
};

export const PRODUCT_UNIT_LABELS: Record<ProductUnitOfMeasure, string> = {
  piece: "Piece",
  panel: "Panel",
  unit: "Unit",
  set: "Set",
  meter: "Meter",
  coil: "Coil",
  kit: "Kit",
  watt: "Watt (Wp)",
  kw: "Kilowatt (kW)",
  lot: "Lot",
};

export const PRODUCT_SEGMENT_LABELS: Record<
  ProductSegmentCompatibility,
  string
> = {
  residential: "Residential",
  commercial: "Commercial",
  both: "Residential & Commercial",
};

export type SpecGroup =
  | "solar_panel"
  | "inverter"
  | "battery"
  | "mounting_structure"
  | "cable_electrical";

export function getSpecGroupForCategory(category: ProductCategory): SpecGroup {
  switch (category) {
    case "solar_panel":
      return "solar_panel";
    case "on_grid_inverter":
    case "hybrid_inverter":
    case "off_grid_inverter":
      return "inverter";
    case "battery":
      return "battery";
    case "mounting_structure":
      return "mounting_structure";
    default:
      return "cable_electrical";
  }
}

export function formatCategoryLabel(category: ProductCategory): string {
  return PRODUCT_CATEGORY_LABELS[category] ?? category;
}

export function formatProductTypeLabel(type: ProductType): string {
  return PRODUCT_TYPE_LABELS[type] ?? type;
}

export function formatUnitLabel(unit: ProductUnitOfMeasure): string {
  return PRODUCT_UNIT_LABELS[unit] ?? unit;
}

export function formatSegmentLabel(
  segment: ProductSegmentCompatibility
): string {
  return PRODUCT_SEGMENT_LABELS[segment] ?? segment;
}

const optionalTrimmed = (max: number, label: string, min = 1) =>
  z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || v.length >= min, {
      message: `${label} must be at least ${min} characters.`,
    })
    .refine((v) => v === null || v.length <= max, {
      message: `${label} must be ${max} characters or fewer.`,
    })
    .nullable()
    .optional();

const optionalSpecNumber = (min: number, max: number, label: string) =>
  z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (v === null || v === undefined) {
        return null;
      }
      if (typeof v === "string") {
        const trimmed = v.trim();
        if (trimmed === "") {
          return null;
        }
        return Number(trimmed);
      }
      return v;
    })
    .refine((v) => v === null || (typeof v === "number" && Number.isFinite(v)), {
      message: `${label} must be a valid number.`,
    })
    .refine((v) => v === null || v >= min, {
      message: `${label} must be at least ${min}.`,
    })
    .refine((v) => v === null || v <= max, {
      message: `${label} cannot exceed ${max}.`,
    })
    .nullable()
    .optional();

const customAttributesSchema = z
  .record(
    z.string().trim().min(1).max(50),
    z.union([z.string().trim().max(160), z.number().finite(), z.boolean()])
  )
  .refine((obj) => Object.keys(obj).length <= 15, {
    message: "Custom attributes cannot exceed 15 entries.",
  })
  .optional();

const solarPanelSpecsSchema = z
  .object({
    ratedWattageW: optionalSpecNumber(10, 2000, "Rated wattage (W)"),
    cellTechnology: optionalTrimmed(60, "Cell technology"),
    efficiencyPct: optionalSpecNumber(1, 45, "Efficiency (%)"),
    dimensionsMm: optionalTrimmed(60, "Module dimensions"),
    productWarrantyYears: optionalSpecNumber(0, 50, "Product warranty (yrs)"),
    performanceWarrantyYears: optionalSpecNumber(
      0,
      50,
      "Performance warranty (yrs)"
    ),
    customAttributes: customAttributesSchema,
  })
  .strict();

const inverterSpecsSchema = z
  .object({
    ratedCapacityKw: optionalSpecNumber(0.1, 5000, "Rated capacity (kW)"),
    phase: z
      .union([z.enum(["single_phase", "three_phase"]), z.literal(""), z.null()])
      .transform((v) => (v === "" ? null : v))
      .nullable()
      .optional(),
    inverterTopology: z
      .union([z.enum(["on_grid", "hybrid", "off_grid"]), z.literal(""), z.null()])
      .transform((v) => (v === "" ? null : v))
      .nullable()
      .optional(),
    mpptCount: optionalSpecNumber(1, 32, "MPPT count").refine(
      (v) => v === null || v === undefined || Number.isInteger(v),
      { message: "MPPT count must be a whole number." }
    ),
    mpptVoltageRangeV: optionalTrimmed(60, "MPPT voltage range"),
    efficiencyPct: optionalSpecNumber(50, 100, "Inverter efficiency (%)"),
    warrantyYears: optionalSpecNumber(0, 30, "Warranty (yrs)"),
    customAttributes: customAttributesSchema,
  })
  .strict();

const batterySpecsSchema = z
  .object({
    chemistry: optionalTrimmed(60, "Battery chemistry"),
    nominalVoltageV: optionalSpecNumber(1, 1500, "Nominal voltage (V)"),
    capacityValue: optionalSpecNumber(0.1, 10000, "Capacity"),
    capacityUnit: z
      .union([z.enum(["kWh", "Ah"]), z.literal(""), z.null()])
      .transform((v) => (v === "" ? null : v))
      .nullable()
      .optional(),
    usableCapacityKwh: optionalSpecNumber(0.1, 10000, "Usable capacity (kWh)"),
    warrantyYears: optionalSpecNumber(0, 30, "Warranty (yrs)"),
    customAttributes: customAttributesSchema,
  })
  .strict();

const mountingStructureSpecsSchema = z
  .object({
    material: optionalTrimmed(80, "Structure material"),
    roofCompatibility: optionalTrimmed(120, "Roof compatibility"),
    panelConfiguration: optionalTrimmed(120, "Supported panel configuration"),
    customAttributes: customAttributesSchema,
  })
  .strict();

const cableElectricalSpecsSchema = z
  .object({
    cableType: optionalTrimmed(80, "Cable / component type"),
    crossSectionSqMm: optionalSpecNumber(0.5, 1000, "Cross-section (sq.mm.)"),
    ratedVoltageV: optionalSpecNumber(12, 36000, "Rated voltage (V)"),
    notes: optionalTrimmed(300, "Technical notes"),
    customAttributes: customAttributesSchema,
  })
  .strict();

function compactSpecsObject(raw: Record<string, unknown>): Record<string, Json> {
  const cleaned: Record<string, Json> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== null && value !== undefined) {
      cleaned[key] = value as Json;
    }
  }
  return cleaned;
}

/**
 * Validates product technical specifications strictly against the selected category,
 * stripping null/empty fields cleanly while rejecting irrelevant fields or invalid ranges.
 */
export function validateSpecificationsForCategory(
  category: ProductCategory,
  rawSpecs: unknown
):
  | { ok: true; data: Record<string, Json> }
  | { ok: false; message: string; fieldErrors: Record<string, string> } {
  const input =
    rawSpecs === undefined || rawSpecs === null
      ? {}
      : typeof rawSpecs === "object" && !Array.isArray(rawSpecs)
        ? rawSpecs
        : null;

  if (!input) {
    return {
      ok: false,
      message: "Specifications must be a key-value object.",
      fieldErrors: { specifications: "Specifications must be a key-value object." },
    };
  }

  const group = getSpecGroupForCategory(category);
  const schema =
    group === "solar_panel"
      ? solarPanelSpecsSchema
      : group === "inverter"
        ? inverterSpecsSchema
        : group === "battery"
          ? batterySpecsSchema
          : group === "mounting_structure"
            ? mountingStructureSpecsSchema
            : cableElectricalSpecsSchema;

  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const pathKey =
        issue.path.length > 0
          ? `specifications.${issue.path.join(".")}`
          : "specifications";
      if (!fieldErrors[pathKey]) {
        fieldErrors[pathKey] = issue.message;
      }
    }
    return {
      ok: false,
      message:
        parsed.error.issues[0]?.message ??
        "Invalid category specifications provided.",
      fieldErrors,
    };
  }

  const compacted = compactSpecsObject(parsed.data as Record<string, unknown>);
  if (group === "inverter" && !compacted.inverterTopology) {
    compacted.inverterTopology =
      category === "on_grid_inverter"
        ? "on_grid"
        : category === "hybrid_inverter"
          ? "hybrid"
          : "off_grid";
  }

  return { ok: true, data: compacted };
}

const requiredNonNegativeMoney = (label: string, max = 100000000) =>
  z
    .union([z.number(), z.string()])
    .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
    .refine((v) => typeof v === "number" && Number.isFinite(v), {
      message: `${label} must be a valid amount.`,
    })
    .refine((v) => v >= 0, {
      message: `${label} cannot be negative.`,
    })
    .refine((v) => v <= max, {
      message: `${label} exceeds allowed maximum.`,
    });

const optionalNonNegativeMoney = (label: string, max = 100000000) =>
  z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (v === null || v === undefined) {
        return null;
      }
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? null : Number(trimmed);
      }
      return v;
    })
    .refine((v) => v === null || (typeof v === "number" && Number.isFinite(v)), {
      message: `${label} must be a valid amount.`,
    })
    .refine((v) => v === null || v >= 0, {
      message: `${label} cannot be negative.`,
    })
    .refine((v) => v === null || v <= max, {
      message: `${label} exceeds allowed maximum.`,
    })
    .nullable()
    .optional();

export const companyProductFormSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Product name must be at least 2 characters.")
      .max(160, "Product name must be 160 characters or fewer."),
    sku: optionalTrimmed(80, "SKU / internal code", 2),
    category: z.enum(PRODUCT_CATEGORIES),
    productType: z.enum(PRODUCT_TYPES).default("equipment"),
    brand: optionalTrimmed(100, "Brand / manufacturer"),
    modelNumber: optionalTrimmed(100, "Model number"),
    description: optionalTrimmed(2000, "Description"),
    unitOfMeasure: z.enum(PRODUCT_UNITS).default("piece"),
    segmentCompatibility: z.enum(PRODUCT_SEGMENTS).default("both"),
    imageUrl: z
      .string()
      .trim()
      .transform((v) => (v === "" ? null : v))
      .refine((v) => v === null || isValidMediaUrl(v), {
        message: "Image URL must be an HTTPS URL or valid workspace media path.",
      })
      .nullable()
      .optional(),
    preferredSupplierId: z
      .string()
      .trim()
      .transform((v) => (v === "" ? null : v))
      .refine((v) => v === null || UUID_PATTERN.test(v), {
        message: "Invalid supplier reference.",
      })
      .nullable()
      .optional(),
    isAvailable: z.boolean().default(true),
    currencyCode: z.literal("INR").default("INR"),
    sellingPriceInr: requiredNonNegativeMoney("Selling price"),
    gstRatePct: z
      .union([z.number(), z.string()])
      .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
      .refine((v) => typeof v === "number" && Number.isFinite(v), {
        message: "GST rate must be a valid percentage.",
      })
      .refine((v) => v >= 0 && v <= 28, {
        message: "GST rate must be between 0% and 28%.",
      }),
    defaultDiscountPct: z
      .union([z.number(), z.string()])
      .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
      .refine((v) => typeof v === "number" && Number.isFinite(v), {
        message: "Discount must be a valid percentage.",
      })
      .refine((v) => v >= 0 && v <= 100, {
        message: "Discount must be between 0% and 100%.",
      })
      .default(0),
    minSellingPriceInr: optionalNonNegativeMoney("Minimum selling price"),
    purchaseCostInr: optionalNonNegativeMoney("Purchase cost"),
    internalPricingNotes: optionalTrimmed(2000, "Internal pricing notes"),
    specifications: z.unknown().optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.minSellingPriceInr !== null &&
      val.minSellingPriceInr !== undefined
    ) {
      if (val.minSellingPriceInr > val.sellingPriceInr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["minSellingPriceInr"],
          message:
            val.sellingPriceInr === 0
              ? "Minimum selling price must be ₹0 or empty when selling price is ₹0."
              : "Minimum selling price cannot exceed the base selling price.",
        });
      }

      const discounted =
        Math.round(
          (val.sellingPriceInr * (1 - val.defaultDiscountPct / 100) +
            Number.EPSILON) *
            100
        ) / 100;
      if (discounted < val.minSellingPriceInr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["defaultDiscountPct"],
          message:
            "Default discount lowers the net selling price below the minimum selling price floor.",
        });
      }
    }

    const specCheck = validateSpecificationsForCategory(
      val.category,
      val.specifications
    );
    if (!specCheck.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["specifications"],
        message: specCheck.message,
      });
    }
  });

export type CompanyProductFormInput = z.input<typeof companyProductFormSchema>;
export type ParsedCompanyProductInput = z.output<typeof companyProductFormSchema>;

export const updateProductPricingSchema = z
  .object({
    productId: z.string().trim().regex(UUID_PATTERN, "Invalid product ID."),
    sellingPriceInr: requiredNonNegativeMoney("Selling price"),
    gstRatePct: z
      .union([z.number(), z.string()])
      .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
      .refine((v) => typeof v === "number" && Number.isFinite(v), {
        message: "GST rate must be a valid percentage.",
      })
      .refine((v) => v >= 0 && v <= 28, {
        message: "GST rate must be between 0% and 28%.",
      }),
    defaultDiscountPct: z
      .union([z.number(), z.string()])
      .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
      .refine((v) => typeof v === "number" && Number.isFinite(v), {
        message: "Discount must be a valid percentage.",
      })
      .refine((v) => v >= 0 && v <= 100, {
        message: "Discount must be between 0% and 100%.",
      })
      .default(0),
    minSellingPriceInr: optionalNonNegativeMoney("Minimum selling price"),
    purchaseCostInr: optionalNonNegativeMoney("Purchase cost"),
    internalPricingNotes: optionalTrimmed(2000, "Internal pricing notes"),
  })
  .superRefine((val, ctx) => {
    if (
      val.minSellingPriceInr !== null &&
      val.minSellingPriceInr !== undefined
    ) {
      if (val.minSellingPriceInr > val.sellingPriceInr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["minSellingPriceInr"],
          message:
            val.sellingPriceInr === 0
              ? "Minimum selling price must be ₹0 or empty when selling price is ₹0."
              : "Minimum selling price cannot exceed the base selling price.",
        });
      }
      const discounted =
        Math.round(
          (val.sellingPriceInr * (1 - val.defaultDiscountPct / 100) +
            Number.EPSILON) *
            100
        ) / 100;
      if (discounted < val.minSellingPriceInr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["defaultDiscountPct"],
          message:
            "Default discount lowers the net selling price below the minimum selling price floor.",
        });
      }
    }
  });

export type UpdateProductPricingInput = z.input<
  typeof updateProductPricingSchema
>;

export const cloneSharedProductSchema = z.object({
  sharedProductId: z
    .string()
    .trim()
    .regex(UUID_PATTERN, "Invalid shared product ID."),
  sku: optionalTrimmed(80, "SKU / internal code", 2),
  preferredSupplierId: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine((v) => v === null || UUID_PATTERN.test(v), {
      message: "Invalid supplier reference.",
    })
    .nullable()
    .optional(),
  sellingPriceInr: optionalNonNegativeMoney("Selling price"),
  purchaseCostInr: optionalNonNegativeMoney("Purchase cost"),
  gstRatePct: z
    .union([z.number(), z.string(), z.undefined()])
    .transform((v) => {
      if (v === undefined || v === "") return 18;
      return typeof v === "string" ? Number(v.trim()) : v;
    })
    .refine((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 28, {
      message: "GST rate must be between 0% and 28%.",
    }),
});

export const supplierFormSchema = z.object({
  supplierName: z
    .string()
    .trim()
    .min(2, "Supplier name must be at least 2 characters.")
    .max(160, "Supplier name must be 160 characters or fewer."),
  contactPerson: optionalTrimmed(120, "Contact person"),
  phone: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine(
      (v) => v === null || (v.length >= 7 && v.length <= 20),
      "Phone number must be between 7 and 20 characters."
    )
    .nullable()
    .optional(),
  email: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v.toLowerCase()))
    .refine(
      (v) => v === null || z.string().email().max(320).safeParse(v).success,
      "Enter a valid email address."
    )
    .nullable()
    .optional(),
  address: optionalTrimmed(400, "Address"),
  gstin: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v.toUpperCase()))
    .refine(
      (v) =>
        v === null ||
        (/^[A-Z0-9]{10,20}$/.test(v) &&
          (v.length !== 15 || GSTIN_PATTERN.test(v))),
      "Enter a valid 15-character GSTIN or 10-20 alphanumeric tax ID."
    )
    .nullable()
    .optional(),
  notes: optionalTrimmed(2000, "Notes"),
});

export type SupplierFormInput = z.input<typeof supplierFormSchema>;
