"""Role-gated sidebar navigation matching src/lib/workspace/navigation.ts."""
from __future__ import annotations

from dataclasses import dataclass

from .permissions import has_any_permission


@dataclass(frozen=True)
class NavItem:
    id: str
    key: str
    label: str
    href: str
    required_any_permissions: tuple[str, ...]


@dataclass(frozen=True)
class NavGroup:
    id: str
    label: str
    items: tuple[NavItem, ...]


RAW_NAV_GROUPS: tuple[NavGroup, ...] = (
    NavGroup(
        id="overview",
        label="Overview",
        items=(
            NavItem("dashboard", "workspace", "Dashboard", "/workspace/", ("company:read",)),
        ),
    ),
    NavGroup(
        id="business",
        label="Business",
        items=(
            NavItem(
                "leads",
                "leads",
                "Leads",
                "/leads/",
                ("leads:read_all", "leads:read_assigned"),
            ),
            NavItem(
                "surveys",
                "surveys",
                "Site Surveys",
                "/surveys/",
                ("surveys:read_all", "surveys:read_assigned"),
            ),
            NavItem(
                "calculator",
                "calculator",
                "Solar Calculator",
                "/calculator/",
                ("calculator:use",),
            ),
        ),
    ),
    NavGroup(
        id="sales",
        label="Sales",
        items=(
            NavItem("products", "products", "Products", "/products/", ("products:read",)),
            NavItem("suppliers", "suppliers", "Suppliers", "/suppliers/", ("suppliers:read",)),
            NavItem(
                "quotations",
                "quotations",
                "Quotations",
                "/quotations/",
                ("quotations:read_all", "quotations:read_assigned"),
            ),
        ),
    ),
    NavGroup(
        id="management",
        label="Management",
        items=(
            NavItem(
                "projects",
                "projects",
                "Projects",
                "/projects/",
                ("projects:read_all", "projects:read_assigned"),
            ),
            NavItem(
                "inventory",
                "inventory",
                "Inventory",
                "/inventory/",
                ("inventory:read_balances",),
            ),
        ),
    ),
    NavGroup(
        id="settings",
        label="Settings",
        items=(
            NavItem(
                "settings-calculator",
                "settings",
                "Calculator Settings",
                "/settings/calculator/",
                ("calculator:use", "calculator:configure"),
            ),
            NavItem(
                "settings-quotations",
                "settings",
                "Quotation & Company",
                "/settings/quotations/",
                (
                    "company:manage_settings",
                    "finance:read",
                    "quotations:read_all",
                    "quotations:read_assigned",
                ),
            ),
            NavItem(
                "settings-team",
                "team",
                "Team & Roles",
                "/workspace/team/",
                ("team:read",),
            ),
        ),
    ),
)


def resolve_workspace_nav_groups(role: str) -> list[dict[str, object]]:
    groups: list[dict[str, object]] = []
    for group in RAW_NAV_GROUPS:
        visible = [
            item
            for item in group.items
            if has_any_permission(role, item.required_any_permissions)
        ]
        if visible:
            groups.append({"id": group.id, "label": group.label, "items": visible})
    return groups
