import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import { hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";
import { COMPANY_ROLES } from "@/lib/permissions/roles";
import {
  companyCalculatorDefaultsSchema,
  resolveCompanyCalculatorDefaults,
  saveSolarCalculationSchema,
} from "@/schemas/calculator";

const MIGRATION_0009 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261209000009_solar_calculator.sql"
  ),
  "utf8"
);

describe("migration 0009 schema, composite tenant isolation, and RLS invariants", () => {
  it("defines public.solar_calculations with required columns, JSONB checks, and indexes", () => {
    for (const column of [
      "id uuid PRIMARY KEY",
      "company_id uuid NOT NULL REFERENCES public.companies(id)",
      "lead_id uuid",
      "survey_id uuid",
      "segment text NOT NULL",
      "title text",
      "inputs jsonb NOT NULL",
      "assumptions jsonb NOT NULL",
      "outputs jsonb NOT NULL",
      "created_by uuid NOT NULL REFERENCES public.profiles(id)",
      "created_at timestamptz NOT NULL",
      "updated_at timestamptz NOT NULL",
    ]) {
      expect(MIGRATION_0009).toContain(column);
    }

    expect(MIGRATION_0009).toContain(
      "CHECK (segment IN ('residential', 'commercial'))"
    );
    expect(MIGRATION_0009).toContain(
      "CHECK (pg_catalog.jsonb_typeof(inputs) = 'object')"
    );
    expect(MIGRATION_0009).toContain(
      "CHECK (pg_catalog.jsonb_typeof(assumptions) = 'object')"
    );
    expect(MIGRATION_0009).toContain(
      "CHECK (pg_catalog.jsonb_typeof(outputs) = 'object')"
    );

    for (const indexName of [
      "solar_calculations_company_created_idx",
      "solar_calculations_company_lead_idx",
      "solar_calculations_company_survey_idx",
      "solar_calculations_company_creator_idx",
      "solar_calculations_company_segment_idx",
    ]) {
      expect(MIGRATION_0009).toContain(indexName);
    }
  });

  it("adds calculator_defaults JSONB to company_settings with admin-only column grant", () => {
    expect(MIGRATION_0009).toContain("ALTER TABLE public.company_settings");
    expect(MIGRATION_0009).toContain("ADD COLUMN IF NOT EXISTS calculator_defaults jsonb DEFAULT NULL");
    expect(MIGRATION_0009).toContain(
      "CHECK (\n      calculator_defaults IS NULL\n      OR pg_catalog.jsonb_typeof(calculator_defaults) = 'object'\n    )"
    );
    expect(MIGRATION_0009).toContain(
      "GRANT UPDATE (calculator_defaults) ON public.company_settings TO authenticated;"
    );
  });

  it("enforces composite tenant foreign keys and lead/survey matching via trigger", () => {
    expect(MIGRATION_0009).toContain(
      "FOREIGN KEY (company_id, lead_id)\n    REFERENCES public.leads(company_id, id)"
    );
    expect(MIGRATION_0009).toContain(
      "FOREIGN KEY (company_id, survey_id)\n    REFERENCES public.site_surveys(company_id, id)"
    );
    expect(MIGRATION_0009).toContain("Solar calculation company_id cannot be changed.");
    expect(MIGRATION_0009).toContain("Solar calculation created_by cannot be changed.");
    expect(MIGRATION_0009).toContain(
      "Linked site survey does not belong to this company."
    );
    expect(MIGRATION_0009).toContain(
      "Linked site survey does not belong to the selected lead."
    );
    expect(MIGRATION_0009).toContain("SET search_path = ''");
    expect(MIGRATION_0009).toContain(
      "ALTER FUNCTION private.guard_solar_calculation_write() OWNER TO postgres;"
    );
  });

  it("enables RLS, revokes public/anon privileges, and scopes policies to calculator:use roles", () => {
    expect(MIGRATION_0009).toContain(
      "ALTER TABLE public.solar_calculations ENABLE ROW LEVEL SECURITY;"
    );
    expect(MIGRATION_0009).toContain(
      "REVOKE ALL ON public.solar_calculations FROM PUBLIC, anon, authenticated;"
    );
    expect(MIGRATION_0009).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON public.solar_calculations TO authenticated;"
    );
    expect(MIGRATION_0009).toContain("solar_calculations_select_scoped");
    expect(MIGRATION_0009).toContain("solar_calculations_insert_scoped");
    expect(MIGRATION_0009).toContain("solar_calculations_update_scoped");
    expect(MIGRATION_0009).toContain("solar_calculations_delete_scoped");
    expect(MIGRATION_0009).toContain(
      "ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive', 'surveyor']"
    );
  });
});

describe("role-based calculator permissions and company defaults isolation", () => {
  it("assigns calculator:use and calculator:configure consistently with project conventions", () => {
    const useAllowed = new Set([
      "owner",
      "company_admin",
      "sales_manager",
      "sales_executive",
      "surveyor",
    ]);
    const configureAllowed = new Set(["owner", "company_admin"]);

    for (const role of COMPANY_ROLES) {
      expect(hasPermission(role, "calculator:use")).toBe(useAllowed.has(role));
      expect(hasPermission(role, "calculator:configure")).toBe(
        configureAllowed.has(role)
      );
    }
  });

  it("blocks non-admin and suspended memberships from configuring defaults or using calculator", () => {
    const salesExec = {
      userId: "u-exec",
      companyId: "c-1",
      role: "sales_executive" as const,
      status: "active" as const,
    };
    const projectManager = {
      userId: "u-pm",
      companyId: "c-1",
      role: "project_manager" as const,
      status: "active" as const,
    };
    const suspendedOwner = {
      userId: "u-susp",
      companyId: "c-1",
      role: "owner" as const,
      status: "suspended" as const,
    };

    expect(
      requireActiveWorkspacePermission(salesExec, "calculator:use").role
    ).toBe("sales_executive");
    expect(() =>
      requireActiveWorkspacePermission(salesExec, "calculator:configure")
    ).toThrow(AuthorizationError);

    expect(() =>
      requireActiveWorkspacePermission(projectManager, "calculator:use")
    ).toThrow(AuthorizationError);

    expect(() =>
      requireActiveWorkspacePermission(suspendedOwner, "calculator:use")
    ).toThrow(AuthorizationError);
  });

  it("validates calculator save payloads and defaults schemas safely", () => {
    const validSave = saveSolarCalculationSchema.safeParse({
      title: "4 kW Rooftop Proposal",
      leadId: "11111111-1111-4111-8111-111111111111",
      surveyId: "",
      calculationInput: {
        segment: "residential",
        inputMode: "bill",
        monthlyBillInr: 4000,
      },
    });
    expect(validSave.success).toBe(true);
    if (validSave.success) {
      expect(validSave.data.surveyId).toBeNull();
    }

    const invalidDefaults = companyCalculatorDefaultsSchema.safeParse({
      residential: {
        energyTariffPerKwh: 8,
        generationFactorKwhPerKwMonth: 120,
        costPerKwInr: 60000,
        roofAreaPerKwSqft: 100,
        panelWattageW: 550,
        minSystemKw: 10,
        maxSystemKw: 5, // invalid: max < min
        stepKw: 0.5,
        annualDegradationPct: 0.5,
        exportTariffPerKwh: 0,
        subsidy: {
          tier1CapKw: 2,
          tier1RatePerKwInr: 30000,
          tier2CapKw: 3,
          tier2RatePerKwInr: 18000,
          maxCentralSubsidyInr: 78000,
        },
      },
      commercial: {
        energyTariffPerKwh: 9.5,
        generationFactorKwhPerKwMonth: 120,
        costPerKwInr: 50000,
        roofAreaPerKwSqft: 80,
        panelWattageW: 550,
        minSystemKw: 1,
        maxSystemKw: 2000,
        stepKw: 1,
        defaultSelfConsumptionPct: 80,
        annualDegradationPct: 0.5,
        exportTariffPerKwh: 0,
      },
    });
    expect(invalidDefaults.success).toBe(false);

    // Malformed DB JSON falls back cleanly to provisional defaults
    const fallback = resolveCompanyCalculatorDefaults(["invalid"] as unknown as null);
    expect(fallback.residential.energyTariffPerKwh).toBe(
      DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG.energyTariffPerKwh
    );
    expect(fallback.commercial.energyTariffPerKwh).toBe(
      DEFAULT_COMMERCIAL_CALCULATOR_CONFIG.energyTariffPerKwh
    );
  });
});
