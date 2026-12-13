from decimal import Decimal

from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.quote_svc import (
    add_line_item,
    create_draft_quotation,
    create_share_link,
    generate_and_store_official_pdf,
    has_forbidden_snapshot_key,
    read_verified_pdf_bytes,
    sanitize_json_snapshot,
    transition_quotation_status,
)
from swaffy.services.workspace_svc import create_company_workspace, register_user


def test_forbidden_snapshot_key_sanitization():
    dirty = {"legalName": "SunCorp", "purchaseCostInr": 45000, "bankIfscCode": "HDFC0001234", "nested": {"gross_margin_pct": 18}}
    assert has_forbidden_snapshot_key(dirty)
    clean = sanitize_json_snapshot(dirty)
    assert not has_forbidden_snapshot_key(clean)
    assert clean["legalName"] == "SunCorp"


def test_quotation_pdf_and_public_proposal_flow(app, client):
    owner = register_user(email="q@solar.in", password="Password123!", full_name="Q Owner")
    comp = create_company_workspace(owner=owner, company_name="Helios EPC", business_type="both", contact_email="sales@helios.in", contact_phone="9876543210")
    ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "owner", "active")

    q = create_draft_quotation(
        ctx=ctx,
        actor=owner,
        data={"title": "3 kW Home Proposal", "segment": "residential", "tax_mode": "intra_state_cgst_sgst", "system_capacity_kw": Decimal("3.00"), "subsidy_inr": Decimal("78000.00"), "customer_name": "Meera Joshi", "customer_phone": "9811122233"},
    )
    add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="550Wp Panel", description="Tier-1", hsn_code="8541", unit_of_measure="panel", quantity=Decimal("6"), unit_price_inr=Decimal("15000.00"), gst_rate_pct=Decimal("12.00"))
    assert q.subtotal_inr == Decimal("90000.00")
    assert q.total_tax_inr == Decimal("10800.00")
    assert q.grand_total_inr == Decimal("100800.00")
    assert q.net_customer_payable_inr == Decimal("22800.00")

    transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status="in_review")
    transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status="approved")

    doc, reused = generate_and_store_official_pdf(ctx=ctx, actor=owner, quotation=q)
    assert not reused
    assert read_verified_pdf_bytes(doc, str(comp.id)).startswith(b"%PDF")

    _, raw_token = create_share_link(ctx=ctx, actor=owner, quotation=q)
    pub = client.get(f"/proposal/{raw_token}")
    assert pub.status_code == 200
    assert pub.headers["Referrer-Policy"] == "no-referrer"
    assert pub.headers["X-Robots-Tag"] == "noindex, nofollow"

    pdf_res = client.get(f"/api/public/proposals/{raw_token}/pdf")
    assert pdf_res.status_code == 200
    assert pdf_res.mimetype == "application/pdf"

    resp_api = client.post(
        f"/api/public/proposals/{raw_token}/respond",
        json={"responseType": "accepted", "responderName": "Meera Joshi", "responderComment": "Proceed"},
    )
    assert resp_api.status_code == 200
    assert resp_api.get_json()["quotationStatus"] == "accepted"
