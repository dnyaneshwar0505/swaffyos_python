import { describe, expect, it } from "vitest";
import { mapAuthQueryNotice, mapSupabaseAuthError } from "@/lib/auth/errors";

describe("auth error and notice mapping", () => {
  it("maps known Supabase errors to user-friendly messages", () => {
    expect(mapSupabaseAuthError("Invalid login credentials")).toContain(
      "Incorrect email or password"
    );
    expect(mapSupabaseAuthError("Email not confirmed")).toContain(
      "not confirmed yet"
    );
    expect(mapSupabaseAuthError("User already registered")).toContain(
      "already exists"
    );
    expect(mapSupabaseAuthError("over_email_send_rate_limit")).toContain(
      "Too many authentication attempts"
    );
  });

  it("maps callback and sign-out query parameters cleanly", () => {
    expect(mapAuthQueryNotice({ error: "verification_failed" })?.tone).toBe("error");
    expect(mapAuthQueryNotice({ signedOut: "1" })).toEqual({
      tone: "info",
      message: "You have been signed out of SWAFFY SOLAR OS.",
    });
    expect(mapAuthQueryNotice({})).toBeNull();
  });
});
