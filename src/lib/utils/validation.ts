const MAX_MEDIA_URL_LENGTH = 2048;

const HTTPS_URL_PATTERN = /^https:\/\/[^\s<>"'`]+$/;
const STORAGE_OBJECT_PATH_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[A-Za-z0-9][A-Za-z0-9/_.-]*$/;
const COMPANY_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Validates avatar or logo URLs using the same rules enforced in PostgreSQL:
 * - Max 2048 chars
 * - Must be an `https://` URL or a UUID-prefixed Supabase Storage object path
 * - Never allows `javascript:`, `data:`, `file:`, `http:`, or `..` traversal
 */
export function isValidMediaUrl(value: string | null | undefined): boolean {
  if (!value || value.length === 0 || value.length > MAX_MEDIA_URL_LENGTH) {
    return false;
  }

  if (value.includes("..")) {
    return false;
  }

  return HTTPS_URL_PATTERN.test(value) || STORAGE_OBJECT_PATH_PATTERN.test(value);
}

/**
 * Normalizes optional media URL inputs (trims whitespace; converts empty or invalid
 * strings to null when `rejectInvalid` is false, or throws when strict).
 */
export function sanitizeOptionalMediaUrl(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return null;
  }

  return isValidMediaUrl(trimmed) ? trimmed : null;
}

/**
 * Normalizes a company name into a base kebab-case slug matching PostgreSQL rules.
 */
export function deriveBaseCompanySlug(companyName: string): string {
  const normalized = companyName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  if (normalized.length < 2) {
    return "solar-company";
  }

  return normalized.slice(0, 64);
}

export function isValidCompanySlug(slug: string): boolean {
  return (
    slug.length >= 2 &&
    slug.length <= 80 &&
    COMPANY_SLUG_PATTERN.test(slug)
  );
}

/**
 * Simulates bounded slug collision resolution matching `create_company_workspace()`.
 */
export function resolveUniqueSlugWithRetry(
  companyName: string,
  isTaken: (candidate: string) => boolean,
  suffixGenerator: () => string,
  maxRetries = 5
): string {
  const baseSlug = deriveBaseCompanySlug(companyName);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const candidate =
      attempt === 0
        ? baseSlug
        : `${baseSlug}-${suffixGenerator().replace(/[^a-z0-9]/g, "").slice(0, 6)}`;

    if (!isTaken(candidate)) {
      return candidate;
    }
  }

  throw new Error("Could not allocate a unique company slug after bounded retries.");
}
