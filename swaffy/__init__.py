"""Swaffy Solar OS Flask application factory."""
from __future__ import annotations

import os
from decimal import Decimal, InvalidOperation
from pathlib import Path

from flask import Flask, g, jsonify, render_template, request
from werkzeug.middleware.proxy_fix import ProxyFix

from .config import DevConfig, ProdConfig, TestConfig, validate_prod_config
from .extensions import db, jwt, limiter, migrate, socketio
from .security import (
    ROLE_LABELS,
    get_anon_csrf_token,
    load_request_workspace_context,
    resolve_nav_groups,
    resolve_settings_items,
)


def _compute_static_version() -> str:
    static_dir = Path(__file__).resolve().parent.parent / "static"
    mtimes = []
    for rel in ("css/app.css", "js/ui.js", "js/realtime.js"):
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
        return load_request_workspace_context()

    @app.context_processor
    def _inject_workspace_context():
        import re as _re
        from .models import CompanyBusinessProfile

        ctx = getattr(g, "workspace_ctx", None)
        comp = getattr(g, "active_company", None)
        bp = db.session.get(CompanyBusinessProfile, comp.id) if comp else None
        brand_name = (bp.legal_name if bp and bp.legal_name else (comp.name if comp else "Solar CRM OS"))
        brand_logo = (bp.logo_url if bp and bp.logo_url else (comp.logo_url if comp else None))
        raw_color = (bp.primary_color if bp and bp.primary_color else "#0f766e").strip()
        brand_color = raw_color if _re.match(r"^#[0-9a-fA-F]{6}$", raw_color) else "#0f766e"
        return {
            "current_user": getattr(g, "current_user", None),
            "workspace_ctx": ctx,
            "active_company": comp,
            "brand_name": brand_name,
            "brand_logo_url": brand_logo,
            "brand_primary_color": brand_color,
            "available_memberships": getattr(g, "available_memberships", []),
            "workspace_nav_groups": resolve_nav_groups(ctx.role) if ctx else [],
            "workspace_settings_items": resolve_settings_items(ctx.role) if ctx else [],
            "workspace_role_label": ROLE_LABELS.get(ctx.role, ctx.role) if ctx else None,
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
