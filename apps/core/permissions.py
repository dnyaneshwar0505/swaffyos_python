"""Central RBAC permission matrix and server-side authorization guards."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable

from .roles import ROLE_DEFINITIONS

PERMISSIONS: tuple[str, ...] = (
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
)

ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "owner": frozenset(PERMISSIONS),
    "company_admin": frozenset(
        {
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
        }
    ),
    "sales_manager": frozenset(
        {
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
        }
    ),
    "sales_executive": frozenset(
        {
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
        }
    ),
    "surveyor": frozenset(
        {
            "company:read",
            "leads:read_assigned",
            "customers:read_assigned",
            "surveys:read_assigned",
            "surveys:submit",
            "calculator:use",
            "products:read",
        }
    ),
    "project_manager": frozenset(
        {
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
        }
    ),
    "operations": frozenset(
        {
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
        }
    ),
    "finance": frozenset(
        {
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
        }
    ),
    "service": frozenset(
        {
            "company:read",
            "customers:read_assigned",
            "projects:read_assigned",
            "service:read",
            "service:manage_tickets",
        }
    ),
}


class AuthorizationError(Exception):
    """Raised when an actor lacks active workspace membership or required RBAC permission."""

    status_code = 403


@dataclass(frozen=True)
class WorkspaceAuthorizationContext:
    user_id: str
    company_id: str
    company_name: str
    company_slug: str
    business_type: str
    role: str
    status: str

    def has(self, permission: str) -> bool:
        return self.status == "active" and has_permission(self.role, permission)

    def has_any(self, permissions: Iterable[str]) -> bool:
        return self.status == "active" and has_any_permission(self.role, permissions)


def has_permission(role: str, permission: str) -> bool:
    return permission in ROLE_PERMISSIONS.get(role, frozenset())


def has_any_permission(role: str, required_permissions: Iterable[str]) -> bool:
    allowed = ROLE_PERMISSIONS.get(role, frozenset())
    return any(perm in allowed for perm in required_permissions)


def has_all_permissions(role: str, required_permissions: Iterable[str]) -> bool:
    allowed = ROLE_PERMISSIONS.get(role, frozenset())
    return all(perm in allowed for perm in required_permissions)


def can_manage_target_role(actor_role: str, target_role: str) -> bool:
    if target_role not in ROLE_DEFINITIONS:
        return False
    if actor_role == "owner":
        return target_role != "owner"
    if actor_role == "company_admin":
        return ROLE_DEFINITIONS[target_role].assignable_by_company_admin
    return False


def require_active_workspace_permission(
    context: WorkspaceAuthorizationContext | None,
    permission: str,
) -> WorkspaceAuthorizationContext:
    if not context or context.status != "active":
        raise AuthorizationError("Active company membership is required.")
    if not has_permission(context.role, permission):
        raise AuthorizationError(
            f"Missing required permission ({permission}) for role {context.role}."
        )
    return context


def require_any_active_workspace_permission(
    context: WorkspaceAuthorizationContext | None,
    permissions: Iterable[str],
) -> WorkspaceAuthorizationContext:
    perms = tuple(permissions)
    if not context or context.status != "active":
        raise AuthorizationError("Active company membership is required.")
    if not has_any_permission(context.role, perms):
        raise AuthorizationError(
            f"Missing one of required permissions ({', '.join(perms)}) for role {context.role}."
        )
    return context
