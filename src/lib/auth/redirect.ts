export const DEFAULT_AUTHENTICATED_PATH = "/workspace";
export const ONBOARDING_PATH = "/onboarding";
export const LOGIN_PATH = "/login";
export const SIGNUP_PATH = "/signup";

const AUTH_FLOW_PREFIXES = ["/login", "/signup", "/auth/"] as const;
const PROTECTED_PREFIXES = [
  "/workspace",
  "/onboarding",
  "/leads",
  "/surveys",
  "/calculator",
  "/products",
  "/suppliers",
  "/quotations",
  "/projects",
  "/settings",
] as const;

/**
 * Validates an internal redirect target to prevent open redirects and auth loops.
 */
export function sanitizeRedirectPath(
  candidate: string | null | undefined,
  fallback: string = DEFAULT_AUTHENTICATED_PATH
): string {
  if (!candidate) {
    return fallback;
  }

  const trimmed = candidate.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return fallback;
  }

  if (trimmed.includes("\\") || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    return fallback;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed, "http://localhost");
  } catch {
    return fallback;
  }

  if (parsedUrl.origin !== "http://localhost") {
    return fallback;
  }

  const normalized = `${parsedUrl.pathname}${parsedUrl.search}${parsedUrl.hash}`;
  if (
    AUTH_FLOW_PREFIXES.some(
      (prefix) =>
        parsedUrl.pathname === prefix ||
        (prefix.endsWith("/") && parsedUrl.pathname.startsWith(prefix)) ||
        parsedUrl.pathname.startsWith(`${prefix}/`)
    )
  ) {
    return fallback;
  }

  return normalized;
}

export function isAuthRoute(pathname: string): boolean {
  return pathname === LOGIN_PATH || pathname === SIGNUP_PATH;
}

export function isProtectedRoute(pathname: string): boolean {
  const cleanPath = pathname.split(/[?#]/)[0] ?? pathname;
  return PROTECTED_PREFIXES.some(
    (prefix) => cleanPath === prefix || cleanPath.startsWith(`${prefix}/`)
  );
}

export function buildLoginRedirectUrl(pathname: string, search = ""): string {
  const target = sanitizeRedirectPath(`${pathname}${search}`, DEFAULT_AUTHENTICATED_PATH);
  const params = new URLSearchParams({ next: target });
  return `${LOGIN_PATH}?${params.toString()}`;
}
