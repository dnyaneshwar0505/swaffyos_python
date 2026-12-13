import { describe, expect, it } from "vitest";
import {
  DEFAULT_AUTHENTICATED_PATH,
  buildLoginRedirectUrl,
  isAuthRoute,
  isProtectedRoute,
  sanitizeRedirectPath,
} from "@/lib/auth/redirect";

describe("auth redirect helpers", () => {
  it("allows safe relative application paths", () => {
    expect(sanitizeRedirectPath("/workspace")).toBe("/workspace");
    expect(sanitizeRedirectPath("/workspace/settings?tab=profile")).toBe(
      "/workspace/settings?tab=profile"
    );
  });

  it("blocks external, protocol-relative, backslash, and auth-loop targets", () => {
    expect(sanitizeRedirectPath("https://evil.example/phish")).toBe(
      DEFAULT_AUTHENTICATED_PATH
    );
    expect(sanitizeRedirectPath("//evil.example")).toBe(DEFAULT_AUTHENTICATED_PATH);
    expect(sanitizeRedirectPath("/\\evil.example")).toBe(DEFAULT_AUTHENTICATED_PATH);
    expect(sanitizeRedirectPath("/login")).toBe(DEFAULT_AUTHENTICATED_PATH);
    expect(sanitizeRedirectPath("/signup?foo=1")).toBe(DEFAULT_AUTHENTICATED_PATH);
    expect(sanitizeRedirectPath("/auth/callback?code=123")).toBe(
      DEFAULT_AUTHENTICATED_PATH
    );
  });

  it("identifies protected and auth routes accurately", () => {
    expect(isProtectedRoute("/workspace")).toBe(true);
    expect(isProtectedRoute("/workspace/overview")).toBe(true);
    expect(isProtectedRoute("/onboarding")).toBe(true);
    expect(isProtectedRoute("/calculator")).toBe(true);
    expect(isProtectedRoute("/")).toBe(false);
    expect(isAuthRoute("/login")).toBe(true);
    expect(isAuthRoute("/signup")).toBe(true);
    expect(isAuthRoute("/workspace")).toBe(false);
  });

  it("builds login redirect url with encoded safe next parameter", () => {
    expect(buildLoginRedirectUrl("/workspace", "?view=account")).toBe(
      "/login?next=%2Fworkspace%3Fview%3Daccount"
    );
  });
});
