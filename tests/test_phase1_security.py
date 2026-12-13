import re
from decimal import Decimal

import pytest

from swaffy.config import validate_prod_config
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.crm_svc import create_lead
from swaffy.services.quote_svc import (
    add_line_item,
    create_draft_quotation,
    generate_and_store_official_pdf,
    transition_quotation_status,
)
from swaffy.services.workspace_svc import (
    add_or_update_company_member,
    create_company_workspace,
    register_user,
)


def _extract_csrf(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def test_prod_config_rejects_missing_or_dev_secrets():
    with pytest.raises(RuntimeError):
        validate_prod_config({"SQLALCHEMY_DATABASE_URI": ""})
    with pytest.raises(RuntimeError):
        validate_prod_config(
            {
                "SQLALCHEMY_DATABASE_URI": "postgresql+psycopg://u:p@localhost/db",
                "SECRET_KEY": "dev-insecure-change-me-swaffy-solar-os-secret-key-0001",
                "JWT_SECRET_KEY": "x" * 40,
                "PUBLIC_IP_HASH_SECRET": "y" * 40,
            }
        )


def test_csrf_enforced_for_anonymous_and_authenticated_requests(app, client):
    # Anonymous signup/login POST without CSRF must return 403
    assert (
        client.post(
            "/signup",
            data={"full_name": "Test User", "email": "a@test.in", "password": "Password123!", "confirm_password": "Password123!"},
        ).status_code
        == 403
    )
    assert client.post("/login", data={"email": "a@test.in", "password": "Password123!"}).status_code == 403

    # Sign up with valid CSRF
    s_tok = _extract_csrf(client.get("/signup").get_data(as_text=True))
    res = client.post(
        "/signup",
        data={
            "csrf_token": s_tok,
            "full_name": "Auth User",
            "email": "auth@test.in",
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
    )
    assert res.status_code == 302

    # Authenticated POST without CSRF must return 403 (not silently redirect to /login)
    no_csrf = client.post(
        "/onboarding",
        data={
            "company_name": "NoCsrf Solar",
            "business_type": "both",
            "contact_email": "hi@nocsrf.in",
            "contact_phone": "9876543210",
            "full_name": "Auth User",
        },
    )
    assert no_csrf.status_code == 403

    # API JSON POST without X-CSRF-TOKEN returns 403 JSON
    api_no_csrf = client.post("/api/calculator/preview", json={"segment": "residential"})
    assert api_no_csrf.status_code == 403


def test_api_login_and_jwt_refresh(app, client):
    register_user(email="api@solar.in", password="Password123!", full_name="API User")
    login_res = client.post("/api/auth/login", json={"email": "api@solar.in", "password": "Password123!"})
    assert login_res.status_code == 200
    body = login_res.get_json()
    assert body["accessToken"]

    # Refresh token cookie/header works
    cookie = client.get_cookie("csrf_refresh_token")
    refresh_csrf = cookie.value if cookie else ""
    ref_res = client.post("/api/auth/refresh", headers={"X-CSRF-TOKEN": refresh_csrf})
    assert ref_res.status_code == 200
    assert ref_res.get_json()["accessToken"]


def test_assigned_only_quotation_and_dashboard_scoping(app, client):
    owner = register_user(email="owner@scope.in", password="Password123!", full_name="Owner")
    comp = create_company_workspace(
        owner=owner, company_name="Scope Solar", business_type="both", contact_email="o@scope.in", contact_phone="9876543210"
    )
    owner_ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "owner", "active")

    rep_m = add_or_update_company_member(
        ctx=owner_ctx, actor=owner, target_email="rep@scope.in", target_role="sales_executive", full_name="Sales Rep"
    )
    rep_user = rep_m.user
    rep_user.password_hash = owner.password_hash  # Same Password123! hash for test login

    # Owner creates a lead and an approved quotation with PDF
    lead = create_lead(ctx=owner_ctx, actor=owner, data={"customer_name": "Owner Private Lead", "phone": "9988776655", "requirement_type": "residential"})
    q = create_draft_quotation(
        ctx=owner_ctx,
        actor=owner,
        data={"title": "Owner Private Quote", "segment": "residential", "tax_mode": "intra_state_cgst_sgst", "system_capacity_kw": Decimal("3"), "customer_name": "Owner Private Lead", "lead_id": str(lead.id)},
    )
    add_line_item(ctx=owner_ctx, quotation=q, company_product=None, item_name="Panel", description="", hsn_code="8541", unit_of_measure="piece", quantity=Decimal("6"), unit_price_inr=Decimal("10000"), gst_rate_pct=Decimal("12"))
    transition_quotation_status(ctx=owner_ctx, actor=owner, quotation=q, target_status="in_review")
    transition_quotation_status(ctx=owner_ctx, actor=owner, quotation=q, target_status="approved")
    generate_and_store_official_pdf(ctx=owner_ctx, actor=owner, quotation=q)

    # Log in as sales_executive (only has read_assigned, not read_all)
    l_tok = _extract_csrf(client.get("/login").get_data(as_text=True))
    assert client.post("/login", data={"csrf_token": l_tok, "email": "rep@scope.in", "password": "Password123!"}).status_code == 302

    # Rep must NOT see owner's quotation or PDF
    q_detail = client.get(f"/quotations/{q.id}")
    assert q_detail.status_code == 302
    assert q_detail.headers["Location"].endswith("/quotations")
    assert client.get(f"/api/quotations/{q.id}/pdf").status_code == 404

    # Rep dashboard must show 0 leads and 0 quotations (not owner's counts)
    dash_html = client.get("/workspace").get_data(as_text=True)
    assert "Owner Private Lead" not in dash_html
    assert q.quotation_number not in dash_html
