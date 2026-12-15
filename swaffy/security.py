"""Argon2 password hashing, Flask-JWT-Extended session loading, and 3-tier Granular RBAC."""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import secrets
import struct
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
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
from .models import Company, CompanyMembership, Role, User, UserSession
from .portals import PAGE_REGISTRY, PORTAL_METADATA, SYSTEM_PORTAL_PAGES, TENANT_PORTAL_KEYS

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
    "owner": frozenset(PERMISSIONS) | frozenset({"all"}),
    "company_admin": (frozenset(PERMISSIONS) - {"company:manage_billing", "company:transfer_ownership", "team:manage_admins"}) | frozenset({"admin:*", "crm:*", "operations:*", "inventory:*", "finance:*", "hr:*", "support:*"}),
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

# Build reverse lookup: legacy permission -> canonical 3-part keys
LEGACY_TO_CANONICAL: dict[str, set[str]] = {}
for _pkey, _pdata in SYSTEM_PORTAL_PAGES.items():
    for _grp in _pdata["groups"]:
        for _pg in _grp["pages"]:
            for _lkey in _pg.get("legacy_read", ()):
                LEGACY_TO_CANONICAL.setdefault(_lkey, set()).add(_pg["read_key"])
            for _lkey in _pg.get("legacy_write", ()):
                LEGACY_TO_CANONICAL.setdefault(_lkey, set()).add(_pg["write_key"])


def _has_granular_keys_in_portal(granted: frozenset[str], portal: str) -> bool:
    prefix = f"{portal}:"
    for k in granted:
        if k.startswith(prefix) and k.count(":") == 2:
            return True
    return False


def matches_permission(granted: Iterable[str], required: str, *, is_super_admin: bool = False) -> bool:
    """Evaluate 3-part canonical keys + wildcards + backward-compatible legacy keys."""
    gset = frozenset(str(x).strip() for x in granted if x)
    req = (required or "").strip()
    if not req:
        return False

    # Platform permissions require verified super admin
    if req.startswith("platform:"):
        return bool(is_super_admin)

    # Full tenant wildcard ("all" or "*")
    if "all" in gset or "*" in gset:
        # Owner still shouldn't bypass explicit transfer/billing exclusions if omitted,
        # but for tenant admin/owner "all" grants everything within tenant.
        return True

    if req in gset:
        return True

    parts = req.split(":")
    if len(parts) == 3:
        portal, page, action = parts
        if f"{portal}:*" in gset or f"{portal}:{page}:*" in gset:
            return True
        if action == "read" and f"{portal}:{page}:write" in gset:
            return True
        # Check legacy coarse keys ONLY if user doesn't have granular 3-part keys in this portal
        if not _has_granular_keys_in_portal(gset, portal):
            pg = PAGE_REGISTRY.get((portal, page))
            if not pg:
                for (_pk, _pgk), _meta in PAGE_REGISTRY.items():
                    if _pk == portal and _meta["read_key"] == req:
                        pg = _meta
                        break
                    if _pk == portal and _meta["write_key"] == req:
                        pg = _meta
                        break
            if pg:
                if action == "read" and any(lk in gset for lk in pg.get("legacy_read", ())):
                    return True
                if action in ("write", "approve", "export") and any(lk in gset for lk in pg.get("legacy_write", ())):
                    return True
        return False

    # Legacy 2-part key check (e.g. "leads:read_all", "finance:manage_invoices", "hr:read")
    # Only bridge from canonical 3-part keys or <portal>:* wildcards (never legacy-to-legacy cross-promotion)
    mapped_canon = LEGACY_TO_CANONICAL.get(req, set())
    for ckey in mapped_canon:
        cportal = ckey.split(":")[0]
        if f"{cportal}:*" in gset:
            return True
        if _has_granular_keys_in_portal(gset, cportal) and matches_permission(gset, ckey, is_super_admin=is_super_admin):
            return True
    return False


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
    permissions: frozenset[str] = field(default_factory=frozenset)
    enabled_portals: frozenset[str] = field(default_factory=lambda: frozenset(TENANT_PORTAL_KEYS))
    allowed_portals: frozenset[str] | None = None
    hidden_portals: frozenset[str] = field(default_factory=frozenset)
    hidden_pages: frozenset[str] = field(default_factory=frozenset)
    is_super_admin: bool = False
    is_custom_override: bool = False

    def _effective_perms(self) -> frozenset[str]:
        if self.permissions:
            return self.permissions
        return ROLE_PERMISSIONS.get(self.role, frozenset())

    def has(self, permission: str) -> bool:
        if self.status != "active":
            return False
        return matches_permission(self._effective_perms(), permission, is_super_admin=self.is_super_admin)

    def has_any(self, permissions: Iterable[str]) -> bool:
        if self.status != "active":
            return False
        perms = self._effective_perms()
        return any(matches_permission(perms, p, is_super_admin=self.is_super_admin) for p in permissions)

    def can_access_portal(self, portal_key: str) -> bool:
        if portal_key == "platform":
            return self.is_super_admin
        if self.status != "active":
            return False
        if portal_key not in self.enabled_portals:
            return False
        if portal_key in self.hidden_portals:
            return False
        if self.allowed_portals is not None and portal_key not in self.allowed_portals:
            return False
        pdata = SYSTEM_PORTAL_PAGES.get(portal_key)
        if not pdata:
            return False
        for grp in pdata["groups"]:
            for pg in grp["pages"]:
                if self.can_access_page(portal_key, pg["key"]):
                    return True
        return False

    def can_access_page(self, portal_key: str, page_key: str) -> bool:
        if portal_key == "platform":
            return self.is_super_admin
        if self.status != "active":
            return False
        if portal_key not in self.enabled_portals or portal_key in self.hidden_portals:
            return False
        if self.allowed_portals is not None and portal_key not in self.allowed_portals:
            return False
        if page_key in self.hidden_pages or f"{portal_key}:{page_key}" in self.hidden_pages:
            return False
        pg = PAGE_REGISTRY.get((portal_key, page_key))
        if not pg:
            return False
        if self.has(pg["read_key"]):
            return True
        # Check legacy read only if user does NOT have granular keys in this portal
        perms = self._effective_perms()
        if not self.is_custom_override and not _has_granular_keys_in_portal(perms, portal_key):
            return self.has_any(pg.get("legacy_read", ()))
        return False

    def can_write_page(self, portal_key: str, page_key: str) -> bool:
        if not self.can_access_page(portal_key, page_key):
            return False
        if portal_key == "platform":
            return self.is_super_admin
        pg = PAGE_REGISTRY.get((portal_key, page_key))
        if not pg:
            return False
        if self.has(pg["write_key"]):
            return True
        perms = self._effective_perms()
        if not self.is_custom_override and not _has_granular_keys_in_portal(perms, portal_key):
            return self.has_any(pg.get("legacy_write", ()))
        return False

    def is_page_read_only(self, portal_key: str, page_key: str) -> bool:
        return self.can_access_page(portal_key, page_key) and not self.can_write_page(portal_key, page_key)


def get_user_effective_permissions(
    membership: CompanyMembership,
    user: User | None = None,
    role_obj: Role | None = None,
) -> tuple[frozenset[str], bool]:
    """Resolve effective permissions for a membership (override -> role row -> built-in role)."""
    if membership.permissions_json is not None:
        return frozenset(str(p) for p in membership.permissions_json if p), True
    r_obj = role_obj
    if r_obj is None and membership.role_id:
        r_obj = db.session.get(Role, membership.role_id)
    if r_obj and not r_obj.is_deleted and r_obj.permissions_json:
        return frozenset(str(p) for p in r_obj.permissions_json if p), False
    return ROLE_PERMISSIONS.get(membership.role, frozenset()), False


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
    return matches_permission(ROLE_PERMISSIONS.get(role, frozenset()), permission)


def has_any_permission(role: str, permissions: Iterable[str]) -> bool:
    allowed = ROLE_PERMISSIONS.get(role, frozenset())
    return any(matches_permission(allowed, p) for p in permissions)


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
    active_role: str | None = None,
) -> tuple[str, str]:
    sid = _create_or_reuse_user_session(user, reuse_sid=reuse_sid)
    claims: dict[str, object] = {
        "sid": sid,
        "is_super_admin": bool(getattr(user, "is_super_admin", False)),
    }
    if active_company_id:
        claims["company_id"] = active_company_id
        claims["tenant_id"] = active_company_id
    if active_role:
        claims["role"] = active_role
    access_token = create_access_token(identity=str(user.id), additional_claims=claims)
    refresh_token = create_refresh_token(identity=str(user.id), additional_claims=claims)
    set_access_cookies(response, access_token)
    set_refresh_cookies(response, refresh_token)
    if active_company_id:
        response.set_cookie(
            "active_company_id",
            active_company_id,
            httponly=True,
            samesite="Lax",
            secure=bool(current_app.config.get("JWT_COOKIE_SECURE", False)),
        )
    else:
        response.delete_cookie("active_company_id")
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
    g.active_membership = None
    g.available_memberships = []
    g.jwt_csrf_token = ""
    g.current_session_id = ""

    if (
        (request.path.startswith("/static/") and not request.path.startswith("/static/uploads/"))
        or request.path.startswith("/api/public/")
        or request.path.startswith("/api/integrations/")
        or request.path == "/api/auth/refresh"
        or (
            request.method == "POST"
            and (
                request.path in ("/login", "/login/2fa", "/signup", "/forgot-password")
                or request.path.startswith(("/reset-password/", "/accept-invite/"))
            )
        )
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
        return None

    try:
        uid = uuid.UUID(str(identity))
    except ValueError:
        return None

    user = db.session.get(User, uid)
    if not user or not user.is_active:
        return None

    claims = get_jwt() or {}
    sid_str = str(claims.get("sid") or "")
    if sid_str:
        try:
            sess = db.session.get(UserSession, uuid.UUID(sid_str))
        except ValueError:
            sess = None
        if not sess or sess.user_id != user.id or sess.revoked_at is not None:
            return None
        g.current_session_id = sid_str
    elif user.session_valid_after is not None:
        iat = claims.get("iat")
        valid_after = user.session_valid_after
        va_ts = (valid_after.replace(tzinfo=timezone.utc) if valid_after.tzinfo is None else valid_after).timestamp()
        if iat is not None and float(iat) < va_ts:
            return None

    g.current_user = user
    g.jwt_csrf_token = str(claims.get("csrf") or "")

    memberships = (
        db.session.query(CompanyMembership)
        .join(Company, CompanyMembership.company_id == Company.id)
        .filter(
            CompanyMembership.user_id == user.id,
            CompanyMembership.status == "active",
            Company.is_active.is_(True),
            Company.status.in_(("active", "trial")),
        )
        .order_by(CompanyMembership.created_at.asc())
        .execution_options(skip_tenant_scope=True)
        .all()
    )
    g.available_memberships = memberships
    if not memberships:
        return None

    requested_cid = request.cookies.get("active_company_id") or claims.get("tenant_id") or claims.get("company_id")
    active = next((m for m in memberships if str(m.company_id) == str(requested_cid)), memberships[0])
    g.active_company = active.company
    g.active_membership = active

    role_obj = db.session.get(Role, active.role_id) if active.role_id else None
    eff_perms, is_override = get_user_effective_permissions(active, user, role_obj)
    raw_enabled = active.company.enabled_portals_json or []
    enabled_portals = frozenset(raw_enabled) if raw_enabled else frozenset(TENANT_PORTAL_KEYS)
    allowed_portals = (
        frozenset(active.portals_json)
        if active.portals_json is not None
        else (frozenset(role_obj.portals_json) if (role_obj and role_obj.portals_json) else None)
    )

    g.workspace_ctx = WorkspaceAuthorizationContext(
        user_id=str(user.id),
        company_id=str(active.company_id),
        company_name=active.company.name,
        company_slug=active.company.slug,
        business_type=active.company.business_type,
        role=active.role,
        status=active.status,
        permissions=eff_perms,
        enabled_portals=enabled_portals,
        allowed_portals=allowed_portals,
        hidden_portals=frozenset(active.hidden_portals_json or ()),
        hidden_pages=frozenset(active.hidden_pages_json or ()),
        is_super_admin=bool(user.is_super_admin),
        is_custom_override=is_override,
    )
    return None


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
            if getattr(g.current_user, "is_super_admin", False) and request.path.startswith("/platform"):
                return fn(*args, **kwargs)
            if _wants_json():
                return jsonify({"error": "Active company workspace membership is required."}), 403
            return redirect("/onboarding")
        return fn(*args, **kwargs)

    return wrapper


tenant_required = workspace_required


def tenant_admin_required(fn: Callable):
    @wraps(fn)
    @workspace_required
    def wrapper(*args, **kwargs):
        ctx = g.workspace_ctx
        if ctx.role not in ("owner", "company_admin") and not ctx.has("all") and not ctx.has("admin:users:write"):
            if _wants_json():
                return jsonify({"error": "Tenant Admin privileges required."}), 403
            return render_template("core/forbidden.html", message="Tenant Admin privileges are required."), 403
        return fn(*args, **kwargs)

    return wrapper


def super_admin_required(fn: Callable):
    @wraps(fn)
    @auth_required
    def wrapper(*args, **kwargs):
        if not getattr(g.current_user, "is_super_admin", False):
            if _wants_json():
                return jsonify({"error": "Platform Super-Admin privileges required."}), 403
            return render_template("core/forbidden.html", message="Platform Super-Admin privileges are required."), 403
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
                    return jsonify({"error": str(exc), "required_permission": permission}), 403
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
                    return jsonify({"error": str(exc), "required_permissions": list(perms)}), 403
                return render_template("core/forbidden.html", message=str(exc)), 403
            return fn(*args, **kwargs)

        return wrapper

    return decorator


def resolve_portal_nav_groups(ctx: WorkspaceAuthorizationContext | None, portal_key: str) -> list[dict[str, object]]:
    """Return ONLY the navigation groups & links belonging to the specified portal, filtered by RBAC."""
    if not ctx:
        return []
    pdata = SYSTEM_PORTAL_PAGES.get(portal_key)
    if not pdata:
        return []
    if portal_key == "platform" and not ctx.is_super_admin:
        return []
    groups = []
    for grp in pdata["groups"]:
        visible = []
        for pg in grp["pages"]:
            if ctx.can_access_page(portal_key, pg["key"]):
                visible.append(
                    {
                        "key": pg["key"],
                        "label": pg["label"],
                        "href": pg["href"],
                        "icon": pg["icon"],
                        "read_only": ctx.is_page_read_only(portal_key, pg["key"]),
                    }
                )
        if visible:
            groups.append({"key": grp["key"], "label": grp["label"], "icon": grp["icon"], "items": visible})
    return groups


def resolve_nav_groups(role_or_ctx) -> list[dict[str, object]]:
    """Backward-compatible helper; when passed a role string, filters using ROLE_PERMISSIONS."""
    if isinstance(role_or_ctx, WorkspaceAuthorizationContext):
        out = []
        for pkey in TENANT_PORTAL_KEYS:
            if role_or_ctx.can_access_portal(pkey):
                out.extend(resolve_portal_nav_groups(role_or_ctx, pkey))
        return out
    role = str(role_or_ctx or "")
    dummy = WorkspaceAuthorizationContext(
        user_id="", company_id="", company_name="", company_slug="",
        business_type="both", role=role, status="active",
        permissions=ROLE_PERMISSIONS.get(role, frozenset()),
    )
    out = []
    for pkey in TENANT_PORTAL_KEYS:
        out.extend(resolve_portal_nav_groups(dummy, pkey))
    return out


def resolve_settings_items(role_or_ctx) -> list[dict[str, str]]:
    is_ctx = isinstance(role_or_ctx, WorkspaceAuthorizationContext)
    raw = (
        ("settings_calc", "Calculator Settings", "/settings/calculator", "bi-sliders", "Configure residential & C&I solar sizing defaults, tariffs, and subsidies.", ("calculator:use", "calculator:configure"), "settings_calc"),
        ("settings_quote", "Quotation & Company", "/settings/quotations", "bi-building-gear", "Company legal name, GSTIN, default terms, and quotation numbering.", ("company:manage_settings", "finance:read", "quotations:read_all", "quotations:read_assigned"), "settings_quote"),
        ("settings_letterhead", "Letterhead Studio", "/settings/letterhead", "bi-file-earmark-richtext", "Design A4 stationery, watermarks, bank QR details, and branding presets.", ("company:manage_settings", "finance:read"), "settings_letterhead"),
        ("settings_projects", "Project Milestones", "/settings/projects", "bi-list-check", "Customize residential & C&I installation execution stage templates.", ("company:manage_settings", "projects:read_all"), "settings_projects"),
        ("settings_workspace", "Workspace Settings", "/workspace/settings", "bi-gear", "Manage workspace profile, city/state, currency, and timezone.", ("company:manage_settings",), "settings_workspace"),
        ("team", "Team & Roles", "/workspace/team", "bi-person-badge", "Invite members, assign RBAC roles, and manage access statuses.", ("team:read",), "team"),
        ("profile", "My Account & 2FA", "/profile", "bi-person-circle", "Password, TOTP two-factor authentication, and active sessions.", ("company:read",), "profile"),
    )
    items = []
    for k, lbl, href, icon, desc, req, pg_key in raw:
        ok = role_or_ctx.can_access_page("admin", pg_key) if is_ctx else has_any_permission(str(role_or_ctx), req)
        if ok:
            items.append({"key": k, "label": lbl, "href": href, "icon": icon, "desc": desc})
    return items
