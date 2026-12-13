import type { Json } from "@/types/database";

export interface BusinessContactDetails {
  defaultSegment: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  city: string | null;
  state: string | null;
}

function readOptionalString(
  record: Record<string, Json | undefined>,
  key: string
): string | null {
  const value = record[key];
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts typed contact metadata from `company_settings.business_config` jsonb.
 */
export function extractBusinessContactDetails(
  businessConfig: Json | null | undefined
): BusinessContactDetails {
  if (!businessConfig || typeof businessConfig !== "object" || Array.isArray(businessConfig)) {
    return {
      defaultSegment: null,
      contactEmail: null,
      contactPhone: null,
      city: null,
      state: null,
    };
  }

  const record = businessConfig as Record<string, Json | undefined>;
  return {
    defaultSegment: readOptionalString(record, "default_segment"),
    contactEmail: readOptionalString(record, "contact_email"),
    contactPhone: readOptionalString(record, "contact_phone"),
    city: readOptionalString(record, "city"),
    state: readOptionalString(record, "state"),
  };
}
