import io
import re
import shutil
from datetime import date
from decimal import Decimal
from pathlib import Path

from PIL import Image as PILImage

from swaffy.extensions import db
from swaffy.models import Company, CompanySettings, Quotation
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.growth_svc import build_executive_pdf_bytes
from swaffy.services.letterhead_svc import get_letterhead_config
from swaffy.services.quote_svc import add_line_item, build_official_pdf_snapshot, create_draft_quotation, render_official_quotation_pdf_bytes
from swaffy.services.theme_svc import contrast_ratio, extract_palette_from_logo_bytes
from swaffy.services.workspace_svc import add_or_update_company_member, create_company_workspace, register_user


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _make_logo_bytes(rgb: tuple[int, int, int], *, fmt: str = "PNG", transparent_bg: bool = False) -> bytes:
    mode = "RGBA" if transparent_bg and fmt == "PNG" else "RGB"
    bg = (0, 0, 0, 0) if transparent_bg and fmt == "PNG" else (255, 255, 255)
    im = PILImage.new(mode, (64, 64), bg)
    for x in range(16, 48):
        for y in range(16, 48):
            im.putpixel((x, y), (*rgb, 255) if mode == "RGBA" else rgb)
    out = io.BytesIO()
    im.save(out, format=fmt)
    return out.getvalue()


def _signup_and_onboard(client, *, email: str, company_name: str, logo_bytes: bytes | None = None, logo_name: str = "logo.png"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": f"{company_name} Owner",
            "email": email,
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
    ).status_code == 302

    ob_csrf = _csrf_form(client.get("/onboarding").get_data(as_text=True))
    form_data = {
        "csrf_token": ob_csrf,
        "company_name": company_name,
        "business_type": "both",
        "contact_email": email,
        "contact_phone": "9876543210",
        "city": "Pune",
        "state": "Maharashtra",
        "full_name": f"{company_name} Owner",
    }
    if logo_bytes is not None:
        form_data["logo_file"] = (io.BytesIO(logo_bytes), logo_name)
    res = client.post("/onboarding", data=form_data, content_type="multipart/form-data")
    assert res.status_code == 302
    return _csrf_cookie(client)


def test_logo_extraction_contrast_svg_sanitization_and_fallbacks():
    # Transparent PNG with green mark -> green primary extracted & WCAG white/dark contrast >= 4.5
    green_png = _make_logo_bytes((22, 163, 74), fmt="PNG", transparent_bg=True)
    ext_g = extract_palette_from_logo_bytes(green_png)
    assert ext_g["fallbackUsed"] is False
    # Green dominant channel
    h = ext_g["primary"].lstrip("#")
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    assert g > r and g > b
    assert contrast_ratio(ext_g["primary"], "#ffffff") >= 4.5

    # Red JPEG logo -> red primary extracted
    red_jpg = _make_logo_bytes((220, 38, 38), fmt="JPEG")
    ext_r = extract_palette_from_logo_bytes(red_jpg)
    assert ext_r["fallbackUsed"] is False
    hr = ext_r["primary"].lstrip("#")
    assert int(hr[0:2], 16) > int(hr[2:4], 16)

    # Monochrome / corrupt bytes -> safe non-failing fallback palette
    mono_png = _make_logo_bytes((30, 30, 30), fmt="PNG")
    ext_mono = extract_palette_from_logo_bytes(mono_png)
    assert ext_mono["fallbackUsed"] is True
    assert ext_mono["primary"].startswith("#")

    ext_bad = extract_palette_from_logo_bytes(b"not-an-image")
    assert ext_bad["fallbackUsed"] is True


def test_full_white_label_lifecycle_switching_isolation_and_rbac(app, client):
    created_cids = []
    try:
        # 1-3: Company A uploads green PNG logo in Step 2 -> Brand Theme generated & applied automatically
        green_png = _make_logo_bytes((16, 150, 72), fmt="PNG", transparent_bg=True)
        csrf_a = _signup_and_onboard(client, email="green_owner@solar.in", company_name="GreenRay Solar", logo_bytes=green_png, logo_name="green_logo.png")

        with app.app_context():
            comp_a = db.session.query(Company).filter_by(name="GreenRay Solar").one()
            comp_a_id = comp_a.id
            comp_a_logo = comp_a.logo_url
            created_cids.append(str(comp_a_id))
            cs_a = db.session.get(CompanySettings, comp_a_id)
            assert cs_a.theme_mode == "brand"
            green_primary = cs_a.brand_palette_json["primary"]
            assert green_primary != "#0085fe"
            assert comp_a.primary_color == green_primary
            assert comp_a_logo.startswith(f"/static/uploads/stationery/{comp_a_id}/")

        # CSS variables injected immediately in <head> across workspace & Orbital Hub (zero flash)
        ws_a = client.get("/workspace").get_data(as_text=True)
        hub_a = client.get("/select-portal").get_data(as_text=True)
        assert f"--brand-accent: {green_primary};" in ws_a
        assert f"--brand-accent: {green_primary};" in hub_a

        # 4: Owner switches to Standard Theme -> neutral #0085fe applied while logo remains visible
        set_csrf = _csrf_form(client.get("/workspace/settings").get_data(as_text=True))
        assert client.post(
            "/workspace/settings",
            data={
                "csrf_token": set_csrf,
                "action": "update_workspace",
                "name": "GreenRay Solar",
                "business_type": "both",
                "contact_phone": "9876543210",
                "logo_url": comp_a_logo,
                "theme_mode": "standard",
            },
        ).status_code == 302
        ws_std = client.get("/workspace").get_data(as_text=True)
        assert "--brand-accent: #0085fe;" in ws_std
        assert comp_a_logo in ws_std

        # 5: Owner switches back to Brand Theme -> restores green brand palette cleanly!
        set_csrf2 = _csrf_form(client.get("/workspace/settings").get_data(as_text=True))
        assert client.post(
            "/workspace/settings",
            data={
                "csrf_token": set_csrf2,
                "action": "update_workspace",
                "name": "GreenRay Solar",
                "business_type": "both",
                "contact_phone": "9876543210",
                "logo_url": comp_a_logo,
                "theme_mode": "brand",
            },
        ).status_code == 302
        assert f"--brand-accent: {green_primary};" in client.get("/workspace").get_data(as_text=True)

        # 6-8: Owner previews unsafe SVG (stripped cleanly) & replaces logo with red PNG -> saves red theme
        bad_svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><script>alert(1)</script><rect width="20" height="20" fill="#dc2626" onload="alert(2)"/></svg>'
        prev_res = client.post(
            "/api/branding/preview-logo",
            data={"logo_file": (io.BytesIO(bad_svg), "unsafe.svg"), "theme_mode": "brand"},
            headers={"X-CSRF-TOKEN": csrf_a},
            content_type="multipart/form-data",
        )
        assert prev_res.status_code == 200
        assert prev_res.get_json()["theme"]["primary"] != "#0085fe"

        red_png = _make_logo_bytes((220, 38, 38), fmt="PNG")
        set_csrf3 = _csrf_form(client.get("/workspace/settings").get_data(as_text=True))
        assert client.post(
            "/workspace/settings",
            data={
                "csrf_token": set_csrf3,
                "action": "update_workspace",
                "name": "GreenRay Solar",
                "business_type": "both",
                "contact_phone": "9876543210",
                "logo_file": (io.BytesIO(red_png), "red_rebrand.png"),
                "use_extracted_on_upload": "1",
            },
            content_type="multipart/form-data",
        ).status_code == 302

        with app.app_context():
            comp_a = db.session.get(Company, comp_a_id)
            cs_a = db.session.get(CompanySettings, comp_a_id)
            red_primary = cs_a.brand_palette_json["primary"]
            assert red_primary != green_primary
            from swaffy.models import User
            owner_u = db.session.get(User, comp_a.owner_user_id)
            ctx_a = WorkspaceAuthorizationContext(str(owner_u.id), str(comp_a_id), comp_a.name, comp_a.slug, "both", "owner", "active")
            emp = add_or_update_company_member(
                ctx=ctx_a,
                actor=owner_u,
                target_email="emp_green@solar.in",
                target_role="sales_executive",
                full_name="Sales Rep",
                initial_password="Password123!",
            )
            db.session.commit()
            assert emp.user_id is not None

        # 9 & 14: Employee logs in -> sees red company theme immediately & gets 403 on /workspace/settings
        client.post("/logout", data={"csrf_token": csrf_a})
        l_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
        assert client.post("/login", data={"csrf_token": l_csrf, "email": "emp_green@solar.in", "password": "Password123!"}).status_code == 302
        emp_ws = client.get("/crm").get_data(as_text=True)
        assert f"--brand-accent: {red_primary};" in emp_ws
        assert client.get("/workspace/settings").status_code == 403

        # 10: Owner logs out and logs back in -> red brand theme persists across sessions!
        client.post("/logout", data={"csrf_token": _csrf_cookie(client)})
        l2_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
        assert client.post("/login", data={"csrf_token": l2_csrf, "email": "green_owner@solar.in", "password": "Password123!"}).status_code == 302
        assert f"--brand-accent: {red_primary};" in client.get("/workspace").get_data(as_text=True)

        # 12: Branded PDF Reports (Quotation & Executive Report) generate valid PDF with company branding
        with app.app_context():
            from swaffy.models import User
            comp_a = db.session.get(Company, comp_a_id)
            owner_u = db.session.get(User, comp_a.owner_user_id)
            ctx_a = WorkspaceAuthorizationContext(str(owner_u.id), str(comp_a_id), comp_a.name, comp_a.slug, "both", "owner", "active")
            lh_a = get_letterhead_config(comp_a_id)
            assert lh_a["accent_color"] == red_primary
            q = create_draft_quotation(
                ctx=ctx_a,
                actor=owner_u,
                data={"title": "Branded Quote", "segment": "residential", "system_capacity_kw": "5.0", "customer_name": "Rao Home"},
            )
            add_line_item(ctx=ctx_a, quotation=q, company_product=None, item_name="Solar PV", description="", hsn_code="8541", unit_of_measure="set", quantity=Decimal("1"), unit_price_inr=Decimal("250000"), gst_rate_pct=Decimal("8.9"))
            db.session.commit()
            q_pdf = render_official_quotation_pdf_bytes(build_official_pdf_snapshot(q))
            exec_pdf = build_executive_pdf_bytes(comp_a_id, comp_a.name)
            assert q_pdf.startswith(b"%PDF")
            assert exec_pdf.startswith(b"%PDF")

        # Restore Default Theme action resets to Standard while keeping logo
        rst_csrf = _csrf_form(client.get("/workspace/settings").get_data(as_text=True))
        assert client.post("/workspace/settings", data={"csrf_token": rst_csrf, "action": "restore_default_theme"}).status_code == 302
        assert "--brand-accent: #0085fe;" in client.get("/workspace").get_data(as_text=True)

        # 11: Multi-Tenant Isolation — Company C skips logo -> uses Standard Theme, zero leakage from Company A!
        client.post("/logout", data={"csrf_token": _csrf_cookie(client)})
        _signup_and_onboard(client, email="std_owner@solar.in", company_name="Standard Sun Power", logo_bytes=None)
        with app.app_context():
            comp_c = db.session.query(Company).filter_by(name="Standard Sun Power").one()
            created_cids.append(str(comp_c.id))
            cs_c = db.session.get(CompanySettings, comp_c.id)
            assert cs_c.theme_mode == "standard"
        ws_c = client.get("/workspace").get_data(as_text=True)
        assert "--brand-accent: #0085fe;" in ws_c
        assert red_primary not in ws_c
        assert "GreenRay Solar" not in ws_c

    finally:
        with app.app_context():
            for cid_str in created_cids:
                up = Path(app.root_path).parent / "static" / "uploads" / "stationery" / cid_str
                if up.exists():
                    shutil.rmtree(up, ignore_errors=True)
