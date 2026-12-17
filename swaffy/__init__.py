"""Swaffy Solar OS Flask application factory."""
from __future__ import annotations

import os
from decimal import Decimal, InvalidOperation
from pathlib import Path

from flask import Flask, g, jsonify, render_template, request
from werkzeug.middleware.proxy_fix import ProxyFix

from .config import DevConfig, ProdConfig, TestConfig, validate_prod_config
from .extensions import db, jwt, limiter, migrate, socketio
from .portals import PORTAL_METADATA, infer_page_from_request, infer_portal_from_request
from .security import (
    ROLE_LABELS,
    get_anon_csrf_token,
    load_request_workspace_context,
    resolve_nav_groups,
    resolve_portal_nav_groups,
    resolve_settings_items,
)
from .tenant_isolation import register_tenant_isolation_hooks
from .time_utils import format_app_dt


def _compute_static_version() -> str:
    static_dir = Path(__file__).resolve().parent.parent / "static"
    mtimes = []
    for rel in (
        "css/tokens.css",
        "css/admin_portal.css",
        "css/crm_portal.css",
        "css/ops_portal.css",
        "css/inv_portal.css",
        "css/fin_portal.css",
        "css/hr_portal.css",
        "css/sup_portal.css",
        "css/app.css",
        "css/auth3d.css",
        "css/select_portal.css",
        "js/auth.js",
        "js/auth3d.js",
        "js/select_portal.js",
        "js/common.js",
        "js/admin_portal.js",
        "js/crm_portal.js",
        "js/ui.js",
        "js/realtime.js",
        "brand/android-chrome-192x192.png",
        "brand/favicon.ico",
    ):
        p = static_dir / rel
        if p.is_file():
            mtimes.append(int(p.stat().st_mtime))
    return str(max(mtimes) if mtimes else 1)


_STATIC_ASSET_VERSION = _compute_static_version()


def create_app(config_name: str | None = None) -> Flask:
    app = Flask(
        __name__,
        template_folder="../templates",
        static_folder="../static",
    )

    env = (config_name or os.environ.get("FLASK_ENV") or "development").lower()
    if env == "testing":
        app.config.from_object(TestConfig)
    elif env == "production":
        app.config.from_object(ProdConfig)
        validate_prod_config(app.config)
    else:
        app.config.from_object(DevConfig)

    db.init_app(app)
    migrate.init_app(app, db)
    jwt.init_app(app)
    limiter.init_app(app)
    if env == "production":
        raw_origins = os.environ.get("SOCKETIO_CORS_ORIGINS", app.config["APP_BASE_URL"])
        cors_origins: str | list[str] = [o.strip() for o in raw_origins.split(",") if o.strip()]
    else:
        cors_origins = "*"
    socketio.init_app(app, async_mode="gevent", cors_allowed_origins=cors_origins)
    if env == "production":
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=1, x_host=1)

    # Register models and Socket.IO handlers
    from . import models, sockets  # noqa: F401
    register_tenant_isolation_hooks()

    from .routes.admin_platform import admin_platform_bp
    from .routes.calculator import calc_bp
    from .routes.catalog import catalog_bp
    from .routes.copilot import copilot_bp
    from .routes.core import core_bp
    from .routes.crm import crm_bp
    from .routes.finance import finance_bp
    from .routes.growth import growth_bp
    from .routes.hr import hr_bp
    from .routes.integrations import integrations_bp
    from .routes.inventory import inventory_bp
    from .routes.procurement import procurement_bp
    from .routes.projects import projects_bp
    from .routes.quotations import quotations_bp
    from .routes.sales_ext import sales_ext_bp
    from .routes.service import service_bp

    for bp in (
        core_bp,
        admin_platform_bp,
        crm_bp,
        integrations_bp,
        calc_bp,
        catalog_bp,
        quotations_bp,
        sales_ext_bp,
        projects_bp,
        procurement_bp,
        inventory_bp,
        growth_bp,
        finance_bp,
        hr_bp,
        service_bp,
        copilot_bp,
    ):
        app.register_blueprint(bp)

    @app.before_request
    def _bind_workspace():
        res = load_request_workspace_context()
        if res is not None:
            return res

        # Enforce tenant isolation on uploaded HR/Project static assets
        if request.path.startswith("/static/uploads/"):
            parts = request.path.strip("/").split("/")
            # /static/uploads/<kind>/<company_id>/<filename>
            if len(parts) >= 4 and parts[2] in ("hr", "projects"):
                target_cid = parts[3]
                ctx = getattr(g, "workspace_ctx", None)
                user = getattr(g, "current_user", None)
                if not user:
                    return jsonify({"error": "Authentication required."}), 401
                if not getattr(user, "is_super_admin", False) and (not ctx or str(ctx.company_id) != target_cid):
                    return jsonify({"error": "Forbidden cross-tenant file access."}), 403

        # Enforce portal/page RBAC & Read-Only mutations for authenticated portal routes
        ctx = getattr(g, "workspace_ctx", None)
        if ctx and not request.path.startswith(("/static/", "/api/", "/login", "/signup", "/logout", "/onboarding", "/select-portal", "/portals/403", "/profile", "/workspace/switch", "/proposal/", "/accept-invite/", "/verify-email/", "/forgot-password", "/reset-password/")):
            p_key = infer_portal_from_request(request.path)
            pg_key = infer_page_from_request(request.path)
            if p_key in PORTAL_METADATA and p_key != "platform":
                if not ctx.can_access_page(p_key, pg_key):
                    return render_template("core/forbidden.html", message=f"Access denied to {p_key} / {pg_key}."), 403
                if request.method in ("POST", "PUT", "PATCH", "DELETE") and ctx.is_page_read_only(p_key, pg_key):
                    return render_template("core/forbidden.html", message="Read-Only access: mutations are not permitted on this page."), 403
        return None

    @app.after_request
    def _secure_uploaded_svg(response):
        if request.path.startswith("/static/uploads/") and request.path.lower().endswith(".svg"):
            response.headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
            response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.context_processor
    def _inject_workspace_context():
        import re as _re
        from .models import CompanyBusinessProfile, CompanySettings, UserNotification
        from .services.rbac_svc import serialize_portal_catalog_for_client
        from .services.theme_svc import resolve_company_theme, theme_css_variables_block

        ctx = getattr(g, "workspace_ctx", None)
        comp = getattr(g, "active_company", None)
        cs = db.session.get(CompanySettings, comp.id) if comp else None
        bp = db.session.get(CompanyBusinessProfile, comp.id) if comp else None
        plat_name = app.config.get("PLATFORM_BRAND_NAME", "SWAFFY SOLAR OS")
        plat_sub = app.config.get("PLATFORM_SUBTITLE", "OPERATIONS PLATFORM")
        plat_city = app.config.get("PLATFORM_HQ_CITY", "PUNE")
        plat_tag = app.config.get("PLATFORM_TAGLINE", "CONNECTING TEAMS FASTER")
        plat_color = app.config.get("PLATFORM_PRIMARY_COLOR", "#0085fe")

        brand_name = (comp.name if comp else plat_name)
        brand_subtitle = (comp.subtitle if comp and getattr(comp, "subtitle", "") else plat_sub)
        brand_hq = (comp.hq_location if comp and getattr(comp, "hq_location", "") else (comp.city.upper() if comp and comp.city else plat_city))
        brand_tagline = (comp.tagline if comp and getattr(comp, "tagline", "") else plat_tag)
        brand_logo = (comp.logo_url if comp and comp.logo_url else (bp.logo_url if bp and bp.logo_url else None))

        brand_theme = resolve_company_theme(comp, cs, bp)
        brand_color = brand_theme.get("primary") or plat_color
        brand_theme_css = theme_css_variables_block(brand_theme)
        if not _re.match(r"^#[0-9a-fA-F]{6}$", brand_color):
            brand_color = "#0085fe"

        req_portal = infer_portal_from_request(request.path)
        req_page = infer_page_from_request(request.path)
        portal_meta = PORTAL_METADATA.get(req_portal, PORTAL_METADATA["operations"])
        portal_nav = resolve_portal_nav_groups(ctx, req_portal) if ctx else []
        unread_notifications = 0
        if ctx and getattr(g, "current_user", None):
            try:
                unread_notifications = (
                    db.session.query(UserNotification)
                    .filter_by(company_id=comp.id, user_id=g.current_user.id, is_read=False)
                    .count()
                )
            except Exception:
                unread_notifications = 0

        client_auth = None
        if ctx and getattr(g, "current_user", None):
            client_auth = {
                "userId": str(g.current_user.id),
                "email": g.current_user.email,
                "name": (g.current_user.profile.display_name if g.current_user.profile else g.current_user.email),
                "companyId": ctx.company_id,
                "companyName": comp.name if comp else ctx.company_name,
                "companySlug": ctx.company_slug,
                "role": ctx.role,
                "roleLabel": ROLE_LABELS.get(ctx.role, ctx.role.replace("_", " ").title()),
                "isSuperAdmin": ctx.is_super_admin,
                "currentPortal": req_portal,
                "currentPage": req_page,
                "isReadOnly": ctx.is_page_read_only(req_portal, req_page) if req_portal in PORTAL_METADATA else False,
                "portals": serialize_portal_catalog_for_client(ctx),
            }

        return {
            "current_user": getattr(g, "current_user", None),
            "workspace_ctx": ctx,
            "active_company": comp,
            "brand_name": brand_name,
            "brand_subtitle": brand_subtitle,
            "brand_hq": brand_hq,
            "brand_tagline": brand_tagline,
            "brand_logo_url": brand_logo,
            "brand_primary_color": brand_color,
            "brand_theme": brand_theme,
            "brand_theme_css": brand_theme_css,
            "brand_theme_mode": brand_theme.get("mode", "standard"),
            "platform_brand_name": plat_name,
            "platform_subtitle": plat_sub,
            "platform_hq_city": plat_city,
            "platform_tagline": plat_tag,
            "platform_primary_color": plat_color,
            "app_version": app.config.get("APP_VERSION", "v1.0.0"),
            "available_memberships": getattr(g, "available_memberships", []),
            "active_portal": req_portal,
            "active_portal_meta": portal_meta,
            "active_page_key": req_page,
            "is_current_page_read_only": (ctx.is_page_read_only(req_portal, req_page) if ctx else False),
            "portal_nav_groups": portal_nav,
            "portal_metadata_all": PORTAL_METADATA,
            "workspace_nav_groups": resolve_nav_groups(ctx) if ctx else [],
            "workspace_settings_items": resolve_settings_items(ctx) if ctx else [],
            "workspace_role_label": ROLE_LABELS.get(ctx.role, ctx.role.replace("_", " ").title()) if ctx else None,
            "unread_notifications_count": unread_notifications,
            "client_auth_bootstrap": client_auth,
            "jwt_csrf_token": getattr(g, "jwt_csrf_token", ""),
            "anon_csrf_token": get_anon_csrf_token() if not getattr(g, "current_user", None) else "",
            "asset_v": _compute_static_version(),
        }

    def format_inr(value, include_symbol: bool = True) -> str:
        if value is None or value == "":
            return "-"
        try:
            num = Decimal(str(value)).quantize(Decimal("0.01"))
        except (InvalidOperation, ValueError):
            return str(value)
        neg = num < 0
        num = abs(num)
        whole_str, dec_str = f"{num:.2f}".split(".")
        if len(whole_str) > 3:
            last3 = whole_str[-3:]
            rest = whole_str[:-3]
            groups = []
            while len(rest) > 2:
                groups.insert(0, rest[-2:])
                rest = rest[:-2]
            if rest:
                groups.insert(0, rest)
            grouped = ",".join(groups) + "," + last3
        else:
            grouped = whole_str
        prefix = "-" if neg else ""
        sym = "₹" if include_symbol else ""
        return f"{prefix}{sym}{grouped}.{dec_str}"

    app.add_template_filter(format_inr, "inr")
    app.add_template_filter(format_app_dt, "app_dt")

    def _prefers_json() -> bool:
        return request.path.startswith("/api/") or (
            request.accept_mimetypes.best_match(["application/json", "text/html"]) == "application/json"
            and not request.accept_mimetypes.accept_html
        )

    @app.errorhandler(404)
    def handle_404(_exc):
        if _prefers_json():
            return jsonify({"error": "Resource not found."}), 404
        return render_template("core/error.html", code=404, title="Page Not Found", message="The requested page or record could not be found."), 404

    @app.errorhandler(500)
    def handle_500(_exc):
        db.session.rollback()
        if _prefers_json():
            return jsonify({"error": "Internal server error."}), 500
        return render_template("core/error.html", code=500, title="Unexpected Error", message="Something went wrong while processing your request."), 500

    return app
