import { describe, expect, it, vi } from "vitest";
import {
  COMPANY_ROLES,
  PERMISSIONS,
  ROLE_DEFINITIONS,
  canManageTargetRole,
  hasAllPermissions,
  hasAnyPermission,
  hasPermission,
  isPrivilegedRole,
} from "@/lib/permissions";

vi.mock("server-only", () => ({}));

import {
  AuthorizationError,
  requireActiveWorkspacePermission,
  requireAnyActiveWorkspacePermission,
} from "@/lib/permissions/guards";

describe("central role-permission model", () => {
  it("grants owner full permission coverage", () => {
    expect(hasAllPermissions("owner", PERMISSIONS)).toBe(true);
    expect(isPrivilegedRole("owner")).toBe(true);
  });

  it("separates owner-only privileges from company_admin", () => {
    expect(isPrivilegedRole("company_admin")).toBe(true);
    expect(hasPermission("company_admin", "company:manage_settings")).toBe(true);
    expect(hasPermission("company_admin", "team:manage_members")).toBe(true);
    expect(hasPermission("company_admin", "customers:read_all")).toBe(true);
    expect(hasPermission("company_admin", "projects:read_all")).toBe(true);
    expect(hasPermission("company_admin", "team:manage_admins")).toBe(false);
    expect(hasPermission("company_admin", "company:transfer_ownership")).toBe(false);
    expect(hasPermission("company_admin", "company:manage_billing")).toBe(false);
  });

  it("prevents non-admins from managing team roles and restricts company_admin from privileged roles", () => {
    expect(canManageTargetRole("owner", "company_admin")).toBe(true);
    expect(canManageTargetRole("owner", "owner")).toBe(false);

    expect(canManageTargetRole("company_admin", "sales_executive")).toBe(true);
    expect(canManageTargetRole("company_admin", "company_admin")).toBe(false);
    expect(canManageTargetRole("company_admin", "owner")).toBe(false);

    for (const role of COMPANY_ROLES) {
      if (!ROLE_DEFINITIONS[role].isPrivileged) {
        expect(canManageTargetRole(role, "sales_executive")).toBe(false);
        expect(canManageTargetRole(role, "owner")).toBe(false);
      }
    }
  });

  it("distinguishes assigned vs company-wide customer access", () => {
    expect(hasPermission("sales_executive", "customers:read_assigned")).toBe(true);
    expect(hasPermission("sales_executive", "customers:read_all")).toBe(false);

    expect(hasPermission("sales_manager", "customers:read_assigned")).toBe(true);
    expect(hasPermission("sales_manager", "customers:read_all")).toBe(true);
    expect(hasPermission("sales_manager", "customers:manage")).toBe(true);

    expect(hasPermission("company_admin", "customers:read_all")).toBe(true);
    expect(hasPermission("owner", "customers:read_all")).toBe(true);
  });

  it("distinguishes assigned vs company-wide project access", () => {
    expect(hasPermission("project_manager", "projects:read_assigned")).toBe(true);
    expect(hasPermission("project_manager", "projects:read_all")).toBe(false);
    expect(hasPermission("project_manager", "projects:manage")).toBe(true);

    expect(hasPermission("company_admin", "projects:read_all")).toBe(true);
    expect(hasPermission("owner", "projects:read_all")).toBe(true);
    expect(hasPermission("operations", "projects:read_all")).toBe(true);
    expect(hasPermission("finance", "projects:read_all")).toBe(true);
  });

  it("scopes remaining domain permissions accurately", () => {
    expect(hasPermission("sales_executive", "leads:read_assigned")).toBe(true);
    expect(hasPermission("sales_executive", "leads:read_all")).toBe(false);
    expect(hasPermission("sales_executive", "finance:record_payments")).toBe(false);

    expect(hasPermission("surveyor", "surveys:submit")).toBe(true);
    expect(hasPermission("surveyor", "quotations:approve")).toBe(false);

    expect(hasPermission("finance", "finance:manage_invoices")).toBe(true);
    expect(hasPermission("finance", "finance:record_payments")).toBe(true);
    expect(hasPermission("finance", "projects:manage")).toBe(false);

    expect(
      hasAnyPermission("service", ["service:manage_tickets", "company:manage_settings"])
    ).toBe(true);
    expect(hasPermission("service", "company:manage_settings")).toBe(false);
  });

  it("enforces active membership and permission checks in server-side guards", () => {
    expect(() =>
      requireActiveWorkspacePermission(null, "company:read")
    ).toThrowError(AuthorizationError);

    expect(() =>
      requireActiveWorkspacePermission(
        {
          userId: "u1",
          companyId: "c1",
          role: "owner",
          status: "suspended",
        },
        "company:read"
      )
    ).toThrowError(/Active company membership is required/i);

    expect(() =>
      requireActiveWorkspacePermission(
        {
          userId: "u1",
          companyId: "c1",
          role: "sales_executive",
          status: "active",
        },
        "customers:read_all"
      )
    ).toThrowError(/Missing required permission/i);

    const valid = requireAnyActiveWorkspacePermission(
      {
        userId: "u1",
        companyId: "c1",
        role: "project_manager",
        status: "active",
      },
      ["projects:read_all", "projects:read_assigned"]
    );
    expect(valid.role).toBe("project_manager");
  });
});
