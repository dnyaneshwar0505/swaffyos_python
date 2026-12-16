import re

from swaffy.extensions import socketio


def _extract_csrf(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def test_end_to_end_mpa_routes_jwt_and_socketio(app, client):
    assert client.get("/").status_code == 200
    assert client.get("/login").status_code == 200
    signup_page = client.get("/signup")
    assert signup_page.status_code == 200
    assert client.get("/workspace").status_code == 302

    signup_csrf = _extract_csrf(signup_page.get_data(as_text=True))
    assert signup_csrf

    res = client.post(
        "/signup",
        data={
            "csrf_token": signup_csrf,
            "full_name": "Suyash Test",
            "email": "suyash@solarepc.in",
            "password": "StrongPassword123!",
            "confirm_password": "StrongPassword123!",
        },
    )
    assert res.status_code == 302
    assert res.headers["Location"].endswith("/onboarding")

    onb_html = client.get("/onboarding").get_data(as_text=True)
    jwt_csrf = _extract_csrf(onb_html)
    assert jwt_csrf

    res = client.post(
        "/onboarding",
        data={
            "csrf_token": jwt_csrf,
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
    assert res.headers["Location"].endswith("/workspace")

    for path in (
        "/workspace",
        "/workspace/team",
        "/leads",
        "/leads/new",
        "/surveys",
        "/calculator",
        "/settings/calculator",
        "/products",
        "/products/new",
        "/suppliers",
        "/suppliers/new",
        "/settings/quotations",
        "/quotations",
        "/quotations/new",
        "/projects",
        "/inventory",
        "/inventory/movements",
        "/inventory/warehouses",
    ):
        resp = client.get(path)
        assert resp.status_code == 200, f"Expected 200 for {path}, got {resp.status_code}"

    # Refresh CSRF token from workspace page after workspace switch cookie update
    ws_csrf = _extract_csrf(client.get("/workspace").get_data(as_text=True))
    calc_api = client.post(
        "/api/calculator/preview",
        json={"segment": "residential", "monthlyBillInr": 4800},
        headers={"X-CSRF-TOKEN": ws_csrf},
    )
    assert calc_api.status_code == 200
    sz = calc_api.get_json()["sizing"]
    assert sz["recommendedSystemKw"] == 2.75
    assert sz["estimatedPanelCount"] * sz["panelWattageW"] / 1000.0 == sz["actualDcCapacityKwp"]

    # Verify Socket.IO rejects unauthenticated connection cleanly
    sio_client = socketio.test_client(app)
    assert not sio_client.is_connected()
