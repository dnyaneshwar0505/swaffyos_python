import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  AuthorizationError,
  requireActiveWorkspacePermission,
  requireAnyActiveWorkspacePermission,
} from "@/lib/permissions/guards";

const MIGRATION_0008 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261208000008_leads_and_site_surveys.sql"
  ),
  "utf8"
);

describe("migration 0008 tenant isolation and RLS invariants", () => {
  it("enables RLS and revokes anonymous/public defaults on all four module tables", () => {
    for (const table of [
      "public.leads",
      "public.lead_activities",
      "public.site_surveys",
      "public.site_survey_attachments",
    ]) {
      expect(MIGRATION_0008).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`);
      expect(MIGRATION_0008).toContain(
        `REVOKE ALL ON ${table} FROM PUBLIC, anon, authenticated;`
      );
    }
  });

  it("enforces composite tenant foreign keys preventing cross-company linking", () => {
    expect(MIGRATION_0008).toContain(
      "FOREIGN KEY (company_id, lead_id)\n    REFERENCES public.leads(company_id, id)"
    );
    expect(MIGRATION_0008).toContain(
      "FOREIGN KEY (company_id, survey_id)\n    REFERENCES public.site_surveys(company_id, id)"
    );
  });

  it("blocks cross-company user assignments and immutable company_id mutations via triggers", () => {
    expect(MIGRATION_0008).toContain("Lead company_id cannot be changed.");
    expect(MIGRATION_0008).toContain(
      "Assigned user must be an active member of the same company."
    );
    expect(MIGRATION_0008).toContain(
      "Site survey company_id and lead_id cannot be changed."
    );
    expect(MIGRATION_0008).toContain(
      "Assigned surveyor must be an active member of the same company."
    );
  });

  it("pins search_path = '' and OWNER TO postgres on all private helper and trigger functions", () => {
    const fnBlocks = [
      "private.has_active_company_role",
      "private.is_active_member_of_company",
      "private.can_read_lead_via_survey",
      "private.can_access_lead",
      "private.can_access_survey",
      "private.guard_lead_write",
      "private.guard_site_survey_write",
      "private.guard_site_survey_attachment_write",
    ];
    for (const fn of fnBlocks) {
      expect(MIGRATION_0008).toContain(fn);
    }

    const searchPathOccurrences = MIGRATION_0008.match(/SET search_path = ''/g) ?? [];
    expect(searchPathOccurrences.length).toBeGreaterThanOrEqual(fnBlocks.length);

    const ownerOccurrences = MIGRATION_0008.match(/OWNER TO postgres;/g) ?? [];
    expect(ownerOccurrences.length).toBe(fnBlocks.length);
  });

  it("enforces survey approval RBAC, membership probe protection, and idempotent triggers", () => {
    expect(MIGRATION_0008).toContain(
      "Only owners, company admins, or project managers can approve site surveys."
    );
    expect(MIGRATION_0008).toContain("caller_cm.user_id = auth.uid()");
    expect(MIGRATION_0008).toContain("DROP TRIGGER IF EXISTS trg_leads_updated_at ON public.leads;");
    expect(MIGRATION_0008).toContain(
      "DROP TRIGGER IF EXISTS trg_site_surveys_updated_at ON public.site_surveys;"
    );
    expect(MIGRATION_0008).toContain(
      "ARRAY['owner', 'company_admin', 'surveyor', 'project_manager']"
    );
  });
});

describe("application-level role boundaries for leads and site surveys", () => {
  it("restricts unassigned/cross-role access cleanly", () => {
    const financeUser = {
      userId: "user-fin",
      companyId: "comp-a",
      role: "finance" as const,
      status: "active" as const,
    };

    expect(() =>
      requireAnyActiveWorkspacePermission(financeUser, [
        "leads:read_all",
        "leads:read_assigned",
      ])
    ).toThrow(AuthorizationError);

    expect(() =>
      requireActiveWorkspacePermission(financeUser, "leads:create")
    ).toThrow(AuthorizationError);
  });

  it("allows surveyors to submit surveys but blocks lead reassignment and survey approval", () => {
    const surveyor = {
      userId: "user-surv",
      companyId: "comp-a",
      role: "surveyor" as const,
      status: "active" as const,
    };

    expect(
      requireActiveWorkspacePermission(surveyor, "surveys:submit").role
    ).toBe("surveyor");

    expect(() =>
      requireActiveWorkspacePermission(surveyor, "leads:assign")
    ).toThrow(AuthorizationError);

    expect(() =>
      requireActiveWorkspacePermission(surveyor, "surveys:approve")
    ).toThrow(AuthorizationError);
  });

  it("allows sales_manager to read all leads and assign leads, but not approve surveys", () => {
    const salesManager = {
      userId: "user-sm",
      companyId: "comp-a",
      role: "sales_manager" as const,
      status: "active" as const,
    };

    expect(
      requireActiveWorkspacePermission(salesManager, "leads:read_all").companyId
    ).toBe("comp-a");
    expect(
      requireActiveWorkspacePermission(salesManager, "leads:assign").companyId
    ).toBe("comp-a");
    expect(() =>
      requireActiveWorkspacePermission(salesManager, "surveys:approve")
    ).toThrow(AuthorizationError);
  });
});
