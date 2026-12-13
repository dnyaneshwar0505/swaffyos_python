import re
import uuid
from decimal import Decimal

from swaffy.extensions import db
from swaffy.models import (
    CompanyBusinessProfile,
    CompanyProduct,
    Lead,
    Quotation,
    QuotationCustomCharge,
    QuotationLineItem,
    QuotationPaymentInstruction,
    SharedProduct,
    SiteSurvey,
    Supplier,
)
from swaffy.services.quote_svc import (
    build_official_pdf_snapshot,
    fetch_safe_logo_bytes,
    render_official_quotation_pdf_bytes,
)


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner_workspace(client, email="phase2@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    res = client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Phase2 Owner",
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
            "company_name": "Phase2 Solar EPC",
            "business_type": "both",
            "contact_email": "ops@phase2solar.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Phase2 Owner",
        },
        follow_redirects=False,
    )
    assert ob_res.status_code == 302


def test_phase2_quotation_header_milestones_pdf_revision_and_idempotency(app, client):
    _setup_owner_workspace(client)
    csrf = _csrf_cookie(client)

    # Save CompanyBusinessProfile via /settings/quotations so company_snapshot includes GSTIN & signatory
    assert client.post(
        "/settings/quotations",
        data={
            "csrf_token": csrf,
            "legal_name": "Phase2 Solar EPC Pvt Ltd",
            "gstin": "27AABCU9603R1ZM",
            "registered_address": "Baner Road",
            "city": "Pune",
            "state": "Maharashtra",
            "pin_code": "411045",
            "signatory_name": "Rohan Kulkarni",
            "signatory_designation": "Director",
            "quotation_prefix": "QT",
        },
    ).status_code in (200, 302)

    # SSRF guard on logo fetcher rejects loopback & http
    assert fetch_safe_logo_bytes("http://example.com/logo.png") is None
    assert fetch_safe_logo_bytes("https://127.0.0.1/logo.png") is None

    # Create quotation with fixed submission_token twice -> idempotent single row
    sub_token = str(uuid.uuid4())
    r1 = client.post(
        "/quotations/new",
        data={
            "csrf_token": csrf,
            "submission_token": sub_token,
            "title": "5kW Rooftop Proposal",
            "segment": "residential",
            "tax_mode": "intra_state_cgst_sgst",
            "customer_name": "Meera Joshi",
            "customer_phone": "9898989898",
            "system_capacity_kw": "5.00",
            "subsidy_inr": "78000.00",
        },
        follow_redirects=False,
    )
    assert r1.status_code == 302
    loc1 = r1.headers["Location"]

    r1_dup = client.post(
        "/quotations/new",
        data={
            "csrf_token": csrf,
            "submission_token": sub_token,
            "title": "5kW Rooftop Proposal",
            "segment": "residential",
            "tax_mode": "intra_state_cgst_sgst",
            "customer_name": "Meera Joshi",
            "customer_phone": "9898989898",
            "system_capacity_kw": "5.00",
            "subsidy_inr": "78000.00",
        },
        follow_redirects=False,
    )
    assert r1_dup.status_code == 302
    assert r1_dup.headers["Location"] == loc1

    with app.app_context():
        assert db.session.query(Quotation).count() == 1
        q = db.session.query(Quotation).first()
        qid = str(q.id)

    # Add line item, custom charge, and payment milestones, then edit header
    assert client.post(
        f"/quotations/{qid}",
        data={
            "csrf_token": csrf,
            "action": "add_line_item",
            "item_name": "550W TOPCon Modules",
            "hsn_code": "85414300",
            "unit_of_measure": "panel",
            "quantity": "10",
            "unit_price_inr": "15000",
            "gst_rate_pct": "12",
        },
    ).status_code == 302

    assert client.post(
        f"/quotations/{qid}",
        data={
            "csrf_token": csrf,
            "action": "add_charge",
            "category": "installation",
            "label": "Elevated GI Structure & I&C",
            "amount_inr": "30000",
            "gst_rate_pct": "18",
        },
    ).status_code == 302

    assert client.post(
        f"/quotations/{qid}",
        data={"csrf_token": csrf, "action": "add_milestone", "label": "Booking Advance", "percentage": "40"},
    ).status_code == 302
    assert client.post(
        f"/quotations/{qid}",
        data={"csrf_token": csrf, "action": "add_milestone", "label": "Commissioning", "percentage": "60"},
    ).status_code == 302

    # Edit header (discount + IGST + notes + terms)
    assert client.post(
        f"/quotations/{qid}",
        data={
            "csrf_token": csrf,
            "action": "update_header",
            "title": "5kW Revised Proposal",
            "tax_mode": "inter_state_igst",
            "system_capacity_kw": "5.50",
            "discount_inr": "10000",
            "subsidy_inr": "78000",
            "valid_until": "2027-01-31",
            "customer_name": "Meera Joshi",
            "customer_phone": "9898989898",
            "customer_email": "meera@example.com",
            "customer_gstin": "",
            "customer_address": "Kothrud, Pune",
            "customer_notes": "Includes net metering coordination.",
            "terms_and_conditions": "Warranty as per OEM datasheet.",
        },
    ).status_code == 302

    with app.app_context():
        q = db.session.query(Quotation).first()
        assert q.title == "5kW Revised Proposal"
        assert q.tax_mode == "inter_state_igst"
        assert q.igst_inr > 0
        assert q.cgst_inr == Decimal("0.00")
        milestones = db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=q.id).order_by(QuotationPaymentInstruction.display_order).all()
        assert len(milestones) == 2
        assert milestones[0].amount_inr + milestones[1].amount_inr == q.net_customer_payable_inr
        snap = build_official_pdf_snapshot(q)
        assert len(snap["customCharges"]) == 1
        assert len(snap["paymentMilestones"]) == 2
        pdf_raw = render_official_quotation_pdf_bytes(snap)
        assert pdf_raw.startswith(b"%PDF")

    # Submit -> Approve -> Send -> Generate PDF -> Download PDF
    for st in ("in_review", "approved", "sent"):
        assert client.post(
            f"/quotations/{qid}",
            data={"csrf_token": csrf, "action": "transition", "target_status": st, "submission_token": str(uuid.uuid4())},
        ).status_code == 302

    pdf_token = str(uuid.uuid4())
    assert client.post(
        f"/quotations/{qid}",
        data={"csrf_token": csrf, "action": "generate_pdf", "submission_token": pdf_token},
    ).status_code == 302

    dl = client.get(f"/api/quotations/{qid}/pdf?download=1")
    assert dl.status_code == 200
    assert dl.data.startswith(b"%PDF")

    # Create Revision R2 -> cloned items, charges, milestones, draft status
    rev_res = client.post(f"/quotations/{qid}", data={"csrf_token": csrf, "action": "create_revision"}, follow_redirects=False)
    assert rev_res.status_code == 302
    assert f"/quotations/{qid}" not in rev_res.headers["Location"]

    with app.app_context():
        r2 = db.session.query(Quotation).filter_by(revision_number=2).first()
        assert r2 is not None
        assert r2.status == "draft"
        assert db.session.query(QuotationLineItem).filter_by(quotation_id=r2.id).count() == 1
        assert db.session.query(QuotationCustomCharge).filter_by(quotation_id=r2.id).count() == 1
        assert db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=r2.id).count() == 2

    # Transition R1 from sent -> accepted internally
    assert client.post(
        f"/quotations/{qid}",
        data={"csrf_token": csrf, "action": "transition", "target_status": "accepted"},
    ).status_code == 302
    with app.app_context():
        assert db.session.get(Quotation, uuid.UUID(qid)).status == "accepted"


def test_phase2_crm_full_fields_surveys_and_catalog_workflows(app, client):
    _setup_owner_workspace(client, email="phase2crm@solar.in")
    csrf = _csrf_cookie(client)

    # Create Lead with all extended fields
    lead_res = client.post(
        "/leads/new",
        data={
            "csrf_token": csrf,
            "customer_name": "Vikram Textile Pvt Ltd",
            "phone": "9811122233",
            "email": "ops@vikram.in",
            "customer_type": "business",
            "requirement_type": "commercial",
            "lead_source": "referral",
            "monthly_bill_inr": "85000",
            "monthly_consumption_kwh": "7500",
            "expected_capacity_kw": "50",
            "roof_ownership": "owned",
            "commercial_business_name": "Vikram Textiles",
            "gst_number": "27AAACV1234F1Z5",
            "city": "Nashik",
            "state": "Maharashtra",
            "address": "MIDC Satpur",
            "notes": "Industrial shed",
        },
        follow_redirects=False,
    )
    assert lead_res.status_code == 302

    with app.app_context():
        lead = db.session.query(Lead).first()
        assert lead.commercial_business_name == "Vikram Textiles"
        assert lead.monthly_consumption_kwh == Decimal("7500.00")
        assert lead.roof_ownership == "owned"
        lid = str(lead.id)

    # Create Survey, Update Survey, Approve Survey, Add Attachment
    assert client.post(
        "/surveys",
        data={
            "csrf_token": csrf,
            "action": "save_survey",
            "lead_id": lid,
            "status": "scheduled",
            "scheduled_at": "2027-02-01T10:30",
            "roof_type": "metal_tin_shed",
            "shading_assessment": "minimal",
            "connection_type": "ht_industrial",
            "shadow_free_area_sqft": "4800",
            "sanctioned_load_kw": "100",
            "recommended_capacity_kw": "48",
            "discom_name": "MSEDCL",
            "consumer_number": "CONS-998877",
            "notes": "East-west shed",
        },
    ).status_code == 302

    with app.app_context():
        survey = db.session.query(SiteSurvey).first()
        sid = str(survey.id)
        assert survey.consumer_number == "CONS-998877"

    assert client.post(
        "/surveys",
        data={
            "csrf_token": csrf,
            "action": "update_survey",
            "survey_id": sid,
            "status": "completed",
            "recommended_capacity_kw": "52.00",
            "notes": "Verified purlins",
        },
    ).status_code == 302
    assert client.post(
        "/surveys",
        data={"csrf_token": csrf, "action": "approve_survey", "survey_id": sid},
    ).status_code == 302
    assert client.post(
        "/surveys",
        data={
            "csrf_token": csrf,
            "action": "add_attachment",
            "survey_id": sid,
            "attachment_kind": "roof_photo",
            "title": "North Roof Photo",
            "file_url": "https://cdn.example.com/roof.jpg",
            "notes": "Clear span",
        },
    ).status_code == 302

    with app.app_context():
        survey = db.session.get(SiteSurvey, uuid.UUID(sid))
        assert survey.status == "approved"
        assert survey.recommended_capacity_kw == Decimal("52.00")
        assert len(survey.attachments) == 1

    # Quotation new prefills from survey_id
    q_new_html = client.get(f"/quotations/new?survey_id={sid}").get_data(as_text=True)
    assert 'value="52.00"' in q_new_html

    # Supplier create & detail update
    assert client.post(
        "/suppliers/new",
        data={
            "csrf_token": csrf,
            "name": "Shakti Solar Dist",
            "contact_person": "Amit",
            "phone": "9822001122",
            "gstin": "27AABCU9603R1ZM",
            "city": "Pune",
            "state": "Maharashtra",
            "address": "Bhosari MIDC",
        },
    ).status_code == 302

    with app.app_context():
        sup = db.session.query(Supplier).first()
        sup_id = str(sup.id)

    assert client.post(
        f"/suppliers/{sup_id}",
        data={
            "csrf_token": csrf,
            "name": "Shakti Solar Distributors",
            "contact_person": "Amit Shah",
            "phone": "9822001122",
            "gstin": "27AABCU9603R1ZM",
            "city": "Pune",
            "state": "Maharashtra",
            "address": "Bhosari Sector 7",
            "notes": "Tier-1 stockist",
            "is_active": "on",
        },
    ).status_code == 302

    # Product create with specs + Shared Catalog browse/import
    assert client.post(
        "/products/new",
        data={
            "csrf_token": csrf,
            "name": "Custom 540Wp Panel",
            "brand": "Longi",
            "model_number": "LR5-540",
            "sku": "PAN-540",
            "category": "solar_panel",
            "product_type": "equipment",
            "segment_compatibility": "both",
            "unit_of_measure": "panel",
            "preferred_supplier_id": sup_id,
            "hsn_code": "85414300",
            "base_selling_price_inr": "14500",
            "gst_rate_pct": "12",
            "spec_ratedWattageW": "540",
            "spec_efficiencyPct": "21.3",
            "spec_cellTechnology": "Mono PERC",
            "spec_warrantyYears": "25",
        },
    ).status_code == 302

    shared_html = client.get("/products/shared").get_data(as_text=True)
    assert "TOPCon" in shared_html
    with app.app_context():
        sp = db.session.query(SharedProduct).first()
        sp_id = str(sp.id)
        cp = db.session.query(CompanyProduct).filter_by(name="Custom 540Wp Panel").first()
        assert cp.specs["ratedWattageW"] == 540
        assert cp.specs["cellTechnology"] == "Mono PERC"

    assert client.post(
        "/products/shared",
        data={"csrf_token": csrf, "shared_product_id": sp_id, "base_selling_price_inr": "15900"},
    ).status_code == 302

    with app.app_context():
        imported = db.session.query(CompanyProduct).filter_by(shared_product_id=uuid.UUID(sp_id)).first()
        assert imported is not None
        assert imported.base_selling_price_inr == Decimal("15900.00")
