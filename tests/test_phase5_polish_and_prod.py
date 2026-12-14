import io
import re
from decimal import Decimal

from alembic import command
from alembic.config import Config

from swaffy import create_app


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner(client, email="phase5@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Phase5 Owner",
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
            "company_name": "Phase5 Solar EPC",
            "business_type": "both",
            "contact_email": "ops@phase5.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Phase5 Owner",
        },
    ).status_code == 302
    return _csrf_cookie(client)


def test_phase5_inr_filter_offline_assets_and_error_handlers(app, client):
    f_inr = app.jinja_env.filters["inr"]
    assert f_inr(Decimal("123456.78")) == "₹1,23,456.78"
    assert f_inr(Decimal("1234567")) == "₹12,34,567.00"
    assert f_inr(Decimal("-5000")) == "-₹5,000.00"
    assert f_inr(None) == "-"

    # Login page renders purely local vendor assets (no CDN references)
    login_html = client.get("/login").get_data(as_text=True)
    assert "cdn.jsdelivr.net" not in login_html
    assert "/static/vendor/bootstrap/bootstrap.min.css" in login_html
    assert "/static/vendor/bootstrap-icons/bootstrap-icons.min.css" in login_html
    assert "/static/js/ui.js" in login_html

    for asset in (
        "/static/vendor/bootstrap/bootstrap.min.css",
        "/static/vendor/bootstrap/bootstrap.bundle.min.js",
        "/static/vendor/bootstrap-icons/bootstrap-icons.min.css",
        "/static/vendor/chartjs/chart.umd.min.js",
        "/static/vendor/socket.io/socket.io.min.js",
        "/static/js/ui.js",
    ):
        assert client.get(asset).status_code == 200

    # Global 404 HTML & JSON error handlers
    r404_html = client.get("/nonexistent-solar-page")
    assert r404_html.status_code == 404
    assert "Page Not Found" in r404_html.get_data(as_text=True)

    r404_json = client.get("/api/nonexistent-endpoint")
    assert r404_json.status_code == 404
    assert r404_json.get_json()["error"]


def test_phase5_list_pagination_and_confirmation_modal(app, client):
    csrf = _setup_owner(client)

    # Create 28 leads -> triggers 2 pages (25 + 3)
    for idx in range(28):
        assert client.post(
            "/leads/new",
            data={
                "csrf_token": csrf,
                "customer_name": f"Solar Lead {idx:02d}",
                "phone": f"980000{idx:04d}",
                "requirement_type": "residential",
                "monthly_bill_inr": "12345",
            },
        ).status_code == 302

    p1 = client.get("/leads?page=1").get_data(as_text=True)
    assert "Showing 25 of 28 (Page 1 of 2)" in p1
    assert "₹12,345.00" in p1
    assert "swaffyConfirmModal" in p1

    p2 = client.get("/leads?page=2").get_data(as_text=True)
    assert "Showing 3 of 28 (Page 2 of 2)" in p2


def test_phase5_postgresql_alembic_ddl_and_prod_app(monkeypatch):
    from swaffy import config as cfg_mod

    pg_url = "postgresql+psycopg://swaffyos:secret@127.0.0.1:5432/swaffyos"
    monkeypatch.setattr(cfg_mod.ProdConfig, "SQLALCHEMY_DATABASE_URI", pg_url)
    monkeypatch.setattr(cfg_mod.ProdConfig, "SECRET_KEY", "prod-test-secret-key-at-least-64-chars-long-0123456789abcdef012345")
    monkeypatch.setattr(cfg_mod.ProdConfig, "JWT_SECRET_KEY", "prod-test-jwt-secret-key-at-least-64-chars-0123456789abcdef012345")
    monkeypatch.setattr(cfg_mod.ProdConfig, "PUBLIC_IP_HASH_SECRET", "prod-test-ip-hash-secret-at-least-48-chars-0123456789abcdef")

    prod_app = create_app("production")
    assert prod_app.config["DEBUG"] is False
    assert "ProxyFix" in type(prod_app.wsgi_app).__name__

    buf = io.StringIO()
    with prod_app.app_context():
        cfg = Config("migrations/alembic.ini")
        cfg.set_main_option("script_location", "migrations")
        cfg.output_buffer = buf
        command.upgrade(cfg, "head", sql=True)

    ddl = buf.getvalue()
    assert "CREATE TABLE companies" in ddl
    assert "uq_company_single_active_owner" in ddl
    assert "CREATE TABLE invoices" in ddl
    assert "CREATE TABLE service_tickets" in ddl
    for child_tbl in (
        "invoice_line_items",
        "goods_receipt_serials",
        "supplier_bill_lines",
        "purchase_return_serials",
        "delivery_challan_serials",
        "sales_order_lines",
        "sales_return_serials",
        "company_service_counters",
    ):
        assert child_tbl in ddl


def test_phase5_prelogin_swaffy_3d_branding_vs_postlogin_client_branding(app, client):
    login_html = client.get("/login").get_data(as_text=True)
    assert "SWAFFY SOLAR OS" in login_html
    assert "static/brand/android-chrome-192x192.png" in login_html
    assert "static/css/auth3d.css" in login_html
    assert "static/js/auth3d.js" in login_html
    assert client.get("/static/brand/android-chrome-192x192.png").status_code == 200
    assert client.get("/static/brand/android-chrome-512x512.png").status_code == 200
    css_res = client.get("/static/css/auth3d.css")
    assert css_res.status_code == 200
    assert "login-glass-card" in css_res.get_data(as_text=True)
    assert client.get("/static/js/auth3d.js").status_code == 200

    home_html = client.get("/").get_data(as_text=True)
    assert "SWAFFY SOLAR OS" in home_html
    assert "static/brand/android-chrome-192x192.png" in home_html

    csrf = _setup_owner(client, "clientbrand@phase5.in")
    assert client.post(
        "/workspace/settings",
        data={
            "csrf_token": csrf,
            "name": "Helios Client Power",
            "business_type": "both",
            "contact_phone": "9876543210",
            "logo_url": "/static/uploads/client_helios.png",
        },
    ).status_code == 302
    ws_html = client.get("/workspace").get_data(as_text=True)
    assert "Helios Client Power" in ws_html
    assert "/static/uploads/client_helios.png" in ws_html
    assert "SWAFFY SOLAR OS" not in ws_html

    # Upload logo directly via local file multipart form on /workspace/settings
    import base64
    import io
    import shutil
    from pathlib import Path
    png_1x1 = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
    )
    up_res = client.post(
        "/workspace/settings",
        data={
            "csrf_token": csrf,
            "name": "Helios Client Power",
            "business_type": "both",
            "contact_phone": "9876543210",
            "logo_file": (io.BytesIO(png_1x1), "helios_local.png"),
        },
        content_type="multipart/form-data",
    )
    assert up_res.status_code == 302
    ws_html2 = client.get("/workspace").get_data(as_text=True)
    assert "/static/uploads/stationery/" in ws_html2
    with app.app_context():
        from swaffy.extensions import db
        from swaffy.models import Company
        comp = db.session.query(Company).filter_by(name="Helios Client Power").first()
        upload_dir = Path(app.root_path).parent / "static" / "uploads" / "stationery" / str(comp.id)
        if upload_dir.exists():
            shutil.rmtree(upload_dir, ignore_errors=True)


def test_phase5_all_nav_routes_render_cleanly_with_balanced_sidebar(app, client):
    _setup_owner(client, "navcheck@phase5.in")
    ws_html = client.get("/workspace").get_data(as_text=True)
    hrefs = sorted(set(re.findall(r'"href":\s*"([^"]+)"', ws_html)))
    assert len(hrefs) >= 20
    for href in hrefs:
        res = client.get(href)
        assert res.status_code == 200, f"{href} failed with {res.status_code}"
        body = res.get_data(as_text=True)
        if href == "/select-portal":
            assert 'id="orbitalHub"' in body
            continue
        assert 'id="workspace-sidebar"' in body
        assert 'id="swaffyAccordionNav"' in body
        assert 'id="quickPortalWidget"' in body
        assert body.count('class="swaffy-acc-group') == body.count('data-acc-panel=')

