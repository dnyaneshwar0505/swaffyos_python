import { describe, expect, it } from "vitest";
import { getZodFieldErrors, loginSchema, signupSchema } from "@/schemas/auth";

describe("auth validation schemas", () => {
  it("accepts valid login credentials and trims email", () => {
    const parsed = loginSchema.safeParse({
      email: "  founder@solarepc.in  ",
      password: "Password123",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.email).toBe("founder@solarepc.in");
    }
  });

  it("rejects empty or invalid login input with clear field messages", () => {
    const parsed = loginSchema.safeParse({
      email: "not-an-email",
      password: "",
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = getZodFieldErrors(parsed.error);
      expect(errors.email).toBe("Enter a valid email address.");
      expect(errors.password).toBe("Password is required.");
    }
  });

  it("accepts valid signup details", () => {
    const parsed = signupSchema.safeParse({
      fullName: "  Aarav Mehta  ",
      email: "aarav@sungrid.in",
      password: "SolarPass!2026",
      confirmPassword: "SolarPass!2026",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.fullName).toBe("Aarav Mehta");
    }
  });

  it("rejects short password, short name, and mismatched confirmation", () => {
    const parsed = signupSchema.safeParse({
      fullName: "A",
      email: "aarav@sungrid.in",
      password: "short",
      confirmPassword: "different",
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = getZodFieldErrors(parsed.error);
      expect(errors.fullName).toBe("Full name must be at least 2 characters.");
      expect(errors.password).toBe("Password must be at least 8 characters.");
      expect(errors.confirmPassword).toBe("Passwords do not match.");
    }
  });
});
