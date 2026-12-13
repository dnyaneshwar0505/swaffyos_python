import { z } from "zod";
import { isValidMediaUrl } from "@/lib/utils/validation";
import type {
  ElectricityConnectionType,
  LeadCustomerType,
  LeadRequirementType,
  LeadSource,
  LeadStatus,
  RoofOwnership,
  RoofType,
  ShadingAssessment,
  SiteSurveyStatus,
  SurveyAttachmentKind,
} from "@/types/database";

const PHONE_PATTERN = /^[0-9+\-\s()]+$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const LEAD_CUSTOMER_TYPES: readonly {
  value: LeadCustomerType;
  label: string;
}[] = [
  { value: "homeowner", label: "Homeowner" },
  { value: "housing_society", label: "Housing Society / RWA" },
  { value: "business", label: "Commercial Business" },
  { value: "industrial", label: "Industrial / Factory" },
  { value: "institution", label: "School / Hospital / Institution" },
  { value: "other", label: "Other" },
];

export const LEAD_REQUIREMENT_TYPES: readonly {
  value: LeadRequirementType;
  label: string;
}[] = [
  { value: "residential", label: "Residential Solar" },
  { value: "commercial", label: "Commercial & Industrial Solar" },
];

export const LEAD_SOURCES: readonly { value: LeadSource; label: string }[] = [
  { value: "website", label: "Website Inquiry" },
  { value: "referral", label: "Customer Referral" },
  { value: "phone_inquiry", label: "Phone Inquiry" },
  { value: "walk_in", label: "Walk-in" },
  { value: "social_media", label: "Social Media" },
  { value: "advertisement", label: "Advertisement" },
  { value: "partner", label: "Channel Partner" },
  { value: "manual", label: "Direct / Manual Entry" },
  { value: "other", label: "Other" },
];

export const LEAD_STATUSES: readonly { value: LeadStatus; label: string }[] = [
  { value: "new", label: "New" },
  { value: "contacted", label: "Contacted" },
  { value: "qualified", label: "Qualified" },
  { value: "survey_scheduled", label: "Survey Scheduled" },
  { value: "survey_completed", label: "Survey Completed" },
  { value: "quoted", label: "Quoted" },
  { value: "won", label: "Won" },
  { value: "lost", label: "Lost" },
];

export const ROOF_OWNERSHIP_OPTIONS: readonly {
  value: RoofOwnership;
  label: string;
}[] = [
  { value: "owned", label: "Owned Roof" },
  { value: "shared", label: "Shared / Society Roof" },
  { value: "rented", label: "Leased / Rented" },
];

export const SURVEY_STATUSES: readonly {
  value: SiteSurveyStatus;
  label: string;
}[] = [
  { value: "scheduled", label: "Scheduled" },
  { value: "in_progress", label: "In Progress" },
  { value: "completed", label: "Completed" },
  { value: "approved", label: "Approved" },
  { value: "cancelled", label: "Cancelled" },
];

export const ROOF_TYPES: readonly { value: RoofType; label: string }[] = [
  { value: "rcc_flat", label: "RCC Flat Roof" },
  { value: "tin_shed", label: "Tin / Metal Shed" },
  { value: "sloped_tile", label: "Sloped / Tile Roof" },
  { value: "ground_mount", label: "Ground Mount" },
  { value: "carport", label: "Carport Structure" },
  { value: "other", label: "Other" },
];

export const SHADING_OPTIONS: readonly {
  value: ShadingAssessment;
  label: string;
}[] = [
  { value: "none", label: "No Significant Shading" },
  { value: "partial", label: "Partial / Time-of-Day Shading" },
  { value: "heavy", label: "Heavy Shading" },
  { value: "unknown", label: "Needs Further Assessment" },
];

export const CONNECTION_TYPES: readonly {
  value: ElectricityConnectionType;
  label: string;
}[] = [
  { value: "single_phase", label: "Single Phase (LT)" },
  { value: "three_phase", label: "Three Phase (LT)" },
  { value: "lt_commercial", label: "LT Commercial" },
  { value: "ht_industrial", label: "HT Industrial" },
  { value: "off_grid", label: "Off-Grid / Backup" },
  { value: "unknown", label: "Not Verified Yet" },
];

export const ATTACHMENT_KINDS: readonly {
  value: SurveyAttachmentKind;
  label: string;
}[] = [
  { value: "site_photo", label: "Site / Roof Photograph" },
  { value: "electricity_bill", label: "Electricity Bill" },
  { value: "roof_layout", label: "Roof Layout / Sketch" },
  { value: "document", label: "Technical Document" },
  { value: "other", label: "Other" },
];

function optionalNumberSchema(options: {
  min?: number;
  positive?: boolean;
  max?: number;
  label: string;
}) {
  return z
    .string()
    .trim()
    .transform((raw) => (raw === "" ? null : Number(raw)))
    .refine(
      (val) => val === null || Number.isFinite(val),
      `${options.label} must be a valid number.`
    )
    .refine(
      (val) => val === null || !options.positive || val > 0,
      `${options.label} must be greater than 0.`
    )
    .refine(
      (val) => val === null || options.min === undefined || val >= options.min,
      `${options.label} must be ${options.min} or greater.`
    )
    .refine(
      (val) => val === null || options.max === undefined || val <= options.max,
      `${options.label} exceeds the allowed maximum.`
    );
}

const optionalUuidSchema = z
  .string()
  .trim()
  .transform((val) => (val === "" ? null : val))
  .refine(
    (val) => val === null || UUID_PATTERN.test(val),
    "Select a valid team member."
  );

const optionalDatetimeSchema = z
  .string()
  .trim()
  .transform((val) => {
    if (val === "") {
      return null;
    }
    const parsed = new Date(val);
    return Number.isNaN(parsed.getTime()) ? "INVALID_DATE" : parsed.toISOString();
  })
  .refine((val) => val !== "INVALID_DATE", "Enter a valid date and time.");

export const leadFormSchema = z.object({
  customerName: z
    .string()
    .trim()
    .min(2, "Customer name must be at least 2 characters.")
    .max(120, "Customer name must be 120 characters or fewer."),
  phone: z
    .string()
    .trim()
    .min(7, "Phone number must be between 7 and 20 characters.")
    .max(20, "Phone number must be between 7 and 20 characters.")
    .regex(
      PHONE_PATTERN,
      "Phone number can only include digits, spaces, +, -, and parentheses."
    ),
  email: z
    .string()
    .trim()
    .transform((v) => (v === "" ? null : v))
    .refine(
      (v) => v === null || (v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)),
      "Enter a valid email address."
    ),
  city: z.string().trim().max(80, "City must be 80 characters or fewer."),
  state: z.string().trim().max(80, "State must be 80 characters or fewer."),
  address: z.string().trim().max(300, "Address must be 300 characters or fewer."),
  customerType: z.enum([
    "homeowner",
    "housing_society",
    "business",
    "industrial",
    "institution",
    "other",
  ]),
  requirementType: z.enum(["residential", "commercial"]),
  monthlyBillInr: optionalNumberSchema({
    min: 0,
    max: 100000000,
    label: "Monthly electricity bill",
  }),
  monthlyConsumptionKwh: optionalNumberSchema({
    min: 0,
    max: 10000000,
    label: "Monthly consumption (kWh)",
  }),
  expectedCapacityKw: optionalNumberSchema({
    positive: true,
    max: 100000,
    label: "Expected system capacity (kW)",
  }),
  commercialBusinessName: z
    .string()
    .trim()
    .max(120, "Business name must be 120 characters or fewer."),
  gstNumber: z
    .string()
    .trim()
    .max(20, "GST number must be 20 characters or fewer."),
  roofOwnership: z
    .union([z.literal(""), z.enum(["owned", "rented", "shared"])])
    .transform((v) => (v === "" ? null : v)),
  leadSource: z.enum([
    "website",
    "referral",
    "walk_in",
    "phone_inquiry",
    "social_media",
    "partner",
    "advertisement",
    "manual",
    "other",
  ]),
  status: z.enum([
    "new",
    "contacted",
    "qualified",
    "survey_scheduled",
    "survey_completed",
    "quoted",
    "won",
    "lost",
  ]),
  assignedTo: optionalUuidSchema,
  followUpAt: optionalDatetimeSchema,
  notes: z.string().trim().max(4000, "Notes must be 4000 characters or fewer."),
  lostReason: z
    .string()
    .trim()
    .max(300, "Lost reason must be 300 characters or fewer."),
});

export type LeadFormRawInput = z.input<typeof leadFormSchema>;
export type LeadFormParsedInput = z.output<typeof leadFormSchema>;

export const leadNoteSchema = z.object({
  leadId: z.string().regex(UUID_PATTERN, "Invalid lead identifier."),
  note: z
    .string()
    .trim()
    .min(1, "Enter a note or follow-up update.")
    .max(2000, "Note must be 2000 characters or fewer."),
  followUpAt: optionalDatetimeSchema,
  status: z
    .enum([
      "new",
      "contacted",
      "qualified",
      "survey_scheduled",
      "survey_completed",
      "quoted",
      "won",
      "lost",
    ])
    .optional(),
});

export const siteSurveyFormSchema = z.object({
  leadId: z.string().regex(UUID_PATTERN, "Select a valid lead."),
  status: z.enum(["scheduled", "in_progress", "completed", "approved", "cancelled"]),
  scheduledFor: optionalDatetimeSchema,
  surveyorUserId: optionalUuidSchema,
  siteAddress: z
    .string()
    .trim()
    .min(3, "Site address must be at least 3 characters.")
    .max(300, "Site address must be 300 characters or fewer."),
  roofType: z
    .union([
      z.literal(""),
      z.enum([
        "rcc_flat",
        "tin_shed",
        "sloped_tile",
        "ground_mount",
        "carport",
        "other",
      ]),
    ])
    .transform((v) => (v === "" ? null : v)),
  availableRoofAreaSqft: optionalNumberSchema({
    min: 0,
    max: 10000000,
    label: "Available roof area (sq ft)",
  }),
  shadingAssessment: z
    .union([z.literal(""), z.enum(["none", "partial", "heavy", "unknown"])])
    .transform((v) => (v === "" ? null : v)),
  electricityConnectionType: z
    .union([
      z.literal(""),
      z.enum([
        "single_phase",
        "three_phase",
        "lt_commercial",
        "ht_industrial",
        "off_grid",
        "unknown",
      ]),
    ])
    .transform((v) => (v === "" ? null : v)),
  discomName: z
    .string()
    .trim()
    .max(120, "DISCOM name must be 120 characters or fewer."),
  sanctionedLoadKw: optionalNumberSchema({
    min: 0,
    max: 100000,
    label: "Sanctioned load (kW)",
  }),
  recommendedCapacityKw: optionalNumberSchema({
    positive: true,
    max: 100000,
    label: "Recommended system capacity (kW)",
  }),
  surveyNotes: z
    .string()
    .trim()
    .max(4000, "Survey notes must be 4000 characters or fewer."),
});

export type SiteSurveyFormRawInput = z.input<typeof siteSurveyFormSchema>;
export type SiteSurveyFormParsedInput = z.output<typeof siteSurveyFormSchema>;

export const surveyAttachmentSchema = z.object({
  surveyId: z.string().regex(UUID_PATTERN, "Invalid survey identifier."),
  leadId: z.string().regex(UUID_PATTERN, "Invalid lead identifier."),
  attachmentKind: z.enum([
    "site_photo",
    "electricity_bill",
    "roof_layout",
    "document",
    "other",
  ]),
  title: z
    .string()
    .trim()
    .min(1, "Attachment title is required.")
    .max(120, "Title must be 120 characters or fewer."),
  fileUrl: z
    .string()
    .trim()
    .refine(
      (v) => isValidMediaUrl(v),
      "Provide a valid https:// file link or UUID-prefixed storage path."
    ),
  notes: z.string().trim().max(300, "Notes must be 300 characters or fewer."),
});

function lookupLabel<T extends string>(
  items: readonly { value: T; label: string }[],
  value: string | null | undefined
): string {
  if (!value) {
    return "Not set";
  }
  return items.find((item) => item.value === value)?.label ?? value;
}

export const formatLeadStatus = (status: string) => lookupLabel(LEAD_STATUSES, status);
export const formatLeadSource = (source: string) => lookupLabel(LEAD_SOURCES, source);
export const formatCustomerType = (type: string) =>
  lookupLabel(LEAD_CUSTOMER_TYPES, type);
export const formatRequirementType = (type: string) =>
  lookupLabel(LEAD_REQUIREMENT_TYPES, type);
export const formatSurveyStatus = (status: string) =>
  lookupLabel(SURVEY_STATUSES, status);
export const formatRoofType = (type: string | null | undefined) =>
  lookupLabel(ROOF_TYPES, type);
export const formatConnectionType = (type: string | null | undefined) =>
  lookupLabel(CONNECTION_TYPES, type);
export const formatShadingAssessment = (shading: string | null | undefined) =>
  lookupLabel(SHADING_OPTIONS, shading);
export const formatAttachmentKind = (kind: string) =>
  lookupLabel(ATTACHMENT_KINDS, kind);
