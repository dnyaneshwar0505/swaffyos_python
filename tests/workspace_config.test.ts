import { describe, expect, it } from "vitest";
import { extractBusinessContactDetails } from "@/lib/workspace/config";

describe("workspace business_config extraction", () => {
  it("extracts trimmed contact metadata from valid jsonb object", () => {
    const details = extractBusinessContactDetails({
      default_segment: "commercial",
      contact_email: "  ops@sungrid.in  ",
      contact_phone: " +91 98765 43210 ",
      city: " Pune ",
      state: " Maharashtra ",
    });

    expect(details).toEqual({
      defaultSegment: "commercial",
      contactEmail: "ops@sungrid.in",
      contactPhone: "+91 98765 43210",
      city: "Pune",
      state: "Maharashtra",
    });
  });

  it("handles null, array, or empty fields safely", () => {
    expect(extractBusinessContactDetails(null)).toEqual({
      defaultSegment: null,
      contactEmail: null,
      contactPhone: null,
      city: null,
      state: null,
    });

    expect(extractBusinessContactDetails(["unexpected"])).toEqual({
      defaultSegment: null,
      contactEmail: null,
      contactPhone: null,
      city: null,
      state: null,
    });
  });
});
