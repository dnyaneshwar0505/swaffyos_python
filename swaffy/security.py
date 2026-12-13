"""Argon2 password hashing, Flask-JWT-Extended session loading, and RBAC matrix/guards."""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import secrets
import struct
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from functools import wraps
from typing import Callable, Iterable
from urllib.parse import quote

import qrcode
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError
from flask import current_app, g, jsonify, redirect, render_template, request, session
from flask_jwt_extended import (
    create_access_token,
    create_refresh_token,
    get_jwt,
    get_jwt_identity,
    set_access_cookies,
    set_refresh_cookies,
    unset_jwt_cookies,
    verify_jwt_in_request,
)
from flask_jwt_extended.exceptions import CSRFError

from .extensions import db
from .models import Company, CompanyMembership, User, UserSession

_ph = PasswordHasher()

PERMISSIONS: tuple[str, ...] = (
    "company:read", "company:update", "company:manage_settings", "company:manage_billing", "company:transfer_ownership",
    "team:read", "team:manage_members", "team:manage_admins",
    "marketing:read", "marketing:manage",
    "leads:read_assigned", "leads:read_all", "leads:create", "leads:update_assigned", "leads:update_all", "leads:assign",
    "customers:read_assigned", "customers:read_all", "customers:manage",
    "surveys:read_assigned", "surveys:read_all", "surveys:submit", "surveys:approve",
    "calculator:use", "calculator:configure",
    "products:read", "products:manage", "products:view_cost", "products:manage_pricing",
    "suppliers:read", "suppliers:manage",
    "quotations:read_assigned", "quotations:read_all", "quotations:draft", "quotations:approve", "quotations:send",
    "projects:read_assigned", "projects:read_all", "projects:manage",
    "inventory:read_availability", "inventory:read_balances", "inventory:manage_warehouses",
    "inventory:manage_transfers", "inventory:manage_damage", "inventory:read_valuation",
    "inventory:manage_valuation", "inventory:manage_reorder_levels", "inventory:manage_financial_stock",
    "inventory:audit", "inventory:reserve",
    "operations:manage_procurement",
    "procurement:read", "procurement:manage", "procurement:approve",
    "finance:read", "finance:manage_invoices", "finance:record_payments", "finance:manage_accounting",
    "hr:read", "hr:manage", "hr:payroll",
    "service:read", "service:manage_tickets", "reports:read", "ai:use",
)

ROLE_LABELS: dict[str, str] = {
    "owner": "Owner",
    "company_admin": "Company Admin",
    "sales_manager": "Sales Manager",
    "sales_executive": "Sales Executive",
    "surveyor": "Site Surveyor",
    "project_manager": "Project Manager",
    "warehouse_manager": "Warehouse Manager",
    "operations": "Operations",
    "finance": "Finance",
    "service": "After-Sales Service",
}

ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    "owner": frozenset(PERMISSIONS),
    "company_admin": frozenset(PERMISSIONS) - {"company:manage_billing", "company:transfer_ownership", "team:manage_admins"},
    "sales_manager": frozenset({
        "company:read", "team:read", "marketing:read", "marketing:manage",
        "leads:read_assigned", "leads:read_all", "leads:create", "leads:update_assigned", "leads:update_all", "leads:assign",
        "customers:read_assigned", "customers:read_all", "customers:manage",
        "surveys:read_assigned", "surveys:read_all", "calculator:use", "products:read",
        "quotations:read_assigned", "quotations:read_all", "quotations:draft", "quotations:approve", "quotations:send",
        "reports:read", "ai:use",
    }),
    "sales_executive": frozenset({
        "company:read", "leads:read_assigned", "leads:create", "leads:update_assigned",
        "customers:read_assigned", "surveys:read_assigned", "calculator:use", "products:read",
        "quotations:read_assigned", "quotations:draft",
    }),
    "surveyor": frozenset({
        "company:read", "leads:read_assigned", "customers:read_assigned",
        "surveys:read_assigned", "surveys:submit", "calculator:use", "products:read",
    }),
    "project_manager": frozenset({
        "company:read", "team:read", "customers:read_assigned", "surveys:read_assigned", "surveys:approve",
        "products:read", "quotations:read_assigned", "projects:read_assigned", "projects:manage",
        "inventory:read_availability", "inventory:reserve", "procurement:read", "service:read", "ai:use",
    }),
    "warehouse_manager": frozenset({
        "company:read", "products:read", "suppliers:read", "projects:read_all",
        "inventory:read_availability", "inventory:read_balances", "inventory:manage_warehouses",
        "inventory:manage_transfers", "inventory:manage_damage", "inventory:manage_reorder_levels",
        "inventory:audit", "inventory:reserve", "procurement:read", "procurement:manage",
    }),
    "operations": frozenset({
        "company:read", "customers:read_all", "surveys:read_all",
        "products:read", "products:manage", "products:view_cost", "products:manage_pricing",
        "suppliers:read", "suppliers:manage", "quotations:read_all", "projects:read_all",
        "inventory:read_availability", "inventory:read_balances", "inventory:manage_warehouses",
        "inventory:manage_transfers", "inventory:manage_damage", "inventory:manage_reorder_levels",
        "inventory:audit", "inventory:reserve",
        "operations:manage_procurement", "procurement:read", "procurement:manage", "procurement:approve",
        "hr:read", "ai:use",
    }),
    "finance": frozenset({
        "company:read", "customers:read_all", "products:read", "products:view_cost", "products:manage_pricing",
        "suppliers:read", "quotations:read_all", "projects:read_all",
        "inventory:read_availability", "inventory:read_balances", "inventory:manage_damage",
        "inventory:read_valuation", "inventory:manage_valuation", "inventory:manage_reorder_levels",
        "inventory:manage_financial_stock", "procurement:read", "procurement:approve",
        "finance:read", "finance:manage_invoices", "finance:record_payments", "finance:manage_accounting",
        "hr:read", "hr:payroll", "reports:read", "ai:use",
    }),
    "service": frozenset({"company:read", "customers:read_assigned", "projects:read_assigned", "service:read", "service:manage_tickets"}),
}


class AuthorizationError(Exception):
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
        return self.status == "active" and permission in ROLE_PERMISSIONS.get(self.role, frozenset())

    def has_any(self, permissions: Iterable[str]) -> bool:
        allowed = ROLE_PERMISSIONS.get(self.role, frozenset())
        return self.status == "active" and any(p in allowed for p in permissions)


def hash_password(password: str) -> str:
    return _ph.hash(password)


def verify_password(password_hash: str, candidate: str) -> bool:
    if not password_hash:
        return False
    try:
        return _ph.verify(password_hash, candidate)
    except VerifyMismatchError:
        return False


def has_permission(role: str, permission: str) -> bool:
    return permission in ROLE_PERMISSIONS.get(role, frozenset())


def has_any_permission(role: str, permissions: Iterable[str]) -> bool:
    allowed = ROLE_PERMISSIONS.get(role, frozenset())
    return any(p in allowed for p in permissions)


def can_manage_target_role(actor_role: str, target_role: str) -> bool:
    if target_role not in ROLE_LABELS:
        return False
    if actor_role == "owner":
        return target_role != "owner"
    if actor_role == "company_admin":
        return target_role not in ("owner", "company_admin")
    return False


def require_active_workspace_permission(
    ctx: WorkspaceAuthorizationContext | None, permission: str
) -> WorkspaceAuthorizationContext:
    if not ctx or ctx.status != "active":
        raise AuthorizationError("Active company membership is required.")
    if not ctx.has(permission):
        raise AuthorizationError(f"Missing required permission ({permission}) for role {ctx.role}.")
    return ctx


def require_any_active_workspace_permission(
    ctx: WorkspaceAuthorizationContext | None, permissions: Iterable[str]
) -> WorkspaceAuthorizationContext:
    perms = tuple(permissions)
    if not ctx or ctx.status != "active":
        raise AuthorizationError("Active company membership is required.")
    if not ctx.has_any(perms):
        raise AuthorizationError(f"Missing required permissions ({', '.join(perms)}) for role {ctx.role}.")
    return ctx


def _session_client_ip() -> str:
    xff = request.headers.get("X-Forwarded-For")
    return (xff.split(",")[0].strip() if xff else (request.remote_addr or ""))[:64]


def _create_or_reuse_user_session(user: User, reuse_sid: str | None = None) -> str:
    if reuse_sid:
        try:
            suid = uuid.UUID(str(reuse_sid))
            existing = db.session.get(UserSession, suid)
            if existing and existing.user_id == user.id and existing.revoked_at is None:
                return str(existing.id)
        except ValueError:
            pass
    sess = UserSession(
        user_id=user.id,
        ip_address=_session_client_ip(),
        user_agent=str(request.headers.get("User-Agent") or "")[:300],
    )
    db.session.add(sess)
    db.session.commit()
    return str(sess.id)


def issue_auth_cookies(
    response,
    user: User,
    active_company_id: str | None = None,
    *,
    reuse_sid: str | None = None,
) -> tuple[str, str]:
    sid = _create_or_reuse_user_session(user, reuse_sid=reuse_sid)
    claims: dict[str, str] = {"sid": sid}
    if active_company_id:
        claims["company_id"] = active_company_id
    access_token = create_access_token(identity=str(user.id), additional_claims=claims)
    refresh_token = create_refresh_token(identity=str(user.id), additional_claims=claims)
    set_access_cookies(response, access_token)
    set_refresh_cookies(response, refresh_token)
    if active_company_id:
        response.set_cookie("active_company_id", active_company_id, httponly=True, samesite="Lax")
    return access_token, refresh_token


def clear_auth_cookies(response) -> None:
    unset_jwt_cookies(response)
    response.delete_cookie("active_company_id")


def revoke_session_by_id(user: User, session_id: str) -> bool:
    try:
        sid = uuid.UUID(str(session_id))
    except ValueError:
        return False
    sess = db.session.query(UserSession).filter_by(id=sid, user_id=user.id).first()
    if not sess:
        return False
    if sess.revoked_at is None:
        sess.revoked_at = datetime.now(timezone.utc)
        db.session.commit()
    return True


def revoke_all_user_sessions(user: User, *, except_sid: str | None = None) -> int:
    now = datetime.now(timezone.utc)
    q = db.session.query(UserSession).filter(UserSession.user_id == user.id, UserSession.revoked_at.is_(None))
    if except_sid:
        try:
            q = q.filter(UserSession.id != uuid.UUID(except_sid))
        except ValueError:
            pass
    rows = q.all()
    for s in rows:
        s.revoked_at = now
    if not except_sid:
        user.session_valid_after = now
    db.session.commit()
    return len(rows)


# ------------------------------------------------------------------------------
# Pure-Python RFC 6238 TOTP (2FA) & Authenticated Secret Encryption
# ------------------------------------------------------------------------------
def _totp_enc_keys() -> tuple[bytes, bytes]:
    secret = str(current_app.config["SECRET_KEY"]).encode("utf-8")
    return (
        hashlib.sha256(secret + b"|swaffy-totp-enc-v1").digest(),
        hashlib.sha256(secret + b"|swaffy-totp-mac-v1").digest(),
    )


def encrypt_totp_secret(plaintext: str) -> str:
    raw = plaintext.encode("utf-8")
    enc_k, mac_k = _totp_enc_keys()
    nonce = secrets.token_bytes(16)
    block = hmac.new(enc_k, nonce, hashlib.sha256).digest()
    ct = bytes(b ^ block[i % len(block)] for i, b in enumerate(raw))
    tag = hmac.new(mac_k, nonce + ct, hashlib.sha256).digest()
    return "t1:" + ":".join(base64.urlsafe_b64encode(x).decode("ascii") for x in (nonce, ct, tag))


def decrypt_totp_secret(blob: str) -> str:
    if not blob or not blob.startswith("t1:"):
        return ""
    try:
        _, n_b64, ct_b64, tag_b64 = blob.split(":", 3)
        nonce = base64.urlsafe_b64decode(n_b64.encode("ascii"))
        ct = base64.urlsafe_b64decode(ct_b64.encode("ascii"))
        tag = base64.urlsafe_b64decode(tag_b64.encode("ascii"))
    except Exception:
        return ""
    enc_k, mac_k = _totp_enc_keys()
    expected = hmac.new(mac_k, nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(expected, tag):
        return ""
    block = hmac.new(enc_k, nonce, hashlib.sha256).digest()
    return bytes(b ^ block[i % len(block)] for i, b in enumerate(ct)).decode("utf-8", errors="ignore")


def generate_totp_secret() -> str:
    return base64.b32encode(secrets.token_bytes(20)).decode("ascii").rstrip("=")


def compute_totp_code(secret_b32: str, *, for_time: int | None = None, step: int = 30, digits: int = 6) -> str:
    padded = secret_b32.strip().upper().replace(" ", "")
    padded += "=" * (-len(padded) % 8)
    key = base64.b32decode(padded, casefold=True)
    counter = int((for_time if for_time is not None else time.time()) // step)
    msg = struct.pack(">Q", counter)
    digest = hmac.new(key, msg, hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code_int = (struct.unpack(">I", digest[offset : offset + 4])[0] & 0x7FFFFFFF) % (10**digits)
    return f"{code_int:0{digits}d}"


def verify_totp_code(secret_b32: str, candidate: str, *, window: int = 1) -> bool:
    clean = "".join(ch for ch in (candidate or "") if ch.isdigit())
    if len(clean) != 6 or not secret_b32:
        return False
    now = int(time.time())
    for delta in range(-window, window + 1):
        expected = compute_totp_code(secret_b32, for_time=now + delta * 30)
        if hmac.compare_digest(expected, clean):
            return True
    return False


def build_totp_qr_data_url(email: str, secret_b32: str, issuer: str = "Swaffy Solar OS") -> str:
    uri = f"otpauth://totp/{quote(issuer)}:{quote(email)}?secret={secret_b32}&issuer={quote(issuer)}&digits=6&period=30"
    img = qrcode.make(uri)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def get_anon_csrf_token() -> str:
    token = session.get("_anon_csrf")
    if not token:
        token = secrets.token_urlsafe(32)
        session["_anon_csrf"] = token
    return str(token)


def validate_anon_csrf() -> bool:
    if not current_app.config.get("JWT_COOKIE_CSRF_PROTECT", True):
        return True
    expected = str(session.get("_anon_csrf") or "")
    provided = str(request.form.get("csrf_token") or request.headers.get("X-CSRF-TOKEN") or "")
    return bool(expected and provided and hmac.compare_digest(expected, provided))


def load_request_workspace_context():
    """Populate g.current_user, g.workspace_ctx, and g.jwt_csrf_token on every request."""
    g.current_user = None
    g.workspace_ctx = None
    g.active_company = None
    g.available_memberships = []
    g.jwt_csrf_token = ""
    g.current_session_id = ""

    if (
        request.path.startswith("/static/")
        or request.path.startswith("/api/public/")
        or request.path.startswith("/api/integrations/")
        or request.path == "/api/auth/refresh"
    ):
        return None

    try:
        verify_jwt_in_request(optional=True)
    except CSRFError as exc:
        if _wants_json():
            return jsonify({"error": f"CSRF verification failed: {exc}"}), 403
        return (
            render_template(
                "core/forbidden.html",
                message="Security verification (CSRF) failed. Please go back, refresh the page, and try again.",
            ),
            403,
        )
    except Exception:
        return None

    identity = get_jwt_identity()
    if not identity:
        return

    try:
        uid = uuid.UUID(str(identity))
    except ValueError:
        return

    user = db.session.get(User, uid)
    if not user or not user.is_active:
        return

    claims = get_jwt() or {}
    sid_str = str(claims.get("sid") or "")
    if sid_str:
        try:
            sess = db.session.get(UserSession, uuid.UUID(sid_str))
        except ValueError:
            sess = None
        if not sess or sess.user_id != user.id or sess.revoked_at is not None:
            return
        g.current_session_id = sid_str
    elif user.session_valid_after is not None:
        iat = claims.get("iat")
        valid_after = user.session_valid_after
        va_ts = (valid_after.replace(tzinfo=timezone.utc) if valid_after.tzinfo is None else valid_after).timestamp()
        if iat is not None and float(iat) < va_ts:
            return

    g.current_user = user
    g.jwt_csrf_token = str(claims.get("csrf") or "")

    memberships = (
        db.session.query(CompanyMembership)
        .join(Company, CompanyMembership.company_id == Company.id)
        .filter(
            CompanyMembership.user_id == user.id,
            CompanyMembership.status == "active",
            Company.is_active.is_(True),
        )
        .order_by(CompanyMembership.created_at.asc())
        .all()
    )
    g.available_memberships = memberships
    if not memberships:
        return

    requested_cid = request.cookies.get("active_company_id") or claims.get("company_id")
    active = next((m for m in memberships if str(m.company_id) == str(requested_cid)), memberships[0])
    g.active_company = active.company
    g.workspace_ctx = WorkspaceAuthorizationContext(
        user_id=str(user.id),
        company_id=str(active.company_id),
        company_name=active.company.name,
        company_slug=active.company.slug,
        business_type=active.company.business_type,
        role=active.role,
        status=active.status,
    )


def _wants_json() -> bool:
    return request.path.startswith("/api/") or "application/json" in request.headers.get("Accept", "")


def auth_required(fn: Callable):
    @wraps(fn)
    def wrapper(*args, **kwargs):
        if not getattr(g, "current_user", None):
            if _wants_json():
                return jsonify({"error": "Authentication required."}), 401
            return redirect(f"/login?next={request.path}")
        return fn(*args, **kwargs)

    return wrapper


def workspace_required(fn: Callable):
    @wraps(fn)
    @auth_required
    def wrapper(*args, **kwargs):
        ctx = getattr(g, "workspace_ctx", None)
        if not ctx or ctx.status != "active":
            if _wants_json():
                return jsonify({"error": "Active company workspace membership is required."}), 403
            return redirect("/onboarding")
        return fn(*args, **kwargs)

    return wrapper


def permission_required(permission: str):
    def decorator(fn: Callable):
        @wraps(fn)
        @workspace_required
        def wrapper(*args, **kwargs):
            try:
                require_active_workspace_permission(g.workspace_ctx, permission)
            except AuthorizationError as exc:
                if _wants_json():
                    return jsonify({"error": str(exc)}), 403
                return render_template("core/forbidden.html", message=str(exc)), 403
            return fn(*args, **kwargs)

        return wrapper

    return decorator


def any_permission_required(permissions: Iterable[str]):
    perms = tuple(permissions)

    def decorator(fn: Callable):
        @wraps(fn)
        @workspace_required
        def wrapper(*args, **kwargs):
            try:
                require_any_active_workspace_permission(g.workspace_ctx, perms)
            except AuthorizationError as exc:
                if _wants_json():
                    return jsonify({"error": str(exc)}), 403
                return render_template("core/forbidden.html", message=str(exc)), 403
            return fn(*args, **kwargs)

        return wrapper

    return decorator


def resolve_nav_groups(role: str) -> list[dict[str, object]]:
    raw = (
        (
            "command",
            "Command",
            "bi-grid-1x2",
            (
                ("workspace", "Dashboard", "/workspace", "bi-speedometer2", ("company:read",)),
                ("copilot", "AI Business Copilot", "/copilot", "bi-stars", ("ai:use",)),
                ("reports", "Executive Reports", "/reports", "bi-bar-chart-line", ("reports:read",)),
            ),
        ),
        (
            "crm",
            "CRM & Solar",
            "bi-sun",
            (
                ("leads", "Leads Pipeline", "/leads", "bi-people", ("leads:read_all", "leads:read_assigned")),
                ("followups", "Follow-Up Queue", "/leads/follow-ups", "bi-telephone-outbound", ("leads:read_all", "leads:read_assigned")),
                ("surveys", "Site Surveys", "/surveys", "bi-geo-alt", ("surveys:read_all", "surveys:read_assigned")),
                ("calculator", "Solar Calculator", "/calculator", "bi-calculator", ("calculator:use",)),
                ("marketing", "Marketing & ROI", "/marketing", "bi-megaphone", ("marketing:read",)),
                ("integrations", "Lead Webhooks", "/leads/integrations", "bi-plug", ("company:manage_settings", "leads:assign", "marketing:read")),
            ),
        ),
        (
            "sales",
            "Sales & Catalog",
            "bi-bag-check",
            (
                ("quotations", "Quotations", "/quotations", "bi-file-earmark-text", ("quotations:read_all", "quotations:read_assigned")),
                ("sales_orders", "Sales Orders & Returns", "/sales/orders", "bi-bag-plus", ("quotations:read_all", "quotations:read_assigned", "finance:read")),
                ("customers", "Customers", "/customers", "bi-person-check", ("customers:read_all", "customers:read_assigned")),
                ("products", "Products", "/products", "bi-box-seam", ("products:read",)),
                ("suppliers", "Suppliers", "/suppliers", "bi-truck", ("suppliers:read",)),
            ),
        ),
        (
            "execution",
            "Projects & Supply",
            "bi-kanban",
            (
                ("projects", "Solar Projects", "/projects", "bi-kanban", ("projects:read_all", "projects:read_assigned")),
                ("procurement", "Procurement (PO/GRN)", "/procurement", "bi-cart-check", ("procurement:read", "operations:manage_procurement")),
                ("inventory", "Inventory & Warehouses", "/inventory", "bi-boxes", ("inventory:read_balances",)),
                ("service", "After-Sales Service", "/service", "bi-tools", ("service:read",)),
            ),
        ),
        (
            "finance_hr",
            "Finance & HR",
            "bi-cash-stack",
            (
                ("finance", "Invoice Studio", "/finance/invoices", "bi-receipt", ("finance:read",)),
                ("accounting", "Accounting & GL", "/finance/accounting", "bi-journal-check", ("finance:read", "finance:manage_accounting")),
                ("hr", "HR & Payroll", "/hr", "bi-person-workspace", ("hr:read", "hr:manage", "hr:payroll")),
            ),
        ),
    )
    groups = []
    for g_key, label, g_icon, items in raw:
        visible = [
            {"key": k, "label": lbl, "href": href, "icon": icon}
            for k, lbl, href, icon, req in items
            if has_any_permission(role, req)
        ]
        if visible:
            groups.append({"key": g_key, "label": label, "icon": g_icon, "items": visible})
    return groups


def resolve_settings_items(role: str) -> list[dict[str, str]]:
    raw = (
        ("settings_calc", "Calculator Settings", "/settings/calculator", "bi-sliders", "Configure residential & C&I solar sizing defaults, tariffs, and subsidies.", ("calculator:use", "calculator:configure")),
        ("settings_quote", "Quotation & Company", "/settings/quotations", "bi-building-gear", "Company legal name, GSTIN, default terms, and quotation numbering.", ("company:manage_settings", "finance:read", "quotations:read_all", "quotations:read_assigned")),
        ("settings_letterhead", "Letterhead Studio", "/settings/letterhead", "bi-file-earmark-richtext", "Design A4 stationery, watermarks, bank QR details, and branding presets.", ("company:manage_settings", "finance:read")),
        ("settings_projects", "Project Milestones", "/settings/projects", "bi-list-check", "Customize residential & C&I installation execution stage templates.", ("company:manage_settings", "projects:read_all")),
        ("settings_workspace", "Workspace Settings", "/workspace/settings", "bi-gear", "Manage workspace profile, city/state, currency, and timezone.", ("company:manage_settings",)),
        ("team", "Team & Roles", "/workspace/team", "bi-person-badge", "Invite members, assign RBAC roles, and manage access statuses.", ("team:read",)),
        ("profile", "My Account & 2FA", "/profile", "bi-person-circle", "Password, TOTP two-factor authentication, and active sessions.", ("company:read",)),
    )
    return [
        {"key": k, "label": lbl, "href": href, "icon": icon, "desc": desc}
        for k, lbl, href, icon, desc, req in raw
        if has_any_permission(role, req)
    ]
