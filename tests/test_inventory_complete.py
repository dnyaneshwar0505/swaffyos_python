import re
import uuid
from datetime import date, timedelta
from decimal import Decimal

import pytest

from swaffy.extensions import db
from swaffy.models import (
    CompanyMembership,
    Customer,
    GoodsReceiptNote,
    InventoryBalance,
    InventoryMovement,
    InventorySerialNumber,
    InventoryTransferLine,
    ProjectMaterialReservation,
    PurchaseOrder,
    PurchaseRequisition,
    SalesOrder,
    SupplierBill,
    WarrantyRecord,
)
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.catalog_svc import (
    create_company_product_with_cost,
    create_supplier,
    update_supplier,
)
from swaffy.services.inventory_reports_svc import (
    REPORT_DEFINITIONS,
    build_inventory_report,
    compute_inventory_alerts,
)
from swaffy.services.inventory_svc import (
    InventoryServiceError,
    create_warehouse,
    dispatch_approved_transfer,
    record_opening_stock,
    record_project_material_return,
    record_stock_adjustment_out,
    set_reorder_level,
    submit_transfer_request,
    update_warehouse,
    receive_inventory_transfer,
)
from swaffy.services.procurement_svc import (
    ProcurementServiceError,
    approve_purchase_order,
    create_purchase_order,
    create_purchase_requisition,
    create_supplier_bill,
    receive_grn_against_po,
    record_supplier_payment,
    render_po_pdf_bytes,
    review_purchase_requisition,
    submit_purchase_requisition,
)
from swaffy.services.project_svc import convert_quotation_to_project, update_project
from swaffy.services.quote_svc import add_line_item, create_draft_quotation, transition_quotation_status
from swaffy.services.sales_ext_svc import create_sales_order
from swaffy.services.warehouse_ops_svc import (
    WarehouseOpsError,
    issue_reserved_project_material,
    mark_project_material_installed,
    record_project_material_damage,
    reserve_project_material,
    review_inventory_transfer_approval,
    upsert_project_material_requirement,
)
from swaffy.services.workspace_svc import create_company_workspace, register_user


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _login(client, email: str, password: str = "Password123!"):
    c = client.get_cookie("csrf_access_token")
    if c:
        client.post("/logout", data={"csrf_token": c.value})
    csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post("/login", data={"csrf_token": csrf, "email": email, "password": password})
    assert res.status_code == 302
    return res


def _seed_company(slug_prefix: str = "solx"):
    owner = register_user(email=f"owner_{slug_prefix}@test.in", password="Password123!", full_name="Owner User")
    comp = create_company_workspace(
        owner=owner,
        company_name=f"SolarX {slug_prefix}",
        business_type="both",
        contact_email=f"ops_{slug_prefix}@test.in",
        contact_phone="9876543210",
    )
    ctx = WorkspaceAuthorizationContext(
        str(owner.id), str(comp.id), comp.name, comp.slug, "both", "owner", "active"
    )
    wh_main = create_warehouse(ctx=ctx, actor=owner, code="WH-MAIN", name="Main Solar Hub", city="Pune", is_default=True)
    wh_site = create_warehouse(ctx=ctx, actor=owner, code="WH-SITE", name="Site Staging Store", city="Nashik")
    panel = create_company_product_with_cost(
        ctx=ctx,
        actor=owner,
        data={
            "name": "550W Mono PERC Panel",
            "sku": f"PNL-{slug_prefix}",
            "category": "solar_panel",
            "unit_of_measure": "pcs",
            "base_selling_price_inr": Decimal("14500.00"),
            "default_gst_rate_pct": Decimal("12.00"),
            "min_stock_level": Decimal("5"),
            "reorder_level": Decimal("10"),
        },
        purchase_cost_inr=Decimal("10000.00"),
    )
    inverter = create_company_product_with_cost(
        ctx=ctx,
        actor=owner,
        data={
            "name": "5kW Hybrid Inverter",
            "sku": f"INV-{slug_prefix}",
            "category": "hybrid_inverter",
            "unit_of_measure": "units",
            "is_serial_tracked": True,
            "default_warranty_months": 60,
            "base_selling_price_inr": Decimal("58000.00"),
            "default_gst_rate_pct": Decimal("18.00"),
        },
        purchase_cost_inr=Decimal("42000.00"),
    )
    cable = create_company_product_with_cost(
        ctx=ctx,
        actor=owner,
        data={
            "name": "4sqmm DC Solar Cable",
            "sku": f"CBL-{slug_prefix}",
            "category": "dc_cable",
            "unit_of_measure": "mtr",
            "is_serial_tracked": False,
            "base_selling_price_inr": Decimal("65.00"),
            "default_gst_rate_pct": Decimal("18.00"),
        },
        purchase_cost_inr=Decimal("42.00"),
    )
    return owner, comp, ctx, wh_main, wh_site, panel, inverter, cable


def test_supplier_crud_search_sort_and_financial_gating(app, client):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("sup")
    wm = register_user(email="wm_sup@test.in", password="Password123!", full_name="Warehouse Mgr")
    db.session.add(CompanyMembership(company_id=comp.id, user_id=wm.id, role="warehouse_manager", status="active"))

    sup1 = create_supplier(
        ctx=ctx,
        actor=owner,
        data={
            "name": "Alpha PV Distributors",
            "contact_person": "Rohan Kale",
            "phone": "9811112222",
            "email": "sales@alphapv.in",
            "gstin": "27AABCU9603R1ZM",
            "pan": "AABCU9603R",
            "supplier_category": "oem_manufacturer",
            "products_supplied": "Solar panels, Mounting structures",
            "payment_terms": "Net 30",
        },
    )
    sup2 = create_supplier(
        ctx=ctx,
        actor=owner,
        data={"name": "Zeta Inverters Pvt Ltd", "supplier_category": "distributor", "payment_terms": "Net 15"},
    )
    update_supplier(ctx=ctx, supplier=sup1, data={"name": "Alpha PV Distributors", "city": "Mumbai", "payment_terms": "Net 45"})

    po = create_purchase_order(
        ctx=ctx,
        actor=owner,
        supplier=sup1,
        warehouse=wh_main,
        items=[{"company_product_id": panel.id, "qty": Decimal("4"), "unit_price_inr": Decimal("10000"), "gst_rate_pct": Decimal("12")}],
        auto_approve=True,
    )
    create_supplier_bill(ctx=ctx, actor=owner, supplier=sup1, subtotal_inr=Decimal("40000"), gst_amount_inr=Decimal("4800"), po=po, supplier_bill_no="INV-A1")
    db.session.commit()
    sup1_id = str(sup1.id)

    # Owner checks search, filter, sort, and financial visibility on /suppliers and /suppliers/<id>
    _login(client, owner.email)
    list_html = client.get("/suppliers?q=Alpha&category=oem_manufacturer&sort=name_asc").get_data(as_text=True)
    assert "Alpha PV Distributors" in list_html
    assert "Zeta Inverters Pvt Ltd" not in list_html
    assert "44,800" in list_html  # AP balance visible to owner

    det_html = client.get(f"/suppliers/{sup1_id}").get_data(as_text=True)
    assert "AABCU9603R" in det_html
    assert "INV-A1" in det_html
    assert "44,800" in det_html

    # Warehouse manager lacks cost/finance perms: can view supplier ops, NOT financial bills or AP balance
    _login(client, wm.email)
    wm_list = client.get("/suppliers").get_data(as_text=True)
    assert "Alpha PV Distributors" in wm_list
    assert "Payable (INR)" not in wm_list

    wm_det = client.get(f"/suppliers/{sup1_id}").get_data(as_text=True)
    assert "Alpha PV Distributors" in wm_det
    assert "INV-A1" not in wm_det
    assert "Outstanding Payable" not in wm_det


def test_procurement_lifecycle_pr_po_partial_grn_idempotency_and_billing(app, client):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("proc")
    sup = create_supplier(ctx=ctx, actor=owner, data={"name": "SunTech Supply", "payment_terms": "50% Advance"})

    # 1. Draft PR -> Submit -> Reject with reason
    pr_rej = create_purchase_requisition(
        ctx=ctx,
        actor=owner,
        warehouse=wh_main,
        status="draft",
        items=[{"company_product_id": inverter.id, "qty": Decimal("2"), "unit_of_measure": "units"}],
        notes="Draft request",
    )
    assert pr_rej.status == "draft"
    submit_purchase_requisition(ctx=ctx, pr=pr_rej)
    assert pr_rej.status == "submitted"
    review_purchase_requisition(ctx=ctx, actor=owner, pr=pr_rej, decision="rejected", rejection_reason="Budget exceeded")
    assert pr_rej.status == "rejected"
    assert pr_rej.rejection_reason == "Budget exceeded"

    # 2. Approved PR -> Convert to PO with discount + IGST
    pr_ok = create_purchase_requisition(
        ctx=ctx,
        actor=owner,
        warehouse=wh_main,
        items=[{"company_product_id": inverter.id, "qty": Decimal("4"), "unit_of_measure": "units", "estimated_unit_cost_inr": Decimal("42000")}],
        needed_by_date=date.today() + timedelta(days=5),
    )
    review_purchase_requisition(ctx=ctx, actor=owner, pr=pr_ok, decision="approved")
    po = create_purchase_order(
        ctx=ctx,
        actor=owner,
        supplier=sup,
        warehouse=wh_main,
        pr=pr_ok,
        tax_mode="inter_state_igst",
        payment_terms="Net 30",
        delivery_address="Plot 12 MIDC Pune",
        save_as_draft=True,
        items=[{"company_product_id": inverter.id, "qty": Decimal("4"), "unit_price_inr": Decimal("40000"), "discount_pct": Decimal("10"), "gst_rate_pct": Decimal("18")}],
    )
    assert pr_ok.status == "converted"
    assert po.status == "draft"
    assert po.delivery_address == "Plot 12 MIDC Pune"
    assert po.subtotal_inr == Decimal("144000.00")  # 4 * 40000 * 0.9
    assert po.gst_amount_inr == Decimal("25920.00")  # 18% IGST
    assert po.lines[0].tax_amount_inr == Decimal("25920.00")
    assert po.total_amount_inr == Decimal("169920.00")

    approve_purchase_order(ctx=ctx, actor=owner, po=po, decision="submit")
    assert po.status == "pending_approval"
    approve_purchase_order(ctx=ctx, actor=owner, po=po, decision="approved")
    approve_purchase_order(ctx=ctx, actor=owner, po=po, decision="sent")
    assert po.status == "sent"

    pdf_bytes = render_po_pdf_bytes(po)
    assert pdf_bytes.startswith(b"%PDF")

    # 3. Partial GRN with Accepted=2, Damaged=1, Rejected=1 -> ONLY Accepted increases on_hand available stock!
    po_line = po.lines[0]
    token1 = uuid.uuid4()
    grn1 = receive_grn_against_po(
        ctx=ctx,
        actor=owner,
        po=po,
        line_receipts=[{
            "po_line_id": po_line.id,
            "qty": Decimal("2"),
            "damaged_qty": Decimal("1"),
            "rejected_qty": Decimal("1"),
            "serials": ["INV-SN-01", "INV-SN-02"],
        }],
        challan_number="CH-901",
        submission_token=token1,
    )
    assert po.status == "partially_received"
    bal = db.session.query(InventoryBalance).filter_by(company_id=comp.id, warehouse_id=wh_main.id, company_product_id=inverter.id).one()
    assert bal.on_hand_qty == Decimal("2")
    assert bal.damaged_qty == Decimal("1")
    assert bal.available_qty == Decimal("2")
    assert grn1.lines[0].received_qty == Decimal("2")
    assert grn1.lines[0].damaged_qty == Decimal("1")
    assert grn1.lines[0].rejected_qty == Decimal("1")

    sn_rec = db.session.query(InventorySerialNumber).filter_by(company_id=comp.id, serial_number="INV-SN-01").one()
    assert sn_rec.supplier_id == sup.id
    assert sn_rec.grn_id == grn1.id
    assert sn_rec.warranty_expires_on is not None

    # 4. Duplicate GRN submission with same token returns same GRN without double-counting stock
    grn_dup = receive_grn_against_po(
        ctx=ctx,
        actor=owner,
        po=po,
        line_receipts=[{"po_line_id": po_line.id, "qty": Decimal("2"), "serials": ["INV-SN-03", "INV-SN-04"]}],
        submission_token=token1,
    )
    assert grn_dup.id == grn1.id
    assert bal.on_hand_qty == Decimal("2")

    # 5. Receive remaining 2 units -> PO moves to 'received'
    receive_grn_against_po(
        ctx=ctx,
        actor=owner,
        po=po,
        line_receipts=[{"po_line_id": po_line.id, "qty": Decimal("2"), "serials": ["INV-SN-03", "INV-SN-04"]}],
    )
    assert po.status == "received"
    assert bal.on_hand_qty == Decimal("4")

    # 6. Billing integration: GRN NEVER creates/pays a bill automatically
    assert db.session.query(SupplierBill).filter_by(company_id=comp.id, po_id=po.id).count() == 0
    bill = create_supplier_bill(
        ctx=ctx, actor=owner, supplier=sup, subtotal_inr=grn1.total_value_inr, gst_amount_inr=Decimal("12960.00"), po=po, grn=grn1
    )
    assert bill.status == "unpaid"
    assert bill.balance_due_inr > Decimal("0")
    record_supplier_payment(ctx=ctx, actor=owner, bill=bill, amount_inr=bill.total_amount_inr)
    assert bill.status == "paid"
    assert bill.balance_due_inr == Decimal("0.00")


def test_warehouse_edit_and_multistep_transfer_lifecycle(app):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("wh")
    update_warehouse(
        ctx=ctx,
        actor=owner,
        warehouse=wh_site,
        code="WH-SITE",
        name="Nashik Regional Depot",
        city="Nashik",
        address="Ambad MIDC",
        manager_user_id=owner.id,
        is_active=True,
    )
    assert wh_site.name == "Nashik Regional Depot"
    assert wh_site.manager_user_id == owner.id

    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh_main, product=panel, qty=Decimal("20"), unit_cost_inr=Decimal("10000"))

    # Step 1: Submit transfer request (does not deduct stock yet)
    tr = submit_transfer_request(
        ctx=ctx, actor=owner, from_warehouse=wh_main, to_warehouse=wh_site, items=[{"company_product_id": panel.id, "qty": Decimal("6")}]
    )
    assert tr.status == "requested"
    bal_main = db.session.query(InventoryBalance).filter_by(company_id=comp.id, warehouse_id=wh_main.id, company_product_id=panel.id).one()
    assert bal_main.on_hand_qty == Decimal("20")

    # Rejected transfer cannot be dispatched
    tr_rej = submit_transfer_request(
        ctx=ctx, actor=owner, from_warehouse=wh_main, to_warehouse=wh_site, items=[{"company_product_id": panel.id, "qty": Decimal("2")}]
    )
    review_inventory_transfer_approval(ctx=ctx, actor=owner, transfer=tr_rej, decision="rejected")
    assert tr_rej.status == "cancelled"
    with pytest.raises(InventoryServiceError):
        dispatch_approved_transfer(ctx=ctx, actor=owner, transfer=tr_rej)

    # Step 2: Approve -> Dispatch -> Receive
    review_inventory_transfer_approval(ctx=ctx, actor=owner, transfer=tr, decision="approved")
    assert tr.status == "approved"

    dispatch_approved_transfer(ctx=ctx, actor=owner, transfer=tr, challan_number="TR-CH-1")
    assert tr.status == "dispatched"
    db.session.refresh(bal_main)
    assert bal_main.on_hand_qty == Decimal("14")
    bal_site = db.session.query(InventoryBalance).filter_by(company_id=comp.id, warehouse_id=wh_site.id, company_product_id=panel.id).one()
    assert bal_site.in_transit_qty == Decimal("6")

    tr_line = db.session.query(InventoryTransferLine).filter_by(transfer_id=tr.id).one()
    receive_inventory_transfer(ctx=ctx, actor=owner, transfer=tr, line_receipts=[{"line_id": tr_line.id, "received_good_qty": Decimal("5"), "damaged_in_transit_qty": Decimal("1")}])
    assert tr.status == "received"
    db.session.refresh(bal_site)
    assert bal_site.in_transit_qty == Decimal("0")
    assert bal_site.on_hand_qty == Decimal("5")
    assert bal_site.damaged_qty == Decimal("1")

    # Duplicate receipt must fail
    with pytest.raises(InventoryServiceError):
        receive_inventory_transfer(ctx=ctx, actor=owner, transfer=tr, received_good_qty=Decimal("1"))


def test_project_allocation_sales_order_bom_consumption_return_and_cancellation(app, client):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("proj")
    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh_main, product=panel, qty=Decimal("20"), unit_cost_inr=Decimal("10000"))
    record_opening_stock(
        ctx=ctx, actor=owner, warehouse=wh_main, product=inverter, qty=Decimal("2"), unit_cost_inr=Decimal("42000"), serial_numbers=["HINV-101", "HINV-102"]
    )
    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh_main, product=cable, qty=Decimal("100"), unit_cost_inr=Decimal("42"))

    cust = Customer(company_id=comp.id, customer_code="C-101", customer_name="Deshmukh Villa", phone="9900011223")
    db.session.add(cust)
    db.session.flush()

    q = create_draft_quotation(ctx=ctx, actor=owner, data={"title": "5kW Residential", "segment": "residential", "tax_mode": "intra_state_cgst_sgst", "customer_id": str(cust.id)})
    add_line_item(ctx=ctx, quotation=q, company_product=panel, item_name=panel.name, description="", hsn_code="8541", unit_of_measure="pcs", quantity=Decimal("10"), unit_price_inr=Decimal("14500"), gst_rate_pct=Decimal("12"))
    add_line_item(ctx=ctx, quotation=q, company_product=inverter, item_name=inverter.name, description="", hsn_code="8504", unit_of_measure="units", quantity=Decimal("1"), unit_price_inr=Decimal("58000"), gst_rate_pct=Decimal("18"))
    for st in ("in_review", "approved", "sent", "accepted"):
        transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status=st)

    project, _ = convert_quotation_to_project(ctx=ctx, actor=owner, quotation=q)
    # Create Sales Order linked to project -> auto-syncs ProjectMaterialReservation!
    so = create_sales_order(
        ctx=ctx,
        actor=owner,
        customer=cust,
        project=project,
        warehouse=wh_main,
        items=[
            {"company_product_id": panel.id, "item_name": panel.name, "qty": Decimal("10"), "unit_price_inr": Decimal("14500"), "gst_rate_pct": Decimal("12")},
            {"company_product_id": cable.id, "item_name": cable.name, "qty": Decimal("40"), "unit_price_inr": Decimal("65"), "gst_rate_pct": Decimal("18")},
        ],
    )
    assert isinstance(so, SalesOrder)

    bom_cable = db.session.query(ProjectMaterialReservation).filter_by(company_id=comp.id, project_id=project.id, company_product_id=cable.id).one()
    bom_panel = db.session.query(ProjectMaterialReservation).filter_by(company_id=comp.id, project_id=project.id, company_product_id=panel.id).one()
    assert bom_cable.planned_qty == Decimal("40")

    # Reserve -> Issue -> Consume -> Return -> Damage on DC Cable (bulk, no serial needed)
    reserve_project_material(ctx=ctx, actor=owner, project=project, warehouse=wh_main, product=cable, qty=Decimal("40"))
    issue_reserved_project_material(ctx=ctx, actor=owner, reservation=bom_cable, qty=Decimal("40"))
    mark_project_material_installed(ctx=ctx, reservation=bom_cable, qty=Decimal("30"), actor=owner)
    record_project_material_damage(ctx=ctx, actor=owner, reservation=bom_cable, qty=Decimal("2"), reason="Damaged while routing")
    record_project_material_return(ctx=ctx, actor=owner, warehouse=wh_main, product=cable, project=project, qty=Decimal("8"), condition="good")

    # Prevent over-consumption beyond net issued
    with pytest.raises(WarehouseOpsError):
        mark_project_material_installed(ctx=ctx, reservation=bom_cable, qty=Decimal("1"), actor=owner)

    db.session.refresh(bom_cable)
    assert bom_cable.installed_qty == Decimal("30")
    assert bom_cable.damaged_qty == Decimal("2")
    assert bom_cable.returned_qty == Decimal("8")

    # Warehouse availability API reflects available vs reserved accurately
    reserve_project_material(ctx=ctx, actor=owner, project=project, warehouse=wh_main, product=panel, qty=Decimal("10"))
    _login(client, owner.email)
    avail_resp = client.get(f"/api/inventory/warehouse-availability?warehouseId={wh_main.id}&productId={panel.id}").get_json()
    assert avail_resp["on_hand"] == 20.0
    assert avail_resp["reserved"] == 10.0
    assert avail_resp["available"] == 10.0

    # Reserve inverter too and test project cancellation releases unused reservations safely
    upsert_project_material_requirement(ctx=ctx, actor=owner, project=project, warehouse=wh_main, product=inverter, planned_qty=Decimal("1"))
    reserve_project_material(ctx=ctx, actor=owner, project=project, warehouse=wh_main, product=inverter, qty=Decimal("1"))

    update_project(
        ctx=ctx,
        project=project,
        project_name=project.project_name,
        status="cancelled",
        assigned_pm_id=project.assigned_pm_id,
        target_start_date=project.target_start_date,
        expected_completion_date=project.expected_completion_date,
        site_address=project.site_address,
        notes="Customer cancelled project",
    )
    db.session.refresh(bom_panel)
    assert bom_panel.reserved_qty == Decimal("0")
    assert bom_panel.status == "cancelled"
    bal_panel = db.session.query(InventoryBalance).filter_by(company_id=comp.id, warehouse_id=wh_main.id, company_product_id=panel.id).one()
    assert bal_panel.available_qty == Decimal("20")
    assert bal_panel.reserved_qty == Decimal("0")

    rel_mv = db.session.query(InventoryMovement).filter_by(company_id=comp.id, project_id=project.id, movement_type="project_release").all()
    assert len(rel_mv) >= 1


def test_alerts_exclude_reserved_and_prevent_negative_stock(app):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("alrt")
    sup = create_supplier(ctx=ctx, actor=owner, data={"name": "Alert Vendor"})
    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh_main, product=panel, qty=Decimal("10"), unit_cost_inr=Decimal("10000"))

    # Set reorder_level=5, max_stock=50, suggested=15, preferred supplier
    bal = set_reorder_level(
        ctx=ctx,
        actor=owner,
        warehouse=wh_main,
        product=panel,
        reorder_level=Decimal("5"),
        min_stock_level=Decimal("3"),
        max_stock_level=Decimal("50"),
        suggested_reorder_qty=Decimal("15"),
        preferred_supplier_id=sup.id,
    )
    cust = Customer(company_id=comp.id, customer_code="C-ALRT", customer_name="Alert Home", phone="9900099000")
    db.session.add(cust)
    db.session.flush()
    q = create_draft_quotation(ctx=ctx, actor=owner, data={"title": "Alert Proj", "segment": "residential", "customer_id": str(cust.id)})
    add_line_item(ctx=ctx, quotation=q, company_product=panel, item_name=panel.name, description="", hsn_code="8541", unit_of_measure="pcs", quantity=Decimal("8"), unit_price_inr=Decimal("14500"), gst_rate_pct=Decimal("12"))
    for st in ("in_review", "approved", "sent", "accepted"):
        transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status=st)
    proj, _ = convert_quotation_to_project(ctx=ctx, actor=owner, quotation=q)

    # Reserve 8 out of 10 -> on_hand=10 (above 5), available=2 (BELOW 5!)
    reserve_project_material(ctx=ctx, actor=owner, project=proj, warehouse=wh_main, product=panel, qty=Decimal("8"))
    db.session.refresh(bal)
    assert bal.on_hand_qty == Decimal("10")
    assert bal.available_qty == Decimal("2")

    alerts = compute_inventory_alerts(comp.id)
    assert len(alerts["below_reorder"]) == 1
    assert alerts["below_reorder"][0]["available_qty"] == Decimal("2")
    assert alerts["below_reorder"][0]["preferred_supplier"].name == "Alert Vendor"
    assert alerts["below_reorder"][0]["suggested_reorder_qty"] == Decimal("15")

    # Negative stock prevention (available_qty=2, deducting 5 must fail)
    with pytest.raises(InventoryServiceError):
        record_stock_adjustment_out(ctx=ctx, actor=owner, warehouse=wh_main, product=panel, qty=Decimal("5"), reason="Unauthorized deduction")


def test_serial_tracking_warranty_service_visibility(app, client):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("ser")
    sup = create_supplier(ctx=ctx, actor=owner, data={"name": "Inverter OEM Ltd"})
    po = create_purchase_order(
        ctx=ctx,
        actor=owner,
        supplier=sup,
        warehouse=wh_main,
        items=[{"company_product_id": inverter.id, "qty": Decimal("1"), "unit_price_inr": Decimal("42000"), "gst_rate_pct": Decimal("18")}],
        auto_approve=True,
    )
    receive_grn_against_po(ctx=ctx, actor=owner, po=po, line_receipts=[{"po_line_id": po.lines[0].id, "qty": Decimal("1"), "serials": ["GROWATT-8801"]}])

    cust = Customer(company_id=comp.id, customer_code="C-SER", customer_name="Sharma Residence", phone="9911223344")
    db.session.add(cust)
    db.session.flush()
    q = create_draft_quotation(ctx=ctx, actor=owner, data={"title": "Inverter Job", "segment": "residential", "customer_id": str(cust.id), "customer_name": "Sharma Residence"})
    add_line_item(ctx=ctx, quotation=q, company_product=inverter, item_name=inverter.name, description="", hsn_code="8504", unit_of_measure="units", quantity=Decimal("1"), unit_price_inr=Decimal("58000"), gst_rate_pct=Decimal("18"))
    for st in ("in_review", "approved", "sent", "accepted"):
        transition_quotation_status(ctx=ctx, actor=owner, quotation=q, target_status=st)
    proj, _ = convert_quotation_to_project(ctx=ctx, actor=owner, quotation=q)

    sn = db.session.query(InventorySerialNumber).filter_by(company_id=comp.id, serial_number="GROWATT-8801").one()
    res = reserve_project_material(ctx=ctx, actor=owner, project=proj, warehouse=wh_main, product=inverter, qty=Decimal("1"))
    issue_reserved_project_material(ctx=ctx, actor=owner, reservation=res, qty=Decimal("1"), serial_ids=[str(sn.id)])
    mark_project_material_installed(ctx=ctx, reservation=res, qty=Decimal("1"), actor=owner, serial_ids=[str(sn.id)], installation_date=date.today())

    db.session.refresh(sn)
    assert sn.status == "installed"
    assert sn.installed_on == date.today()
    wrec = db.session.query(WarrantyRecord).filter_by(company_id=comp.id, serial_number="GROWATT-8801").one()
    assert wrec.customer_id == proj.customer_id
    assert wrec.project_id == proj.id

    _login(client, owner.email)
    ser_list = client.get("/inventory/serials?q=GROWATT-8801").get_data(as_text=True)
    assert "GROWATT-8801" in ser_list
    assert "Sharma Residence" in ser_list

    ser_det = client.get(f"/inventory/serials/{sn.id}").get_data(as_text=True)
    assert "GROWATT-8801" in ser_det
    assert "Inverter OEM Ltd" in ser_det
    assert str(wrec.expires_on) in ser_det

    w_html = client.get("/service/warranties").get_data(as_text=True)
    assert "GROWATT-8801" in w_html


def test_14_reports_csv_and_rbac_permission_restrictions(app, client):
    owner, comp, ctx, wh_main, wh_site, panel, inverter, cable = _seed_company("rep")
    wm = register_user(email="wm_rep@test.in", password="Password123!", full_name="WM User")
    pm = register_user(email="pm_rep@test.in", password="Password123!", full_name="PM User")
    viewer = register_user(email="vw_rep@test.in", password="Password123!", full_name="Viewer User")
    db.session.add_all([
        CompanyMembership(company_id=comp.id, user_id=wm.id, role="warehouse_manager", status="active"),
        CompanyMembership(company_id=comp.id, user_id=pm.id, role="project_manager", status="active"),
        CompanyMembership(company_id=comp.id, user_id=viewer.id, role="viewer", status="active"),
    ])
    record_opening_stock(ctx=ctx, actor=owner, warehouse=wh_main, product=panel, qty=Decimal("12"), unit_cost_inr=Decimal("10000"))
    db.session.commit()

    # All 14 reports succeed for owner
    _login(client, owner.email)
    for rkey, _rlabel in REPORT_DEFINITIONS:
        rep = build_inventory_report(comp.id, rkey, can_view_cost=True, can_view_sup_fin=True)
        assert rep["restricted"] is False
        assert len(rep["columns"]) >= 3
        page = client.get(f"/inventory/reports?report={rkey}")
        assert page.status_code == 200
        csv_res = client.get(f"/inventory/reports/export.csv?report={rkey}")
        assert csv_res.status_code == 200
        assert csv_res.mimetype == "text/csv"

    # Warehouse manager & Project manager cannot access financial valuation or cost impact
    for restricted_user in (wm, pm):
        _login(client, restricted_user.email)
        val_csv = client.get("/inventory/reports/export.csv?report=valuation")
        assert val_csv.status_code == 403
        sup_csv = client.get("/inventory/reports/export.csv?report=supplier_purchases")
        assert sup_csv.status_code == 403
        inv_html = client.get("/inventory").get_data(as_text=True)
        assert "Stock Value" not in inv_html
        mv_html = client.get("/inventory/movements").get_data(as_text=True)
        assert "Cost Impact" not in mv_html

    # Viewer cannot mutate inventory or allocations (HTTP 403)
    _login(client, viewer.email)
    r_mut = client.post("/inventory/operations", data={"csrf_token": "", "action": "opening_stock"})
    assert r_mut.status_code == 403


def test_cross_tenant_isolation_inventory_module(app, client):
    owner_a, comp_a, ctx_a, wh_a, _wh2_a, panel_a, _inv_a, _cbl_a = _seed_company("tena")
    owner_b, comp_b, ctx_b, wh_b, _wh2_b, panel_b, _inv_b, _cbl_b = _seed_company("tenb")
    sup_a = create_supplier(ctx=ctx_a, actor=owner_a, data={"name": "Secret Tenant A Supplier"})
    po_a = create_purchase_order(
        ctx=ctx_a, actor=owner_a, supplier=sup_a, warehouse=wh_a,
        items=[{"company_product_id": panel_a.id, "qty": Decimal("5"), "unit_price_inr": Decimal("9999")}],
        auto_approve=True,
    )
    record_opening_stock(ctx=ctx_a, actor=owner_a, warehouse=wh_a, product=panel_a, qty=Decimal("10"), unit_cost_inr=Decimal("10000"))
    db.session.commit()

    # Log in as Company B owner and verify Company A entities are unreachable/hidden
    _login(client, owner_b.email)
    assert "Secret Tenant A Supplier" not in client.get("/suppliers").get_data(as_text=True)
    assert client.get(f"/suppliers/{sup_a.id}").status_code in (302, 404)
    assert client.get(f"/inventory/warehouses/{wh_a.id}").status_code in (302, 404)
    assert client.get(f"/procurement/po/{po_a.id}").status_code in (302, 404)
    assert client.get(f"/api/procurement/po/{po_a.id}/pdf").status_code == 404

    avail_cross = client.get(f"/api/inventory/warehouse-availability?warehouseId={wh_a.id}&productId={panel_a.id}").get_json()
    assert avail_cross["available"] == 0
