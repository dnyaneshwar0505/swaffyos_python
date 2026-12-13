import base64
import io
import re
import shutil
import uuid
from pathlib import Path

from swaffy.extensions import db
from swaffy.models import Company, CompanyBusinessProfile, Quotation
from swaffy.services.quote_svc import fetch_safe_logo_bytes

# Minimal valid 1x1 transparent PNG
_PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_workspace(client, email="quotegen@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    res = client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Quote Gen Owner",
            "email": email,
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
        follow_redirects=False,
    )
    assert res.status_code == 302

    ob_csrf = _csrf_form(client.get("/onboarding").get_data(as_text=True))
    ob_res = client.post(
        "/onboarding",
        data={
            "csrf_token": ob_csrf,
            "company_name": "SunCraft Energy",
            "business_type": "both",
            "contact_email": "hello@suncraft.in",
            "contact_phone": "9876501234",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Quote Gen Owner",
        },
        follow_redirects=False,
    )
    assert ob_res.status_code == 302


def test_quotation_generator_live_preview_logo_upload_branding_and_pdf(app, client):
    _setup_workspace(client)
    csrf = _csrf_cookie(client)

    # Create a new quotation
    res = client.post(
        "/quotations/new",
        data={
            "csrf_token": csrf,
            "submission_token": str(uuid.uuid4()),
            "title": "10kW Commercial Proposal",
            "segment": "commercial",
            "tax_mode": "intra_state_cgst_sgst",
            "customer_name": "Aarav Industries",
            "customer_phone": "9988776655",
            "customer_email": "aarav@industries.in",
            "system_capacity_kw": "10.00",
        },
        follow_redirects=False,
    )
    assert res.status_code == 302

    with app.app_context():
        quote = Quotation.query.filter_by(title="10kW Commercial Proposal").first()
        assert quote is not None
        qid = quote.id
        cid = str(quote.company_id)

    upload_dir = Path(app.root_path).parent / "static" / "uploads" / "logos" / cid
    try:
        # 0. Verify /quotations/new renders Side-by-Side Live Preview Studio too
        new_html = client.get("/quotations/new").get_data(as_text=True)
        assert 'id="newQuoteLivePreview"' in new_html
        assert 'id="newQuoteStudioForm"' in new_html
        assert 'id="nqItemsTbody"' in new_html
        assert 'id="nqPresetSelect"' in new_html
        assert 'id="nqZoomGroup"' in new_html

        # 0b. Verify Quotation Ledger UI (KPI cards, filters, CSV export)
        ledger_html = client.get("/quotations").get_data(as_text=True)
        assert "Total Quoted (This Month)" in ledger_html
        assert "table-compact" in ledger_html
        csv_res = client.get("/quotations?export=csv")
        assert csv_res.status_code == 200
        assert "10kW Commercial Proposal" in csv_res.get_data(as_text=True)

        # 1. Verify split-pane Quotation Vector Studio HTML renders with live preview IDs
        page = client.get(f"/quotations/{qid}")
        assert page.status_code == 200
        html = page.get_data(as_text=True)
        assert 'id="quote-live-preview"' in html
        assert 'id="quote-branding-form"' in html
        assert 'id="stQuotePresetSelect"' in html
        assert 'id="qZoomGroup"' in html
        assert 'id="qPreprintedToggle"' in html
        assert 'id="lp-vector-header"' in html
        assert 'id="lp-vector-footer"' in html
        assert 'id="lp-amt-words"' in html
        assert 'id="lp-comp-name"' in html
        assert 'id="lp-accent-bar"' in html
        assert 'id="lp-sig-name"' in html
        assert "quotations.js" in html

        # Add a line item so totals and PDF are meaningful
        assert (
            client.post(
                f"/quotations/{qid}",
                data={
                    "csrf_token": csrf,
                    "action": "add_line_item",
                    "item_name": "550W Mono PERC Panel",
                    "quantity": "18",
                    "unit_price_inr": "14500",
                    "gst_rate_pct": "12.00",
                },
                follow_redirects=False,
            ).status_code
            == 302
        )

        # 2. Upload PNG logo + update Company Details + save as workspace default
        upd = client.post(
            f"/quotations/{qid}",
            data={
                "csrf_token": csrf,
                "action": "update_branding",
                "legal_name": "SunCraft Renewable Solutions Pvt Ltd",
                "gstin": "27AABCS1234F1Z5",
                "registered_address": "Plot 42, Hinjewadi Phase 2",
                "city": "Pune",
                "state": "Maharashtra",
                "pin_code": "411057",
                "contact_email": "quotes@suncraft.in",
                "contact_phone": "9123456789",
                "signatory_name": "Vikram Deshmukh",
                "signatory_designation": "Managing Director",
                "primary_color": "#2563eb",
                "logo_file": (io.BytesIO(_PNG_1X1), "suncraft-logo.png"),
                "save_as_company_default": "on",
            },
            content_type="multipart/form-data",
            follow_redirects=True,
        )
        assert upd.status_code == 200
        upd_html = upd.get_data(as_text=True)
        assert "SunCraft Renewable Solutions Pvt Ltd" in upd_html
        assert "27AABCS1234F1Z5" in upd_html
        assert "Vikram Deshmukh" in upd_html
        assert "#2563eb" in upd_html

        with app.app_context():
            q_refreshed = db.session.get(Quotation, qid)
            snap = q_refreshed.company_snapshot or {}
            logo_url = snap.get("logoUrl") or ""
            assert logo_url.startswith(f"/static/uploads/logos/{cid}/")
            assert logo_url.endswith(".png")
            assert snap.get("legalName") == "SunCraft Renewable Solutions Pvt Ltd"
            assert snap.get("primaryColor") == "#2563eb"
            assert snap.get("signatoryName") == "Vikram Deshmukh"

            # Saved as company default too
            cuuid = uuid.UUID(cid)
            prof = db.session.get(CompanyBusinessProfile, cuuid)
            comp = db.session.get(Company, cuuid)
            assert prof is not None
            assert prof.legal_name == "SunCraft Renewable Solutions Pvt Ltd"
            assert prof.logo_url == logo_url
            assert comp.logo_url == logo_url

            # fetch_safe_logo_bytes reads uploaded local static logo safely
            loaded_bytes = fetch_safe_logo_bytes(logo_url)
            assert loaded_bytes == _PNG_1X1

        # 3. Invalid non-image upload is safely rejected without wiping existing logo
        bad_upd = client.post(
            f"/quotations/{qid}",
            data={
                "csrf_token": csrf,
                "action": "update_branding",
                "legal_name": "SunCraft Renewable Solutions Pvt Ltd",
                "logo_file": (io.BytesIO(b"<script>alert(1)</script>"), "evil.svg"),
            },
            content_type="multipart/form-data",
            follow_redirects=True,
        )
        assert bad_upd.status_code == 200
        assert "PNG or JPG" in bad_upd.get_data(as_text=True)

        with app.app_context():
            q_after_bad = db.session.get(Quotation, qid)
            assert q_after_bad.company_snapshot.get("logoUrl") == logo_url

        # 4. Clearing logo removes logoUrl from quotation snapshot while draft, then re-upload for PDF
        clr = client.post(
            f"/quotations/{qid}",
            data={
                "csrf_token": csrf,
                "action": "update_branding",
                "legal_name": "SunCraft Renewable Solutions Pvt Ltd",
                "clear_logo": "on",
            },
            follow_redirects=False,
        )
        assert clr.status_code == 302
        with app.app_context():
            q_cleared = db.session.get(Quotation, qid)
            assert not q_cleared.company_snapshot.get("logoUrl")

        assert (
            client.post(
                f"/quotations/{qid}",
                data={
                    "csrf_token": csrf,
                    "action": "update_branding",
                    "legal_name": "SunCraft Renewable Solutions Pvt Ltd",
                    "primary_color": "#2563eb",
                    "signatory_name": "Vikram Deshmukh",
                    "logo_file": (io.BytesIO(_PNG_1X1), "suncraft-logo-2.png"),
                },
                content_type="multipart/form-data",
                follow_redirects=False,
            ).status_code
            == 302
        )

        # Add 100% milestone and terms so submission passes gate
        assert (
            client.post(
                f"/quotations/{qid}",
                data={
                    "csrf_token": csrf,
                    "action": "add_milestone",
                    "label": "Full Payment on Commissioning",
                    "percentage": "100",
                },
                follow_redirects=False,
            ).status_code
            == 302
        )

        # 5. Approve quotation and generate Official PDF embedding local uploaded logo
        for target in ("in_review", "approved"):
            assert (
                client.post(
                    f"/quotations/{qid}",
                    data={
                        "csrf_token": csrf,
                        "action": "transition",
                        "target_status": target,
                    },
                    follow_redirects=False,
                ).status_code
                == 302
            )

        assert (
            client.post(
                f"/quotations/{qid}",
                data={"csrf_token": csrf, "action": "generate_pdf"},
                follow_redirects=False,
            ).status_code
            == 302
        )

        pdf_res = client.get(f"/api/quotations/{qid}/pdf")
        assert pdf_res.status_code == 200
        assert pdf_res.data.startswith(b"%PDF")
    finally:
        if upload_dir.exists():
            shutil.rmtree(upload_dir, ignore_errors=True)


def test_universal_letterhead_propagates_to_quotation_studio(app, client):
    _setup_workspace(client, email="lhprop@solar.in")
    csrf = _csrf_cookie(client)

    # Create a draft quotation first
    assert client.post(
        "/quotations/new",
        data={
            "csrf_token": csrf,
            "submission_token": str(uuid.uuid4()),
            "title": "Existing Draft Proposal",
            "segment": "residential",
            "tax_mode": "intra_state_cgst_sgst",
            "customer_name": "Kiran Kulkarni",
            "customer_phone": "9811223344",
            "system_capacity_kw": "4.00",
        },
        follow_redirects=False,
    ).status_code == 302

    with app.app_context():
        q_draft = Quotation.query.filter_by(title="Existing Draft Proposal").first()
        assert q_draft is not None
        draft_id = str(q_draft.id)
        cid = str(q_draft.company_id)

    # Save new accent color & details via Universal Letterhead Studio
    up_res = client.post(
        "/api/system/letterhead-config",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "legal_name": "Emerald Sun Energy Pvt Ltd",
            "brand_name": "Emerald Sun",
            "accent_color": "#0f766e",
            "secondary_color": "#1e293b",
            "gstin": "27AABCE1234F1Z2",
        },
    )
    assert up_res.status_code == 200

    # Verify /quotations/new immediately reflects #0f766e & Emerald Sun in both letterheadConfig and default preset
    new_html = client.get("/quotations/new").get_data(as_text=True)
    assert "#0f766e" in new_html
    assert "Emerald Sun Energy Pvt Ltd" in new_html

    # Verify existing draft quotation also received the propagated branding + preview PDF works cleanly
    detail_html = client.get(f"/quotations/{draft_id}").get_data(as_text=True)
    assert "#0f766e" in detail_html
    assert "Emerald Sun Energy Pvt Ltd" in detail_html
    assert "d-print-none" in detail_html

    prev_draft_pdf = client.get(f"/api/quotations/{draft_id}/pdf?preview=1")
    assert prev_draft_pdf.status_code == 200
    assert prev_draft_pdf.data.startswith(b"%PDF")

    unsaved_pdf = client.post(
        "/api/quotations/preview-pdf",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "title": "3 kW Proposal",
            "customer_name": "Kiran Kulkarni",
            "system_capacity_kw": "3.00",
            "primary_color": "#0f766e",
            "line_items": [{"item_name": "3 kW Package", "quantity": 1, "unit_price_inr": 185000, "gst_rate_pct": 12}],
        },
    )
    assert unsaved_pdf.status_code == 200
    assert unsaved_pdf.data.startswith(b"%PDF")

    with app.app_context():
        q_ref = db.session.get(Quotation, uuid.UUID(draft_id))
        assert q_ref.company_snapshot.get("primaryColor") == "#0f766e"
        assert q_ref.company_snapshot.get("legalName") == "Emerald Sun Energy Pvt Ltd"

