export const BUSINESS_TYPES = ["residential", "commercial", "both"] as const;
export type BusinessType = (typeof BUSINESS_TYPES)[number];

export const MEMBERSHIP_STATUSES = ["active", "invited", "suspended"] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

export const COMPANY_ROLES = [
  "owner",
  "company_admin",
  "sales_manager",
  "sales_executive",
  "surveyor",
  "project_manager",
  "operations",
  "finance",
  "service",
] as const;

export type CompanyRole = (typeof COMPANY_ROLES)[number];

export interface RoleDefinition {
  role: CompanyRole;
  label: string;
  description: string;
  isPrivileged: boolean;
  assignableByCompanyAdmin: boolean;
}

export const ROLE_DEFINITIONS: Record<CompanyRole, RoleDefinition> = {
  owner: {
    role: "owner",
    label: "Owner",
    description:
      "Full control over the company workspace, ownership, billing, settings, team privileges, and all business operations.",
    isPrivileged: true,
    assignableByCompanyAdmin: false,
  },
  company_admin: {
    role: "company_admin",
    label: "Company Admin",
    description:
      "Manages company operations, settings, calculator defaults, and non-privileged team members, subject to owner boundaries.",
    isPrivileged: true,
    assignableByCompanyAdmin: false,
  },
  sales_manager: {
    role: "sales_manager",
    label: "Sales Manager",
    description:
      "Oversees marketing attribution, all leads, sales team assignments, quotation approvals, and customer pipeline.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  sales_executive: {
    role: "sales_executive",
    label: "Sales Executive",
    description:
      "Manages assigned leads, follow-ups, solar calculations, draft quotations, and permitted customer records.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  surveyor: {
    role: "surveyor",
    label: "Site Surveyor",
    description:
      "Conducts assigned site surveys, records roof/electrical technical data, and uploads site photos.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  project_manager: {
    role: "project_manager",
    label: "Project Manager",
    description:
      "Manages assigned installation projects, DISCOM approvals, engineering milestones, and commissioning.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  operations: {
    role: "operations",
    label: "Operations",
    description:
      "Handles procurement, equipment inventory, dispatch coordination, and operational execution records.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  finance: {
    role: "finance",
    label: "Finance",
    description:
      "Manages milestone invoices, GST billing records, payment collections, and financial reconciliation.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
  service: {
    role: "service",
    label: "After-Sales Service",
    description:
      "Manages post-installation support tickets, AMC schedules, warranty claims, and maintenance logs.",
    isPrivileged: false,
    assignableByCompanyAdmin: true,
  },
};

export function isPrivilegedRole(role: CompanyRole): boolean {
  return ROLE_DEFINITIONS[role].isPrivileged;
}
