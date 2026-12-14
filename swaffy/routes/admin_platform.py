"""Portal Hub (/select-portal), Admin Governance Console, Notifications, and Platform Super-Admin."""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

from flask import Blueprint, flash, g, jsonify, make_response, redirect, render_template, request

from ..constants import BUSINESS_TYPE_OPTIONS, COMPANY_ROLES
from ..db_utils import paginate_query, parse_page_arg, portable_atomic
from ..extensions import db
from ..models import (
    AuditLog,
    Company,
    CompanyMembership,
    CompanySettings,
    Role,
    User,
    UserNotification,
)
from ..portals import PORTAL_METADATA, SYSTEM_PORTAL_PAGES, TENANT_PORTAL_KEYS
from ..security import (
    ROLE_LABELS,
    auth_required,
    issue_auth_cookies,
    permission_required,
    super_admin_required,
    tenant_admin_required,
    workspace_required,
)
from ..services.letterhead_svc import record_audit_log
from ..services.rbac_svc import (
    ensure_system_roles,
    provision_tenant_with_admin,
    serialize_portal_catalog_for_client,
)
from ..validators import parse_uuid

admin_platform_bp = Blueprint("admin_platform", __name__)


# ==============================================================================
# 1. ORBITAL PORTAL HUB, 403, /api/auth/me & NOTIFICATIONS
# ==============================================================================
@admin_platform_bp.get("/select-portal")
@admin_platform_bp.get("/select-portal.html")
@auth_required
def select_portal_hub():
    ctx = getattr(g, "workspace_ctx", None)
    user = g.current_user
    if not ctx:
        if getattr(user, "is_super_admin", False):
            return redirect("/platform/tenants")
        return redirect("/onboarding")

    ensure_system_roles()
    portal_catalog = serialize_portal_catalog_for_client(ctx)

    # Filter portals: show portals enabled for the tenant (and not hidden for user)
    # Unauthorized (enabled but lacking permission) are rendered as .locked nodes on the hub
    hub_portals = []
    for pkey in TENANT_PORTAL_KEYS:
        pinfo = portal_catalog.get(pkey)
        if not pinfo:
            continue
        if not pinfo["enabledForTenant"] or pinfo["hidden"]:
            continue
        hub_portals.append(pinfo)

    if ctx.is_super_admin and "platform" in portal_catalog:
        hub_portals.append(portal_catalog["platform"])

    return render_template(
        "core/select_portal.html",
        page_title="Select Portal",
        hub_portals=hub_portals,
        portal_catalog=portal_catalog,
        has_accessible_portal=any(p["accessible"] for p in hub_portals),
    )


@admin_platform_bp.get("/portals/403")
@admin_platform_bp.get("/portals/403.html")
def portal_forbidden():
    msg = request.args.get("message") or "You do not have permission to access this module or page."
    return render_template("core/forbidden.html", message=msg), 403


@admin_platform_bp.get("/api/auth/me")
@auth_required
def api_auth_me():
    user = g.current_user
    ctx = getattr(g, "workspace_ctx", None)
    comp = getattr(g, "active_company", None)
    if not ctx or not comp:
        return jsonify(
            {
                "authenticated": True,
                "user": {
                    "id": str(user.id),
                    "email": user.email,
                    "name": user.profile.display_name if user.profile else user.email,
                    "isSuperAdmin": bool(user.is_super_admin),
                },
                "tenant": None,
                "portals": {},
            }
        )

    return jsonify(
        {
            "authenticated": True,
            "user": {
                "id": str(user.id),
                "email": user.email,
                "name": user.profile.display_name if user.profile else user.email,
                "role": ctx.role,
                "roleLabel": ROLE_LABELS.get(ctx.role, ctx.role.replace("_", " ").title()),
                "isSuperAdmin": ctx.is_super_admin,
                "permissions": sorted(ctx.permissions),
            },
            "tenant": {
                "id": comp.id and str(comp.id),
                "code": comp.slug,
                "name": comp.name,
                "subtitle": comp.subtitle,
                "hqLocation": comp.hq_location or comp.city,
                "tagline": comp.tagline,
                "logoUrl": comp.logo_url,
                "primaryColor": comp.primary_color,
                "status": comp.status,
                "enabledPortals": sorted(ctx.enabled_portals),
            },
            "portals": serialize_portal_catalog_for_client(ctx),
        }
    )


@admin_platform_bp.post("/api/auth/switch-tenant")
@auth_required
def api_switch_tenant():
    data = request.get_json(silent=True) or {}
    cid = parse_uuid(data.get("companyId") or data.get("tenantId"))
    if not cid:
        return jsonify({"error": "Invalid company/tenant ID."}), 400
    membership = (
        db.session.query(CompanyMembership)
        .join(Company)
        .filter(
            CompanyMembership.user_id == g.current_user.id,
            CompanyMembership.company_id == cid,
            CompanyMembership.status == "active",
            Company.is_active.is_(True),
            Company.status.in_(("active", "trial")),
        )
        .execution_options(skip_tenant_scope=True)
        .first()
    )
    if not membership:
        return jsonify({"error": "Access to requested company denied."}), 403
    resp = make_response(jsonify({"status": "ok", "companyId": str(membership.company_id)}))
    issue_auth_cookies(
        resp,
        g.current_user,
        str(membership.company_id),
        reuse_sid=getattr(g, "current_session_id", None) or None,
        active_role=membership.role,
    )
    return resp


@admin_platform_bp.get("/api/notifications")
@workspace_required
def api_notifications_list():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    rows = (
        db.session.query(UserNotification)
        .filter_by(company_id=cid, user_id=g.current_user.id)
        .order_by(UserNotification.created_at.desc())
        .limit(20)
        .all()
    )
    unread = sum(1 for r in rows if not r.is_read)
    return jsonify(
        {
            "unreadCount": unread,
            "items": [
                {
                    "id": str(r.id),
                    "portal": r.portal,
                    "title": r.title,
                    "message": r.message,
                    "href": r.href,
                    "isRead": r.is_read,
                    "createdAt": r.created_at.isoformat() if r.created_at else "",
                }
                for r in rows
            ],
        }
    )


@admin_platform_bp.post("/api/notifications/read")
@workspace_required
def api_notifications_mark_read():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    data = request.get_json(silent=True) or {}
    nid = parse_uuid(data.get("id"))
    with portable_atomic():
        q = db.session.query(UserNotification).filter_by(company_id=cid, user_id=g.current_user.id, is_read=False)
        if nid:
            q = q.filter_by(id=nid)
        for row in q.all():
            row.is_read = True
    return jsonify({"status": "ok"})


# ==============================================================================
# 2. TENANT ADMIN PORTAL (/admin/*)
# ==============================================================================
@admin_platform_bp.get("/admin")
@workspace_required
def admin_dashboard():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    ensure_system_roles()

    total_users = db.session.query(CompanyMembership).filter_by(company_id=cid).count()
    active_users = db.session.query(CompanyMembership).filter_by(company_id=cid, status="active").count()
    custom_roles = db.session.query(Role).filter_by(company_id=cid, is_deleted=False).count()
    recent_audits = (
        db.session.query(AuditLog)
        .filter_by(company_id=cid)
        .order_by(AuditLog.created_at.desc())
        .limit(8)
        .all()
    )
    return render_template(
        "admin/dashboard.html",
        active_nav="admin_dashboard",
        page_title="Admin Governance Overview",
        total_users=total_users,
        active_users=active_users,
        custom_roles=custom_roles,
        recent_audits=recent_audits,
        enabled_portals=sorted(ctx.enabled_portals),
        portal_metadata=PORTAL_METADATA,
    )


@admin_platform_bp.route("/admin/users", methods=["GET", "POST"])
@permission_required("team:read")
def admin_users_alias():
    from .core import team_management

    return team_management()


@admin_platform_bp.post("/admin/users/<membership_id>/matrix")
@tenant_admin_required
def save_user_permission_matrix(membership_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    mid = parse_uuid(membership_id)
    if not mid:
        flash("Invalid membership ID.", "danger")
        return redirect("/workspace/team")

    m = db.session.query(CompanyMembership).filter_by(id=mid, company_id=cid).first()
    if not m:
        flash("Team member not found.", "danger")
        return redirect("/workspace/team")

    if m.user_id == g.current_user.id:
        flash("You cannot restrict your own permissions here.", "warning")
        return redirect("/workspace/team")
    if m.role == "owner":
        flash("Workspace owner retains full permissions.", "warning")
        return redirect("/workspace/team")

    mode = request.form.get("matrix_mode", "custom")
    with portable_atomic():
        if mode == "reset_role":
            m.permissions_json = None
            m.portals_json = None
            m.hidden_portals_json = []
            m.hidden_pages_json = []
            flash("User permissions reset to assigned role template.", "info")
        else:
            perms = [str(p).strip() for p in request.form.getlist("perm_keys") if str(p).strip()]
            # If user has any write key for a page, ensure read key isn't duplicated unnecessarily or keep both cleanly
            allowed_portals = set()
            for pkey in perms:
                if ":" in pkey:
                    allowed_portals.add(pkey.split(":")[0])
            explicit_portals = [p for p in request.form.getlist("allowed_portals") if p in TENANT_PORTAL_KEYS]
            hidden_portals = [p for p in request.form.getlist("hidden_portals") if p in TENANT_PORTAL_KEYS]
            hidden_pages = [p.strip() for p in request.form.getlist("hidden_pages") if p.strip()]
            role_id = parse_uuid(request.form.get("role_id"))
            if role_id:
                r_obj = db.session.query(Role).filter(Role.id == role_id, Role.is_deleted.is_(False)).first()
                if r_obj and (r_obj.company_id is None or r_obj.company_id == cid):
                    m.role_id = r_obj.id

            m.permissions_json = sorted(set(perms))
            m.portals_json = sorted(set(explicit_portals or list(allowed_portals))) if (explicit_portals or perms) else []
            m.hidden_portals_json = sorted(set(hidden_portals))
            m.hidden_pages_json = sorted(set(hidden_pages))
            m.assigned_branch_id = (request.form.get("assigned_branch_id") or "").strip()[:64]
            m.assigned_store_id = (request.form.get("assigned_store_id") or "").strip()[:64]
            m.assigned_department_id = (request.form.get("assigned_department_id") or "").strip()[:64]
            flash(f"Granular permission matrix saved for {m.user.email}.", "success")

        record_audit_log(
            company_id=cid,
            actor=g.current_user,
            entity_type="rbac_matrix",
            entity_id=str(m.id),
            action="update",
            summary=f"Updated granular RBAC matrix for {m.user.email} (mode={mode})",
            details={
                "permissions_count": len(m.permissions_json or []) if m.permissions_json is not None else "role_default",
                "hidden_portals": m.hidden_portals_json,
                "hidden_pages": m.hidden_pages_json,
            },
            ip_address=request.remote_addr or "",
        )
    return redirect("/workspace/team")


@admin_platform_bp.route("/admin/roles", methods=["GET", "POST"])
@tenant_admin_required
def admin_roles_manager():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    ensure_system_roles()

    if request.method == "POST":
        action = request.form.get("action", "create_role")
        if action in ("create_role", "update_role"):
            name = (request.form.get("name") or "").strip()[:80]
            desc = (request.form.get("description") or "").strip()[:300]
            color = (request.form.get("color") or "#0ea5e9").strip()[:16]
            perms = sorted({p.strip() for p in request.form.getlist("perm_keys") if p.strip()})
            portals = sorted({p.split(":")[0] for p in perms if ":" in p and p.split(":")[0] in TENANT_PORTAL_KEYS})
            if not name:
                flash("Role name is required.", "danger")
                return redirect("/admin/roles")
            slug = "-".join("".join(ch if ch.isalnum() else " " for ch in name.lower()).split())[:60] or "custom-role"

            with portable_atomic():
                if action == "update_role":
                    rid = parse_uuid(request.form.get("role_id"))
                    role_obj = db.session.query(Role).filter_by(id=rid, company_id=cid, is_deleted=False).first()
                    if not role_obj:
                        flash("Custom tenant role not found.", "danger")
                        return redirect("/admin/roles")
                    if role_obj.is_system:
                        flash("System template roles cannot be modified directly. Clone or create a custom role.", "warning")
                        return redirect("/admin/roles")
                    role_obj.name = name
                    role_obj.description = desc
                    role_obj.color = color
                    role_obj.permissions_json = perms
                    role_obj.portals_json = portals
                    flash(f"Role '{name}' updated.", "success")
                else:
                    existing = db.session.query(Role).filter_by(company_id=cid, slug=slug, is_deleted=False).first()
                    if existing:
                        slug = f"{slug}-{str(uuid.uuid4())[:4]}"
                    role_obj = Role(
                        company_id=cid,
                        name=name,
                        slug=slug,
                        description=desc,
                        color=color,
                        permissions_json=perms,
                        portals_json=portals,
                        is_system=False,
                    )
                    db.session.add(role_obj)
                    flash(f"Custom role '{name}' created.", "success")
                record_audit_log(
                    company_id=cid,
                    actor=g.current_user,
                    entity_type="role",
                    entity_id=str(role_obj.id),
                    action=action,
                    summary=f"{action}: {name} ({len(perms)} permissions)",
                    ip_address=request.remote_addr or "",
                )
            return redirect("/admin/roles")

        if action == "delete_role":
            rid = parse_uuid(request.form.get("role_id"))
            with portable_atomic():
                role_obj = db.session.query(Role).filter_by(id=rid, company_id=cid, is_deleted=False).first()
                if not role_obj:
                    flash("Role not found.", "danger")
                elif role_obj.is_system:
                    flash("Core system roles cannot be deleted.", "warning")
                else:
                    role_obj.is_deleted = True
                    for m in db.session.query(CompanyMembership).filter_by(company_id=cid, role_id=role_obj.id).all():
                        m.role_id = None
                    record_audit_log(
                        company_id=cid,
                        actor=g.current_user,
                        entity_type="role",
                        entity_id=str(role_obj.id),
                        action="delete",
                        summary=f"Deleted custom role {role_obj.name}",
                        ip_address=request.remote_addr or "",
                    )
                    flash(f"Role '{role_obj.name}' deleted.", "info")
            return redirect("/admin/roles")

    system_roles = db.session.query(Role).filter(Role.company_id.is_(None), Role.is_deleted.is_(False)).order_by(Role.name.asc()).all()
    tenant_roles = db.session.query(Role).filter(Role.company_id == cid, Role.is_deleted.is_(False)).order_by(Role.created_at.desc()).all()

    return render_template(
        "admin/roles.html",
        active_nav="admin_roles",
        page_title="Roles & Templates Manager",
        system_roles=system_roles,
        tenant_roles=tenant_roles,
        portal_pages=SYSTEM_PORTAL_PAGES,
        portal_metadata=PORTAL_METADATA,
        enabled_portals=sorted(ctx.enabled_portals),
    )


@admin_platform_bp.route("/admin/branding", methods=["GET", "POST"])
@permission_required("company:manage_settings")
def admin_branding_alias():
    from .core import workspace_settings

    return workspace_settings()


@admin_platform_bp.get("/admin/audit-logs")
@tenant_admin_required
def admin_audit_logs():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    page = parse_page_arg(request.args.get("page"))
    entity_filter = (request.args.get("entity_type") or "").strip()
    action_filter = (request.args.get("action") or "").strip()
    search_q = (request.args.get("q") or "").strip()

    q = db.session.query(AuditLog).filter(AuditLog.company_id == cid)
    if entity_filter:
        q = q.filter(AuditLog.entity_type == entity_filter)
    if action_filter:
        q = q.filter(AuditLog.action == action_filter)
    if search_q:
        like = f"%{search_q}%"
        q = q.filter((AuditLog.summary.ilike(like)) | (AuditLog.actor_email.ilike(like)))
    q = q.order_by(AuditLog.created_at.desc())

    pg = paginate_query(q, page=page, per_page=30)
    entity_types = [
        r[0]
        for r in db.session.query(AuditLog.entity_type).filter(AuditLog.company_id == cid).distinct().order_by(AuditLog.entity_type.asc()).all()
    ]
    return render_template(
        "admin/audit_logs.html",
        active_nav="admin_audit",
        page_title="Tenant Audit Logs",
        logs=pg.items,
        pagination=pg,
        entity_types=entity_types,
        entity_filter=entity_filter,
        action_filter=action_filter,
        search_q=search_q,
    )


# ==============================================================================
# 3. PLATFORM SUPER-ADMIN CONSOLE (/platform/*)
# ==============================================================================
@admin_platform_bp.route("/platform/tenants", methods=["GET", "POST"])
@super_admin_required
def platform_tenants_console():
    if request.method == "POST":
        action = request.form.get("action", "provision")
        try:
            if action == "provision":
                enabled_portals = request.form.getlist("enabled_portals") or list(TENANT_PORTAL_KEYS)
                comp, adm = provision_tenant_with_admin(
                    actor=g.current_user,
                    company_name=request.form.get("company_name") or "",
                    slug=request.form.get("slug") or "",
                    subtitle=request.form.get("subtitle") or "OPERATIONS PLATFORM",
                    hq_location=request.form.get("hq_location") or "PUNE",
                    tagline=request.form.get("tagline") or "CONNECTING TEAMS FASTER",
                    primary_color=request.form.get("primary_color") or "#fc012e",
                    business_type=request.form.get("business_type") or "both",
                    contact_email=request.form.get("contact_email") or "",
                    contact_phone=request.form.get("contact_phone") or "",
                    enabled_portals=enabled_portals,
                    max_users=int(request.form.get("max_users") or 100),
                    status=request.form.get("status") or "active",
                    admin_email=request.form.get("admin_email") or "",
                    admin_name=request.form.get("admin_name") or "",
                    admin_password=request.form.get("admin_password") or "",
                    ip_address=request.remote_addr or "",
                )
                flash(f"Tenant '{comp.name}' ({comp.slug}) provisioned with admin {adm.email}.", "success")
            elif action == "update_tenant":
                tid = parse_uuid(request.form.get("tenant_id"))
                comp = db.session.query(Company).filter_by(id=tid).execution_options(skip_tenant_scope=True).first()
                if not comp:
                    raise ValueError("Tenant not found.")
                new_status = request.form.get("status") or comp.status
                if new_status not in ("active", "trial", "suspended"):
                    raise ValueError("Invalid tenant status.")
                portals = [p for p in request.form.getlist("enabled_portals") if p in TENANT_PORTAL_KEYS]
                if "admin" not in portals:
                    portals.insert(0, "admin")
                with portable_atomic():
                    comp.status = new_status
                    comp.is_active = new_status in ("active", "trial")
                    comp.max_users = max(1, int(request.form.get("max_users") or comp.max_users))
                    comp.enabled_portals_json = portals
                    comp.updated_by_id = g.current_user.id
                    db.session.add(
                        AuditLog(
                            company_id=comp.id,
                            portal="platform",
                            actor_user_id=g.current_user.id,
                            actor_email=g.current_user.email,
                            entity_type="tenant",
                            entity_id=str(comp.id),
                            action="update",
                            summary=f"Updated tenant {comp.slug}: status={new_status}, max_users={comp.max_users}",
                            details={"enabled_portals": portals},
                            ip_address=request.remote_addr or "",
                        )
                    )
                flash(f"Updated tenant '{comp.name}'.", "success")
            return redirect("/platform/tenants")
        except Exception as exc:
            flash(str(exc), "danger")

    tenants = (
        db.session.query(Company)
        .execution_options(skip_tenant_scope=True)
        .order_by(Company.created_at.desc())
        .all()
    )
    user_counts = {}
    for cid_row, cnt in (
        db.session.query(CompanyMembership.company_id, db.func.count(CompanyMembership.id))
        .group_by(CompanyMembership.company_id)
        .execution_options(skip_tenant_scope=True)
        .all()
    ):
        user_counts[str(cid_row)] = cnt

    return render_template(
        "admin/platform_tenants.html",
        active_nav="platform_tenants",
        page_title="Platform Super-Admin — Tenants",
        tenants=tenants,
        user_counts=user_counts,
        tenant_portal_keys=TENANT_PORTAL_KEYS,
        portal_metadata=PORTAL_METADATA,
        business_types=BUSINESS_TYPE_OPTIONS,
    )
