"""Core blueprint: home, JWT cookie auth, onboarding, dashboard, workspace switching, team."""
from __future__ import annotations

from datetime import datetime, timezone
import uuid

from flask import Blueprint, Response, current_app, flash, g, jsonify, make_response, redirect, render_template, request, send_from_directory, session
from flask_jwt_extended import get_jwt, get_jwt_identity, jwt_required, set_access_cookies, create_access_token
from sqlalchemy import func, or_

from ..constants import BUSINESS_TYPE_OPTIONS, COMPANY_ROLES, INDIAN_STATE_CODES, MEMBERSHIP_STATUSES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    AuditLog,
    Company,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    CompanyMembership,
    CompanyProduct,
    CompanySettings,
    Customer,
    InventoryBalance,
    InventorySerialNumber,
    Invoice,
    Lead,
    Project,
    Quotation,
    Role,
    SiteSurvey,
    SolarCalculation,
    User,
    UserSession,
    Warehouse,
)
from ..portals import PORTAL_METADATA, SYSTEM_PORTAL_PAGES
from ..services.letterhead_svc import record_audit_log
from ..services.rbac_svc import ensure_system_roles
from ..security import (
    ROLE_LABELS,
    auth_required,
    build_totp_qr_data_url,
    can_manage_target_role,
    clear_auth_cookies,
    decrypt_totp_secret,
    encrypt_totp_secret,
    generate_totp_secret,
    hash_password,
    issue_auth_cookies,
    permission_required,
    revoke_all_user_sessions,
    revoke_session_by_id,
    validate_anon_csrf,
    verify_password,
    verify_totp_code,
    workspace_required,
)
from ..services.crm_svc import visible_leads_query, visible_surveys_query
from ..services.project_svc import visible_projects_query
from ..services.quote_svc import visible_quotations_query
from ..services.workspace_svc import (
    WorkspaceServiceError,
    add_or_update_company_member,
    change_user_password,
    create_company_workspace,
    create_signed_action_token,
    regenerate_member_invite_token,
    register_user,
    remove_company_member,
    set_company_member_role,
    set_company_member_status,
    transfer_workspace_ownership,
    update_company_workspace_settings,
    update_user_profile,
    verify_signed_action_token,
)

core_bp = Blueprint("core", __name__)


def _safe_next(raw: str | None, default: str = "/select-portal") -> str:
    if raw and raw.startswith("/") and not raw.startswith("//"):
        return raw
    return default


def _active_user_memberships(user: User) -> list[CompanyMembership]:
    return (
        db.session.query(CompanyMembership)
        .join(Company)
        .filter(
            CompanyMembership.user_id == user.id,
            CompanyMembership.status == "active",
            Company.is_active.is_(True),
            Company.status.in_(("active", "trial")),
        )
        .order_by(CompanyMembership.is_default.desc(), CompanyMembership.created_at.asc())
        .execution_options(skip_tenant_scope=True)
        .all()
    )


def _record_auth_audit(user: User, company_id: uuid.UUID | None, action: str, summary: str) -> None:
    try:
        db.session.add(
            AuditLog(
                company_id=company_id,
                portal="admin",
                actor_user_id=user.id,
                actor_email=user.email,
                entity_type="auth",
                entity_id=str(user.id),
                action=action,
                summary=summary[:240],
                ip_address=(request.remote_addr or "")[:64],
            )
        )
        db.session.commit()
    except Exception:
        db.session.rollback()


@core_bp.get("/favicon.ico")
def favicon():
    import os

    brand_dir = os.path.join(current_app.root_path, "..", "static", "brand")
    if os.path.isfile(os.path.join(brand_dir, "favicon.ico")):
        return send_from_directory(brand_dir, "favicon.ico", max_age=86400)
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">'
        '<rect width="32" height="32" rx="7" fill="#0f766e"/>'
        '<circle cx="16" cy="16" r="7" fill="#fbbf24"/>'
        "</svg>"
    )
    return Response(svg, mimetype="image/svg+xml", headers={"Cache-Control": "public, max-age=86400"})


@core_bp.get("/")
def home():
    if g.current_user:
        if g.workspace_ctx:
            return redirect("/select-portal")
        return redirect("/platform/tenants" if getattr(g.current_user, "is_super_admin", False) else "/onboarding")
    return render_template("core/home.html")


@core_bp.route("/login", methods=["GET", "POST"])
def login():
    if g.current_user:
        if g.workspace_ctx:
            return redirect("/select-portal")
        return redirect("/platform/tenants" if getattr(g.current_user, "is_super_admin", False) else "/onboarding")

    next_url = _safe_next(request.args.get("next") or request.form.get("next"), default="/select-portal")
    error = None
    workspace_choices = None
    prefill_email = ""
    prefill_workspace = ""

    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template("core/login.html", error="Session expired or invalid CSRF token. Please try again.", next_url=next_url, signed_out=False), 403
        email = (request.form.get("email") or "").strip().lower()
        password = request.form.get("password") or ""
        workspace_code = (request.form.get("workspace_code") or "").strip().lower()
        selected_company_id = (request.form.get("selected_company_id") or "").strip()
        prefill_email = email
        prefill_workspace = workspace_code

        user = db.session.query(User).filter_by(email=email).first()
        if user and user.is_active and verify_password(user.password_hash, password):
            memberships = _active_user_memberships(user)
            chosen = None
            if workspace_code:
                chosen = next((m for m in memberships if m.company.slug.lower() == workspace_code), None)
                if not chosen:
                    error = f"No active workspace access found for code '{workspace_code}'."
            elif selected_company_id:
                chosen = next((m for m in memberships if str(m.company_id) == selected_company_id), None)
                if not chosen:
                    error = "Selected workspace is unavailable."
            elif len(memberships) == 1:
                chosen = memberships[0]
            elif len(memberships) > 1:
                if user.totp_enabled and user.totp_secret_enc:
                    session["_pending_2fa_uid"] = str(user.id)
                    session["_pending_2fa_next"] = next_url
                    return redirect("/login/2fa")
                workspace_choices = memberships
                return render_template(
                    "core/login.html",
                    error=None,
                    next_url=next_url,
                    signed_out=False,
                    workspace_choices=workspace_choices,
                    prefill_email=email,
                    prefill_password=password,
                    prefill_workspace=workspace_code,
                )

            if not error:
                if user.totp_enabled and user.totp_secret_enc:
                    session["_pending_2fa_uid"] = str(user.id)
                    session["_pending_2fa_next"] = next_url
                    if chosen:
                        session["_pending_2fa_cid"] = str(chosen.company_id)
                    return redirect("/login/2fa")

                if chosen:
                    target = next_url
                    cid_str = str(chosen.company_id)
                    role_str = chosen.role
                elif getattr(user, "is_super_admin", False):
                    target = "/platform/tenants"
                    cid_str = None
                    role_str = "super_admin"
                else:
                    target = "/onboarding"
                    cid_str = None
                    role_str = None

                user.last_login_at = datetime.now(timezone.utc)
                db.session.commit()
                _record_auth_audit(user, chosen.company_id if chosen else None, "login", f"User {user.email} signed in")
                resp = make_response(redirect(target))
                issue_auth_cookies(resp, user, cid_str, active_role=role_str)
                return resp
        else:
            error = "Invalid email or password."

    return render_template(
        "core/login.html",
        error=error,
        next_url=next_url,
        signed_out=(request.args.get("signedOut") == "1" or request.args.get("logout") == "true"),
        workspace_choices=workspace_choices,
        prefill_email=prefill_email,
        prefill_workspace=prefill_workspace,
    )


@core_bp.route("/login/2fa", methods=["GET", "POST"])
def login_2fa():
    if g.current_user:
        return redirect("/select-portal" if g.workspace_ctx else "/onboarding")
    uid_raw = session.get("_pending_2fa_uid")
    if not uid_raw:
        return redirect("/login")
    user = db.session.get(User, uuid.UUID(str(uid_raw)))
    if not user or not user.is_active or not user.totp_enabled:
        session.pop("_pending_2fa_uid", None)
        return redirect("/login")

    error = None
    next_url = _safe_next(session.get("_pending_2fa_next"), default="/select-portal")
    pending_cid = session.get("_pending_2fa_cid")
    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template("core/login_2fa.html", error="Invalid CSRF token.", email=user.email), 403
        code = (request.form.get("totp_code") or "").strip()
        secret_b32 = decrypt_totp_secret(user.totp_secret_enc)
        if verify_totp_code(secret_b32, code):
            session.pop("_pending_2fa_uid", None)
            session.pop("_pending_2fa_next", None)
            session.pop("_pending_2fa_cid", None)
            memberships = _active_user_memberships(user)
            first_ws = (
                next((m for m in memberships if str(m.company_id) == str(pending_cid)), memberships[0])
                if memberships
                else None
            )
            if first_ws:
                target = next_url
            elif getattr(user, "is_super_admin", False):
                target = "/platform/tenants"
            else:
                target = "/onboarding"
            user.last_login_at = datetime.now(timezone.utc)
            db.session.commit()
            _record_auth_audit(user, first_ws.company_id if first_ws else None, "login_2fa", f"User {user.email} verified 2FA")
            resp = make_response(redirect(target))
            issue_auth_cookies(
                resp,
                user,
                str(first_ws.company_id) if first_ws else None,
                active_role=first_ws.role if first_ws else ("super_admin" if user.is_super_admin else None),
            )
            return resp
        error = "Invalid 6-digit authenticator code."

    return render_template("core/login_2fa.html", error=error, email=user.email)


@core_bp.post("/api/auth/login")
def api_login():
    data = request.get_json(silent=True) or {}
    email = str(data.get("email") or "").strip().lower()
    password = str(data.get("password") or "")
    workspace_code = str(data.get("workspaceCode") or data.get("workspace_code") or "").strip().lower()
    requested_cid = str(data.get("companyId") or data.get("tenantId") or "").strip()

    user = db.session.query(User).filter_by(email=email).first()
    if not user or not user.is_active or not verify_password(user.password_hash, password):
        return jsonify({"error": "Invalid email or password."}), 401
    if user.totp_enabled and user.totp_secret_enc:
        totp_code = str(data.get("totpCode") or data.get("totp_code") or "").strip()
        if not totp_code:
            return jsonify({"status": "2fa_required", "message": "Two-factor authentication code required."}), 401
        if not verify_totp_code(decrypt_totp_secret(user.totp_secret_enc), totp_code):
            return jsonify({"error": "Invalid two-factor authentication code."}), 401

    memberships = _active_user_memberships(user)
    chosen = None
    if workspace_code:
        chosen = next((m for m in memberships if m.company.slug.lower() == workspace_code), None)
        if not chosen:
            return jsonify({"error": f"No active membership for workspace '{workspace_code}'."}), 403
    elif requested_cid:
        chosen = next((m for m in memberships if str(m.company_id) == requested_cid), None)
        if not chosen:
            return jsonify({"error": "Requested tenant membership denied."}), 403
    elif len(memberships) > 1:
        return jsonify(
            {
                "status": "requires_tenant_selection",
                "tenants": [
                    {
                        "id": str(m.company_id),
                        "code": m.company.slug,
                        "name": m.company.name,
                        "role": m.role,
                    }
                    for m in memberships
                ],
            }
        ), 200
    elif len(memberships) == 1:
        chosen = memberships[0]

    active_cid = str(chosen.company_id) if chosen else None
    active_role = chosen.role if chosen else ("super_admin" if user.is_super_admin else None)
    user.last_login_at = datetime.now(timezone.utc)
    db.session.commit()
    _record_auth_audit(user, chosen.company_id if chosen else None, "api_login", f"API sign-in for {user.email}")

    resp = jsonify({"status": "ok", "userId": str(user.id)})
    access_token, _ = issue_auth_cookies(resp, user, active_cid, active_role=active_role)
    resp.set_data(
        jsonify(
            {
                "status": "ok",
                "userId": str(user.id),
                "tenantId": active_cid,
                "role": active_role,
                "accessToken": access_token,
            }
        ).get_data()
    )
    return resp


@core_bp.post("/api/auth/refresh")
@jwt_required(refresh=True)
def api_refresh():
    identity = get_jwt_identity()
    claims = get_jwt() or {}
    cid = claims.get("tenant_id") or claims.get("company_id")
    extra = {}
    if cid:
        extra["company_id"] = cid
        extra["tenant_id"] = cid
    if claims.get("role"):
        extra["role"] = claims.get("role")
    if "is_super_admin" in claims:
        extra["is_super_admin"] = bool(claims.get("is_super_admin"))
    access_token = create_access_token(identity=identity, additional_claims=extra)
    resp = jsonify({"status": "ok", "accessToken": access_token})
    set_access_cookies(resp, access_token)
    return resp


@core_bp.route("/signup", methods=["GET", "POST"])
def signup():
    if g.current_user:
        return redirect("/workspace" if g.workspace_ctx else "/onboarding")

    error = None
    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template("core/signup.html", error="Session expired or invalid CSRF token. Please try again."), 403
        pw = request.form.get("password") or ""
        cpw = request.form.get("confirm_password") or ""
        if pw != cpw:
            error = "Passwords do not match."
        else:
            try:
                user = register_user(
                    email=request.form.get("email") or "",
                    password=pw,
                    full_name=request.form.get("full_name") or "",
                )
                resp = make_response(redirect("/onboarding"))
                issue_auth_cookies(resp, user, None)
                flash("Account created. Set up your solar workspace.", "success")
                return resp
            except WorkspaceServiceError as exc:
                error = str(exc)

    return render_template("core/signup.html", error=error)


@core_bp.post("/logout")
def logout():
    if g.current_user:
        _record_auth_audit(
            g.current_user,
            g.active_company.id if getattr(g, "active_company", None) else None,
            "logout",
            f"User {g.current_user.email} signed out",
        )
    if g.current_user and getattr(g, "current_session_id", ""):
        revoke_session_by_id(g.current_user, g.current_session_id)
    resp = make_response(redirect("/login?signedOut=1"))
    clear_auth_cookies(resp)
    return resp


@core_bp.route("/onboarding", methods=["GET", "POST"])
@auth_required
def onboarding():
    error = None
    if request.method == "POST":
        try:
            company = create_company_workspace(
                owner=g.current_user,
                company_name=request.form.get("company_name") or "",
                business_type=request.form.get("business_type") or "",
                company_slug=request.form.get("company_slug") or "",
                contact_email=request.form.get("contact_email") or "",
                contact_phone=request.form.get("contact_phone") or "",
                city=request.form.get("city") or "",
                state=request.form.get("state") or "",
                owner_full_name=request.form.get("full_name") or "",
                owner_phone=request.form.get("owner_phone") or "",
                extra=request.form.to_dict(),
                logo_file=request.files.get("logo_file"),
            )
            resp = make_response(redirect("/workspace"))
            issue_auth_cookies(resp, g.current_user, str(company.id))
            flash(f"Workspace '{company.name}' is ready.", "success")
            return resp
        except WorkspaceServiceError as exc:
            error = str(exc)

    profile = g.current_user.profile
    return render_template(
        "core/onboarding.html",
        error=error,
        business_types=BUSINESS_TYPE_OPTIONS,
        state_codes=INDIAN_STATE_CODES,
        default_email=g.current_user.email,
        default_name=profile.full_name if profile and profile.full_name else "",
        default_phone=profile.phone if profile and profile.phone else "",
    )


@core_bp.post("/workspace/switch")
@auth_required
def switch_workspace():
    cid = (request.form.get("company_id") or "").strip()
    next_url = _safe_next(request.form.get("next"), default="/select-portal")
    try:
        cid_uuid = uuid.UUID(cid)
    except ValueError:
        cid_uuid = None

    membership = (
        db.session.query(CompanyMembership)
        .join(Company)
        .filter(
            CompanyMembership.user_id == g.current_user.id,
            CompanyMembership.company_id == cid_uuid,
            CompanyMembership.status == "active",
            Company.is_active.is_(True),
            Company.status.in_(("active", "trial")),
        )
        .execution_options(skip_tenant_scope=True)
        .first()
        if cid_uuid
        else None
    )
    resp = make_response(redirect(next_url))
    if membership:
        issue_auth_cookies(
            resp,
            g.current_user,
            str(membership.company_id),
            reuse_sid=getattr(g, "current_session_id", None) or None,
            active_role=membership.role,
        )
        flash("Switched active workspace.", "info")
    else:
        flash("Access to requested workspace denied.", "danger")
    return resp


@core_bp.get("/workspace")
@workspace_required
def workspace_dashboard():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)

    leads_q = visible_leads_query(ctx, g.current_user) if ctx.has_any(("leads:read_all", "leads:read_assigned")) else db.session.query(Lead).filter(False)
    surveys_q = visible_surveys_query(ctx, g.current_user) if ctx.has_any(("surveys:read_all", "surveys:read_assigned")) else db.session.query(SiteSurvey).filter(False)
    quotes_q = visible_quotations_query(ctx, g.current_user) if ctx.has_any(("quotations:read_all", "quotations:read_assigned")) else db.session.query(Quotation).filter(False)
    projects_q = visible_projects_query(ctx, g.current_user) if ctx.has_any(("projects:read_all", "projects:read_assigned")) else db.session.query(Project).filter(False)

    low_stock = 0
    if ctx.has("inventory:read_balances"):
        for bal in db.session.query(InventoryBalance).filter_by(company_id=cid).all():
            if bal.reorder_level > 0 and bal.on_hand_qty <= bal.reorder_level:
                low_stock += 1

    # Scoped Chart.js aggregations
    lead_status_counts: dict[str, int] = {}
    for lead in leads_q.with_entities(Lead.status).all():
        lead_status_counts[lead[0]] = lead_status_counts.get(lead[0], 0) + 1

    quote_status_counts: dict[str, int] = {}
    for quote in quotes_q.with_entities(Quotation.status).all():
        quote_status_counts[quote[0]] = quote_status_counts.get(quote[0], 0) + 1

    metrics = {
        "leads_total": leads_q.count(),
        "leads_qualified": leads_q.filter(Lead.status.in_(["qualified", "survey_scheduled", "survey_completed", "quoted"])).count(),
        "surveys_total": surveys_q.count(),
        "calculations_total": db.session.query(SolarCalculation).filter_by(company_id=cid).count() if ctx.has("calculator:use") else 0,
        "products_total": db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).count() if ctx.has("products:read") else 0,
        "quotations_total": quotes_q.count(),
        "quotations_approved_sent": quotes_q.filter(Quotation.status.in_(["approved", "sent", "accepted"])).count(),
        "projects_active": projects_q.filter(Project.status == "active").count(),
        "warehouses_total": db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).count() if ctx.has("inventory:read_balances") else 0,
        "low_stock_count": low_stock,
    }

    from ..services.growth_svc import build_executive_reports

    show_exec_finance = ctx.has_any(("finance:read", "reports:read"))
    exec_report = build_executive_reports(cid) if (show_exec_finance or ctx.has("inventory:read_balances")) else None

    bp = db.session.get(CompanyBusinessProfile, cid)
    fp = db.session.get(CompanyFinancialProfile, cid)
    setup_items = [
        {"label": "Company Profile & Segment", "done": True, "href": "/workspace/settings"},
        {"label": "Upload Company Logo", "done": bool((bp and bp.logo_url) or g.active_company.logo_url), "href": "/settings/letterhead"},
        {"label": "Add GSTIN & Registered Address", "done": bool(bp and bp.gstin), "href": "/settings/letterhead"},
        {"label": "Bank Details & UPI QR", "done": bool(fp and fp.bank_account_number), "href": "/settings/letterhead"},
    ]
    setup_done = sum(1 for item in setup_items if item["done"])

    return render_template(
        "core/workspace.html",
        active_nav="workspace",
        page_title="Dashboard",
        metrics=metrics,
        exec_report=exec_report,
        setup_items=setup_items,
        setup_done=setup_done,
        show_exec_finance=show_exec_finance,
        show_exec_inventory=ctx.has("inventory:read_balances"),
        recent_leads=leads_q.limit(5).all(),
        recent_quotations=quotes_q.limit(5).all(),
        chart_lead_labels=list(lead_status_counts.keys()),
        chart_lead_counts=list(lead_status_counts.values()),
        chart_quote_labels=list(quote_status_counts.keys()),
        chart_quote_counts=list(quote_status_counts.values()),
    )


@core_bp.route("/workspace/team", methods=["GET", "POST"])
@permission_required("team:read")
def team_management():
    from ..models import EmployeeProfile
    from ..portals import TENANT_PORTAL_KEYS
    from ..security import WorkspaceAuthorizationContext, get_user_effective_permissions
    from ..services.hr_svc import HrServiceError, create_employee_profile
    from ..validators import parse_uuid

    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("team:manage_members")
    can_hr_manage = ctx.has("hr:manage")
    error = None

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/workspace/team")
        action = request.form.get("action", "upsert_member")
        try:
            if action == "remove_member":
                remove_company_member(ctx=ctx, actor=g.current_user, membership_id=request.form.get("membership_id") or "")
                flash("Team member removed.", "info")
            elif action == "set_status":
                m = set_company_member_status(
                    ctx=ctx,
                    actor=g.current_user,
                    membership_id=request.form.get("membership_id") or "",
                    target_status=request.form.get("target_status") or "active",
                )
                flash(f"Member status updated to {m.status}.", "success")
            elif action == "change_role":
                m = set_company_member_role(
                    ctx=ctx,
                    actor=g.current_user,
                    membership_id=request.form.get("membership_id") or "",
                    target_role=request.form.get("role") or "",
                )
                flash(f"Member role updated to {ROLE_LABELS.get(m.role, m.role)}.", "success")
            elif action == "resend_invite":
                inv_email, tok = regenerate_member_invite_token(
                    ctx=ctx,
                    actor=g.current_user,
                    membership_id=request.form.get("membership_id") or "",
                )
                session["_last_invite_link"] = f"{request.url_root.rstrip('/')}/accept-invite/{tok}"
                session["_last_invite_email"] = inv_email
                flash(f"Invite link generated for {inv_email}.", "success")
            elif action == "upsert_member":
                initial_pw = request.form.get("initial_password") or ""
                reset_pw = (request.form.get("reset_password") or "").strip()
                phone_val = request.form.get("phone") or ""
                full_name_val = request.form.get("full_name") or ""
                membership = add_or_update_company_member(
                    ctx=ctx,
                    actor=g.current_user,
                    target_email=request.form.get("email") or "",
                    target_role=request.form.get("role") or "operations",
                    target_status=request.form.get("status") or "active",
                    full_name=full_name_val,
                    phone=phone_val,
                    initial_password=initial_pw,
                )
                if reset_pw and len(reset_pw) >= 8 and membership.user_id != g.current_user.id and membership.role != "owner":
                    with portable_atomic():
                        membership.user.password_hash = hash_password(reset_pw)

                # Save unified RBAC matrix when submitted from the unified Operator Modal
                if (
                    request.form.get("matrix_submitted") == "1"
                    and membership.role != "owner"
                    and membership.user_id != g.current_user.id
                ):
                    with portable_atomic():
                        if request.form.get("reset_to_role") == "1":
                            membership.permissions_json = None
                            membership.portals_json = None
                            membership.hidden_portals_json = []
                            membership.hidden_pages_json = []
                        else:
                            assigned_portals = [
                                p for p in request.form.getlist("assigned_portals") if p in TENANT_PORTAL_KEYS
                            ]
                            raw_perms = [str(p).strip() for p in request.form.getlist("perm_keys") if str(p).strip()]
                            if assigned_portals:
                                allowed_set = set(assigned_portals)
                                filtered_perms = [
                                    pk for pk in raw_perms if (":" not in pk or pk.split(":")[0] in allowed_set)
                                ]
                            else:
                                filtered_perms = []
                            hidden_portals = [
                                p for p in request.form.getlist("hidden_portals") if p in TENANT_PORTAL_KEYS
                            ]
                            hidden_pages = [p.strip() for p in request.form.getlist("hidden_pages") if p.strip()]
                            membership.portals_json = sorted(set(assigned_portals))
                            membership.permissions_json = sorted(set(filtered_perms))
                            membership.hidden_portals_json = sorted(set(hidden_portals))
                            membership.hidden_pages_json = sorted(set(hidden_pages))
                        membership.assigned_store_id = (request.form.get("assigned_store_id") or "").strip()[:64]
                        rid = parse_uuid(request.form.get("role_id"))
                        if rid:
                            r_obj = db.session.query(Role).filter(Role.id == rid, Role.is_deleted.is_(False)).first()
                            if r_obj and (r_obj.company_id is None or r_obj.company_id == cid):
                                membership.role_id = r_obj.id
                        else:
                            membership.role_id = None
                        record_audit_log(
                            company_id=cid,
                            actor=g.current_user,
                            entity_type="rbac_matrix",
                            entity_id=str(membership.id),
                            action="upsert",
                            summary=f"Saved member & portal matrix for {membership.user.email}",
                            details={
                                "portals": membership.portals_json,
                                "perms_count": len(membership.permissions_json or []) if membership.permissions_json is not None else "role_default",
                            },
                            ip_address=request.remote_addr or "",
                        )

                if request.form.get("create_hr_profile") == "on" and can_hr_manage:
                    has_hr = db.session.query(EmployeeProfile).filter_by(company_id=cid, user_id=membership.user_id).first()
                    if not has_hr:
                        u_obj = db.session.get(User, membership.user_id)
                        emp_name = full_name_val.strip() or (u_obj.profile.full_name if u_obj and u_obj.profile else "") or (u_obj.email.split("@")[0] if u_obj else "Employee")
                        create_employee_profile(
                            ctx=ctx,
                            data={
                                "user_id": membership.user_id,
                                "full_name": emp_name,
                                "phone": phone_val,
                                "email": u_obj.email if u_obj else "",
                            },
                        )
                u_ref = db.session.get(User, membership.user_id)
                if u_ref and not u_ref.password_hash:
                    tok = create_signed_action_token("invite", membership.user_id)
                    session["_last_invite_link"] = f"{request.url_root.rstrip('/')}/accept-invite/{tok}"
                    session["_last_invite_email"] = u_ref.email
                    flash(f"Team member {u_ref.email} saved. Share the invite setup link below.", "success")
                elif initial_pw:
                    flash(f"Team member {u_ref.email if u_ref else ''} ready — they can sign in immediately with their password.", "success")
                else:
                    flash("Team membership updated.", "success")
            else:
                flash("Unsupported team action.", "warning")
            return redirect("/workspace/team")
        except (WorkspaceServiceError, HrServiceError) as exc:
            if action in ("remove_member", "set_status", "change_role", "resend_invite"):
                flash(str(exc), "danger")
                return redirect("/workspace/team")
            error = str(exc)

    memberships = db.session.query(CompanyMembership).filter_by(company_id=cid).order_by(CompanyMembership.created_at.asc()).all()
    assignable_roles = [(r, ROLE_LABELS[r]) for r in COMPANY_ROLES if can_manage_target_role(ctx.role, r)]
    hr_linked_user_ids = {
        row[0] for row in db.session.query(EmployeeProfile.user_id).filter(
            EmployeeProfile.company_id == cid, EmployeeProfile.user_id.isnot(None)
        ).all()
    }
    ensure_system_roles()
    system_roles = db.session.query(Role).filter(Role.company_id.is_(None), Role.is_deleted.is_(False)).order_by(Role.name.asc()).all()
    tenant_roles = db.session.query(Role).filter(Role.company_id == cid, Role.is_deleted.is_(False)).order_by(Role.name.asc()).all()
    warehouses = db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.name.asc()).all()
    wh_map = {str(w.id): w.name for w in warehouses}

    # Build per-member portal & permission summaries for the table and Edit Modal hydration
    enabled_list = [pk for pk in TENANT_PORTAL_KEYS if pk in ctx.enabled_portals]
    member_summaries = {}
    for m in memberships:
        r_obj = db.session.get(Role, m.role_id) if m.role_id else None
        eff_perms, is_override = get_user_effective_permissions(m, m.user, r_obj)
        m_allowed = (
            frozenset(m.portals_json)
            if m.portals_json is not None
            else (frozenset(r_obj.portals_json) if (r_obj and r_obj.portals_json) else None)
        )
        m_ctx = WorkspaceAuthorizationContext(
            user_id=str(m.user_id),
            company_id=str(cid),
            company_name=ctx.company_name,
            company_slug=ctx.company_slug,
            business_type=ctx.business_type,
            role=m.role,
            status="active",
            permissions=eff_perms,
            enabled_portals=ctx.enabled_portals,
            allowed_portals=m_allowed,
            hidden_portals=frozenset(m.hidden_portals_json or ()),
            hidden_pages=frozenset(m.hidden_pages_json or ()),
            is_custom_override=is_override,
        )
        is_full = ("all" in eff_perms or "*" in eff_perms) and m_allowed is None and not (m.hidden_portals_json or []) and not (m.hidden_pages_json or [])
        assigned_portals = []
        portal_stats = []
        expanded_perms = set()
        for pk in enabled_list:
            pdata = SYSTEM_PORTAL_PAGES[pk]
            pmeta = PORTAL_METADATA[pk]
            all_pages = [pg for grp in pdata["groups"] for pg in grp["pages"]]
            read_cnt = 0
            write_cnt = 0
            for pg in all_pages:
                cr = m_ctx.can_access_page(pk, pg["key"])
                cw = m_ctx.can_write_page(pk, pg["key"])
                if cr:
                    read_cnt += 1
                    expanded_perms.add(pg["read_key"])
                if cw:
                    write_cnt += 1
                    expanded_perms.add(pg["write_key"])
            if m_ctx.can_access_portal(pk) or (m_allowed is not None and pk in m_allowed):
                assigned_portals.append(pk)
                portal_stats.append({
                    "key": pk,
                    "label": pmeta["label"],
                    "icon": pmeta["icon"],
                    "color": pmeta["color"],
                    "read_count": read_cnt,
                    "write_count": write_cnt,
                    "total_pages": len(all_pages),
                    "full_portal": (read_cnt == len(all_pages) and write_cnt == len(all_pages)),
                })

        member_summaries[str(m.id)] = {
            "assigned_portals": assigned_portals,
            "portal_stats": portal_stats,
            "is_full_access": is_full,
            "expanded_perms": sorted(expanded_perms),
            "store_name": wh_map.get(m.assigned_store_id, "") if m.assigned_store_id else "",
        }

    invite_link = session.pop("_last_invite_link", None)
    invite_email = session.pop("_last_invite_email", None)
    return render_template(
        "core/team.html",
        active_nav="team",
        page_title="User Management",
        memberships=memberships,
        member_summaries=member_summaries,
        assignable_roles=assignable_roles,
        role_labels=ROLE_LABELS,
        manageable_roles={r for r, _lbl in assignable_roles},
        hr_linked_user_ids=hr_linked_user_ids,
        can_hr_manage=can_hr_manage,
        statuses=MEMBERSHIP_STATUSES,
        can_manage=can_manage,
        invite_link=invite_link,
        invite_email=invite_email,
        system_roles=system_roles,
        tenant_roles=tenant_roles,
        warehouses=warehouses,
        portal_pages=SYSTEM_PORTAL_PAGES,
        portal_metadata=PORTAL_METADATA,
        enabled_portals=enabled_list,
        error=error,
    )


@core_bp.get("/admin/users/export.csv")
@permission_required("team:read")
def export_users_csv():
    import csv
    import io

    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    memberships = db.session.query(CompanyMembership).filter_by(company_id=cid).order_by(CompanyMembership.created_at.asc()).all()
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Name", "Email", "Phone", "Role", "Status", "Portals", "Last Login"])
    for m in memberships:
        name = m.user.profile.display_name if m.user.profile else m.user.email
        phone = (m.user.profile.phone or "") if m.user.profile else ""
        portals = ",".join(m.portals_json) if m.portals_json is not None else "role_default"
        last_login = m.user.last_login_at.isoformat() if m.user.last_login_at else ""
        w.writerow([name, m.user.email, phone, m.role, m.status, portals, last_login])
    return Response(
        buf.getvalue(),
        mimetype="text/csv",
        headers={"Content-Disposition": f"attachment; filename={ctx.company_slug}-users.csv"},
    )


@core_bp.route("/accept-invite/<token>", methods=["GET", "POST"])
def accept_team_invite(token: str):
    uid = verify_signed_action_token("invite", token, max_age_seconds=7 * 86400)
    user = db.session.get(User, uid) if uid else None
    if not user or not user.is_active:
        flash("Invite link is invalid or expired. Ask your workspace admin to generate a fresh invite link.", "danger")
        return redirect("/login")
    if user.password_hash:
        flash("This account has already been activated. Please sign in or use Forgot Password.", "info")
        return redirect("/login")

    eligible_memberships = (
        db.session.query(CompanyMembership)
        .join(Company)
        .filter(
            CompanyMembership.user_id == user.id,
            CompanyMembership.status.in_(("invited", "active")),
            Company.is_active.is_(True),
        )
        .order_by(CompanyMembership.created_at.asc())
        .all()
    )
    if not eligible_memberships:
        flash("Your workspace invitation is no longer active. Contact your company administrator.", "danger")
        return redirect("/login")

    invite_summary = [
        {"company": m.company.name, "role": ROLE_LABELS.get(m.role, m.role)}
        for m in eligible_memberships
    ]

    error = None
    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template(
                "core/accept_invite.html",
                email=user.email,
                full_name=(user.profile.full_name if user.profile else "") or "",
                token=token,
                invite_summary=invite_summary,
                error="Session expired or invalid CSRF token.",
            ), 403
        pw = request.form.get("password") or ""
        cpw = request.form.get("confirm_password") or ""
        fname = (request.form.get("full_name") or "").strip()[:120]
        if len(pw) < 8:
            error = "Password must be at least 8 characters."
        elif pw != cpw:
            error = "Passwords do not match."
        else:
            now = datetime.now(timezone.utc)
            with portable_atomic():
                user.password_hash = hash_password(pw)
                if user.profile and fname:
                    user.profile.full_name = fname
                for m in eligible_memberships:
                    if m.status == "invited":
                        m.status = "active"
                    if m.joined_at is None:
                        m.joined_at = now
            first_ws = eligible_memberships[0]
            resp = make_response(redirect("/workspace"))
            issue_auth_cookies(resp, user, str(first_ws.company_id))
            flash(f"Welcome to {first_ws.company.name}! Your account is now active.", "success")
            return resp

    return render_template(
        "core/accept_invite.html",
        email=user.email,
        full_name=(user.profile.full_name if user.profile else "") or "",
        token=token,
        invite_summary=invite_summary,
        error=error,
    )


@core_bp.route("/profile", methods=["GET", "POST"])
@auth_required
def user_profile():
    user = g.current_user
    verify_link = None
    pending_totp_secret = session.get("_setup_totp_secret") or ""
    if request.method == "POST":
        action = request.form.get("action", "update_profile")
        try:
            if action == "change_password":
                change_user_password(
                    user=user,
                    current_password=request.form.get("current_password") or "",
                    new_password=request.form.get("new_password") or "",
                )
                flash("Password changed successfully.", "success")
                return redirect("/profile")
            if action == "request_verification":
                tok = create_signed_action_token("verify-email", user.id)
                verify_link = f"{current_app.config['APP_BASE_URL']}/verify-email/{tok}"
                flash("Email verification link generated below.", "info")
            elif action == "start_2fa":
                pending_totp_secret = generate_totp_secret()
                session["_setup_totp_secret"] = pending_totp_secret
                flash("Scan the QR code in your authenticator app and enter the 6-digit code to activate 2FA.", "info")
            elif action == "confirm_2fa":
                sec = session.get("_setup_totp_secret") or (request.form.get("totp_secret") or "").strip()
                code = (request.form.get("totp_code") or "").strip()
                if not sec or not verify_totp_code(sec, code):
                    raise WorkspaceServiceError("Invalid 6-digit verification code for 2FA setup.")
                with portable_atomic():
                    user.totp_secret_enc = encrypt_totp_secret(sec)
                    user.totp_enabled = True
                session.pop("_setup_totp_secret", None)
                flash("Two-factor authentication (TOTP) enabled.", "success")
                return redirect("/profile")
            elif action == "disable_2fa":
                pw = request.form.get("confirm_password") or ""
                if not verify_password(user.password_hash, pw):
                    raise WorkspaceServiceError("Current password is incorrect.")
                with portable_atomic():
                    user.totp_secret_enc = ""
                    user.totp_enabled = False
                session.pop("_setup_totp_secret", None)
                flash("Two-factor authentication disabled.", "info")
                return redirect("/profile")
            elif action == "revoke_session":
                sid = request.form.get("session_id") or ""
                revoke_session_by_id(user, sid)
                flash("Session revoked.", "info")
                return redirect("/profile")
            elif action == "revoke_other_sessions":
                cur_sid = getattr(g, "current_session_id", "") or None
                cnt = revoke_all_user_sessions(user, except_sid=cur_sid)
                flash(f"Signed out {cnt} other session(s).", "success")
                return redirect("/profile")
            elif action == "revoke_all_sessions":
                revoke_all_user_sessions(user, except_sid=None)
                resp = make_response(redirect("/login?signedOut=1"))
                clear_auth_cookies(resp)
                flash("All active sessions have been signed out.", "info")
                return resp
            else:
                update_user_profile(
                    user=user,
                    full_name=request.form.get("full_name") or "",
                    phone=request.form.get("phone") or "",
                    avatar_url=request.form.get("avatar_url") or "",
                )
                flash("Profile updated.", "success")
                return redirect("/profile")
        except WorkspaceServiceError as exc:
            flash(str(exc), "danger")

    totp_qr = build_totp_qr_data_url(user.email, pending_totp_secret) if (pending_totp_secret and not user.totp_enabled) else ""
    active_sessions = (
        db.session.query(UserSession)
        .filter(UserSession.user_id == user.id, UserSession.revoked_at.is_(None))
        .order_by(UserSession.created_at.desc())
        .all()
    )
    return render_template(
        "core/profile.html",
        active_nav="profile",
        page_title="My Account & Security",
        profile=user.profile,
        verify_link=verify_link,
        pending_totp_secret=pending_totp_secret,
        totp_qr_data_url=totp_qr,
        active_sessions=active_sessions,
        current_session_id=getattr(g, "current_session_id", ""),
    )


@core_bp.get("/verify-email/<token>")
def verify_email_token(token: str):
    uid = verify_signed_action_token("verify-email", token, max_age_seconds=86400)
    if not uid:
        flash("Verification link is invalid or expired.", "danger")
        return redirect("/login")
    user = db.session.get(User, uid)
    if not user:
        flash("Account not found.", "danger")
        return redirect("/login")
    with portable_atomic():
        user.email_verified_at = datetime.now(timezone.utc)
    flash("Email address verified.", "success")
    return redirect("/profile" if g.current_user else "/login")


@core_bp.route("/forgot-password", methods=["GET", "POST"])
def forgot_password():
    reset_link = None
    error = None
    sent_ok = False
    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template("core/forgot_password.html", error="Invalid CSRF token.", reset_link=None, sent_ok=False), 403
        email = (request.form.get("email") or "").strip().lower()
        sent_ok = True
        user = db.session.query(User).filter_by(email=email, is_active=True).first()
        if user:
            tok = create_signed_action_token("reset-password", user.id)
            reset_link = f"{current_app.config['APP_BASE_URL']}/reset-password/{tok}"
    return render_template("core/forgot_password.html", error=error, reset_link=reset_link, sent_ok=sent_ok)


@core_bp.route("/reset-password/<token>", methods=["GET", "POST"])
def reset_password(token: str):
    uid = verify_signed_action_token("reset-password", token, max_age_seconds=3600)
    if not uid:
        flash("Password reset link is invalid or expired.", "danger")
        return redirect("/forgot-password")
    error = None
    if request.method == "POST":
        if not validate_anon_csrf():
            return render_template("core/reset_password.html", error="Invalid CSRF token.", token=token), 403
        p1 = request.form.get("password") or ""
        p2 = request.form.get("confirm_password") or ""
        if len(p1) < 8:
            error = "Password must be at least 8 characters."
        elif p1 != p2:
            error = "Passwords do not match."
        else:
            user = db.session.get(User, uid)
            if not user:
                flash("Account not found.", "danger")
                return redirect("/login")
            with portable_atomic():
                user.password_hash = hash_password(p1)
            flash("Password reset complete. Sign in with your new password.", "success")
            return redirect("/login")
    return render_template("core/reset_password.html", error=error, token=token)


@core_bp.route("/workspace/settings", methods=["GET", "POST"])
@permission_required("company:manage_settings")
def workspace_settings():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    company = db.session.get(Company, cid)
    cs = db.session.get(CompanySettings, cid)
    if not cs:
        with portable_atomic():
            cs = CompanySettings(company_id=cid)
            db.session.add(cs)

    if request.method == "POST":
        action = request.form.get("action", "update_workspace")
        try:
            if action == "transfer_ownership":
                new_m = transfer_workspace_ownership(
                    ctx=ctx,
                    actor=g.current_user,
                    target_membership_id=request.form.get("target_membership_id") or "",
                )
                flash(f"Ownership transferred to {new_m.user.email}.", "success")
                return redirect("/workspace/team")
            if action == "restore_default_theme":
                update_company_workspace_settings(
                    ctx=ctx,
                    company=company,
                    data={"action": "restore_default_theme", "restore_default": "1"},
                    actor=g.current_user,
                )
                flash("Restored Standard Swaffy Solar OS workspace theme.", "success")
                return redirect("/workspace/settings")
            update_company_workspace_settings(
                ctx=ctx,
                company=company,
                data=request.form.to_dict(),
                logo_file=request.files.get("logo_file"),
                actor=g.current_user,
            )
            flash("Workspace settings & theme updated.", "success")
            return redirect("/workspace/settings")
        except WorkspaceServiceError as exc:
            flash(str(exc), "danger")

    from ..services.theme_svc import build_workspace_theme, resolve_company_theme

    other_active_members = (
        db.session.query(CompanyMembership)
        .filter(
            CompanyMembership.company_id == cid,
            CompanyMembership.status == "active",
            CompanyMembership.user_id != g.current_user.id,
        )
        .all()
    )
    active_theme = resolve_company_theme(company, cs)
    saved_palette = dict(cs.brand_palette_json or {})
    brand_seed = dict(saved_palette.get("brandSeed") or {})
    brand_preview = build_workspace_theme(
        mode="brand",
        primary_hex=brand_seed.get("primary") or active_theme.get("primary"),
        secondary_hex=brand_seed.get("secondary"),
        accent_hex=brand_seed.get("accent"),
        extracted_swatches=brand_seed.get("extractedSwatches") or active_theme.get("extractedSwatches"),
        fallback_used=bool(brand_seed.get("fallbackUsed", False)),
        source_logo_url=company.logo_url or "",
    )
    standard_preview = build_workspace_theme(mode="standard", source_logo_url=company.logo_url or "")

    return render_template(
        "core/workspace_settings.html",
        active_nav="settings_workspace",
        page_title="Workspace Settings",
        company=company,
        company_settings=cs,
        active_theme=active_theme,
        brand_preview=brand_preview,
        standard_preview=standard_preview,
        business_types=BUSINESS_TYPE_OPTIONS,
        other_active_members=other_active_members,
        is_owner=(ctx.role == "owner"),
    )


@core_bp.post("/api/branding/preview-logo")
@auth_required
def preview_logo_theme_api():
    """Stateless logo color extraction + full SaaS theme preview (for Onboarding Step 2 & Settings)."""
    from ..services.letterhead_svc import LetterheadServiceError, _sanitize_svg_bytes, load_stationery_image_bytes
    from ..services.theme_svc import build_workspace_theme, extract_palette_from_logo_bytes

    f = request.files.get("logo_file")
    req_mode = (request.form.get("theme_mode") or "brand").strip().lower()
    raw_bytes = None
    if f and getattr(f, "filename", ""):
        raw = f.read(1024 * 1024 + 1)
        if not raw or len(raw) > 1024 * 1024:
            return jsonify({"error": "Image file must be 1 MB or smaller."}), 400
        head = raw.lstrip()[:1024].lower()
        if head.startswith(b"<svg") or (head.startswith(b"<?xml") and b"<svg" in head):
            try:
                raw_bytes = _sanitize_svg_bytes(raw)
            except LetterheadServiceError as exc:
                return jsonify({"error": str(exc)}), 400
        else:
            raw_bytes = raw
    elif (request.form.get("use_existing") or "") == "1" and getattr(g, "workspace_ctx", None):
        comp = db.session.get(Company, uuid.UUID(g.workspace_ctx.company_id))
        if comp and comp.logo_url:
            raw_bytes = load_stationery_image_bytes(comp.logo_url)

    extracted = extract_palette_from_logo_bytes(raw_bytes)
    theme = build_workspace_theme(
        mode="standard" if req_mode == "standard" else "brand",
        primary_hex=extracted["primary"],
        secondary_hex=extracted["secondary"],
        accent_hex=extracted["accent"],
        extracted_swatches=extracted["swatches"],
        fallback_used=extracted["fallbackUsed"],
    )
    return jsonify({"extracted": extracted, "theme": theme})


@core_bp.get("/settings")
@workspace_required
def settings_hub():
    return render_template(
        "core/settings_hub.html",
        active_nav="settings_hub",
        page_title="Workspace Settings Hub",
    )


@core_bp.get("/api/search")
@workspace_required
def global_search_api():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    q = (request.args.get("q") or "").strip()
    if len(q) < 2:
        return jsonify({"results": []})
    like = f"%{q}%"
    results: list[dict[str, str]] = []

    if ctx.has_any(("leads:read_all", "leads:read_assigned")):
        for l in visible_leads_query(ctx, g.current_user).filter(or_(Lead.customer_name.ilike(like), Lead.phone.ilike(like))).limit(5).all():
            results.append({"type": "Lead", "title": l.customer_name, "subtitle": f"{l.phone} • {l.status}", "href": f"/leads/{l.id}"})

    if ctx.has_any(("quotations:read_all", "quotations:read_assigned")):
        for qt in visible_quotations_query(ctx, g.current_user).filter(or_(Quotation.quotation_number.ilike(like), Quotation.customer_name.ilike(like))).limit(5).all():
            results.append({"type": "Quotation", "title": qt.quotation_number, "subtitle": f"{qt.customer_name} • {qt.status}", "href": f"/quotations/{qt.id}"})

    if ctx.has_any(("projects:read_all", "projects:read_assigned")):
        for pr in visible_projects_query(ctx, g.current_user).filter(or_(Project.project_number.ilike(like), Project.project_name.ilike(like), Project.customer_name.ilike(like))).limit(5).all():
            results.append({"type": "Project", "title": pr.project_number, "subtitle": pr.project_name, "href": f"/projects/{pr.id}"})

    if ctx.has("finance:read"):
        for inv in db.session.query(Invoice).filter(Invoice.company_id == cid, Invoice.is_deleted.is_(False), Invoice.invoice_number.ilike(like)).limit(5).all():
            results.append({"type": "Invoice", "title": inv.invoice_number, "subtitle": f"₹{inv.total_amount_inr} • {inv.status}", "href": f"/invoices/{inv.id}"})

    if ctx.has_any(("customers:read_all", "customers:read_assigned")):
        cq = db.session.query(Customer).filter(Customer.company_id == cid, or_(Customer.customer_name.ilike(like), Customer.customer_code.ilike(like)))
        if not ctx.has("customers:read_all"):
            cq = cq.filter(or_(Customer.assigned_to_id == g.current_user.id, Customer.created_by_id == g.current_user.id))
        for c in cq.limit(5).all():
            results.append({"type": "Customer", "title": f"{c.customer_code} — {c.customer_name}", "subtitle": c.phone, "href": f"/customers/{c.id}"})

    if ctx.has("inventory:read_balances"):
        for sn in db.session.query(InventorySerialNumber).filter(InventorySerialNumber.company_id == cid, InventorySerialNumber.serial_number.ilike(like)).limit(5).all():
            results.append({"type": "Serial #", "title": sn.serial_number, "subtitle": f"Status: {sn.status}", "href": "/inventory"})

    return jsonify({"results": results[:20]})
