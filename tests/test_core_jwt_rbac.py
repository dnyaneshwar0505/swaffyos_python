import pytest

from swaffy.extensions import db
from swaffy.models import CompanyMembership
from swaffy.security import (
    AuthorizationError,
    WorkspaceAuthorizationContext,
    can_manage_target_role,
    has_permission,
    require_active_workspace_permission,
    verify_password,
)
from swaffy.services.workspace_svc import (
    WorkspaceServiceError,
    add_or_update_company_member,
    create_company_workspace,
    register_user,
)


def test_workspace_creation_slug_collision_and_argon2(app):
    owner = register_user(email="owner@sunindia.in", password="Password123!", full_name="Owner One")
    assert verify_password(owner.password_hash, "Password123!")

    c1 = create_company_workspace(
        owner=owner, company_name="SunIndia Solar", business_type="both", contact_email="a@sun.in", contact_phone="+91 9876543210"
    )
    c2 = create_company_workspace(
        owner=owner, company_name="SunIndia Solar", business_type="residential", contact_email="b@sun.in", contact_phone="+91 9876543211"
    )
    assert c1.slug == "sunindia-solar"
    assert c2.slug.startswith("sunindia-solar-")
    assert db.session.query(CompanyMembership).filter_by(company_id=c1.id, user_id=owner.id, role="owner", status="active").first()


def test_rbac_role_boundaries_and_admin_restrictions(app):
    assert has_permission("owner", "company:transfer_ownership")
    assert not has_permission("company_admin", "company:transfer_ownership")
    assert not has_permission("sales_executive", "products:view_cost")
    assert can_manage_target_role("owner", "company_admin")
    assert not can_manage_target_role("company_admin", "company_admin")

    owner = register_user(email="o@acme.in", password="Password123!", full_name="Owner")
    comp = create_company_workspace(
        owner=owner, company_name="Acme Solar", business_type="both", contact_email="hi@acme.in", contact_phone="9876543210"
    )
    admin_ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "company_admin", "active")
    with pytest.raises(WorkspaceServiceError):
        add_or_update_company_member(ctx=admin_ctx, actor=owner, target_email="x@acme.in", target_role="company_admin")

    with pytest.raises(AuthorizationError):
        require_active_workspace_permission(
            WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "sales_executive", "active"),
            "quotations:approve",
        )


def test_onboarding_wizard_mandatory_skip_and_logo_upload(app, client):
    import base64
    import io
    import re
    import shutil
    from pathlib import Path
    from swaffy.models import BrandingPreset, Company, CompanyBusinessProfile, CompanyFinancialProfile, SystemSetting

    def _csrf(html: str) -> str:
        m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
        return m.group(1) if m else ""

    png_1x1 = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )

    # User 1: Signup -> lands on 3-step onboarding -> skips optional logo/GST/bank
    s_csrf = _csrf(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Skip User",
            "email": "skip@solar.in",
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
        follow_redirects=False,
    ).status_code == 302

    ob_html = client.get("/onboarding").get_data(as_text=True)
    for token in (
        'id="onboardingWizardForm"',
        'id="obStep1"',
        'id="obStep2"',
        'id="obStep3"',
        'id="obLogoFile"',
        'id="btnObStep2Skip"',
        'id="btnObStep3Skip"',
        "onboarding.js",
    ):
        assert token in ob_html

    ob_csrf = _csrf(ob_html)
    assert client.post(
        "/onboarding",
        data={
            "csrf_token": ob_csrf,
            "company_name": "QuickStart Solar",
            "business_type": "residential",
            "contact_email": "ops@quickstart.in",
            "contact_phone": "9876543210",
            "full_name": "Skip User",
        },
        follow_redirects=False,
    ).status_code == 302

    ws_html = client.get("/workspace").get_data(as_text=True)
    assert "Complete Your Company Setup (1/4)" in ws_html
    assert "Upload Company Logo" in ws_html

    # User 2: Full setup with Logo Upload, Emerald accent color, GSTIN & Bank
    c2 = app.test_client()
    s2 = _csrf(c2.get("/signup").get_data(as_text=True))
    assert c2.post(
        "/signup",
        data={
            "csrf_token": s2,
            "full_name": "Full User",
            "email": "full@solar.in",
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
        follow_redirects=False,
    ).status_code == 302

    ob2 = _csrf(c2.get("/onboarding").get_data(as_text=True))
    res2 = c2.post(
        "/onboarding",
        data={
            "csrf_token": ob2,
            "company_name": "SunCraft EPC",
            "business_type": "both",
            "contact_email": "hello@suncraft.in",
            "contact_phone": "9123456780",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Full User",
            "tagline": "CLEAN ENERGY INFRA",
            "accent_color": "#0f766e",
            "legal_name": "SunCraft Energy Pvt Ltd",
            "gstin": "27AABCS1234F1Z5",
            "pan": "AABCS1234F",
            "registered_address": "Plot 9, Baner",
            "pin_code": "411045",
            "bank_name": "HDFC Bank",
            "account_number": "502000123456",
            "ifsc": "HDFC0000123",
            "upi_vpa": "suncraft@hdfcbank",
            "logo_file": (io.BytesIO(png_1x1), "logo.png"),
        },
        content_type="multipart/form-data",
        follow_redirects=False,
    )
    assert res2.status_code == 302

    with app.app_context():
        comp = db.session.query(Company).filter_by(name="SunCraft EPC").first()
        assert comp is not None
        cid = comp.id
        cid_str = str(cid)

    upload_dir = Path(app.root_path).parent / "static" / "uploads" / "stationery" / cid_str
    try:
        with app.app_context():
            comp = db.session.get(Company, cid)
            bp = db.session.get(CompanyBusinessProfile, cid)
            fp = db.session.get(CompanyFinancialProfile, cid)
            preset = db.session.query(BrandingPreset).filter_by(company_id=cid, is_default=True).first()
            lh = db.session.query(SystemSetting).filter_by(company_id=cid, setting_key="letterhead_config").first()

            assert comp.logo_url.startswith(f"/static/uploads/stationery/{cid_str}/logo_")
            assert bp.legal_name == "SunCraft Energy Pvt Ltd"
            assert bp.gstin == "27AABCS1234F1Z5"
            assert bp.primary_color == "#0f766e"
            assert bp.logo_url == comp.logo_url
            assert fp.pan == "AABCS1234F"
            assert fp.bank_account_number == "502000123456"
            assert preset is not None and preset.accent_color == "#0f766e" and preset.logo_url == comp.logo_url
            assert lh is not None and lh.setting_value["upi_vpa"] == "suncraft@hdfcbank"

        # Complete setup hides incomplete checklist banner on Dashboard
        ws2_html = c2.get("/workspace").get_data(as_text=True)
        assert "Complete Your Company Setup" not in ws2_html
    finally:
        if upload_dir.exists():
            shutil.rmtree(upload_dir, ignore_errors=True)


def test_signup_with_stale_jwt_cookie_does_not_403(app, client):
    import re
    from flask_jwt_extended import create_access_token

    s_csrf = re.search(r'name="csrf_token"\s+value="([^"]+)"', client.get("/signup").get_data(as_text=True)).group(1)
    # Simulate a leftover access_token_cookie from another session/app on the same host
    with app.app_context():
        stale_jwt = create_access_token(identity="00000000-0000-0000-0000-000000000001")
    client.set_cookie("access_token_cookie", stale_jwt)

    res = client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Fresh Signup",
            "email": "stale_cookie_signup@solar.in",
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
        follow_redirects=False,
    )
    assert res.status_code == 302
    assert res.headers["Location"].endswith("/onboarding")
    ob = client.get("/onboarding", follow_redirects=False)
    assert ob.status_code == 200
