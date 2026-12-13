import hashlib
import hmac
import json
import re
import uuid

from swaffy.extensions import db
from swaffy.models import Campaign, Company, Lead, LeadIntegrationConfig, LeadIntegrationEvent


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner(client, email="integ@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Integ Owner",
            "email": email,
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
    ).status_code == 302
    ob_csrf = _csrf_form(client.get("/onboarding").get_data(as_text=True))
    assert client.post(
        "/onboarding",
        data={
            "csrf_token": ob_csrf,
            "company_name": "Integ Solar EPC",
            "business_type": "both",
            "contact_email": "ops@integ.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Integ Owner",
        },
    ).status_code == 302
    return _csrf_cookie(client)


def _extract_code(html: str, prefix: str) -> str:
    m = re.search(rf"({re.escape(prefix)}[A-Za-z0-9_-]{{16,}})", html)
    return m.group(1) if m else ""


def test_google_ads_webhook_config_lock_and_dedup(app, client):
    csrf = _setup_owner(client)

    with app.app_context():
        slug = db.session.query(Company).first().slug

    # Check guide renders cleanly & no redundant segment selector
    g_page = client.get("/leads/integrations?provider=google_ads")
    assert g_page.status_code == 200
    g_html = g_page.get_data(as_text=True)
    assert f"/api/integrations/leads/{slug}/google" in g_html
    assert 'name="default_requirement_type"' not in g_html

    # Rotate Google Ads API key (stored encrypted, not shown as one-time banner)
    rot_res = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "rotate_secrets"},
        follow_redirects=True,
    ).get_data(as_text=True)
    assert "encrypted and saved" in rot_res

    # Wrong password cannot view secrets; valid account password decrypts key
    bad_rev = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "reveal_secrets", "confirm_password": "WrongPassword!"},
    ).get_data(as_text=True)
    assert "Account password verification failed" in bad_rev
    assert _extract_code(bad_rev, "swfy_int_") == ""

    rev_html = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "reveal_secrets", "confirm_password": "Password123!"},
    ).get_data(as_text=True)
    api_key = _extract_code(rev_html, "swfy_int_")
    assert api_key

    assert client.post(
        "/leads/integrations",
        data={
            "csrf_token": csrf,
            "provider": "google_ads",
            "action": "save_config",
            "display_name": "Google Search Ads",
            "is_enabled": "on",
            "default_requirement_type": "residential",
        },
    ).status_code == 302

    # Lock config -> edits and key rotation blocked until unlocked
    assert client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "lock", "lock_reason": "Production lock"},
    ).status_code == 302

    locked_edit = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "save_config", "display_name": "Hacked"},
        follow_redirects=True,
    ).get_data(as_text=True)
    assert "LOCKED" in locked_edit
    with app.app_context():
        cfg = db.session.query(LeadIntegrationConfig).filter_by(provider="google_ads").one()
        assert cfg.is_locked is True
        assert cfg.display_name == "Google Search Ads"
        assert cfg.api_key_enc.startswith("v1:")
        assert api_key not in cfg.api_key_enc
        assert api_key not in cfg.api_key_hash  # Stored as SHA-256 hash + encrypted v1 blob

    # Google Ads ingestion rejects bad key (401)
    bad = client.post(
        f"/api/integrations/leads/{slug}/google",
        json={"lead_id": "gads-1", "google_key": "wrong-key", "user_column_data": []},
    )
    assert bad.status_code == 401

    # Valid Google Ads payload creates Lead (201), duplicate lead_id returns 200 duplicate
    payload = {
        "lead_id": "gads-1001",
        "google_key": api_key,
        "campaign_id": 9988,
        "user_column_data": [
            {"column_id": "FULL_NAME", "string_value": "Aarav Mehta"},
            {"column_id": "PHONE_NUMBER", "string_value": "+919820012345"},
            {"column_id": "EMAIL", "string_value": "aarav@example.com"},
            {"column_id": "CITY", "string_value": "Pune"},
        ],
    }
    ok = client.post(f"/api/integrations/leads/{slug}/google", json=payload)
    assert ok.status_code == 201
    dup = client.post(f"/api/integrations/leads/{slug}/google", json=payload)
    assert dup.status_code == 200
    assert dup.get_json()["status"] == "duplicate"

    with app.app_context():
        assert db.session.query(Lead).count() == 1
        lead = db.session.query(Lead).first()
        assert lead.customer_name == "Aarav Mehta"
        assert lead.lead_source == "advertisement"

    # Unlock allows modification
    assert client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "unlock"},
    ).status_code == 302
    assert client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "google_ads", "action": "save_config", "display_name": "Google Updated", "is_enabled": "on"},
    ).status_code == 302
    with app.app_context():
        assert db.session.query(LeadIntegrationConfig).filter_by(provider="google_ads").one().display_name == "Google Updated"


def test_meta_challenge_hmac_and_justdial_allowlist(app, client):
    csrf = _setup_owner(client, email="meta_jd@solar.in")

    # Create Campaign for attribution
    assert client.post(
        "/marketing",
        data={"csrf_token": csrf, "action": "create", "name": "Meta Diwali Solar", "channel": "meta_ads", "status": "active"},
    ).status_code == 302
    with app.app_context():
        slug = db.session.query(Company).first().slug
        camp_id = str(db.session.query(Campaign).first().id)

    # 1. Meta Lead Ads: rotate verify token + view with password + configure App ID, Page ID, Page Token, App Secret
    client.post("/leads/integrations", data={"csrf_token": csrf, "provider": "meta_lead_ads", "action": "rotate_secrets"})
    rev_meta = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "meta_lead_ads", "action": "reveal_secrets", "confirm_password": "Password123!"},
    ).get_data(as_text=True)
    vfy_token = _extract_code(rev_meta, "swfy_vfy_")
    assert vfy_token

    app_secret = "meta-super-secret-app-key-9876"
    assert client.post(
        "/leads/integrations",
        data={
            "csrf_token": csrf,
            "provider": "meta_lead_ads",
            "action": "save_config",
            "is_enabled": "on",
            "require_hmac": "on",
            "meta_app_id": "1234567890",
            "meta_page_id": "9988776655",
            "meta_page_token": "EAA_test_page_token_12345",
            "signing_secret": app_secret,
            "default_campaign_id": camp_id,
        },
    ).status_code == 302

    with app.app_context():
        m_cfg = db.session.query(LeadIntegrationConfig).filter_by(provider="meta_lead_ads").one()
        assert m_cfg.meta_app_id == "1234567890"
        assert m_cfg.meta_page_id == "9988776655"
        assert m_cfg.signing_secret_enc.startswith("v1:")
        assert m_cfg.meta_page_token_enc.startswith("v1:")
        assert app_secret not in m_cfg.signing_secret_enc

    # Meta GET Challenge
    assert client.get(
        f"/api/integrations/leads/{slug}/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345"
    ).status_code == 403
    chal = client.get(
        f"/api/integrations/leads/{slug}/meta?hub.mode=subscribe&hub.verify_token={vfy_token}&hub.challenge=991122"
    )
    assert chal.status_code == 200
    assert chal.get_data(as_text=True) == "991122"

    # Meta POST HMAC-SHA256 + Page ID verification
    meta_body = json.dumps(
        {
            "entry": [
                {
                    "id": "9988776655",
                    "changes": [
                        {
                            "field": "leadgen",
                            "value": {
                                "leadgen_id": "meta-777",
                                "page_id": "9988776655",
                                "form_id": "frm-solar",
                                "field_data": [
                                    {"name": "full_name", "values": ["Priya Nair"]},
                                    {"name": "phone_number", "values": ["+919811199988"]},
                                    {"name": "city", "values": ["Mumbai"]},
                                ],
                            },
                        }
                    ],
                }
            ]
        }
    ).encode("utf-8")

    # Wrong page_id rejected even with valid HMAC
    wrong_page_body = json.dumps({"entry": [{"id": "00000", "changes": [{"field": "leadgen", "value": {"leadgen_id": "meta-x", "page_id": "00000"}}]}]}).encode("utf-8")
    wrong_page_sig = "sha256=" + hmac.new(app_secret.encode("utf-8"), wrong_page_body, hashlib.sha256).hexdigest()
    assert client.post(
        f"/api/integrations/leads/{slug}/meta",
        data=wrong_page_body,
        content_type="application/json",
        headers={"X-Hub-Signature-256": wrong_page_sig},
    ).status_code == 403

    # Missing/wrong signature -> 401
    assert client.post(
        f"/api/integrations/leads/{slug}/meta",
        data=meta_body,
        content_type="application/json",
        headers={"X-Hub-Signature-256": "sha256=deadbeef"},
    ).status_code == 401

    sig = "sha256=" + hmac.new(app_secret.encode("utf-8"), meta_body, hashlib.sha256).hexdigest()
    meta_ok = client.post(
        f"/api/integrations/leads/{slug}/meta",
        data=meta_body,
        content_type="application/json",
        headers={"X-Hub-Signature-256": sig},
    )
    assert meta_ok.status_code == 201

    with app.app_context():
        meta_lead = db.session.query(Lead).filter_by(customer_name="Priya Nair").one()
        assert str(meta_lead.campaign_id) == camp_id
        assert meta_lead.lead_source == "social_media"

    # 2. Justdial Webhook with IP Allowlist (reveal token via password)
    client.post("/leads/integrations", data={"csrf_token": csrf, "provider": "justdial", "action": "rotate_secrets"})
    rev_jd = client.post(
        "/leads/integrations",
        data={"csrf_token": csrf, "provider": "justdial", "action": "reveal_secrets", "confirm_password": "Password123!"},
    ).get_data(as_text=True)
    jd_key = _extract_code(rev_jd, "swfy_int_")

    assert client.post(
        "/leads/integrations",
        data={
            "csrf_token": csrf,
            "provider": "justdial",
            "action": "save_config",
            "is_enabled": "on",
            "ip_allowlist": "203.0.113.0/24",
        },
    ).status_code == 302

    # Unlisted IP blocked (403)
    assert client.post(
        f"/api/integrations/leads/{slug}/justdial?token={jd_key}",
        json={"leadid": "JD-1", "name": "Blocked Test", "mobile": "9822334455"},
        environ_base={"REMOTE_ADDR": "198.51.100.5"},
    ).status_code == 403

    # Allowlisted IP accepted (201)
    jd_ok = client.post(
        f"/api/integrations/leads/{slug}/justdial?token={jd_key}",
        json={"leadid": "JD-999", "name": "Suresh Kale", "mobile": "9822334455", "city": "Nagpur", "area": "Dharampeth"},
        environ_base={"REMOTE_ADDR": "203.0.113.42"},
    )
    assert jd_ok.status_code == 201

    with app.app_context():
        assert db.session.query(Lead).filter_by(customer_name="Suresh Kale").first() is not None
        assert db.session.query(LeadIntegrationEvent).filter_by(provider="justdial", status="accepted").count() == 1


def test_white_label_branding_provider_minimal_fields_and_tenant_isolation(app):
    client_a = app.test_client()
    client_b = app.test_client()

    csrf_a = _setup_owner(client_a, email="compa@sunpeak.in")
    # Customize Company A white-label name, logo, and primary accent color
    assert client_a.post(
        "/workspace/settings",
        data={
            "csrf_token": csrf_a,
            "action": "update_workspace",
            "name": "SunPeak Energy",
            "business_type": "both",
            "contact_email": "hi@sunpeak.in",
            "contact_phone": "9811111111",
            "logo_url": "https://cdn.example.com/sunpeak.png",
            "primary_color": "#e11d48",
        },
    ).status_code == 302

    # Google Ads page shows SunPeak white-label branding and omits IP allowlist / HMAC secret fields
    g_html = client_a.get("/leads/integrations?provider=google_ads").get_data(as_text=True)
    assert "SunPeak Energy" in g_html
    assert "--swaffy-primary: #e11d48" in g_html
    assert "SWAFFY SOLAR OS" not in g_html
    assert 'name="ip_allowlist"' not in g_html
    assert 'name="signing_secret"' not in g_html

    # Meta Ads page omits IP allowlist and shows Meta App ID, Page ID, Page Token, App Secret, Verify Token
    m_html = client_a.get("/leads/integrations?provider=meta_lead_ads").get_data(as_text=True)
    assert 'name="ip_allowlist"' not in m_html
    assert 'name="meta_app_id"' in m_html
    assert 'name="meta_page_id"' in m_html
    assert 'name="meta_page_token"' in m_html
    assert 'name="signing_secret"' in m_html
    assert "Verify Token" in m_html

    # Create a Campaign inside Company A
    assert client_a.post(
        "/marketing",
        data={"csrf_token": csrf_a, "action": "create", "name": "SunPeak Private Campaign", "channel": "google_ads"},
    ).status_code == 302
    with app.app_context():
        camp_a = db.session.query(Campaign).filter_by(name="SunPeak Private Campaign").one()
        camp_a_id = str(camp_a.id)

    # Company B cannot reference Company A's campaign_id in Lead or Integration Config
    csrf_b = _setup_owner(client_b, email="compb@greengrid.in")
    b_html = client_b.get("/leads/integrations?provider=google_ads").get_data(as_text=True)
    assert "SunPeak Energy" not in b_html
    assert "SunPeak Private Campaign" not in b_html

    cross_integ = client_b.post(
        "/leads/integrations",
        data={
            "csrf_token": csrf_b,
            "provider": "google_ads",
            "action": "save_config",
            "is_enabled": "on",
            "default_campaign_id": camp_a_id,
        },
        follow_redirects=True,
    ).get_data(as_text=True)
    assert "does not belong to this workspace" in cross_integ
