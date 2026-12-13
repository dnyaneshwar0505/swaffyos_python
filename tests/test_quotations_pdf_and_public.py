from decimal import Decimal

import pytest
from django.test import Client

from apps.core.models import User
from apps.core.permissions import WorkspaceAuthorizationContext
from apps.core.services import create_company_workspace
from apps.quotations.engine import has_forbidden_snapshot_key, sanitize_json_snapshot
from apps.quotations.services import (
    add_line_item,
    create_draft_quotation,
    create_share_link,
    generate_and_store_official_pdf,
    read_verified_pdf_bytes,
    transition_quotation_status,
)


def test_forbidden_snapshot_key_sanitization():
    dirty = {
        "legalName": "SunCorp",
        "purchaseCostInr": 45000,
        "bankIfscCode": "HDFC0001234",
        "nested": {"gross_margin_pct": 18},
    }
    assert has_forbidden_snapshot_key(dirty)
    clean = sanitize_json_snapshot(dirty)
    assert not has_forbidden_snapshot_key(clean)
    assert clean["legalName"] == "SunCorp"


@pytest.mark.django_db
def test_quotation_pdf_and_public_proposal_flow(tmp_path, settings):
    settings.SWAFFY_PDF_STORAGE_DIR = tmp_path
    owner = User.objects.create_user(email="q@solar.in", password="Password123!")
    company = create_company_workspace(
        owner=owner,
        company_name="Helios EPC",
        business_type="both",
        contact_email="sales@helios.in",
        contact_phone="9876543210",
    )
    ctx = WorkspaceAuthorizationContext(
        str(owner.id), str(company.id), company.name, company.slug, "both", "owner", "active"
    )

    q = create_draft_quotation(
        ctx=ctx,
        actor=owner,
        data={
            "title": "3 kW Home Proposal",
            "segment": "residential",
            "tax_mode": "intra_state_cgst_sgst",
            "system_capacity_kw": Decimal("3.00"),
            "subsidy_inr": Decimal("78000.00"),
            "customer_name": "Meera Joshi",
            "customer_phone": "9811122233",
        },
    )
    add_line_item(
        ctx=ctx,
        quotation=q,
        company_product=None,
        item_name="550Wp Mono PERC Panel",
        description="Tier-1",
        hsn_code="8541",
        unit_of_measure="panel",
        quantity=Decimal("6"),
        unit_price_inr=Decimal("15000.00"),
        gst_rate_pct=Decimal("12.00"),
    )
    q.refresh_from_db()
    assert q.subtotal_inr == Decimal("90000.00")
    assert q.total_tax_inr == Decimal("10800.00")
    assert q.cgst_inr == Decimal("5400.00")
    assert q.sgst_inr == Decimal("5400.00")
    assert q.grand_total_inr == Decimal("100800.00")
    assert q.net_customer_payable_inr == Decimal("22800.00")

    transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status="in_review")
    transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status="approved")
    q.refresh_from_db()

    doc, reused = generate_and_store_official_pdf(ctx=ctx, actor=owner, quotation=q)
    assert not reused
    pdf_bytes = read_verified_pdf_bytes(doc, str(company.id))
    assert pdf_bytes.startswith(b"%PDF")

    _, raw_token = create_share_link(ctx=ctx, actor=owner, quotation=q)
    client = Client()
    pub_res = client.get(f"/proposal/{raw_token}/")
    assert pub_res.status_code == 200
    assert pub_res["Referrer-Policy"] == "no-referrer"
    assert pub_res["X-Robots-Tag"] == "noindex, nofollow"

    pdf_res = client.get(f"/api/public/proposals/{raw_token}/pdf/")
    assert pdf_res.status_code == 200
    assert pdf_res["Content-Type"] == "application/pdf"

    resp_api = client.post(
        f"/api/public/proposals/{raw_token}/respond/",
        data='{"responseType":"accepted","responderName":"Meera Joshi","responderComment":"Proceed"}',
        content_type="application/json",
    )
    assert resp_api.status_code == 200
    q.refresh_from_db()
    assert q.status == "accepted"
