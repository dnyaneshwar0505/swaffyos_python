/**
 * Maps Supabase Auth errors and callback query codes to clear, user-safe messages.
 */
export function mapSupabaseAuthError(message: string | undefined): string {
  if (!message) {
    return "Authentication could not be completed. Please try again.";
  }

  const normalized = message.toLowerCase();

  if (normalized.includes("invalid login credentials")) {
    return "Incorrect email or password. Please check your details and try again.";
  }

  if (normalized.includes("email not confirmed")) {
    return "Your email address is not confirmed yet. Check your inbox for the confirmation link.";
  }

  if (
    normalized.includes("user already registered") ||
    normalized.includes("already been registered")
  ) {
    return "An account with this email already exists. Sign in instead or use another email.";
  }

  if (
    normalized.includes("too many requests") ||
    normalized.includes("rate limit") ||
    normalized.includes("over_email_send_rate_limit")
  ) {
    return "Too many authentication attempts. Please wait a minute before trying again.";
  }

  if (normalized.includes("weak password") || normalized.includes("password should be")) {
    return "Please choose a stronger password with at least 8 characters.";
  }

  if (normalized.includes("network") || normalized.includes("fetch")) {
    return "Unable to reach the authentication service. Check your connection and try again.";
  }

  return "Authentication failed. Please verify your details and try again.";
}

export function mapAuthQueryNotice(params: {
  error?: string;
  signedOut?: string;
}): { tone: "error" | "info" | "success"; message: string } | null {
  if (params.error) {
    switch (params.error) {
      case "verification_failed":
      case "auth_callback_error":
        return {
          tone: "error",
          message:
            "Your verification link is invalid or has expired. Please sign in or request a new link.",
        };
      case "auth_unconfigured":
        return {
          tone: "error",
          message:
            "Supabase authentication credentials are not configured in this environment.",
        };
      default:
        return {
          tone: "error",
          message: "Unable to complete authentication. Please sign in again.",
        };
    }
  }

  if (params.signedOut === "1") {
    return {
      tone: "info",
      message: "You have been signed out of SWAFFY SOLAR OS.",
    };
  }

  return null;
}
