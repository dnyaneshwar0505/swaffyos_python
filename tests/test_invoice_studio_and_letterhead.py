import base64
import io
import re
import shutil
import uuid
from decimal import Decimal
from pathlib import Path

from swaffy.extensions import db
from swaffy.models import AuditLog, Invoice
from swaffy.services.letterhead_svc import amount_in_words_inr

_PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
)


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_workspace(client, email: str, company_name: str):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Studio Owner",
            "email": email,
            "password": "Password123!",
            "confirm_password": "Password123!",
        },
        follow_redirects=False,
    ).status_code == 302

    ob_csrf = _csrf_form(client.get("/onboarding").get_data(as_text=True))
    assert client.post(
        "/onboarding",
        data={
            "csrf_token": ob_csrf,
            "company_name": company_name,
            "business_type": "both",
            "contact_email": "billing@studio.in",
            "contact_phone": "9876500001",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Studio Owner",
        },
        follow_redirects=False,
    ).status_code == 302
    return _csrf_cookie(client)


def test_amount_in_words_indian_numbering():
    assert amount_in_words_inr(Decimal("112000.00")) == "One Lakh Twelve Thousand Rupees Only"
    assert amount_in_words_inr(Decimal("10500250.50")) == "One Crore Five Lakh Two Hundred Fifty Rupees and Fifty Paise Only"
    assert amount_in_words_inr(0) == "Zero Rupees Only"


def test_invoice_studio_crud_presets_letterhead_pdf_qr_and_tenant_isolation(app, client):
    csrf_a = _setup_workspace(client, "ownerA@studio.in", "Alpha Energy Systems")
    headers_a = {"X-CSRF-TOKEN": csrf_a}

    with app.app_context():
        from swaffy.models import Company
        comp_a = db.session.query(Company).filter_by(name="Alpha Energy Systems").first()
        cid_a = str(comp_a.id)

    upload_dir = Path(app.root_path).parent / "static" / "uploads" / "stationery" / cid_a
    try:
        # 1. Verify Studio pages render with all required view/modal IDs
        studio_html = client.get("/finance/invoices").get_data(as_text=True)
        for token in (
            'id="secLedgerView"',
            'id="secStudioView"',
            'id="studioA4Preview"',
            'id="stPresetSelect"',
            'id="stLineItemsTbody"',
            'id="brandingPresetModal"',
            'id="recordPaymentModal"',
            'id="shareNoticeModal"',
            "invoice_studio.js",
            "letterhead_renderer.js",
        ):
            assert token in studio_html

        lh_html = client.get("/settings/letterhead").get_data(as_text=True)
        for token in ('id="simA4Paper"', 'id="simPreprintedToggle"', 'id="btnSavePropagateLetterhead"', "letterhead_studio.js"):
            assert token in lh_html

        # 2. Upload PNG stationery logo & save Universal Letterhead config
        up_res = client.post(
            "/api/finance/branding-presets/upload",
            headers=headers_a,
            data={"kind": "logo", "file": (io.BytesIO(_PNG_1X1), "brand.png")},
            content_type="multipart/form-data",
        )
        assert up_res.status_code == 201
        logo_url = up_res.get_json()["url"]
        assert logo_url.startswith(f"/static/uploads/stationery/{cid_a}/logo_")

        bad_up = client.post(
            "/api/finance/branding-presets/upload",
            headers=headers_a,
            data={"kind": "logo", "file": (io.BytesIO(b"<svg></svg>"), "bad.svg")},
            content_type="multipart/form-data",
        )
        assert bad_up.status_code == 400

        cfg_res = client.post(
            "/api/system/letterhead-config",
            headers=headers_a,
            json={
                "legal_name": "Alpha Renewable Infra Pvt. Ltd.",
                "brand_name": "Alpha Energy",
                "tagline": "ENGINEERED ENERGY SYSTEMS",
                "cin": "U40106MH2024PTC123456",
                "gstin": "27AABCA1234F1Z2",
                "pan": "AABCA1234F",
                "state_code": "27-MH",
                "address": "Baner Road, Pune - 411045",
                "phone": "+91 98765 00001",
                "website": "https://alphaenergy.in",
                "email": "accounts@alphaenergy.in",
                "footer_tagline": "PEOPLE | NETWORKS | POSSIBILITIES",
                "logo_url": logo_url,
                "watermark_enabled": True,
                "watermark_opacity": 0.12,
                "watermark_diameter": 340,
                "bank_name": "ICICI Bank",
                "account_number": "000105012345",
                "ifsc": "ICIC0000001",
                "upi_vpa": "alphaenergy@icici",
                "accent_color": "#fc012e",
                "secondary_color": "#1b2432",
            },
        )
        assert cfg_res.status_code == 200
        assert cfg_res.get_json()["config"]["gstin"] == "27AABCA1234F1Z2"

        # Preview PDF from Universal Letterhead Studio (standard & preprinted landscape)
        prev_pdf = client.post(
            "/api/system/letterhead-config/preview-pdf",
            headers=headers_a,
            json={"doc_type": "proforma", "preprinted": True, "orientation": "landscape", "config": cfg_res.get_json()["config"]},
        )
        assert prev_pdf.status_code == 200
        assert prev_pdf.data.startswith(b"%PDF")

        # 3. Create & manage Branding Presets
        pr_res = client.post(
            "/api/finance/branding-presets",
            headers=headers_a,
            json={
                "preset_name": "Alpha C&I Division",
                "brand_name": "Alpha Commercial",
                "legal_name": "Alpha Renewable Infra Pvt. Ltd.",
                "gstin": "27AABCA1234F1Z2",
                "state_code": "27-MH",
                "upi_vpa": "alpha@icici",
                "is_default": True,
            },
        )
        assert pr_res.status_code == 201
        preset_id = pr_res.get_json()["preset"]["id"]

        # 4. Create Studio Invoice: Intra-state MH -> CGST+SGST + Discount + 194J TDS
        inv_res = client.post(
            "/api/finance/invoices",
            headers=headers_a,
            json={
                "doc_type": "invoice",
                "status": "issued",
                "client_category": "direct",
                "place_of_supply": "27-MH",
                "issue_date": "2026-12-13",
                "due_date": "2026-12-28",
                "payment_terms": "Net 15",
                "discount_pct": 10,
                "gst_rate_pct": 18,
                "tds_section": "194J_10",
                "lut_export": False,
                "branding_preset_id": preset_id,
                "client_snapshot": {
                    "name": "Apex Manufacturing Ltd",
                    "phone": "9911223344",
                    "email": "ap@apexmfg.in",
                    "gstin": "27AABCA9999K1Z1",
                    "address": "MIDC Chakan, Pune",
                },
                "line_items": [
                    {"description": "Engineering Audit & SCADA Setup", "qty": 2, "rate": 50000},
                ],
                "stationery_snapshot": {"logo_url": logo_url, "upi_vpa": "alpha@icici"},
            },
        )
        assert inv_res.status_code == 201
        inv = inv_res.get_json()["invoice"]
        inv_id = inv["id"]
        assert inv["invoice_number"] == "INV-2026-0001"
        assert inv["tax_mode"] == "intra_state_cgst_sgst"
        # Subtotal 100,000 - 10% discount = 90,000 taxable; 18% GST = 16,200 (8,100 + 8,100); 10% TDS = 9,000 => Total = 97,200
        assert inv["subtotal_inr"] == 100000.0
        assert inv["discount_amount_inr"] == 10000.0
        assert inv["cgst_inr"] == 8100.0
        assert inv["sgst_inr"] == 8100.0
        assert inv["tds_amount_inr"] == 9000.0
        assert inv["total_amount_inr"] == 97200.0
        assert inv["balance_due_inr"] == 97200.0

        # 5. Create Inter-state Proforma (29-KA) -> IGST & sequential PF-2026-0002
        pf_res = client.post(
            "/api/finance/invoices",
            headers=headers_a,
            json={
                "doc_type": "proforma",
                "status": "draft",
                "place_of_supply": "29-KA",
                "gst_rate_pct": 12,
                "client_snapshot": {"name": "Bengaluru Tech Park", "phone": "9888877777"},
                "line_items": [{"description": "50kW Rooftop Solar Proposal", "qty": 1, "rate": 2000000}],
            },
        )
        assert pf_res.status_code == 201
        pf = pf_res.get_json()["invoice"]
        assert pf["invoice_number"] == "PF-2026-0002"
        assert pf["tax_mode"] == "inter_state_igst"
        assert pf["igst_inr"] == 240000.0

        # 6. Vector PDF & Live UPI QR PNG generation
        pdf_res = client.get(f"/api/finance/invoices/{inv_id}/pdf")
        assert pdf_res.status_code == 200
        assert pdf_res.data.startswith(b"%PDF")

        qr_res = client.get("/api/finance/upi-qr?pa=alpha@icici&pn=Alpha&am=97200&tn=INV-2026-0001")
        assert qr_res.status_code == 200
        assert qr_res.data.startswith(b"\x89PNG\r\n\x1a\n")

        # 7. Record Partial & Full Payment + verify KPI & CSV export
        p1 = client.post(
            f"/api/finance/invoices/{inv_id}/payments",
            headers=headers_a,
            json={"amount_inr": 47200, "payment_mode": "upi", "reference_no": "UPI-9901"},
        )
        assert p1.status_code == 201
        assert p1.get_json()["invoice"]["status"] == "partially_paid"
        assert p1.get_json()["invoice"]["balance_due_inr"] == 50000.0

        p2 = client.post(
            f"/api/finance/invoices/{inv_id}/payments",
            headers=headers_a,
            json={"amount_inr": 50000, "payment_mode": "bank_transfer", "reference_no": "NEFT-8802"},
        )
        assert p2.status_code == 201
        assert p2.get_json()["invoice"]["status"] == "paid"
        assert p2.get_json()["invoice"]["balance_due_inr"] == 0.0

        csv_res = client.get("/api/finance/invoices?doc_type=invoice&export=csv")
        assert csv_res.status_code == 200
        assert "INV-2026-0001" in csv_res.get_data(as_text=True)

        # Verify Audit Logs recorded
        aud_res = client.get("/api/finance/audit-logs")
        assert aud_res.status_code == 200
        assert len(aud_res.get_json()["logs"]) >= 5

        # 8. Soft delete Proforma removes from active ledger
        assert client.delete(f"/api/finance/invoices/{pf['id']}", headers=headers_a).status_code == 200
        ledger_after = client.get("/api/finance/invoices").get_json()["invoices"]
        assert all(row["id"] != pf["id"] for row in ledger_after)

        # 9. Multi-tenant isolation: Workspace B cannot view or mutate Workspace A invoices or presets
        client_b = app.test_client()
        csrf_b = _setup_workspace(client_b, "ownerB@studio.in", "Beta Solar Corp")
        headers_b = {"X-CSRF-TOKEN": csrf_b}
        assert client_b.get(f"/api/finance/invoices/{inv_id}").status_code == 404
        assert client_b.get(f"/api/finance/invoices/{inv_id}/pdf").status_code == 404
        assert client_b.delete(f"/api/finance/invoices/{inv_id}", headers=headers_b).status_code == 404
        assert client_b.delete(f"/api/finance/branding-presets/{preset_id}", headers=headers_b).status_code == 400
    finally:
        if upload_dir.exists():
            shutil.rmtree(upload_dir, ignore_errors=True)

