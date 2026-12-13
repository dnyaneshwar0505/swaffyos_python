from decimal import Decimal

import pytest

from swaffy.extensions import db
from swaffy.models import InventoryBalance, InventorySerialNumber
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.catalog_svc import create_company_product_with_cost
from swaffy.services.inventory_svc import (
    InventoryServiceError,
    create_warehouse,
    mark_inventory_damaged,
    record_opening_stock,
    recover_damaged_inventory,
    transfer_inventory_direct,
)
from swaffy.services.project_svc import (
    ProjectServiceError,
    convert_quotation_to_project,
    transition_project_stage,
)
from swaffy.services.quote_svc import (
    add_line_item,
    create_draft_quotation,
    transition_quotation_status,
)
from swaffy.services.workspace_svc import create_company_workspace, register_user


def test_project_conversion_and_stage_blocker_validation(app):
    owner = register_user(email="pm@solar.in", password="Password123!", full_name="PM")
    comp = create_company_workspace(owner=owner, company_name="Apex Solar", business_type="residential", contact_email="pm@apex.in", contact_phone="9876500000")
    ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "residential", "owner", "active")

    q = create_draft_quotation(ctx=ctx, actor=owner, data={"title": "4 kW Rooftop", "segment": "residential", "tax_mode": "intra_state_cgst_sgst", "system_capacity_kw": Decimal("4.00"), "customer_name": "Kiran Patil"})
    add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="4 kW Kit", description="", hsn_code="8541", unit_of_measure="set", quantity=Decimal("1"), unit_price_inr=Decimal("200000.00"), gst_rate_pct=Decimal("12.00"))
    for st in ("in_review", "approved", "sent", "accepted"):
        transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status=st)

    project, _ = convert_quotation_to_project(ctx=ctx, actor=owner, quotation=q)
    assert len(project.stages) == 7
    first = project.stages[0]
    with pytest.raises(ProjectServiceError):
        transition_project_stage(ctx=ctx, actor=owner, project=project, stage=first, target_status="blocked", blocker_reason="no")
    transition_project_stage(ctx=ctx, actor=owner, project=project, stage=first, target_status="blocked", blocker_reason="Waiting for DISCOM feasibility sign-off")
    assert first.status == "blocked"


def test_serial_tracked_inventory_transfer_and_damage_recovery(app):
    owner = register_user(email="ops@solar.in", password="Password123!", full_name="Ops")
    comp = create_company_workspace(owner=owner, company_name="GridSolar", business_type="both", contact_email="ops@grid.in", contact_phone="9876511111")
    ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "owner", "active")

    wh1 = create_warehouse(ctx=ctx, actor=owner, code="WH-PUNE", name="Pune Main", is_default=True)
    wh2 = create_warehouse(ctx=ctx, actor=owner, code="WH-SITE", name="Site Store")
    inv = create_company_product_with_cost(ctx=ctx, actor=owner, data={"name": "5kW Inverter", "category": "on_grid_inverter", "base_selling_price_inr": Decimal("45000.00"), "is_serial_tracked": True}, purchase_cost_inr=Decimal("32000.00"))

    with pytest.raises(InventoryServiceError):
        record_opening_stock(ctx=ctx, actor=owner, warehouse=wh1, product=inv, qty=Decimal("2"), serial_numbers=["INV-001"])

    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh1, product=inv, qty=Decimal("2"), unit_cost_inr=Decimal("32000.00"), serial_numbers=["INV-001", "INV-002"])
    sn1 = db.session.query(InventorySerialNumber).filter_by(company_id=comp.id, serial_number="INV-001").one()
    transfer_inventory_direct(ctx=ctx, actor=owner, from_warehouse=wh1, to_warehouse=wh2, product=inv, qty=Decimal("1"), serial_ids=[str(sn1.id)])
    assert sn1.warehouse_id == wh2.id

    mark_inventory_damaged(ctx=ctx, actor=owner, warehouse=wh2, product=inv, qty=Decimal("1"), serial_ids=[str(sn1.id)], reason="Transit dent")
    bal2 = db.session.query(InventoryBalance).filter_by(company_id=comp.id, warehouse_id=wh2.id, company_product_id=inv.id).one()
    assert bal2.on_hand_qty == Decimal("0")
    assert bal2.damaged_qty == Decimal("1")

    recover_damaged_inventory(ctx=ctx, actor=owner, warehouse=wh2, product=inv, qty=Decimal("1"), serial_ids=[str(sn1.id)], reason="Repaired")
    assert bal2.on_hand_qty == Decimal("1")
    assert bal2.damaged_qty == Decimal("0")
