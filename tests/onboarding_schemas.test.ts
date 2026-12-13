import { describe, expect, it } from "vitest";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  formatBusinessTypeLabel,
  mapOnboardingRpcError,
  onboardingSchema,
} from "@/schemas/onboarding";

describe("onboarding validation schema", () => {
  it("accepts complete valid solar company onboarding input", () => {
    const parsed = onboardingSchema.safeParse({
      companyName: "  SunGrid Energy Solutions  ",
      businessType: "both",
      companySlug: "",
      contactEmail: "hello@sungrid.in",
      contactPhone: "+91 98765 43210",
      city: "Pune",
      state: "Maharashtra",
      fullName: "Aarav Mehta",
      ownerPhone: "+91 98765 43210",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.companyName).toBe("SunGrid Energy Solutions");
      expect(parsed.data.businessType).toBe("both");
      expect(parsed.data.companySlug).toBe("");
    }
  });

  it("rejects invalid company name, business type, slug, and phone length", () => {
    const parsed = onboardingSchema.safeParse({
      companyName: "A",
      businessType: "utility_scale",
      companySlug: "Bad Slug!!",
      contactEmail: "invalid",
      contactPhone: "123",
      city: "Pune",
      state: "Maharashtra",
      fullName: "X",
      ownerPhone: "12",
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      const errors = getZodFieldErrors(parsed.error);
      expect(errors.companyName).toBe("Company name must be at least 2 characters.");
      expect(errors.businessType).toBeDefined();
      expect(errors.companySlug).toContain("lowercase letters, numbers, and hyphens");
      expect(errors.contactEmail).toBe("Enter a valid company contact email.");
      expect(errors.contactPhone).toBe("Company phone must be between 7 and 20 characters.");
      expect(errors.fullName).toBe("Your full name must be at least 2 characters.");
      expect(errors.ownerPhone).toBe("Phone number must be between 7 and 20 characters.");
    }
  });

  it("allows empty optional ownerPhone and optional slug", () => {
    const parsed = onboardingSchema.safeParse({
      companyName: "Helios Rooftop EPC",
      businessType: "residential",
      companySlug: "helios-rooftop-epc",
      contactEmail: "ops@helios.in",
      contactPhone: "020-25678910",
      city: "",
      state: "",
      fullName: "Neha Kulkarni",
      ownerPhone: "",
    });

    expect(parsed.success).toBe(true);
  });

  it("maps business type labels and RPC errors safely", () => {
    expect(formatBusinessTypeLabel("residential")).toBe("Residential Solar");
    expect(formatBusinessTypeLabel("commercial")).toBe("Commercial & Industrial Solar");
    expect(formatBusinessTypeLabel("both")).toBe("Both");

    expect(
      mapOnboardingRpcError('Company slug "sungrid" is already in use.')
    ).toContain("already taken");
    expect(mapOnboardingRpcError("Authentication required")).toContain(
      "session expired"
    );
  });
});
