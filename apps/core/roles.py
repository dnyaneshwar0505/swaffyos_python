"""Company business segments, membership statuses, and workspace roles."""
from __future__ import annotations

from dataclasses import dataclass

BUSINESS_TYPES = ("residential", "commercial", "both")
MEMBERSHIP_STATUSES = ("active", "invited", "suspended")

COMPANY_ROLES = (
    "owner",
    "company_admin",
    "sales_manager",
    "sales_executive",
    "surveyor",
    "project_manager",
    "operations",
    "finance",
    "service",
)


@dataclass(frozen=True)
class RoleDefinition:
    role: str
    label: str
    description: str
    is_privileged: bool
    assignable_by_company_admin: bool


ROLE_DEFINITIONS: dict[str, RoleDefinition] = {
    "owner": RoleDefinition(
        role="owner",
        label="Owner",
        description="Full control over the company workspace, ownership, billing, settings, team privileges, and all business operations.",
        is_privileged=True,
        assignable_by_company_admin=False,
    ),
    "company_admin": RoleDefinition(
        role="company_admin",
        label="Company Admin",
        description="Manages company operations, settings, calculator defaults, and non-privileged team members, subject to owner boundaries.",
        is_privileged=True,
        assignable_by_company_admin=False,
    ),
    "sales_manager": RoleDefinition(
        role="sales_manager",
        label="Sales Manager",
        description="Oversees marketing attribution, all leads, sales team assignments, quotation approvals, and customer pipeline.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "sales_executive": RoleDefinition(
        role="sales_executive",
        label="Sales Executive",
        description="Manages assigned leads, follow-ups, solar calculations, draft quotations, and permitted customer records.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "surveyor": RoleDefinition(
        role="surveyor",
        label="Site Surveyor",
        description="Conducts assigned site surveys, records roof/electrical technical data, and uploads site photos.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "project_manager": RoleDefinition(
        role="project_manager",
        label="Project Manager",
        description="Manages assigned installation projects, DISCOM approvals, engineering milestones, and commissioning.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "operations": RoleDefinition(
        role="operations",
        label="Operations",
        description="Handles procurement, equipment inventory, dispatch coordination, and operational execution records.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "finance": RoleDefinition(
        role="finance",
        label="Finance",
        description="Manages milestone invoices, GST billing records, payment collections, and financial reconciliation.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
    "service": RoleDefinition(
        role="service",
        label="After-Sales Service",
        description="Manages post-installation support tickets, AMC schedules, warranty claims, and maintenance logs.",
        is_privileged=False,
        assignable_by_company_admin=True,
    ),
}

BUSINESS_TYPE_OPTIONS = (
    (
        "residential",
        "Residential Solar",
        "Rooftop homes, housing societies, and subsidy-linked residential projects.",
    ),
    (
        "commercial",
        "Commercial & Industrial Solar",
        "Factories, warehouses, offices, institutions, and C&I EPC contracts.",
    ),
    (
        "both",
        "Both",
        "Full-spectrum solar company serving both residential and C&I customers.",
    ),
)


def is_privileged_role(role: str) -> bool:
    return ROLE_DEFINITIONS[role].is_privileged
