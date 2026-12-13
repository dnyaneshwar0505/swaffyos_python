import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import {
  createInitialCommercialFormValues,
  createInitialResidentialFormValues,
  evaluateCommercialForm,
  evaluateResidentialForm,
  resolveAvailableSegments,
  resolveInitialSegment,
} from "@/lib/calculator/workspaceHelpers";
import { isProtectedRoute } from "@/lib/auth/redirect";
import { hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";

describe("calculator route and permission protection", () => {
  it("marks /calculator as a protected route requiring authentication", () => {
    expect(isProtectedRoute("/calculator")).toBe(true);
    expect(isProtectedRoute("/calculator?segment=commercial")).toBe(true);
  });

  it("enforces calculator:use permission across workspace roles", () => {
    expect(hasPermission("owner", "calculator:use")).toBe(true);
    expect(hasPermission("company_admin", "calculator:use")).toBe(true);
    expect(hasPermission("sales_manager", "calculator:use")).toBe(true);
    expect(hasPermission("sales_executive", "calculator:use")).toBe(true);
    expect(hasPermission("surveyor", "calculator:use")).toBe(true);

    expect(hasPermission("project_manager", "calculator:use")).toBe(false);
    expect(hasPermission("operations", "calculator:use")).toBe(false);
    expect(hasPermission("finance", "calculator:use")).toBe(false);
    expect(hasPermission("service", "calculator:use")).toBe(false);

    expect(() =>
      requireActiveWorkspacePermission(
        {
          userId: "pm-1",
          companyId: "c-1",
          role: "project_manager",
          status: "active",
        },
        "calculator:use"
      )
    ).toThrow(AuthorizationError);
  });
});

describe("calculator segment selection based on company business_type", () => {
  it("locks residential companies to residential segment", () => {
    expect(resolveAvailableSegments("residential")).toEqual(["residential"]);
    expect(resolveInitialSegment("residential", "commercial")).toBe(
      "residential"
    );
  });

  it("locks commercial companies to commercial segment", () => {
    expect(resolveAvailableSegments("commercial")).toEqual(["commercial"]);
    expect(resolveInitialSegment("commercial", "residential")).toBe(
      "commercial"
    );
  });

  it("allows switching segments when company business_type is both", () => {
    expect(resolveAvailableSegments("both")).toEqual([
      "residential",
      "commercial",
    ]);
    expect(resolveInitialSegment("both")).toBe("residential");
    expect(resolveInitialSegment("both", "commercial")).toBe("commercial");
  });
});

describe("calculator form validation and engine integration", () => {
  it("returns null results on incomplete or invalid residential inputs", () => {
    const initial = createInitialResidentialFormValues(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    const emptyEval = evaluateResidentialForm(
      initial,
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(emptyEval.status).toBe("incomplete");
    expect(emptyEval.result).toBeNull();

    const negativeBill = evaluateResidentialForm(
      { ...initial, monthlyBillInr: "-500" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(negativeBill.status).toBe("invalid");
    expect(negativeBill.result).toBeNull();
    expect(negativeBill.fieldErrors.monthlyBillInr).toBeDefined();

    const nonNumeric = evaluateResidentialForm(
      { ...initial, monthlyBillInr: "abc" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(nonNumeric.status).toBe("invalid");
    expect(nonNumeric.result).toBeNull();
    expect(nonNumeric.fieldErrors.monthlyBillInr).toBe("Enter a valid number.");

    const zeroTariffBillMode = evaluateResidentialForm(
      { ...initial, monthlyBillInr: "4000", energyTariffPerKwh: "0" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(zeroTariffBillMode.status).toBe("invalid");
    expect(zeroTariffBillMode.result).toBeNull();
    expect(zeroTariffBillMode.fieldErrors.energyTariffPerKwh).toBeDefined();
  });

  it("returns null results on invalid commercial inputs", () => {
    const initial = createInitialCommercialFormValues(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );

    const emptyEval = evaluateCommercialForm(
      initial,
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    expect(emptyEval.status).toBe("incomplete");
    expect(emptyEval.result).toBeNull();

    const badSelfConsumption = evaluateCommercialForm(
      {
        ...initial,
        monthlyConsumptionKwh: "12000",
        selfConsumptionRatioPct: "150",
      },
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    expect(badSelfConsumption.status).toBe("invalid");
    expect(badSelfConsumption.result).toBeNull();
    expect(badSelfConsumption.fieldErrors.selfConsumptionRatioPct).toBeDefined();
  });

  it("integrates valid residential and commercial form values with the calculation engine", () => {
    const resInit = createInitialResidentialFormValues(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    const resEval = evaluateResidentialForm(
      { ...resInit, monthlyBillInr: "4000" },
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    );
    expect(resEval.status).toBe("valid");
    expect(resEval.result?.sizing.recommendedSystemKw).toBe(4.0);
    expect(resEval.result?.financials.subsidyInr).toBe(78000);
    expect(resEval.result?.financials.netCostInr).toBe(162000);
    expect(resEval.result?.financials.year1AnnualSavingsInr).toBe(46080);

    const comInit = createInitialCommercialFormValues(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    const comEval = evaluateCommercialForm(
      { ...comInit, monthlyConsumptionKwh: "12000" },
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    );
    expect(comEval.status).toBe("valid");
    expect(comEval.result?.sizing.recommendedSystemKw).toBe(100);
    expect(comEval.result?.financials.subsidyInr).toBe(0);
    expect(comEval.result?.financials.year1AnnualSavingsInr).toBe(1094400);
  });
});
