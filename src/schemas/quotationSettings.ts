import { z } from "zod";
import { isValidMediaUrl } from "@/lib/utils/validation";
import type { Json, Tables } from "@/types/database";

export const GSTIN_PATTERN =
  /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;
export const PIN_CODE_PATTERN = /^[1-9][0-9]{5}$/;
export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const BANK_ACCOUNT_NUMBER_PATTERN = /^[A-Za-z0-9]{6,24}$/;
export const PHONE_PATTERN = /^[0-9+\-\s()]+$/;
export const QUOTATION_PREFIX_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,11}$/;
export const HEX_COLOR_PATTERN = /^#[0-9A-Fa-f]{6}$/;

export const DEFAULT_QUOTATION_PREFIX = "QT";

export interface PaymentMilestoneItem {
  label: string;
  percentage: number;
}

export interface CompanyBankDetailsView {
  pan: string | null;
  bankAccountHolderName: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  bankIfscCode: string | null;
  bankBranch: string | null;
}

export interface CompanyBusinessProfileView {
  legalName: string | null;
  gstin: string | null;
  registeredAddress: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  signatoryName: string | null;
  signatoryDesignation: string | null;
  logoUrl: string | null;
  primaryColor: string | null;
}

export interface CompanyQuotationDefaultsView {
  quotationPrefix: string;
  defaultValidityDays: number | null;
  residentialTermsAndConditions: string | null;
  commercialTermsAndConditions: string | null;
  residentialPaymentMilestones: PaymentMilestoneItem[];
  commercialPaymentMilestones: PaymentMilestoneItem[];
  defaultCustomerNotes: string | null;
  defaultInternalReviewInstructions: string | null;
  defaultFooterText: string | null;
}

export interface QuotationSettingsReadiness {
  missingProfileFields: string[];
  missingBankFields: string[];
  missingDefaultFields: string[];
  isProfileConfigured: boolean;
  isBankConfigured: boolean;
  isDefaultsConfigured: boolean;
}

function optionalTransformedText(
  normalize: (raw: string) => string,
  rules: {
    pattern?: { regex: RegExp; message: string };
    minLength?: { min: number; message: string };
    maxLength?: { max: number; message: string };
    custom?: { check: (val: string) => boolean; message: string };
  }
) {
  let schema = z
    .union([z.string(), z.null(), z.undefined()])
    .transform((v) => {
      if (typeof v !== "string") {
        return null;
      }
      const normalized = normalize(v);
      return normalized === "" ? null : normalized;
    });

  if (rules.minLength) {
    const { min, message } = rules.minLength;
    schema = schema.refine((v) => v === null || v.length >= min, message);
  }
  if (rules.maxLength) {
    const { max, message } = rules.maxLength;
    schema = schema.refine((v) => v === null || v.length <= max, message);
  }
  if (rules.pattern) {
    const { regex, message } = rules.pattern;
    schema = schema.refine((v) => v === null || regex.test(v), message);
  }
  if (rules.custom) {
    const { check, message } = rules.custom;
    schema = schema.refine((v) => v === null || check(v), message);
  }

  return schema.optional().transform((v) => v ?? null);
}

function optionalTrimmedString(
  maxLength: number,
  label: string,
  minLength = 1
) {
  return optionalTransformedText((v) => v.trim(), {
    minLength: {
      min: minLength,
      message: `${label} must be at least ${minLength} characters.`,
    },
    maxLength: {
      max: maxLength,
      message: `${label} must be ${maxLength} characters or fewer.`,
    },
  });
}

export const companyBusinessProfileSchema = z
  .object({
    legalName: z
      .string()
      .trim()
      .min(2, "Registered legal name must be at least 2 characters.")
      .max(160, "Registered legal name must be 160 characters or fewer."),
    gstin: optionalTransformedText((v) => v.trim().toUpperCase(), {
      pattern: {
        regex: GSTIN_PATTERN,
        message:
          "Enter a valid 15-character Indian GSTIN (e.g., 27AABCU9603R1ZM).",
      },
    }),
    pan: optionalTransformedText((v) => v.trim().toUpperCase(), {
      pattern: {
        regex: PAN_PATTERN,
        message: "Enter a valid 10-character Indian PAN (e.g., AABCU9603R).",
      },
    }),
    registeredAddress: optionalTrimmedString(400, "Registered business address", 3),
    city: optionalTrimmedString(80, "City", 1),
    state: optionalTrimmedString(80, "State", 1),
    pinCode: optionalTransformedText((v) => v.trim(), {
      pattern: {
        regex: PIN_CODE_PATTERN,
        message: "Enter a valid 6-digit Indian PIN code.",
      },
    }),
    contactEmail: optionalTransformedText((v) => v.trim().toLowerCase(), {
      custom: {
        check: (v) => z.string().email().max(320).safeParse(v).success,
        message: "Enter a valid business contact email address.",
      },
    }),
    contactPhone: optionalTransformedText((v) => v.trim(), {
      custom: {
        check: (v) =>
          v.length >= 7 && v.length <= 20 && PHONE_PATTERN.test(v),
        message: "Business phone must be 7 to 20 valid phone characters.",
      },
    }),
    signatoryName: optionalTrimmedString(120, "Authorized signatory name", 1),
    signatoryDesignation: optionalTrimmedString(
      120,
      "Authorized signatory designation",
      1
    ),
    bankAccountHolderName: optionalTrimmedString(
      160,
      "Bank account holder name",
      2
    ),
    bankName: optionalTrimmedString(120, "Bank name", 2),
    bankAccountNumber: optionalTransformedText(
      (v) => v.replace(/\s+/g, "").trim(),
      {
        pattern: {
          regex: BANK_ACCOUNT_NUMBER_PATTERN,
          message: "Bank account number must be 6 to 24 letters or digits.",
        },
      }
    ),
    bankIfscCode: optionalTransformedText((v) => v.trim().toUpperCase(), {
      pattern: {
        regex: IFSC_PATTERN,
        message: "Enter a valid 11-character IFSC code (e.g., HDFC0001234).",
      },
    }),
    bankBranch: optionalTrimmedString(120, "Bank branch", 2),
    logoUrl: optionalTransformedText((v) => v.trim(), {
      custom: {
        check: (v) => isValidMediaUrl(v),
        message: "Logo URL must be an HTTPS URL or valid workspace media path.",
      },
    }),
    primaryColor: optionalTransformedText((v) => v.trim(), {
      pattern: {
        regex: HEX_COLOR_PATTERN,
        message:
          "Primary brand color must be a 6-digit hex color (e.g., #D97706).",
      },
    }),
  })
  .superRefine((val, ctx) => {
    const anyBankFieldProvided = Boolean(
      val.bankAccountHolderName ||
        val.bankName ||
        val.bankAccountNumber ||
        val.bankIfscCode ||
        val.bankBranch
    );

    if (anyBankFieldProvided) {
      if (!val.bankAccountHolderName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bankAccountHolderName"],
          message:
            "Account holder name is required when configuring bank details.",
        });
      }
      if (!val.bankName) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bankName"],
          message: "Bank name is required when configuring bank details.",
        });
      }
      if (!val.bankAccountNumber) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bankAccountNumber"],
          message: "Account number is required when configuring bank details.",
        });
      }
      if (!val.bankIfscCode) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bankIfscCode"],
          message: "IFSC code is required when configuring bank details.",
        });
      }
    }
  });

export type CompanyBusinessProfileInput = z.input<
  typeof companyBusinessProfileSchema
>;

export const paymentMilestoneSchema = z.object({
  label: z
    .string()
    .trim()
    .min(2, "Milestone label must be at least 2 characters.")
    .max(120, "Milestone label must be 120 characters or fewer."),
  percentage: z
    .union([z.number(), z.string()])
    .transform((v) => (typeof v === "string" ? Number(v.trim()) : v))
    .refine(
      (v) => typeof v === "number" && Number.isFinite(v),
      "Milestone percentage must be a valid number."
    )
    .refine(
      (v) => v >= 0 && v <= 100,
      "Milestone percentage must be between 0% and 100%."
    )
    .transform((v) => Math.round((v + Number.EPSILON) * 100) / 100),
});

export function validateMilestonesTotal(
  milestones: readonly PaymentMilestoneItem[]
): { ok: true; totalPct: number } | { ok: false; totalPct: number; message: string } {
  if (milestones.length === 0) {
    return { ok: true, totalPct: 0 };
  }

  let totalBasisPoints = 0;
  for (const milestone of milestones) {
    totalBasisPoints += Math.round((milestone.percentage + Number.EPSILON) * 100);
  }
  const totalPct = Math.round(totalBasisPoints) / 100;

  if (totalBasisPoints !== 10000) {
    return {
      ok: false,
      totalPct,
      message: `Configured payment milestones must total exactly 100% (currently ${totalPct}%).`,
    };
  }

  return { ok: true, totalPct };
}

export const paymentMilestonesListSchema = z
  .array(paymentMilestoneSchema)
  .max(12, "Configure at most 12 payment milestones per segment.")
  .superRefine((items, ctx) => {
    const check = validateMilestonesTotal(items);
    if (!check.ok) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: check.message,
      });
    }
  });

export const quotationDefaultsSchema = z.object({
  quotationPrefix: z
    .string()
    .trim()
    .transform((v) => v.toUpperCase())
    .refine(
      (v) => QUOTATION_PREFIX_PATTERN.test(v),
      "Quotation prefix must be 1 to 12 uppercase letters, numbers, or hyphens (starting with a letter or digit)."
    ),
  defaultValidityDays: z
    .union([z.number(), z.string()])
    .transform((v) => {
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? Number.NaN : Number(trimmed);
      }
      return v;
    })
    .refine(
      (v) => typeof v === "number" && Number.isFinite(v) && Number.isInteger(v),
      "Default validity period must be a whole number of days."
    )
    .refine(
      (v) => v >= 1 && v <= 365,
      "Default validity period must be between 1 and 365 days."
    ),
  residentialTermsAndConditions: optionalTrimmedString(
    8000,
    "Residential terms and conditions",
    1
  ),
  commercialTermsAndConditions: optionalTrimmedString(
    8000,
    "Commercial terms and conditions",
    1
  ),
  residentialPaymentMilestones: paymentMilestonesListSchema.default([]),
  commercialPaymentMilestones: paymentMilestonesListSchema.default([]),
  defaultCustomerNotes: optionalTrimmedString(
    3000,
    "Default customer-facing notes",
    1
  ),
  defaultInternalReviewInstructions: optionalTrimmedString(
    3000,
    "Default internal review instructions",
    1
  ),
  defaultFooterText: optionalTrimmedString(
    1000,
    "Default quotation footer text",
    1
  ),
});

export type QuotationDefaultsInput = z.input<typeof quotationDefaultsSchema>;
export type ParsedQuotationDefaults = z.output<typeof quotationDefaultsSchema>;

function readStringField(
  record: Record<string, unknown>,
  snakeKey: string,
  camelKey: string
): string | null {
  const val = record[snakeKey] ?? record[camelKey];
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readIntField(
  record: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
  min: number,
  max: number
): number | null {
  const val = record[snakeKey] ?? record[camelKey];
  if (
    typeof val === "number" &&
    Number.isFinite(val) &&
    Number.isInteger(val) &&
    val >= min &&
    val <= max
  ) {
    return val;
  }
  return null;
}

function readMilestonesField(
  record: Record<string, unknown>,
  snakeKey: string,
  camelKey: string
): PaymentMilestoneItem[] {
  const raw = record[snakeKey] ?? record[camelKey];
  if (!Array.isArray(raw)) {
    return [];
  }
  const parsed = paymentMilestonesListSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/**
 * Safely parses `company_settings.quotation_defaults` without inventing
 * missing company-specific commitments (returns null/empty for unconfigured fields,
 * except the documented `"QT"` prefix fallback).
 */
export function resolveCompanyQuotationDefaults(
  rawJson: Json | null | undefined
): CompanyQuotationDefaultsView {
  const empty: CompanyQuotationDefaultsView = {
    quotationPrefix: DEFAULT_QUOTATION_PREFIX,
    defaultValidityDays: null,
    residentialTermsAndConditions: null,
    commercialTermsAndConditions: null,
    residentialPaymentMilestones: [],
    commercialPaymentMilestones: [],
    defaultCustomerNotes: null,
    defaultInternalReviewInstructions: null,
    defaultFooterText: null,
  };

  if (!rawJson || typeof rawJson !== "object" || Array.isArray(rawJson)) {
    return empty;
  }

  const record = rawJson as Record<string, unknown>;
  const rawPrefix = readStringField(
    record,
    "quotation_prefix",
    "quotationPrefix"
  )?.toUpperCase();

  return {
    quotationPrefix:
      rawPrefix && QUOTATION_PREFIX_PATTERN.test(rawPrefix)
        ? rawPrefix
        : DEFAULT_QUOTATION_PREFIX,
    defaultValidityDays: readIntField(
      record,
      "default_validity_days",
      "defaultValidityDays",
      1,
      365
    ),
    residentialTermsAndConditions: readStringField(
      record,
      "residential_terms_and_conditions",
      "residentialTermsAndConditions"
    ),
    commercialTermsAndConditions: readStringField(
      record,
      "commercial_terms_and_conditions",
      "commercialTermsAndConditions"
    ),
    residentialPaymentMilestones: readMilestonesField(
      record,
      "residential_payment_milestones",
      "residentialPaymentMilestones"
    ),
    commercialPaymentMilestones: readMilestonesField(
      record,
      "commercial_payment_milestones",
      "commercialPaymentMilestones"
    ),
    defaultCustomerNotes: readStringField(
      record,
      "default_customer_notes",
      "defaultCustomerNotes"
    ),
    defaultInternalReviewInstructions: readStringField(
      record,
      "default_internal_review_instructions",
      "defaultInternalReviewInstructions"
    ),
    defaultFooterText: readStringField(
      record,
      "default_footer_text",
      "defaultFooterText"
    ),
  };
}

export function serializeQuotationDefaultsJson(
  parsed: ParsedQuotationDefaults
): Json {
  return {
    quotation_prefix: parsed.quotationPrefix,
    default_validity_days: parsed.defaultValidityDays,
    residential_terms_and_conditions: parsed.residentialTermsAndConditions,
    commercial_terms_and_conditions: parsed.commercialTermsAndConditions,
    residential_payment_milestones: parsed.residentialPaymentMilestones.map(
      (m) => ({
        label: m.label,
        percentage: m.percentage,
      })
    ),
    commercial_payment_milestones: parsed.commercialPaymentMilestones.map(
      (m) => ({
        label: m.label,
        percentage: m.percentage,
      })
    ),
    default_customer_notes: parsed.defaultCustomerNotes,
    default_internal_review_instructions:
      parsed.defaultInternalReviewInstructions,
    default_footer_text: parsed.defaultFooterText,
  };
}

export function resolveCompanyBusinessProfile(
  row: Tables<"company_business_profiles"> | null | undefined,
  companyBrand?: {
    logoUrl: string | null;
    primaryColor: string | null;
  }
): CompanyBusinessProfileView {
  return {
    legalName: row?.legal_name ?? null,
    gstin: row?.gstin ?? null,
    registeredAddress: row?.registered_address ?? null,
    city: row?.city ?? null,
    state: row?.state ?? null,
    pinCode: row?.pin_code ?? null,
    contactEmail: row?.contact_email ?? null,
    contactPhone: row?.contact_phone ?? null,
    signatoryName: row?.signatory_name ?? null,
    signatoryDesignation: row?.signatory_designation ?? null,
    logoUrl: companyBrand?.logoUrl ?? null,
    primaryColor: companyBrand?.primaryColor ?? null,
  };
}

export function resolveCompanyBankDetails(
  row: Tables<"company_financial_profiles"> | null | undefined
): CompanyBankDetailsView | null {
  if (!row) {
    return null;
  }
  return {
    pan: row.pan ?? null,
    bankAccountHolderName: row.bank_account_holder_name ?? null,
    bankName: row.bank_name ?? null,
    bankAccountNumber: row.bank_account_number ?? null,
    bankIfscCode: row.bank_ifsc_code ?? null,
    bankBranch: row.bank_branch ?? null,
  };
}

export function computeQuotationSettingsReadiness(params: {
  businessProfile: CompanyBusinessProfileView;
  bankDetails: CompanyBankDetailsView | null;
  quotationDefaults: CompanyQuotationDefaultsView;
  canViewBankDetails: boolean;
  availableSegments: readonly ("residential" | "commercial")[];
}): QuotationSettingsReadiness {
  const {
    businessProfile,
    bankDetails,
    quotationDefaults,
    canViewBankDetails,
    availableSegments,
  } = params;

  const missingProfileFields: string[] = [];
  if (!businessProfile.legalName) missingProfileFields.push("Registered legal name");
  if (!businessProfile.gstin) missingProfileFields.push("GSTIN");
  if (!businessProfile.registeredAddress)
    missingProfileFields.push("Registered address");
  if (!businessProfile.signatoryName)
    missingProfileFields.push("Authorized signatory");

  const missingBankFields: string[] = [];
  if (canViewBankDetails) {
    if (!bankDetails?.pan) missingBankFields.push("Company PAN");
    if (
      !bankDetails?.bankAccountHolderName ||
      !bankDetails?.bankName ||
      !bankDetails?.bankAccountNumber ||
      !bankDetails?.bankIfscCode
    ) {
      missingBankFields.push("Bank account details");
    }
  }

  const missingDefaultFields: string[] = [];
  if (quotationDefaults.defaultValidityDays === null) {
    missingDefaultFields.push("Default validity period");
  }
  if (
    availableSegments.includes("residential") &&
    !quotationDefaults.residentialTermsAndConditions
  ) {
    missingDefaultFields.push("Residential terms & conditions");
  }
  if (
    availableSegments.includes("commercial") &&
    !quotationDefaults.commercialTermsAndConditions
  ) {
    missingDefaultFields.push("Commercial terms & conditions");
  }

  return {
    missingProfileFields,
    missingBankFields,
    missingDefaultFields,
    isProfileConfigured: missingProfileFields.length === 0,
    isBankConfigured: !canViewBankDetails || missingBankFields.length === 0,
    isDefaultsConfigured: missingDefaultFields.length === 0,
  };
}
