"""Multi-source CRM Lead Integrations (Google Ads, Meta, Justdial, Webhook) with Lock System & Guides."""
from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import secrets
import uuid
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from typing import Any

import httpx
from flask import current_app

from ..constants import LEAD_INTEGRATION_PROVIDERS
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    Campaign,
    Company,
    CompanyMembership,
    Lead,
    LeadActivity,
    LeadIntegrationConfig,
    LeadIntegrationEvent,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission, verify_password
from ..sockets import emit_workspace_event
from ..validators import is_valid_phone, parse_uuid
from .quote_svc import check_public_rate_limit, hash_client_ip


class IntegrationServiceError(Exception):
    status_code = 400

    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


PROVIDER_LABELS = dict(LEAD_INTEGRATION_PROVIDERS)

INTEGRATION_GUIDES: dict[str, dict[str, Any]] = {
    "google_ads": {
        "title": "Google Ads",
        "icon": "bi-google",
        "endpoint_suffix": "google",
        "key_label": "Webhook Key (google_key)",
        "uses_api_key": True,
        "uses_verify_token": False,
        "uses_signing_secret": False,
        "uses_ip_allowlist": False,
        "auth_method": "Verified by Google Webhook Key (`google_key`)",
        "steps": [
            "Open Google Ads → Lead Form Asset → Webhook integration.",
            "Paste the Webhook URL and Webhook Key shown on the left.",
            "Save, switch integration On, and click 'Send test data' in Google Ads.",
        ],
        "sample_payload": '{"lead_id": "gads-1001", "google_key": "<WEBHOOK_KEY>", "user_column_data": [{"column_id": "FULL_NAME", "string_value": "Aarav Mehta"}, {"column_id": "PHONE_NUMBER", "string_value": "+919820012345"}, {"column_id": "CITY", "string_value": "Pune"}]}',
    },
    "meta_lead_ads": {
        "title": "Meta Lead Ads (FB / IG)",
        "icon": "bi-meta",
        "endpoint_suffix": "meta",
        "key_label": "Verify Token (hub.verify_token)",
        "uses_api_key": False,
        "uses_verify_token": True,
        "uses_signing_secret": True,
        "uses_ip_allowlist": False,
        "auth_method": "Verified by Meta Verify Token + App Secret HMAC (`X-Hub-Signature-256`)",
        "steps": [
            "In Meta App Dashboard → Webhooks, subscribe to `page` → `leadgen`.",
            "Paste Callback URL & Verify Token, then verify.",
            "Save your Meta App Secret here so incoming leads pass HMAC verification.",
        ],
        "sample_payload": '{"entry": [{"changes": [{"field": "leadgen", "value": {"leadgen_id": "meta-9001", "form_id": "frm-1", "field_data": [{"name": "full_name", "values": ["Priya Nair"]}, {"name": "phone_number", "values": ["+919811199988"]}, {"name": "city", "values": ["Mumbai"]}]}}]}]}',
    },
    "justdial": {
        "title": "Justdial",
        "icon": "bi-telephone-inbound",
        "endpoint_suffix": "justdial",
        "key_label": "Webhook Token",
        "uses_api_key": True,
        "uses_verify_token": False,
        "uses_signing_secret": False,
        "uses_ip_allowlist": True,
        "auth_method": "Verified by Webhook Token (`?token=` or `X-Webhook-Token`)",
        "steps": [
            "Provide the Webhook URL with `?token=<WEBHOOK_TOKEN>` to Justdial.",
            "Enable the integration and optionally lock settings.",
            "Incoming JSON/query leads map automatically to your CRM.",
        ],
        "sample_payload": '{"leadid": "JD-88421", "name": "Suresh Kale", "mobile": "9822334455", "city": "Nagpur", "area": "Dharampeth"}',
    },
    "website_webhook": {
        "title": "Website / Custom Webhook",
        "icon": "bi-globe2",
        "endpoint_suffix": "webhook",
        "key_label": "API Key",
        "uses_api_key": True,
        "uses_verify_token": False,
        "uses_signing_secret": True,
        "uses_ip_allowlist": True,
        "auth_method": "Verified by `X-API-Key` header (+ optional HMAC `X-Signature-256`)",
        "steps": [
            "Point your website form or partner service to the Webhook URL.",
            "Pass `X-API-Key: <API_KEY>` in every POST request.",
            "Optionally enable HMAC signing or IP allowlist under Advanced Security.",
        ],
        "sample_payload": '{"external_id": "web-501", "customer_name": "Neha Kulkarni", "phone": "9890011223", "city": "Nashik", "monthly_bill_inr": 6500}',
    },
}


def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.strip().encode("utf-8")).hexdigest()


def _derive_keys() -> tuple[bytes, bytes]:
    secret = str(current_app.config["SECRET_KEY"]).encode("utf-8")
    return (
        hashlib.sha256(secret + b"|swaffy-integ-enc-v1").digest(),
        hashlib.sha256(secret + b"|swaffy-integ-mac-v1").digest(),
    )


def encrypt_signing_secret(plaintext: str) -> str:
    raw = plaintext.encode("utf-8")
    enc_k, mac_k = _derive_keys()
    nonce = secrets.token_bytes(16)
    out = bytearray(len(raw))
    idx = 0
    counter = 0
    while idx < len(raw):
        block = hmac.new(enc_k, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        chunk = raw[idx : idx + 32]
        for j, b in enumerate(chunk):
            out[idx + j] = b ^ block[j]
        idx += 32
        counter += 1
    ct = bytes(out)
    tag = hmac.new(mac_k, nonce + ct, hashlib.sha256).digest()
    return "v1:" + ":".join(base64.urlsafe_b64encode(x).decode("ascii") for x in (nonce, ct, tag))


def decrypt_signing_secret(blob: str) -> str:
    if not blob or not blob.startswith("v1:"):
        return ""
    try:
        _, n_b64, ct_b64, tag_b64 = blob.split(":", 3)
        nonce = base64.urlsafe_b64decode(n_b64.encode("ascii"))
        ct = base64.urlsafe_b64decode(ct_b64.encode("ascii"))
        tag = base64.urlsafe_b64decode(tag_b64.encode("ascii"))
    except Exception:
        return ""
    enc_k, mac_k = _derive_keys()
    expected_tag = hmac.new(mac_k, nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(expected_tag, tag):
        return ""
    out = bytearray(len(ct))
    idx = 0
    counter = 0
    while idx < len(ct):
        block = hmac.new(enc_k, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        chunk = ct[idx : idx + 32]
        for j, b in enumerate(chunk):
            out[idx + j] = b ^ block[j]
        idx += 32
        counter += 1
    return bytes(out).decode("utf-8")


def validate_ip_allowlist(raw: str) -> str:
    entries = [p.strip() for p in raw.replace("\n", ",").split(",") if p.strip()]
    cleaned: list[str] = []
    for item in entries:
        try:
            net = ipaddress.ip_network(item, strict=False)
            cleaned.append(str(net))
        except ValueError as exc:
            raise IntegrationServiceError(f"Invalid IP or CIDR entry in allowlist: '{item}'") from exc
    return ", ".join(cleaned)


def is_ip_allowed(client_ip: str, allowlist_str: str) -> bool:
    entries = [p.strip() for p in (allowlist_str or "").split(",") if p.strip()]
    if not entries:
        return True
    try:
        addr = ipaddress.ip_address(client_ip.strip())
    except ValueError:
        return False
    for entry in entries:
        try:
            if addr in ipaddress.ip_network(entry, strict=False):
                return True
        except ValueError:
            continue
    return False


def verify_hmac_signature(raw_body: bytes, header_val: str | None, secret: str) -> bool:
    if not header_val or not secret:
        return False
    provided = header_val.strip()
    if provided.lower().startswith("sha256="):
        provided = provided[7:].strip()
    expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, provided.lower())


def ensure_company_integrations(company_id: uuid.UUID) -> list[LeadIntegrationConfig]:
    existing = {
        c.provider: c
        for c in db.session.query(LeadIntegrationConfig).filter_by(company_id=company_id).all()
    }
    created = False
    for provider, label in LEAD_INTEGRATION_PROVIDERS:
        if provider not in existing:
            cfg = LeadIntegrationConfig(
                company_id=company_id,
                provider=provider,
                display_name=label,
            )
            db.session.add(cfg)
            existing[provider] = cfg
            created = True
    if created:
        db.session.commit()
    return [existing[p] for p, _ in LEAD_INTEGRATION_PROVIDERS]


def _require_unlocked(cfg: LeadIntegrationConfig) -> None:
    if cfg.is_locked:
        raise IntegrationServiceError(
            f"{PROVIDER_LABELS.get(cfg.provider, cfg.provider)} integration is LOCKED. Unlock it first to modify settings or rotate secrets.",
            status_code=423,
        )


def _log_event(
    *,
    company_id: uuid.UUID,
    integration: LeadIntegrationConfig,
    status: str,
    http_status: int = 200,
    external_lead_id: str = "",
    lead_id: uuid.UUID | None = None,
    ip_hash: str = "",
    error_message: str = "",
    payload_excerpt: dict[str, Any] | None = None,
) -> LeadIntegrationEvent:
    ev = LeadIntegrationEvent(
        company_id=company_id,
        integration_id=integration.id,
        provider=integration.provider,
        external_lead_id=external_lead_id[:160],
        lead_id=lead_id,
        status=status,
        http_status=http_status,
        ip_hash=ip_hash,
        error_message=error_message[:400],
        payload_excerpt=payload_excerpt or {},
    )
    db.session.add(ev)
    return ev


def update_integration_config(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    cfg: LeadIntegrationConfig,
    data: dict[str, Any],
) -> LeadIntegrationConfig:
    require_active_workspace_permission(ctx, "company:manage_settings")
    if str(cfg.company_id) != ctx.company_id:
        raise IntegrationServiceError("Integration not found.", 404)
    _require_unlocked(cfg)

    clean_allowlist = validate_ip_allowlist(data.get("ip_allowlist") or "") if INTEGRATION_GUIDES[cfg.provider]["uses_ip_allowlist"] else ""
    camp_uid = parse_uuid(data.get("default_campaign_id"))
    assign_uid = parse_uuid(data.get("default_assigned_to_id"))
    if camp_uid and not db.session.query(Campaign).filter_by(company_id=cfg.company_id, id=camp_uid).first():
        raise IntegrationServiceError("Selected campaign does not belong to this workspace.")
    if assign_uid and not db.session.query(CompanyMembership).filter_by(company_id=cfg.company_id, user_id=assign_uid, status="active").first():
        raise IntegrationServiceError("Selected assignee is not an active member of this workspace.")

    company = db.session.get(Company, cfg.company_id)
    company_seg = "commercial" if (company and company.business_type == "commercial") else "residential"

    with portable_atomic():
        cfg.display_name = (data.get("display_name") or cfg.display_name or PROVIDER_LABELS[cfg.provider]).strip()[:120]
        cfg.is_enabled = bool(data.get("is_enabled"))
        cfg.require_hmac = bool(data.get("require_hmac")) if INTEGRATION_GUIDES[cfg.provider]["uses_signing_secret"] else False
        cfg.ip_allowlist = clean_allowlist
        cfg.default_campaign_id = camp_uid
        cfg.default_assigned_to_id = assign_uid
        cfg.default_requirement_type = company_seg
        cfg.provider_account_id = (data.get("provider_account_id") or "").strip()[:120]

        if cfg.provider == "meta_lead_ads":
            cfg.meta_app_id = (data.get("meta_app_id") or "").strip()[:64]
            cfg.meta_page_id = (data.get("meta_page_id") or "").strip()[:64]
            new_page_tok = (data.get("meta_page_token") or "").strip()
            if new_page_tok:
                cfg.meta_page_token_enc = encrypt_signing_secret(new_page_tok)
                cfg.has_meta_page_token = True
            elif data.get("clear_meta_page_token"):
                cfg.meta_page_token_enc = ""
                cfg.has_meta_page_token = False

        if INTEGRATION_GUIDES[cfg.provider]["uses_signing_secret"]:
            new_secret = (data.get("signing_secret") or "").strip()
            if new_secret:
                if len(new_secret) < 12:
                    raise IntegrationServiceError("App Secret / Signing Secret must be at least 12 characters.")
                cfg.signing_secret_enc = encrypt_signing_secret(new_secret)
                cfg.has_signing_secret = True
            elif data.get("clear_signing_secret"):
                cfg.signing_secret_enc = ""
                cfg.has_signing_secret = False

    return cfg


def rotate_integration_tokens(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    cfg: LeadIntegrationConfig,
    rotate_api_key: bool = True,
    rotate_verify_token: bool = False,
) -> dict[str, str]:
    require_active_workspace_permission(ctx, "company:manage_settings")
    if str(cfg.company_id) != ctx.company_id:
        raise IntegrationServiceError("Integration not found.", 404)
    _require_unlocked(cfg)

    issued: dict[str, str] = {}
    with portable_atomic():
        if rotate_api_key:
            raw_key = f"swfy_int_{secrets.token_urlsafe(24)}"
            cfg.api_key_hash = _hash_token(raw_key)
            cfg.api_key_enc = encrypt_signing_secret(raw_key)
            cfg.api_key_hint = f"{raw_key[:12]}...{raw_key[-4:]}"
            issued["api_key"] = raw_key
        if rotate_verify_token:
            raw_vfy = f"swfy_vfy_{secrets.token_urlsafe(18)}"
            cfg.verify_token_hash = _hash_token(raw_vfy)
            cfg.verify_token_enc = encrypt_signing_secret(raw_vfy)
            cfg.verify_token_hint = f"{raw_vfy[:12]}...{raw_vfy[-4:]}"
            issued["verify_token"] = raw_vfy
        _log_event(
            company_id=cfg.company_id,
            integration=cfg,
            status="secret_rotated",
            http_status=200,
            error_message=f"Tokens rotated & encrypted by {actor.email}",
        )
    return issued


def reveal_integration_secrets(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    cfg: LeadIntegrationConfig,
    password: str,
) -> dict[str, str]:
    require_active_workspace_permission(ctx, "company:manage_settings")
    if str(cfg.company_id) != ctx.company_id:
        raise IntegrationServiceError("Integration not found.", 404)
    if not actor.password_hash or not verify_password(actor.password_hash, password or ""):
        raise IntegrationServiceError("Account password verification failed.", 403)

    revealed: dict[str, str] = {}
    if cfg.api_key_enc:
        val = decrypt_signing_secret(cfg.api_key_enc)
        if val:
            revealed["api_key"] = val
    if cfg.verify_token_enc:
        val = decrypt_signing_secret(cfg.verify_token_enc)
        if val:
            revealed["verify_token"] = val
    if cfg.has_signing_secret and cfg.signing_secret_enc:
        val = decrypt_signing_secret(cfg.signing_secret_enc)
        if val:
            revealed["signing_secret"] = val
    if cfg.has_meta_page_token and cfg.meta_page_token_enc:
        val = decrypt_signing_secret(cfg.meta_page_token_enc)
        if val:
            revealed["meta_page_token"] = val

    with portable_atomic():
        _log_event(
            company_id=cfg.company_id,
            integration=cfg,
            status="secret_revealed",
            http_status=200,
            error_message=f"Encrypted secrets viewed by {actor.email}",
        )
    return revealed


def set_integration_lock(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    cfg: LeadIntegrationConfig,
    locked: bool,
    reason: str = "",
) -> LeadIntegrationConfig:
    require_active_workspace_permission(ctx, "company:manage_settings")
    if ctx.role not in ("owner", "company_admin"):
        raise IntegrationServiceError("Only Workspace Owner or Company Admin can lock or unlock integrations.", 403)
    if str(cfg.company_id) != ctx.company_id:
        raise IntegrationServiceError("Integration not found.", 404)

    with portable_atomic():
        cfg.is_locked = locked
        if locked:
            cfg.locked_by_id = actor.id
            cfg.locked_at = datetime.now(timezone.utc)
            cfg.lock_reason = reason.strip()[:300]
        else:
            cfg.locked_by_id = None
            cfg.locked_at = None
            cfg.lock_reason = ""
        _log_event(
            company_id=cfg.company_id,
            integration=cfg,
            status="config_locked" if locked else "config_unlocked",
            http_status=200,
            error_message=(reason.strip() or ("Locked by " + actor.email if locked else "Unlocked by " + actor.email))[:400],
        )
    return cfg


def verify_meta_challenge(*, company: Company, mode: str, verify_token: str, challenge: str, client_ip: str) -> tuple[str, int]:
    ip_h = hash_client_ip(client_ip)
    cfg = db.session.query(LeadIntegrationConfig).filter_by(company_id=company.id, provider="meta_lead_ads").first()
    if not cfg or not cfg.is_enabled or mode != "subscribe" or not challenge:
        return "Forbidden", 403
    if not is_ip_allowed(client_ip, cfg.ip_allowlist):
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Challenge IP blocked")
        return "Forbidden", 403
    if not cfg.verify_token_hash or not verify_token or not hmac.compare_digest(_hash_token(verify_token), cfg.verify_token_hash):
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Invalid Meta verify_token")
        return "Forbidden", 403
    return challenge, 200


def _parse_google_ads(payload: dict[str, Any]) -> dict[str, Any]:
    cols: dict[str, str] = {}
    for item in payload.get("user_column_data") or []:
        if not isinstance(item, dict):
            continue
        k = str(item.get("column_id") or item.get("column_name") or "").upper()
        v = str(item.get("string_value") or "").strip()
        if k and v:
            cols[k] = v

    name = cols.get("FULL_NAME") or cols.get("NAME") or f"{cols.get('FIRST_NAME', '')} {cols.get('LAST_NAME', '')}".strip() or str(payload.get("customer_name") or "").strip()
    phone = cols.get("PHONE_NUMBER") or cols.get("PHONE") or str(payload.get("phone") or "").strip()
    email = cols.get("EMAIL") or str(payload.get("email") or "").strip()
    city = cols.get("CITY") or str(payload.get("city") or "").strip()
    notes_parts = [f"Google Ads Lead ID: {payload.get('lead_id', '-')}"]
    if payload.get("campaign_id"):
        notes_parts.append(f"Campaign: {payload['campaign_id']}")
    if payload.get("gcl_id"):
        notes_parts.append(f"GCLID: {payload['gcl_id']}")
    return {
        "external_lead_id": str(payload.get("lead_id") or "").strip(),
        "customer_name": name,
        "phone": phone,
        "email": email,
        "city": city,
        "lead_source": "advertisement",
        "notes": " | ".join(notes_parts),
    }


def _parse_meta_lead_ads(payload: dict[str, Any]) -> dict[str, Any]:
    val = dict(payload)
    entries = payload.get("entry")
    if isinstance(entries, list) and entries and isinstance(entries[0], dict):
        changes = entries[0].get("changes")
        if isinstance(changes, list) and changes and isinstance(changes[0], dict) and isinstance(changes[0].get("value"), dict):
            val = dict(changes[0]["value"])

    fields: dict[str, str] = {}
    for fd in val.get("field_data") or []:
        if isinstance(fd, dict):
            fname = str(fd.get("name") or "").lower()
            fvals = fd.get("values")
            if fname and isinstance(fvals, list) and fvals:
                fields[fname] = str(fvals[0]).strip()

    name = fields.get("full_name") or fields.get("name") or str(val.get("full_name") or val.get("customer_name") or "").strip()
    phone = fields.get("phone_number") or fields.get("phone") or str(val.get("phone_number") or val.get("phone") or "").strip()
    email = fields.get("email") or str(val.get("email") or "").strip()
    city = fields.get("city") or str(val.get("city") or "").strip()
    ext_id = str(val.get("leadgen_id") or payload.get("leadgen_id") or payload.get("id") or "").strip()
    notes_parts = [f"Meta Leadgen ID: {ext_id or '-'}"]
    if val.get("form_id"):
        notes_parts.append(f"Form: {val['form_id']}")
    if val.get("ad_name"):
        notes_parts.append(f"Ad: {val['ad_name']}")
    return {
        "external_lead_id": ext_id,
        "customer_name": name,
        "phone": phone,
        "email": email,
        "city": city,
        "lead_source": "social_media",
        "notes": " | ".join(notes_parts),
    }


def _parse_justdial(payload: dict[str, Any]) -> dict[str, Any]:
    ext_id = str(payload.get("leadid") or payload.get("lead_id") or "").strip()
    name = str(payload.get("name") or payload.get("customer_name") or "").strip()
    phone = str(payload.get("mobile") or payload.get("phone") or payload.get("phone1") or "").strip()
    email = str(payload.get("email") or "").strip()
    city = str(payload.get("city") or "").strip()
    area = str(payload.get("area") or payload.get("brancharea") or "").strip()
    cat = str(payload.get("category") or "").strip()
    notes_parts = [f"Justdial Lead ID: {ext_id or '-'}"]
    if cat:
        notes_parts.append(f"Category: {cat}")
    if area:
        notes_parts.append(f"Area: {area}")
    return {
        "external_lead_id": ext_id,
        "customer_name": name,
        "phone": phone,
        "email": email,
        "city": city,
        "address": area,
        "lead_source": "partner",
        "notes": " | ".join(notes_parts),
    }


def _parse_website_webhook(payload: dict[str, Any]) -> dict[str, Any]:
    ext_id = str(payload.get("external_id") or payload.get("lead_id") or "").strip()
    name = str(payload.get("customer_name") or payload.get("name") or "").strip()
    phone = str(payload.get("phone") or payload.get("mobile") or "").strip()
    return {
        "external_lead_id": ext_id,
        "customer_name": name,
        "phone": phone,
        "email": str(payload.get("email") or "").strip(),
        "city": str(payload.get("city") or "").strip(),
        "state": str(payload.get("state") or "").strip(),
        "address": str(payload.get("address") or "").strip(),
        "monthly_bill_inr": payload.get("monthly_bill_inr"),
        "expected_capacity_kw": payload.get("expected_capacity_kw"),
        "requirement_type": payload.get("requirement_type"),
        "lead_source": str(payload.get("lead_source") or "website"),
        "notes": str(payload.get("notes") or (f"Webhook Lead ID: {ext_id}" if ext_id else "")).strip(),
    }


_PARSERS = {
    "google_ads": _parse_google_ads,
    "meta_lead_ads": _parse_meta_lead_ads,
    "justdial": _parse_justdial,
    "website_webhook": _parse_website_webhook,
}


def _safe_excerpt(payload: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in payload.items():
        if str(k).lower() in {"google_key", "token", "api_key", "secret", "signing_secret"}:
            continue
        if isinstance(v, (str, int, float, bool)):
            out[str(k)] = v if len(str(v)) <= 120 else str(v)[:120]
    return out


def _opt_dec(val: Any) -> Decimal | None:
    if val is None or str(val).strip() == "":
        return None
    try:
        return Decimal(str(val).strip())
    except InvalidOperation:
        return None


def ingest_provider_lead(
    *,
    company: Company,
    provider: str,
    raw_body: bytes,
    payload: dict[str, Any],
    headers: dict[str, str],
    query_args: dict[str, str],
    client_ip: str,
) -> tuple[dict[str, Any], int]:
    if provider not in _PARSERS:
        return {"error": "Unsupported integration provider."}, 404

    ip_h = hash_client_ip(client_ip)
    if not check_public_rate_limit(scope_key=f"integ:{company.id}:{provider}:{ip_h}", max_requests=120, window_seconds=60):
        return {"error": "Too many webhook requests."}, 429

    cfg = db.session.query(LeadIntegrationConfig).filter_by(company_id=company.id, provider=provider).first()
    if not cfg:
        return {"error": "Integration not configured."}, 404
    if not cfg.is_enabled:
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Integration disabled", payload_excerpt=_safe_excerpt(payload))
        return {"error": "Integration is disabled."}, 403

    if not is_ip_allowed(client_ip, cfg.ip_allowlist):
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Source IP blocked by allowlist")
        return {"error": "Source IP is not allowlisted."}, 403

    # Authenticate according to provider standard
    auth_header = headers.get("Authorization") or ""
    bearer = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""
    provided_key = (
        str(payload.get("google_key") or "")
        or headers.get("X-API-Key")
        or headers.get("X-Webhook-Token")
        or bearer
        or query_args.get("token")
        or str(payload.get("token") or "")
    ).strip()

    key_ok = bool(cfg.api_key_hash and provided_key and hmac.compare_digest(_hash_token(provided_key), cfg.api_key_hash))
    sig_header = headers.get("X-Hub-Signature-256") or headers.get("X-Signature-256")
    decrypted_secret = decrypt_signing_secret(cfg.signing_secret_enc) if cfg.has_signing_secret else ""
    sig_ok = bool(decrypted_secret and verify_hmac_signature(raw_body, sig_header, decrypted_secret))

    if provider == "meta_lead_ads":
        if cfg.has_signing_secret or cfg.require_hmac:
            authenticated = sig_ok
        else:
            authenticated = key_ok
    else:
        if cfg.require_hmac and cfg.has_signing_secret:
            authenticated = key_ok and sig_ok
        else:
            authenticated = key_ok

    if not authenticated:
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=401, ip_hash=ip_h, error_message="Invalid webhook signature or API key", payload_excerpt=_safe_excerpt(payload))
        return {"error": "Invalid webhook credentials or signature."}, 401

    if cfg.provider_account_id and provider != "meta_lead_ads":
        incoming_acct = str(payload.get("customer_id") or payload.get("account_id") or "").strip()
        if incoming_acct and incoming_acct != cfg.provider_account_id:
            with portable_atomic():
                _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Provider Account ID mismatch")
            return {"error": "Provider Account ID mismatch."}, 403

    if provider == "meta_lead_ads":
        entries = payload.get("entry")
        incoming_page_id = ""
        val_node = {}
        if isinstance(entries, list) and entries and isinstance(entries[0], dict):
            incoming_page_id = str(entries[0].get("id") or "")
            changes = entries[0].get("changes")
            if isinstance(changes, list) and changes and isinstance(changes[0], dict) and isinstance(changes[0].get("value"), dict):
                val_node = changes[0]["value"]
                incoming_page_id = str(val_node.get("page_id") or incoming_page_id)
        incoming_page_id = str(payload.get("page_id") or incoming_page_id or "").strip()
        if cfg.meta_page_id and incoming_page_id and incoming_page_id != cfg.meta_page_id:
            with portable_atomic():
                _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=403, ip_hash=ip_h, error_message="Meta Page ID mismatch")
            return {"error": "Meta Page ID mismatch."}, 403

        # If webhook only contains leadgen_id without inline field_data and Page Access Token is stored, enrich from Graph API
        leadgen_id = str(val_node.get("leadgen_id") or payload.get("leadgen_id") or "").strip()
        if leadgen_id and not val_node.get("field_data") and not payload.get("field_data") and not payload.get("full_name") and cfg.has_meta_page_token:
            page_tok = decrypt_signing_secret(cfg.meta_page_token_enc)
            if page_tok:
                try:
                    gr = httpx.get(
                        f"https://graph.facebook.com/v20.0/{leadgen_id}",
                        params={"fields": "field_data,ad_id,ad_name,form_id", "access_token": page_tok},
                        timeout=5.0,
                    )
                    if gr.status_code == 200 and isinstance(gr.json(), dict):
                        payload = {**payload, **gr.json(), "leadgen_id": leadgen_id}
                except Exception:
                    pass

    parsed = _PARSERS[provider](payload)
    ext_id = (parsed.get("external_lead_id") or "")[:160]
    name = (parsed.get("customer_name") or "").strip()
    phone = (parsed.get("phone") or "").strip()

    if len(name) < 2 or not is_valid_phone(phone):
        with portable_atomic():
            _log_event(company_id=company.id, integration=cfg, status="rejected", http_status=400, external_lead_id=ext_id, ip_hash=ip_h, error_message="Missing valid customer name or phone", payload_excerpt=_safe_excerpt(payload))
        return {"error": "Valid customer name and phone number are required."}, 400

    with portable_atomic():
        if ext_id:
            dup = db.session.query(LeadIntegrationEvent).filter_by(
                company_id=company.id, provider=provider, external_lead_id=ext_id, status="accepted"
            ).first()
            if dup:
                _log_event(
                    company_id=company.id,
                    integration=cfg,
                    status="duplicate",
                    http_status=200,
                    external_lead_id=ext_id,
                    lead_id=dup.lead_id,
                    ip_hash=ip_h,
                    error_message="Duplicate external_lead_id ignored",
                )
                return {"status": "duplicate", "leadId": str(dup.lead_id) if dup.lead_id else None}, 200

        req_type = parsed.get("requirement_type") or cfg.default_requirement_type
        if req_type not in ("residential", "commercial"):
            req_type = "residential"

        lead = Lead(
            company_id=company.id,
            customer_name=name[:120],
            phone=phone[:20],
            email=(parsed.get("email") or "").strip().lower() or None,
            city=(parsed.get("city") or "").strip()[:80],
            state=(parsed.get("state") or "").strip()[:80],
            address=(parsed.get("address") or "").strip()[:300],
            customer_type="business" if req_type == "commercial" else "homeowner",
            requirement_type=req_type,
            monthly_bill_inr=_opt_dec(parsed.get("monthly_bill_inr")),
            expected_capacity_kw=_opt_dec(parsed.get("expected_capacity_kw")),
            lead_source=parsed.get("lead_source") or "manual",
            status="new",
            campaign_id=cfg.default_campaign_id,
            assigned_to_id=cfg.default_assigned_to_id,
            notes=(parsed.get("notes") or "").strip(),
        )
        db.session.add(lead)
        db.session.flush()

        db.session.add(
            LeadActivity(
                company_id=company.id,
                lead_id=lead.id,
                activity_type="lead_created",
                summary=f"Captured via {PROVIDER_LABELS[provider]}" + (f" ({ext_id})" if ext_id else ""),
            )
        )
        cfg_locked = db.session.execute(
            lock_select(db.select(LeadIntegrationConfig).filter_by(id=cfg.id))
        ).scalar_one()
        cfg_locked.total_leads_received += 1
        cfg_locked.last_event_at = datetime.now(timezone.utc)

        _log_event(
            company_id=company.id,
            integration=cfg_locked,
            status="accepted",
            http_status=201,
            external_lead_id=ext_id,
            lead_id=lead.id,
            ip_hash=ip_h,
            payload_excerpt=_safe_excerpt(payload),
        )

    emit_workspace_event(str(company.id), "lead_created", f"New {PROVIDER_LABELS[provider]} lead", lead.customer_name)
    return {"status": "accepted", "leadId": str(lead.id)}, 201
