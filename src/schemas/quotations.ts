import { z } from "zod";
import { paymentMilestonesListSchema } from "@/schemas/quotationSettings";
import type {
  Json,
  QuotationChargeCategory,
  QuotationLineItemSource,
  QuotationSegment,
  QuotationStatus,
  QuotationTaxMode,
} from "@/types/database";

export const QUOTATION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const QUOTATION_SEGMENTS: readonly QuotationSegment[] = [
  "residential",
  "commercial",
] as const;

export const QUOTATION_STATUSES: readonly QuotationStatus[] = [
  "draft",
  "in_review",
  "approved",
  "sent",
  "accepted",
  "rejected",
  "expired",
  "converted",
] as const;

export const QUOTATION_TAX_MODES: readonly QuotationTaxMode[] = [
  "intra_state_cgst_sgst",
  "inter_state_igst",
] as const;

export const QUOTATION_LINE_ITEM_SOURCES: readonly QuotationLineItemSource[] = [
  "product",
  "custom",
] as const;

export const QUOTATION_CHARGE_CATEGORIES: readonly QuotationChargeCategory[] = [
  "installation",
  "transportation",
  "civil_work",
  "electrical_work",
  "additional_materials",
  "commissioning",
  "net_metering",
  "other",
] as const;

const uuidField = (label: string) =>
  z
    .string()
    .trim()
    .regex(QUOTATION_UUID_PATTERN, `${label} must be a valid UUID.`);

const optionalUuidField = (label: string) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (typeof v !== "string") return null;
      const trimmed = v.trim();
      return trimmed === "" ? null : trimmed;
    })
    .refine(
      (v) => v === null || QUOTATION_UUID_PATTERN.test(v),
      `${label} must be a valid UUID.`
    )
    .optional()
    .transform((v) => v ?? null);

function optionalTrimmedString(maxLength: number, label: string, minLength = 1) {
  return z
    .union([z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (typeof v !== "string") return null;
      const trimmed = v.trim();
      return trimmed === "" ? null : trimmed;
    })
    .refine(
      (v) => v === null || v.length >= minLength,
      `${label} must be at least ${minLength} characters.`
    )
    .refine(
      (v) => v === null || v.length <= maxLength,
      `${label} must be ${maxLength} characters or fewer.`
    )
    .optional()
    .transform((v) => v ?? null);
}

function numericField(options: {
  label: string;
  min?: number;
  exclusiveMin?: number;
  max: number;
  decimals: number;
}) {
  const factor = 10 ** options.decimals;
  return z
    .union([z.number(), z.string()])
    .transform((v) => {
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? Number.NaN : Number(trimmed);
      }
      return v;
    })
    .refine(
      (v) => typeof v === "number" && Number.isFinite(v),
      `${options.label} must be a valid number.`
    )
    .refine(
      (v) =>
        options.exclusiveMin !== undefined
          ? v > options.exclusiveMin
          : options.min === undefined || v >= options.min,
      options.exclusiveMin !== undefined
        ? `${options.label} must be greater than ${options.exclusiveMin}.`
        : `${options.label} must be at least ${options.min}.`
    )
    .refine(
      (v) => v <= options.max,
      `${options.label} must not exceed ${options.max.toLocaleString("en-IN")}.`
    )
    .transform((v) => Math.round((v + Number.EPSILON) * factor) / factor);
}

function optionalNumericField(options: {
  label: string;
  min?: number;
  exclusiveMin?: number;
  max: number;
  decimals: number;
}) {
  const factor = 10 ** options.decimals;
  return z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? null : Number(trimmed);
      }
      return v;
    })
    .refine(
      (v) => v === null || (typeof v === "number" && Number.isFinite(v)),
      `${options.label} must be a valid number.`
    )
    .refine(
      (v) =>
        v === null ||
        (options.exclusiveMin !== undefined
          ? v > options.exclusiveMin
          : options.min === undefined || v >= options.min),
      options.exclusiveMin !== undefined
        ? `${options.label} must be greater than ${options.exclusiveMin}.`
        : `${options.label} must be at least ${options.min}.`
    )
    .refine(
      (v) => v === null || v <= options.max,
      `${options.label} must not exceed ${options.max.toLocaleString("en-IN")}.`
    )
    .transform((v) =>
      v === null ? null : Math.round((v + Number.EPSILON) * factor) / factor
    )
    .optional()
    .transform((v) => v ?? null);
}

function optionalPreservingNumericField(options: {
  label: string;
  min?: number;
  exclusiveMin?: number;
  max: number;
  decimals: number;
}) {
  const factor = 10 ** options.decimals;
  return z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (v === undefined) return undefined;
      if (v === null) return null;
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? null : Number(trimmed);
      }
      return v;
    })
    .refine(
      (v) =>
        v === undefined ||
        v === null ||
        (typeof v === "number" && Number.isFinite(v)),
      `${options.label} must be a valid number.`
    )
    .refine(
      (v) =>
        v === undefined ||
        v === null ||
        (options.exclusiveMin !== undefined
          ? v > options.exclusiveMin
          : options.min === undefined || v >= options.min),
      options.exclusiveMin !== undefined
        ? `${options.label} must be greater than ${options.exclusiveMin}.`
        : `${options.label} must be at least ${options.min}.`
    )
    .refine(
      (v) => v === undefined || v === null || v <= options.max,
      `${options.label} must not exceed ${options.max.toLocaleString("en-IN")}.`
    )
    .transform((v) =>
      v === undefined
        ? undefined
        : v === null
          ? null
          : Math.round((v + Number.EPSILON) * factor) / factor
    )
    .optional();
}

const optionalIsoDateField = (label: string) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (typeof v !== "string") return null;
      const trimmed = v.trim();
      return trimmed === "" ? null : trimmed;
    })
    .refine((v) => {
      if (v === null) return true;
      if (!ISO_DATE_PATTERN.test(v)) return false;
      const parsed = new Date(`${v}T00:00:00Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(v);
    }, `${label} must be a valid calendar date (YYYY-MM-DD).`)
    .optional()
    .transform((v) => v ?? null);

const jsonSpecificationsSchema = z
  .record(z.string(), z.unknown())
  .optional()
  .default({})
  .transform((val) => val as Record<string, Json>);

export const quotationProductLineItemInputSchema = z.object({
  companyProductId: uuidField("Company product ID"),
  quantity: numericField({
    label: "Quantity",
    exclusiveMin: 0,
    max: 1_000_000,
    decimals: 3,
  }),
  discountPct: optionalNumericField({
    label: "Discount percentage",
    min: 0,
    max: 100,
    decimals: 2,
  }),
  unitSellingPriceInr: optionalNumericField({
    label: "Unit selling price",
    min: 0,
    max: 100_000_000,
    decimals: 2,
  }),
  taxRatePct: optionalNumericField({
    label: "GST rate percentage",
    min: 0,
    max: 28,
    decimals: 2,
  }),
  description: optionalTrimmedString(1000, "Item description", 1),
  displayOrder: z
    .number()
    .int("Display order must be a whole number.")
    .min(0, "Display order must be zero or greater.")
    .max(10_000)
    .optional()
    .default(0),
});

export const quotationCustomLineItemInputSchema = z.object({
  productName: z
    .string()
    .trim()
    .min(2, "Custom item name must be at least 2 characters.")
    .max(160, "Custom item name must be 160 characters or fewer."),
  sku: optionalTrimmedString(64, "SKU", 1),
  category: optionalTrimmedString(64, "Category", 1),
  brand: optionalTrimmedString(80, "Brand", 1),
  modelNumber: optionalTrimmedString(80, "Model number", 1),
  description: optionalTrimmedString(1000, "Item description", 1),
  unitOfMeasure: z
    .string()
    .trim()
    .min(1, "Unit of measure is required.")
    .max(40, "Unit of measure must be 40 characters or fewer."),
  specifications: jsonSpecificationsSchema,
  quantity: numericField({
    label: "Quantity",
    exclusiveMin: 0,
    max: 1_000_000,
    decimals: 3,
  }),
  unitSellingPriceInr: numericField({
    label: "Unit selling price",
    min: 0,
    max: 100_000_000,
    decimals: 2,
  }),
  discountPct: optionalNumericField({
    label: "Discount percentage",
    min: 0,
    max: 100,
    decimals: 2,
  }).transform((v) => v ?? 0),
  taxRatePct: numericField({
    label: "GST rate percentage",
    min: 0,
    max: 28,
    decimals: 2,
  }),
  displayOrder: z
    .number()
    .int("Display order must be a whole number.")
    .min(0)
    .max(10_000)
    .optional()
    .default(0),
});

export const quotationCustomChargeInputSchema = z.object({
  chargeCategory: z.enum(QUOTATION_CHARGE_CATEGORIES),
  name: z
    .string()
    .trim()
    .min(2, "Charge name must be at least 2 characters.")
    .max(160, "Charge name must be 160 characters or fewer."),
  description: optionalTrimmedString(1000, "Charge description", 1),
  unit: z
    .string()
    .trim()
    .min(1, "Unit is required.")
    .max(40, "Unit must be 40 characters or fewer.")
    .default("lot"),
  quantity: numericField({
    label: "Quantity",
    exclusiveMin: 0,
    max: 1_000_000,
    decimals: 3,
  }),
  unitPriceInr: numericField({
    label: "Unit price",
    min: 0,
    max: 100_000_000,
    decimals: 2,
  }),
  discountPct: optionalNumericField({
    label: "Discount percentage",
    min: 0,
    max: 100,
    decimals: 2,
  }).transform((v) => v ?? 0),
  taxRatePct: numericField({
    label: "GST rate percentage",
    min: 0,
    max: 28,
    decimals: 2,
  }),
  displayOrder: z
    .number()
    .int("Display order must be a whole number.")
    .min(0)
    .max(10_000)
    .optional()
    .default(0),
});

export const createDraftQuotationSchema = z
  .object({
    leadId: uuidField("Lead ID"),
    siteSurveyId: optionalUuidField("Site survey ID"),
    solarCalculationId: optionalUuidField("Solar calculation ID"),
    segment: z.enum(QUOTATION_SEGMENTS),
    title: z
      .string()
      .trim()
      .min(2, "Quotation title must be at least 2 characters.")
      .max(160, "Quotation title must be 160 characters or fewer."),
    taxMode: z.enum(QUOTATION_TAX_MODES).default("intra_state_cgst_sgst"),
    assignedTo: optionalUuidField("Assigned team member"),
    validUntil: optionalIsoDateField("Valid until date"),
    systemCapacityKw: optionalNumericField({
      label: "System capacity (kW)",
      min: 0,
      max: 100_000,
      decimals: 2,
    }),
    panelSummary: optionalTrimmedString(240, "Panel summary", 1),
    inverterSummary: optionalTrimmedString(240, "Inverter summary", 1),
    estimatedMonthlyGenerationKwh: optionalNumericField({
      label: "Estimated monthly generation (kWh)",
      min: 0,
      max: 100_000_000,
      decimals: 2,
    }),
    estimatedAnnualGenerationKwh: optionalNumericField({
      label: "Estimated annual generation (kWh)",
      min: 0,
      max: 1_000_000_000,
      decimals: 2,
    }),
    indicativeSubsidyInr: optionalNumericField({
      label: "Indicative subsidy (INR)",
      min: 0,
      max: 10_000_000,
      decimals: 2,
    }).transform((v) => v ?? 0),
    subsidyEligibilityConfirmed: z.boolean().optional().default(false),
    customerNotes: optionalTrimmedString(5000, "Customer notes", 1),
    termsAndConditions: optionalTrimmedString(10_000, "Terms and conditions", 1),
    footerText: optionalTrimmedString(1500, "Footer text", 1),
    internalReviewNotes: optionalTrimmedString(4000, "Internal review notes", 1),
    advanceAmountInr: optionalPreservingNumericField({
      label: "Advance amount",
      min: 0,
      max: 10_000_000_000,
      decimals: 2,
    }),
    paymentMilestones: paymentMilestonesListSchema.optional(),
    productLineItems: z
      .array(quotationProductLineItemInputSchema)
      .max(100, "A quotation can include at most 100 product line items.")
      .optional()
      .default([]),
    customLineItems: z
      .array(quotationCustomLineItemInputSchema)
      .max(100, "A quotation can include at most 100 custom line items.")
      .optional()
      .default([]),
    customCharges: z
      .array(quotationCustomChargeInputSchema)
      .max(100, "A quotation can include at most 100 custom charges.")
      .optional()
      .default([]),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (val.segment === "commercial" && val.indicativeSubsidyInr > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["indicativeSubsidyInr"],
        message:
          "Commercial quotations cannot include residential PM Surya Ghar subsidy.",
      });
    }
  });

export const updateDraftQuotationHeaderSchema = z
  .object({
    quotationId: uuidField("Quotation ID"),
    siteSurveyId: optionalUuidField("Site survey ID"),
    solarCalculationId: optionalUuidField("Solar calculation ID"),
    segment: z.enum(QUOTATION_SEGMENTS),
    title: z
      .string()
      .trim()
      .min(2, "Quotation title must be at least 2 characters.")
      .max(160, "Quotation title must be 160 characters or fewer."),
    taxMode: z.enum(QUOTATION_TAX_MODES),
    assignedTo: optionalUuidField("Assigned team member"),
    validUntil: optionalIsoDateField("Valid until date"),
    systemCapacityKw: optionalNumericField({
      label: "System capacity (kW)",
      min: 0,
      max: 100_000,
      decimals: 2,
    }),
    panelSummary: optionalTrimmedString(240, "Panel summary", 1),
    inverterSummary: optionalTrimmedString(240, "Inverter summary", 1),
    estimatedMonthlyGenerationKwh: optionalNumericField({
      label: "Estimated monthly generation (kWh)",
      min: 0,
      max: 100_000_000,
      decimals: 2,
    }),
    estimatedAnnualGenerationKwh: optionalNumericField({
      label: "Estimated annual generation (kWh)",
      min: 0,
      max: 1_000_000_000,
      decimals: 2,
    }),
    indicativeSubsidyInr: optionalNumericField({
      label: "Indicative subsidy (INR)",
      min: 0,
      max: 10_000_000,
      decimals: 2,
    }).transform((v) => v ?? 0),
    subsidyEligibilityConfirmed: z.boolean().optional().default(false),
    customerNotes: optionalTrimmedString(5000, "Customer notes", 1),
    termsAndConditions: optionalTrimmedString(10_000, "Terms and conditions", 1),
    footerText: optionalTrimmedString(1500, "Footer text", 1),
    internalReviewNotes: optionalTrimmedString(4000, "Internal review notes", 1),
    advanceAmountInr: optionalPreservingNumericField({
      label: "Advance amount",
      min: 0,
      max: 10_000_000_000,
      decimals: 2,
    }),
    paymentMilestones: paymentMilestonesListSchema.optional(),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (val.segment === "commercial" && val.indicativeSubsidyInr > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["indicativeSubsidyInr"],
        message:
          "Commercial quotations cannot include residential PM Surya Ghar subsidy.",
      });
    }
  });

export const addDraftProductLineItemSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  item: quotationProductLineItemInputSchema,
  submissionToken: optionalUuidField("Submission token"),
});

export const addDraftCustomLineItemSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  item: quotationCustomLineItemInputSchema,
  submissionToken: optionalUuidField("Submission token"),
});

export const updateDraftLineItemSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  lineItemId: uuidField("Line item ID"),
  quantity: numericField({
    label: "Quantity",
    exclusiveMin: 0,
    max: 1_000_000,
    decimals: 3,
  }),
  discountPct: optionalNumericField({
    label: "Discount percentage",
    min: 0,
    max: 100,
    decimals: 2,
  }),
  unitSellingPriceInr: optionalNumericField({
    label: "Unit selling price",
    min: 0,
    max: 100_000_000,
    decimals: 2,
  }),
  taxRatePct: optionalNumericField({
    label: "GST rate percentage",
    min: 0,
    max: 28,
    decimals: 2,
  }),
  productName: optionalTrimmedString(160, "Item name", 2),
  unitOfMeasure: optionalTrimmedString(40, "Unit of measure", 1),
  description: optionalTrimmedString(1000, "Item description", 1),
  displayOrder: z.number().int().min(0).max(10_000).optional(),
  submissionToken: optionalUuidField("Submission token"),
});

export const removeDraftChildRowSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  rowId: uuidField("Row ID"),
  submissionToken: optionalUuidField("Submission token"),
});

export const addDraftCustomChargeSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  charge: quotationCustomChargeInputSchema,
  submissionToken: optionalUuidField("Submission token"),
});

export const updateDraftCustomChargeSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  chargeId: uuidField("Custom charge ID"),
  charge: quotationCustomChargeInputSchema,
  submissionToken: optionalUuidField("Submission token"),
});

export const transitionQuotationBaseSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  internalReviewNotes: optionalTrimmedString(4000, "Internal review notes", 1),
  submissionToken: optionalUuidField("Submission token"),
});

export const rejectQuotationSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  rejectionReason: z
    .string()
    .trim()
    .min(2, "Rejection reason must be at least 2 characters.")
    .max(1000, "Rejection reason must be 1000 characters or fewer."),
  submissionToken: optionalUuidField("Submission token"),
});

export const createQuotationRevisionSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  revisionReason: optionalTrimmedString(500, "Revision reason", 1),
  submissionToken: optionalUuidField("Submission token"),
});

export const generateQuotationPdfSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  submissionToken: optionalUuidField("Submission token"),
});

export const PUBLIC_CUSTOMER_RESPONSE_TYPES = [
  "accepted",
  "rejected",
  "change_requested",
] as const;

export const createQuotationShareLinkSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  label: optionalTrimmedString(120, "Link label", 1),
  expiresInDays: z
    .number({ error: "Expiry days must be a valid number." })
    .int("Expiry days must be a whole number.")
    .min(1, "Share link validity must be at least 1 day.")
    .max(90, "Share link validity cannot exceed 90 days.")
    .optional()
    .default(14),
  allowPdfDownload: z.boolean().optional().default(true),
  allowCustomerResponse: z.boolean().optional().default(true),
  replaceExisting: z.boolean().optional().default(false),
  submissionToken: optionalUuidField("Submission token"),
});

export const revokeQuotationShareLinkSchema = z.object({
  quotationId: uuidField("Quotation ID"),
  shareLinkId: uuidField("Share link ID"),
  revocationReason: optionalTrimmedString(500, "Revocation reason", 1),
  submissionToken: optionalUuidField("Submission token"),
});

export const publicProposalResponseSchema = z
  .object({
    responseType: z.enum(PUBLIC_CUSTOMER_RESPONSE_TYPES),
    responderName: z
      .string({ error: "Your full name is required." })
      .trim()
      .min(2, "Please enter your full name (at least 2 characters).")
      .max(160, "Name must be 160 characters or fewer."),
    responderEmail: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? null : v),
      z
        .string()
        .trim()
        .email("Please enter a valid email address.")
        .max(320, "Email address is too long.")
        .nullable()
        .optional()
    ),
    responderPhone: z.preprocess(
      (v) => (typeof v === "string" && v.trim() === "" ? null : v),
      z
        .string()
        .trim()
        .min(7, "Phone number must be at least 7 characters.")
        .max(20, "Phone number must be 20 characters or fewer.")
        .nullable()
        .optional()
    ),
    confirmationText: optionalTrimmedString(500, "Confirmation statement", 1),
    comment: optionalTrimmedString(1000, "Customer message", 1),
    snapshotHash: z
      .string({ error: "Proposal verification hash is required." })
      .trim()
      .regex(/^[0-9a-f]{64}$/, "Invalid proposal verification hash."),
    submissionToken: uuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    if (val.responseType === "accepted") {
      const conf = val.confirmationText?.trim() ?? "";
      if (conf.length < 10) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["confirmationText"],
          message:
            "Please enter the acceptance confirmation (at least 10 characters).",
        });
      }
    } else {
      const msg = val.comment?.trim() ?? "";
      if (msg.length < 5) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["comment"],
          message:
            val.responseType === "rejected"
              ? "Please share a brief reason for declining (at least 5 characters)."
              : "Please describe the requested changes (at least 5 characters).",
        });
      }
    }
  });

export const listQuotationsFilterSchema = z.object({
  page: z.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.number().int().min(1).max(100).optional().default(20),
  status: z.enum(["all", ...QUOTATION_STATUSES]).optional().default("all"),
  segment: z.enum(["all", ...QUOTATION_SEGMENTS]).optional().default("all"),
  leadId: optionalUuidField("Lead ID"),
  query: optionalTrimmedString(120, "Search query", 1),
});

export type CreateDraftQuotationInput = z.input<typeof createDraftQuotationSchema>;
export type UpdateDraftQuotationHeaderInput = z.input<
  typeof updateDraftQuotationHeaderSchema
>;
export type QuotationProductLineItemInput = z.input<
  typeof quotationProductLineItemInputSchema
>;
export type QuotationCustomLineItemInput = z.input<
  typeof quotationCustomLineItemInputSchema
>;
export type QuotationCustomChargeInput = z.input<
  typeof quotationCustomChargeInputSchema
>;
export type ListQuotationsFilterInput = z.input<
  typeof listQuotationsFilterSchema
>;
