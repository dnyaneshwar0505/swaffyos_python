import re
import uuid
from datetime import date
from decimal import Decimal

from swaffy.extensions import db
from swaffy.models import (
    AmcSchedule,
    Campaign,
    Company,
    Customer,
    Invoice,
    Lead,
    PaymentReceipt,
    Project,
    ServiceTicket,
    User,
    WarrantyRecord,
)
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.quote_svc import add_line_item, create_draft_quotation, transition_quotation_status


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner(client, email="phase4@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Phase4 Owner",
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
            "company_name": "Phase4 Solar EPC",
            "business_type": "both",
            "contact_email": "ops@phase4.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Phase4 Owner",
        },
    ).status_code == 302
    return _csrf_cookie(client)


def test_phase4_marketing_to_customer_invoice_payments_and_reports(app, client):
    csrf = _setup_owner(client, email="p4flow@solar.in")

    # 1. Create Marketing Campaign
    assert client.post(
        "/marketing",
        data={
            "csrf_token": csrf,
            "action": "create",
            "name": "Pune Google Ads Q1",
            "channel": "google_ads",
            "utm_source": "google",
            "utm_medium": "cpc",
            "utm_campaign": "pune_rooftop",
            "budget_inr": "20000",
            "spend_inr": "5000",
            "status": "active",
        },
    ).status_code == 302

    with app.app_context():
        camp = db.session.query(Campaign).first()
        camp_id = str(camp.id)

    # 2. Create Lead attributed to Campaign
    assert client.post(
        "/leads/new",
        data={
            "csrf_token": csrf,
            "customer_name": "Sunita Deshmukh",
            "phone": "9823012345",
            "city": "Pune",
            "requirement_type": "residential",
            "lead_source": "advertisement",
            "campaign_id": camp_id,
        },
    ).status_code == 302

    with app.app_context():
        user = db.session.query(User).filter_by(email="p4flow@solar.in").one()
        comp = db.session.query(Company).first()
        lead = db.session.query(Lead).first()
        ctx = WorkspaceAuthorizationContext(
            user_id=str(user.id),
            company_id=str(comp.id),
            company_name=comp.name,
            company_slug=comp.slug,
            business_type=comp.business_type,
            role="owner",
            status="active",
        )
        q = create_draft_quotation(ctx=ctx, actor=user, data={"lead_id": str(lead.id), "customer_name": lead.customer_name, "customer_phone": lead.phone, "segment": "residential", "system_capacity_kw": "4"})
        add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="4kW Solar System", description="", hsn_code="8541", unit_of_measure="set", quantity=Decimal("1"), unit_price_inr=Decimal("200000"), gst_rate_pct=Decimal("12"))
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="in_review")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="approved")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="sent")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="accepted")
        qid = str(q.id)

    # 3. Convert Quotation -> Project auto-provisions Customer (CUST-0001)
    assert client.post(f"/projects/convert/{qid}", data={"csrf_token": csrf}).status_code == 302

    with app.app_context():
        cust = db.session.query(Customer).first()
        proj = db.session.query(Project).first()
        assert cust is not None
        assert cust.customer_code == "CUST-0001"
        assert proj.customer_id == cust.id
        cust_id, proj_id = str(cust.id), str(proj.id)

    # 4. Issue GST Invoice (100,000 + 12% GST = 112,000) & download PDF
    inv_res = client.post(
        "/finance",
        data={
            "csrf_token": csrf,
            "action": "create_invoice",
            "customer_id": cust_id,
            "project_id": proj_id,
            "quotation_id": qid,
            "milestone_label": "Dispatch Milestone",
            "subtotal_inr": "100000",
            "gst_rate_pct": "12",
            "tax_mode": "intra_state_cgst_sgst",
            "issue_date": "2026-12-13",
            "due_date": "2026-12-20",
        },
        follow_redirects=False,
    )
    assert inv_res.status_code == 302

    with app.app_context():
        inv = db.session.query(Invoice).first()
        assert inv.invoice_number == "INV-0001"
        assert inv.cgst_inr == Decimal("6000.00")
        assert inv.sgst_inr == Decimal("6000.00")
        assert inv.total_amount_inr == Decimal("112000.00")
        inv_id = str(inv.id)

    pdf_res = client.get(f"/api/invoices/{inv_id}/pdf")
    assert pdf_res.status_code == 200
    assert pdf_res.data.startswith(b"%PDF")

    # 5. Record Partial Payment (50,000) -> partially_paid -> Final Payment (62,000) -> paid
    assert client.post(
        f"/invoices/{inv_id}",
        data={"csrf_token": csrf, "action": "record_payment", "amount_inr": "50000", "payment_mode": "upi", "reference_no": "UPI-1001"},
    ).status_code == 302
    with app.app_context():
        inv = db.session.get(Invoice, uuid.UUID(inv_id))
        assert inv.status == "partially_paid"
        assert inv.balance_due_inr == Decimal("62000.00")

    assert client.post(
        f"/invoices/{inv_id}",
        data={"csrf_token": csrf, "action": "record_payment", "amount_inr": "62000", "payment_mode": "neft_rtgs", "reference_no": "UTR-2002"},
    ).status_code == 302
    with app.app_context():
        inv = db.session.get(Invoice, uuid.UUID(inv_id))
        assert inv.status == "paid"
        assert inv.balance_due_inr == Decimal("0.00")
        assert db.session.query(PaymentReceipt).count() == 2

    # 6. Verify Marketing attribution & Executive Reports pages render figures
    mkt_html = client.get("/marketing").get_data(as_text=True)
    assert "Pune Google Ads Q1" in mkt_html
    assert "1,12,000.00" in mkt_html

    rpt_html = client.get("/reports").get_data(as_text=True)
    assert "1,12,000.00" in rpt_html


def test_phase4_customers_service_warranties_amc_and_tickets(app, client):
    csrf = _setup_owner(client, email="p4svc@solar.in")

    # Create Customer directly via /customers/new
    assert client.post(
        "/customers/new",
        data={
            "csrf_token": csrf,
            "customer_name": "Kulkarni Agro",
            "phone": "9765432100",
            "customer_type": "business",
            "segment": "commercial",
            "gstin": "27AABCU9603R1ZM",
            "city": "Satara",
            "state": "Maharashtra",
        },
    ).status_code == 302

    with app.app_context():
        cust = db.session.query(Customer).first()
        cust_id = str(cust.id)

    # Register Warranty (60 months from 2026-01-15 -> expires 2031-01-15)
    assert client.post(
        "/service",
        data={
            "csrf_token": csrf,
            "action": "create_warranty",
            "customer_id": cust_id,
            "product_name": "Sungrow 20kW Inverter",
            "serial_number": "SG20-991",
            "warranty_months": "60",
            "starts_on": "2026-01-15",
        },
    ).status_code == 302

    # Create Quarterly AMC -> Complete Visit advances next_service_date by 3 months
    assert client.post(
        "/service",
        data={
            "csrf_token": csrf,
            "action": "create_amc",
            "customer_id": cust_id,
            "title": "Quarterly Cleaning & Thermography",
            "frequency": "quarterly",
            "next_service_date": "2026-12-13",
            "contract_value_inr": "12000",
        },
    ).status_code == 302

    with app.app_context():
        w = db.session.query(WarrantyRecord).first()
        assert w.expires_on == date(2031, 1, 15)
        amc = db.session.query(AmcSchedule).first()
        amc_id = str(amc.id)

    assert client.post(
        "/service",
        data={"csrf_token": csrf, "action": "complete_amc", "schedule_id": amc_id},
    ).status_code == 302

    with app.app_context():
        amc = db.session.get(AmcSchedule, uuid.UUID(amc_id))
        assert amc.last_service_date == date.today()
        assert amc.next_service_date > amc.last_service_date

    # Raise & Resolve Service Ticket
    assert client.post(
        "/service",
        data={
            "csrf_token": csrf,
            "action": "create_ticket",
            "customer_id": cust_id,
            "priority": "high",
            "subject": "Inverter grid voltage trip",
            "description": "AC overvoltage error in afternoon",
        },
    ).status_code == 302

    with app.app_context():
        tkt = db.session.query(ServiceTicket).first()
        assert tkt.ticket_number == "TKT-0001"
        tkt_id = str(tkt.id)

    assert client.post(
        f"/service/tickets/{tkt_id}",
        data={"csrf_token": csrf, "status": "resolved", "assigned_to_id": "", "resolution_notes": "Adjusted tap setting with DISCOM."},
    ).status_code == 302

    with app.app_context():
        tkt = db.session.get(ServiceTicket, uuid.UUID(tkt_id))
        assert tkt.status == "resolved"
        assert tkt.resolved_at is not None

    # Customer 360 detail shows ticket
    cust_html = client.get(f"/customers/{cust_id}").get_data(as_text=True)
    assert "TKT-0001" in cust_html
