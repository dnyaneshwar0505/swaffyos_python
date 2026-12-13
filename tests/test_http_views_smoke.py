import pytest
from django.test import Client


@pytest.mark.django_db
def test_end_to_end_html_views_and_auth_flow():
    client = Client()

    assert client.get("/").status_code == 200
    assert client.get("/login/").status_code == 200
    assert client.get("/signup/").status_code == 200
    assert client.get("/workspace/").status_code == 302  # Redirects unauthenticated user

    # Sign up -> onboarding -> workspace
    res = client.post(
        "/signup/",
        {
            "full_name": "Suyash Test",
            "email": "suyash@solarepc.in",
            "password": "StrongPassword123!",
            "confirm_password": "StrongPassword123!",
        },
    )
    assert res.status_code == 302
    assert res.url == "/onboarding/"

    res = client.post(
        "/onboarding/",
        {
            "company_name": "Swaffy Solar Pune",
            "business_type": "both",
            "company_slug": "swaffy-pune",
            "contact_email": "hello@solarepc.in",
            "contact_phone": "+91 9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Suyash Test",
            "owner_phone": "",
        },
    )
    assert res.status_code == 302
    assert res.url == "/workspace/"

    for path in (
        "/workspace/",
        "/workspace/team/",
        "/leads/",
        "/leads/new/",
        "/surveys/",
        "/calculator/",
        "/settings/calculator/",
        "/products/",
        "/products/new/",
        "/suppliers/",
        "/suppliers/new/",
        "/settings/quotations/",
        "/quotations/",
        "/quotations/new/",
        "/projects/",
        "/inventory/",
        "/inventory/movements/",
        "/inventory/warehouses/",
    ):
        resp = client.get(path)
        assert resp.status_code == 200, f"Expected 200 for {path}, got {resp.status_code}"

    calc_api = client.post(
        "/api/calculator/preview/",
        data='{"segment":"residential","monthlyBillInr":4800}',
        content_type="application/json",
    )
    assert calc_api.status_code == 200
    assert calc_api.json()["sizing"]["recommendedSystemKw"] == 5.0
