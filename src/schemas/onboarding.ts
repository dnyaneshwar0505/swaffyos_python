import { z } from "zod";
import { BUSINESS_TYPES } from "@/lib/permissions/roles";
import { isValidCompanySlug } from "@/lib/utils/validation";

const PHONE_CHARACTER_PATTERN = /^[0-9+\-\s()]+$/;

const optionalPhoneSchema = z
  .string()
  .trim()
  .refine(
    (value) => value === "" || (value.length >= 7 && value.length <= 20),
    "Phone number must be between 7 and 20 characters."
  )
  .refine(
    (value) => value === "" || PHONE_CHARACTER_PATTERN.test(value),
    "Phone number can only include digits, spaces, +, -, and parentheses."
  );

export const onboardingSchema = z.object({
  companyName: z
    .string()
    .trim()
    .min(2, "Company name must be at least 2 characters.")
    .max(120, "Company name must be 120 characters or fewer."),
  businessType: z.enum(BUSINESS_TYPES, {
    message: "Select the solar business segment you operate in.",
  }),
  companySlug: z
    .string()
    .trim()
    .transform((value) => value.toLowerCase())
    .refine(
      (value) => value === "" || isValidCompanySlug(value),
      "Workspace slug must be 2–80 characters using lowercase letters, numbers, and hyphens."
    ),
  contactEmail: z
    .string()
    .trim()
    .min(1, "Company contact email is required.")
    .max(254, "Email address must be 254 characters or fewer.")
    .email("Enter a valid company contact email."),
  contactPhone: z
    .string()
    .trim()
    .min(7, "Company phone must be between 7 and 20 characters.")
    .max(20, "Company phone must be between 7 and 20 characters.")
    .regex(
      PHONE_CHARACTER_PATTERN,
      "Phone number can only include digits, spaces, +, -, and parentheses."
    ),
  city: z
    .string()
    .trim()
    .max(80, "City must be 80 characters or fewer."),
  state: z
    .string()
    .trim()
    .max(80, "State must be 80 characters or fewer."),
  fullName: z
    .string()
    .trim()
    .min(2, "Your full name must be at least 2 characters.")
    .max(120, "Full name must be 120 characters or fewer."),
  ownerPhone: optionalPhoneSchema,
});

export type OnboardingInput = z.infer<typeof onboardingSchema>;

export const BUSINESS_TYPE_OPTIONS = [
  {
    value: "residential",
    label: "Residential Solar",
    description:
      "Rooftop homes, housing societies, and subsidy-linked residential projects.",
  },
  {
    value: "commercial",
    label: "Commercial & Industrial Solar",
    description:
      "Factories, warehouses, offices, institutions, and C&I EPC contracts.",
  },
  {
    value: "both",
    label: "Both",
    description:
      "Full-spectrum solar company serving both residential and C&I customers.",
  },
] as const;

export function formatBusinessTypeLabel(businessType: string): string {
  const match = BUSINESS_TYPE_OPTIONS.find(
    (option) => option.value === businessType
  );
  return match ? match.label : businessType;
}

/**
 * Maps PostgreSQL / RPC onboarding failures to safe, actionable user messages.
 */
export function mapOnboardingRpcError(message: string | undefined): string {
  if (!message) {
    return "Could not create your company workspace. Please try again.";
  }

  const normalized = message.toLowerCase();

  if (normalized.includes("authentication required")) {
    return "Your session expired. Please sign in again to create your workspace.";
  }

  if (normalized.includes("company slug") && normalized.includes("already in use")) {
    return "That workspace URL slug is already taken. Choose another slug or leave it automatic.";
  }

  if (normalized.includes("company name must be between")) {
    return "Company name must be between 2 and 120 characters.";
  }

  if (normalized.includes("business type must be")) {
    return "Please select a valid solar business type.";
  }

  if (normalized.includes("permission denied")) {
    return "You do not have permission to create a workspace right now. Please sign in again.";
  }

  if (normalized.includes("network") || normalized.includes("fetch")) {
    return "Unable to reach the server. Check your internet connection and try again.";
  }

  return "Could not complete workspace setup. Please review your details and try again.";
}
