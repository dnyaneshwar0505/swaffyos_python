"""CRM Lead Integrations blueprint: config, guides, lock system, and public webhook ingestion."""
from __future__ import annotations

import uuid

from flask import Blueprint, current_app, flash, g, jsonify, redirect, render_template, request

from ..constants import LEAD_INTEGRATION_PROVIDERS
from ..extensions import db
from ..models import Campaign, Company, CompanyMembership, LeadIntegrationConfig, LeadIntegrationEvent, User
from ..security import AuthorizationError, any_permission_required
from ..services.integrations_svc import (
    INTEGRATION_GUIDES,
    PROVIDER_LABELS,
    IntegrationServiceError,
    ensure_company_integrations,
    ingest_provider_lead,
    reveal_integration_secrets,
    rotate_integration_tokens,
    set_integration_lock,
    update_integration_config,
    verify_meta_challenge,
)

integrations_bp = Blueprint("integrations", __name__)


def _client_ip() -> str:
    xff = request.headers.get("X-Forwarded-For")
    return xff.split(",")[0].strip() if xff else (request.remote_addr or "0.0.0.0")


def _company_users(company_id: str) -> list[User]:
    cid = uuid.UUID(company_id)
    return (
        db.session.query(User)
        .join(CompanyMembership, CompanyMembership.user_id == User.id)
        .filter(CompanyMembership.company_id == cid, CompanyMembership.status == "active")
        .all()
    )


@integrations_bp.route("/leads/integrations", methods=["GET", "POST"])
@any_permission_required(("company:manage_settings", "leads:assign", "marketing:read"))
def lead_integrations_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    configs = ensure_company_integrations(cid)
    can_manage = ctx.has("company:manage_settings")
    can_lock = ctx.role in ("owner", "company_admin") and can_manage
    active_provider = (request.args.get("provider") or request.form.get("provider") or "google_ads").strip()
    if active_provider not in PROVIDER_LABELS:
        active_provider = "google_ads"

    revealed_secrets: dict[str, dict[str, str]] = {}

    if request.method == "POST":
        if not can_manage:
            flash("Only Workspace Owner or Company Admin can update lead integrations.", "danger")
            return redirect(f"/leads/integrations?provider={active_provider}")
        cfg = db.session.query(LeadIntegrationConfig).filter_by(company_id=cid, provider=active_provider).first()
        action = request.form.get("action", "save_config")
        try:
            if not cfg:
                raise IntegrationServiceError("Integration provider not found.", 404)
            if action == "lock":
                set_integration_lock(ctx=ctx, actor=g.current_user, cfg=cfg, locked=True, reason=request.form.get("lock_reason") or "")
                flash(f"{PROVIDER_LABELS[active_provider]} locked against configuration changes.", "success")
                return redirect(f"/leads/integrations?provider={active_provider}")
            if action == "unlock":
                set_integration_lock(ctx=ctx, actor=g.current_user, cfg=cfg, locked=False)
                flash(f"{PROVIDER_LABELS[active_provider]} unlocked for editing.", "info")
                return redirect(f"/leads/integrations?provider={active_provider}")
            if action == "reveal_secrets":
                revealed_secrets[active_provider] = reveal_integration_secrets(
                    ctx=ctx,
                    actor=g.current_user,
                    cfg=cfg,
                    password=request.form.get("confirm_password") or "",
                )
            elif action == "rotate_secrets":
                rotate_integration_tokens(
                    ctx=ctx,
                    actor=g.current_user,
                    cfg=cfg,
                    rotate_api_key=(active_provider != "meta_lead_ads"),
                    rotate_verify_token=(active_provider == "meta_lead_ads"),
                )
                flash("New secret key encrypted and saved. Use 'View Secrets' with your password anytime.", "success")
                return redirect(f"/leads/integrations?provider={active_provider}")
            else:
                update_integration_config(
                    ctx=ctx,
                    actor=g.current_user,
                    cfg=cfg,
                    data={
                        **request.form.to_dict(),
                        "is_enabled": request.form.get("is_enabled") == "on",
                        "require_hmac": request.form.get("require_hmac") == "on",
                        "clear_signing_secret": request.form.get("clear_signing_secret") == "on",
                        "clear_meta_page_token": request.form.get("clear_meta_page_token") == "on",
                    },
                )
                flash(f"{PROVIDER_LABELS[active_provider]} settings saved.", "success")
                return redirect(f"/leads/integrations?provider={active_provider}")
        except (AuthorizationError, IntegrationServiceError) as exc:
            flash(str(exc), "danger")

    configs_by_provider = {c.provider: c for c in configs}
    events = (
        db.session.query(LeadIntegrationEvent)
        .filter_by(company_id=cid, provider=active_provider)
        .order_by(LeadIntegrationEvent.created_at.desc())
        .limit(20)
        .all()
    )

    return render_template(
        "crm/integrations.html",
        active_nav="integrations",
        page_title="CRM Lead Integrations",
        providers=LEAD_INTEGRATION_PROVIDERS,
        configs_by_provider=configs_by_provider,
        active_provider=active_provider,
        active_cfg=configs_by_provider[active_provider],
        active_guide=INTEGRATION_GUIDES[active_provider],
        revealed=revealed_secrets.get(active_provider, {}),
        webhook_url=f"{current_app.config['APP_BASE_URL']}/api/integrations/leads/{ctx.company_slug}/{INTEGRATION_GUIDES[active_provider]['endpoint_suffix']}",
        events=events,
        campaigns=db.session.query(Campaign).filter_by(company_id=cid).order_by(Campaign.name).all(),
        company_users=_company_users(ctx.company_id),
        can_manage=can_manage,
        can_lock=can_lock,
    )


@integrations_bp.route("/api/integrations/leads/<company_slug>/meta", methods=["GET", "POST"])
def webhook_meta_lead_ads(company_slug: str):
    company = db.session.query(Company).filter_by(slug=company_slug.strip().lower(), is_active=True).first()
    if not company:
        return jsonify({"error": "Workspace not found."}), 404
    if request.method == "GET":
        body, status = verify_meta_challenge(
            company=company,
            mode=request.args.get("hub.mode", ""),
            verify_token=request.args.get("hub.verify_token", ""),
            challenge=request.args.get("hub.challenge", ""),
            client_ip=_client_ip(),
        )
        return body, status
    raw_body = request.get_data(cache=True) or b""
    payload = request.get_json(silent=True) or request.form.to_dict() or {}
    res, code = ingest_provider_lead(
        company=company,
        provider="meta_lead_ads",
        raw_body=raw_body,
        payload=payload,
        headers=dict(request.headers),
        query_args=request.args.to_dict(),
        client_ip=_client_ip(),
    )
    return jsonify(res), code


def _handle_post_provider(company_slug: str, provider: str):
    company = db.session.query(Company).filter_by(slug=company_slug.strip().lower(), is_active=True).first()
    if not company:
        return jsonify({"error": "Workspace not found."}), 404
    raw_body = request.get_data(cache=True) or b""
    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        payload = {**request.args.to_dict(), **request.form.to_dict()}
    res, code = ingest_provider_lead(
        company=company,
        provider=provider,
        raw_body=raw_body,
        payload=payload,
        headers=dict(request.headers),
        query_args=request.args.to_dict(),
        client_ip=_client_ip(),
    )
    return jsonify(res), code


@integrations_bp.post("/api/integrations/leads/<company_slug>/google")
def webhook_google_ads(company_slug: str):
    return _handle_post_provider(company_slug, "google_ads")


@integrations_bp.route("/api/integrations/leads/<company_slug>/justdial", methods=["GET", "POST"])
def webhook_justdial(company_slug: str):
    return _handle_post_provider(company_slug, "justdial")


@integrations_bp.post("/api/integrations/leads/<company_slug>/webhook")
def webhook_website(company_slug: str):
    return _handle_post_provider(company_slug, "website_webhook")
