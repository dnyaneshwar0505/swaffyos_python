"""Enterprise 3-Tier RBAC, System Role Templates, Notifications & Platform Tenant Provisioning."""
from __future__ import annotations

import re
import uuid
from typing import Any

from flask import current_app

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    AuditLog,
    Company,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    CompanyMembership,
    CompanySettings,
    Profile,
    Role,
    User,
    UserNotification,
)
from ..portals import ALL_PORTAL_KEYS, PORTAL_METADATA, SYSTEM_PORTAL_PAGES, TENANT_PORTAL_KEYS
from ..security import hash_password
from .letterhead_svc import record_audit_log

SYSTEM_ROLE_TEMPLATES: tuple[dict[str, Any], ...] = (
    {
        "slug": "tenant_admin",
        "name": "Tenant Admin",
        "description": "Full administrative access across all modules enabled for the company.",
        "color": "#fc012e",
        "permissions_json": ["all"],
        "portals_json": list(TENANT_PORTAL_KEYS),
    },
    {
        "slug": "sales_manager",
        "name": "Sales & CRM Manager",
        "description": "Full access to Leads, Surveys, Calculator, Quotations, Orders, and Marketing.",
        "color": "#3b82f6",
        "permissions_json": ["crm:*", "operations:reports:read", "admin:profile:write"],
        "portals_json": ["crm", "operations", "admin"],
    },
    {
        "slug": "operations_manager",
        "name": "Operations Manager",
        "description": "Manages Solar Projects, Copilot, Executive Reports, and Warehouse availability.",
        "color": "#8b5cf6",
        "permissions_json": ["operations:*", "inventory:stock:read", "inventory:procurement:read", "admin:profile:write"],
        "portals_json": ["operations", "inventory", "admin"],
    },
    {
        "slug": "inventory_manager",
        "name": "Inventory & Supply Manager",
        "description": "Full control over Warehouses, Stock Movements, Transfers, Audits, Procurement, and Catalog.",
        "color": "#f59e0b",
        "permissions_json": ["inventory:*", "operations:projects:read", "admin:profile:write"],
        "portals_json": ["inventory", "operations", "admin"],
    },
    {
        "slug": "finance_manager",
        "name": "Finance Manager",
        "description": "Manages Invoice Studio, Payments, General Ledger, GST Exports, and Payroll approvals.",
        "color": "#0ea5e9",
        "permissions_json": ["finance:*", "operations:reports:read", "hr:employees:read", "admin:profile:write"],
        "portals_json": ["finance", "operations", "hr", "admin"],
    },
    {
        "slug": "hr_manager",
        "name": "HR Manager",
        "description": "Manages Employee Directory, Attendance, Leave Approvals, and Monthly Payroll Runs.",
        "color": "#10b981",
        "permissions_json": ["hr:*", "admin:profile:write"],
        "portals_json": ["hr", "admin"],
    },
    {
        "slug": "support_lead",
        "name": "Support Desk Lead",
        "description": "Handles Service Tickets, Warranty Claims, and AMC Schedules.",
        "color": "#f97316",
        "permissions_json": ["support:*", "crm:customers:read", "admin:profile:write"],
        "portals_json": ["support", "crm", "admin"],
    },
    {
        "slug": "employee_self_service",
        "name": "Employee / Read-Only Viewer",
        "description": "Self-service account access with read-only portal visibility.",
        "color": "#64748b",
        "permissions_json": ["operations:dashboard:read", "admin:profile:write"],
        "portals_json": ["operations", "admin"],
    },
)


def ensure_system_roles() -> None:
    """Idempotently seed baseline global system RBAC role templates (never business data)."""
    existing_slugs = {
        r[0]
        for r in db.session.query(Role.slug)
        .filter(Role.company_id.is_(None))
        .execution_options(skip_tenant_scope=True)
        .all()
    }
    added = False
    for tpl in SYSTEM_ROLE_TEMPLATES:
        if tpl["slug"] in existing_slugs:
            continue
        db.session.add(
            Role(
                company_id=None,
                name=tpl["name"],
                slug=tpl["slug"],
                description=tpl["description"],
                color=tpl["color"],
                permissions_json=list(tpl["permissions_json"]),
                portals_json=list(tpl["portals_json"]),
                is_system=True,
                is_deleted=False,
            )
        )
        added = True
    if added:
        db.session.commit()


def ensure_bootstrap_super_admin() -> None:
    """Create initial Platform Super-Admin ONLY if configured via env and none exists."""
    email = (current_app.config.get("SUPER_ADMIN_EMAIL") or "").strip().lower()
    pw = current_app.config.get("SUPER_ADMIN_PASSWORD") or ""
    if not email or len(pw) < 8:
        return
    has_sa = (
        db.session.query(User.id)
        .filter(User.is_super_admin.is_(True))
        .execution_options(skip_tenant_scope=True)
        .first()
    )
    if has_sa:
        return
    existing = (
        db.session.query(User)
        .filter_by(email=email)
        .execution_options(skip_tenant_scope=True)
        .first()
    )
    if existing:
        existing.is_super_admin = True
        db.session.commit()
        return
    u = User(email=email, password_hash=hash_password(pw), is_active=True, is_super_admin=True)
    db.session.add(u)
    db.session.flush()
    db.session.add(Profile(user_id=u.id, full_name="Platform Super-Admin", email=email))
    db.session.commit()


def create_notification(
    *,
    company_id: uuid.UUID | str,
    user_id: uuid.UUID | str,
    title: str,
    message: str = "",
    portal: str = "admin",
    href: str = "",
) -> UserNotification:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    uid = user_id if isinstance(user_id, uuid.UUID) else uuid.UUID(str(user_id))
    notif = UserNotification(
        company_id=cid,
        user_id=uid,
        portal=portal[:32],
        title=title[:160],
        message=message[:400],
        href=href[:300],
    )
    db.session.add(notif)
    return notif


def serialize_portal_catalog_for_client(ctx) -> dict[str, Any]:
    """Build client-safe portal & page permission state for auth.js."""
    portals_out: dict[str, Any] = {}
    for pkey in ALL_PORTAL_KEYS:
        if pkey == "platform" and not ctx.is_super_admin:
            continue
        meta = PORTAL_METADATA[pkey]
        pdata = SYSTEM_PORTAL_PAGES[pkey]
        pages_map: dict[str, Any] = {}
        first_accessible_href = None
        for grp in pdata["groups"]:
            for pg in grp["pages"]:
                can_read = ctx.can_access_page(pkey, pg["key"])
                can_write = ctx.can_write_page(pkey, pg["key"])
                if can_read and first_accessible_href is None:
                    first_accessible_href = pg["href"]
                pages_map[pg["key"]] = {
                    "key": pg["key"],
                    "label": pg["label"],
                    "href": pg["href"],
                    "readKey": pg["read_key"],
                    "writeKey": pg["write_key"],
                    "canRead": can_read,
                    "canWrite": can_write,
                    "readOnly": can_read and not can_write,
                    "hidden": (pg["key"] in ctx.hidden_pages) or (f"{pkey}:{pg['key']}" in ctx.hidden_pages),
                }
        portals_out[pkey] = {
            "key": pkey,
            "label": meta["label"],
            "subtitle": meta["subtitle"],
            "description": meta.get("description", ""),
            "icon": meta["icon"],
            "color": meta["color"],
            "defaultHref": first_accessible_href or meta["default_href"],
            "accessible": ctx.can_access_portal(pkey),
            "enabledForTenant": (pkey == "platform") or (pkey in ctx.enabled_portals),
            "hidden": pkey in ctx.hidden_portals,
            "pages": pages_map,
        }
    return portals_out


def provision_tenant_with_admin(
    *,
    actor: User,
    company_name: str,
    slug: str,
    subtitle: str = "OPERATIONS PLATFORM",
    hq_location: str = "PUNE",
    tagline: str = "CONNECTING TEAMS FASTER",
    primary_color: str = "#fc012e",
    business_type: str = "both",
    contact_email: str,
    contact_phone: str,
    enabled_portals: list[str] | None = None,
    max_users: int = 100,
    status: str = "active",
    admin_email: str,
    admin_name: str,
    admin_password: str,
    ip_address: str = "",
) -> tuple[Company, User]:
    """Super-Admin tenant provisioning with initial Tenant Admin account."""
    clean_name = company_name.strip()
    clean_slug = re.sub(r"[^a-z0-9-]+", "-", slug.strip().lower()).strip("-")
    if len(clean_name) < 2 or len(clean_slug) < 2:
        raise ValueError("Company name and workspace slug must be at least 2 characters.")
    if status not in ("active", "trial", "suspended"):
        raise ValueError("Status must be active, trial, or suspended.")
    clean_color = primary_color.strip() if re.match(r"^#[0-9a-fA-F]{6}$", (primary_color or "").strip()) else "#fc012e"
    clean_admin_email = admin_email.strip().lower()
    if "@" not in clean_admin_email:
        raise ValueError("Valid Tenant Admin email is required.")
    if len(admin_password) < 8:
        raise ValueError("Tenant Admin initial password must be at least 8 characters.")

    portals = [p for p in (enabled_portals or list(TENANT_PORTAL_KEYS)) if p in TENANT_PORTAL_KEYS]
    if "admin" not in portals:
        portals.insert(0, "admin")

    with portable_atomic():
        if db.session.query(Company).filter_by(slug=clean_slug).execution_options(skip_tenant_scope=True).first():
            raise ValueError(f"Workspace slug '{clean_slug}' already exists.")

        admin_user = (
            db.session.query(User)
            .filter_by(email=clean_admin_email)
            .execution_options(skip_tenant_scope=True)
            .first()
        )
        if not admin_user:
            admin_user = User(
                email=clean_admin_email,
                password_hash=hash_password(admin_password),
                is_active=True,
            )
            db.session.add(admin_user)
            db.session.flush()
            db.session.add(
                Profile(
                    user_id=admin_user.id,
                    full_name=admin_name.strip()[:120] or clean_admin_email.split("@")[0],
                    email=clean_admin_email,
                )
            )

        company = Company(
            name=clean_name[:120],
            slug=clean_slug[:80],
            subtitle=(subtitle or "OPERATIONS PLATFORM").strip()[:120],
            business_type=business_type if business_type in ("residential", "commercial", "both") else "both",
            owner_user_id=admin_user.id,
            contact_email=contact_email.strip().lower()[:254],
            contact_phone=contact_phone.strip()[:20] or "9999999999",
            city=hq_location.strip()[:80],
            hq_location=hq_location.strip().upper()[:120] or "PUNE",
            tagline=(tagline or "CONNECTING TEAMS FASTER").strip().upper()[:200],
            primary_color=clean_color,
            enabled_portals_json=portals,
            status=status,
            max_users=max(1, int(max_users or 100)),
            is_active=(status in ("active", "trial")),
            updated_by_id=actor.id,
        )
        db.session.add(company)
        db.session.flush()

        if admin_user.default_company_id is None:
            admin_user.default_company_id = company.id

        db.session.add(
            CompanyMembership(
                company_id=company.id,
                user_id=admin_user.id,
                role="owner",
                status="active",
                is_default=True,
                permissions_json=["all"],
                portals_json=portals,
            )
        )
        db.session.add(CompanySettings(company_id=company.id))
        db.session.add(
            CompanyBusinessProfile(
                company_id=company.id,
                legal_name=clean_name[:160],
                city=hq_location.strip()[:80],
                contact_email=contact_email.strip().lower()[:254],
                contact_phone=contact_phone.strip()[:20],
                primary_color=clean_color,
            )
        )
        db.session.add(CompanyFinancialProfile(company_id=company.id, updated_by_id=actor.id))
        db.session.add(
            AuditLog(
                company_id=company.id,
                portal="platform",
                actor_user_id=actor.id,
                actor_email=actor.email,
                entity_type="tenant",
                entity_id=str(company.id),
                action="provision",
                summary=f"Provisioned tenant {company.name} ({company.slug}) with admin {admin_user.email}",
                details={"enabled_portals": portals, "max_users": company.max_users, "status": status},
                ip_address=ip_address[:64],
            )
        )
    return company, admin_user
