import type { CompanyRole } from "./roles";
import { ROLE_DEFINITIONS } from "./roles";

export const PERMISSIONS = [
  "company:read",
  "company:update",
  "company:manage_settings",
  "company:manage_billing",
  "company:transfer_ownership",
  "team:read",
  "team:manage_members",
  "team:manage_admins",
  "marketing:read",
  "marketing:manage",
  "leads:read_assigned",
  "leads:read_all",
  "leads:create",
  "leads:update_assigned",
  "leads:update_all",
  "leads:assign",
  "customers:read_assigned",
  "customers:read_all",
  "customers:manage",
  "surveys:read_assigned",
  "surveys:read_all",
  "surveys:submit",
  "surveys:approve",
  "calculator:use",
  "calculator:configure",
  "products:read",
  "products:manage",
  "products:view_cost",
  "products:manage_pricing",
  "suppliers:read",
  "suppliers:manage",
  "quotations:read_assigned",
  "quotations:read_all",
  "quotations:draft",
  "quotations:approve",
  "quotations:send",
  "projects:read_assigned",
  "projects:read_all",
  "projects:manage",
  "inventory:read_availability",
  "inventory:read_balances",
  "inventory:manage_warehouses",
  "inventory:manage_transfers",
  "inventory:manage_damage",
  "inventory:read_valuation",
  "inventory:manage_valuation",
  "inventory:manage_reorder_levels",
  "inventory:manage_financial_stock",
  "operations:manage_procurement",
  "finance:read",
  "finance:manage_invoices",
  "finance:record_payments",
  "service:read",
  "service:manage_tickets",
  "reports:read",
] as const;

export type Permission = (typeof PERMISSIONS)[number];

/**
 * Application-level role-to-permission matrix.
 *
 * SECURITY NOTE:
 * TypeScript permission checks never replace PostgreSQL Row Level Security (RLS).
 * Future domain tables (e.g., customers, projects, surveys, quotations) must
 * enforce company isolation and assignment-level visibility in PostgreSQL RLS
 * as well as in server-side guards.
 */
export const ROLE_PERMISSIONS: Record<CompanyRole, readonly Permission[]> = {
  owner: PERMISSIONS,
  company_admin: [
    "company:read",
    "company:update",
    "company:manage_settings",
    "team:read",
    "team:manage_members",
    "marketing:read",
    "marketing:manage",
    "leads:read_assigned",
    "leads:read_all",
    "leads:create",
    "leads:update_assigned",
    "leads:update_all",
    "leads:assign",
    "customers:read_assigned",
    "customers:read_all",
    "customers:manage",
    "surveys:read_assigned",
    "surveys:read_all",
    "surveys:submit",
    "surveys:approve",
    "calculator:use",
    "calculator:configure",
    "products:read",
    "products:manage",
    "products:view_cost",
    "products:manage_pricing",
    "suppliers:read",
    "suppliers:manage",
    "quotations:read_assigned",
    "quotations:read_all",
    "quotations:draft",
    "quotations:approve",
    "quotations:send",
    "projects:read_assigned",
    "projects:read_all",
    "projects:manage",
    "inventory:read_availability",
    "inventory:read_balances",
    "inventory:manage_warehouses",
    "inventory:manage_transfers",
    "inventory:manage_damage",
    "inventory:read_valuation",
    "inventory:manage_valuation",
    "inventory:manage_reorder_levels",
    "inventory:manage_financial_stock",
    "operations:manage_procurement",
    "finance:read",
    "finance:manage_invoices",
    "finance:record_payments",
    "service:read",
    "service:manage_tickets",
    "reports:read",
  ],
  sales_manager: [
    "company:read",
    "team:read",
    "marketing:read",
    "marketing:manage",
    "leads:read_assigned",
    "leads:read_all",
    "leads:create",
    "leads:update_assigned",
    "leads:update_all",
    "leads:assign",
    "customers:read_assigned",
    "customers:read_all",
    "customers:manage",
    "surveys:read_assigned",
    "surveys:read_all",
    "calculator:use",
    "products:read",
    "quotations:read_assigned",
    "quotations:read_all",
    "quotations:draft",
    "quotations:approve",
    "quotations:send",
    "reports:read",
  ],
  sales_executive: [
    "company:read",
    "leads:read_assigned",
    "leads:create",
    "leads:update_assigned",
    "customers:read_assigned",
    "surveys:read_assigned",
    "calculator:use",
    "products:read",
    "quotations:read_assigned",
    "quotations:draft",
  ],
  surveyor: [
    "company:read",
    "leads:read_assigned",
    "customers:read_assigned",
    "surveys:read_assigned",
    "surveys:submit",
    "calculator:use",
    "products:read",
  ],
  project_manager: [
    "company:read",
    "team:read",
    "customers:read_assigned",
    "surveys:read_assigned",
    "surveys:approve",
    "products:read",
    "quotations:read_assigned",
    "projects:read_assigned",
    "projects:manage",
    "inventory:read_availability",
    "service:read",
  ],
  operations: [
    "company:read",
    "customers:read_all",
    "surveys:read_all",
    "products:read",
    "products:manage",
    "products:view_cost",
    "products:manage_pricing",
    "suppliers:read",
    "suppliers:manage",
    "quotations:read_all",
    "projects:read_all",
    "inventory:read_availability",
    "inventory:read_balances",
    "inventory:manage_warehouses",
    "inventory:manage_transfers",
    "inventory:manage_damage",
    "inventory:manage_reorder_levels",
    "operations:manage_procurement",
  ],
  finance: [
    "company:read",
    "customers:read_all",
    "products:read",
    "products:view_cost",
    "products:manage_pricing",
    "suppliers:read",
    "quotations:read_all",
    "projects:read_all",
    "inventory:read_availability",
    "inventory:read_balances",
    "inventory:manage_damage",
    "inventory:read_valuation",
    "inventory:manage_valuation",
    "inventory:manage_reorder_levels",
    "inventory:manage_financial_stock",
    "finance:read",
    "finance:manage_invoices",
    "finance:record_payments",
    "reports:read",
  ],
  service: [
    "company:read",
    "customers:read_assigned",
    "projects:read_assigned",
    "service:read",
    "service:manage_tickets",
  ],
};

export function getPermissionsForRole(role: CompanyRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

export function hasPermission(role: CompanyRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

export function hasAnyPermission(
  role: CompanyRole,
  requiredPermissions: readonly Permission[]
): boolean {
  return requiredPermissions.some((permission) => hasPermission(role, permission));
}

export function hasAllPermissions(
  role: CompanyRole,
  requiredPermissions: readonly Permission[]
): boolean {
  return requiredPermissions.every((permission) => hasPermission(role, permission));
}

/**
 * Determines whether an actor role may assign or modify a target membership role.
 * Enforces the rule that only owners can manage privileged roles via trusted server services,
 * and company_admins can only manage non-privileged operational roles.
 */
export function canManageTargetRole(
  actorRole: CompanyRole,
  targetRole: CompanyRole
): boolean {
  if (actorRole === "owner") {
    return targetRole !== "owner";
  }

  if (actorRole === "company_admin") {
    return ROLE_DEFINITIONS[targetRole].assignableByCompanyAdmin;
  }

  return false;
}
