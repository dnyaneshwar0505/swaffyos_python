import re
import uuid
from decimal import Decimal

from swaffy.extensions import db
from swaffy.models import (
    Company,
    CompanyMembership,
    CompanyProduct,
    CompanyProjectStageTemplate,
    CompanySettings,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryMovement,
    InventoryMovementCost,
    InventorySerialNumber,
    InventoryTransfer,
    InventoryValuation,
    Project,
    ProjectStage,
    Supplier,
    User,
    Warehouse,
)
from swaffy.services.quote_svc import add_line_item, create_draft_quotation, transition_quotation_status
from swaffy.security import WorkspaceAuthorizationContext


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner(client, email="phase3@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "Phase3 Owner",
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
            "company_name": "Phase3 Solar EPC",
            "business_type": "both",
            "contact_email": "ops@phase3.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "Phase3 Owner",
        },
    ).status_code == 302
    return _csrf_cookie(client)


def test_phase3_projects_edit_stage_details_and_templates(app, client):
    csrf = _setup_owner(client, email="p3proj@solar.in")

    # Stage templates management (/settings/projects)
    assert client.get("/settings/projects?segment=residential").status_code == 200
    assert client.get("/settings/projects?segment=commercial").status_code == 200
    assert client.post(
        "/settings/projects",
        data={
            "csrf_token": csrf,
            "action": "save_template",
            "segment": "residential",
            "stage_order": "8",
            "stage_key": "quality_audit",
            "title": "Post-Commissioning QA Audit",
            "description": "Thermal check",
        },
    ).status_code == 302

    with app.app_context():
        user = db.session.query(User).filter_by(email="p3proj@solar.in").one()
        comp = db.session.query(Company).first()
        ctx = WorkspaceAuthorizationContext(
            user_id=str(user.id),
            company_id=str(comp.id),
            company_name=comp.name,
            company_slug=comp.slug,
            business_type=comp.business_type,
            role="owner",
            status="active",
        )
        assert db.session.query(CompanyProjectStageTemplate).filter_by(company_id=comp.id, stage_key="quality_audit").first() is not None
        q = create_draft_quotation(ctx=ctx, actor=user, data={"customer_name": "Ramesh Patil", "customer_phone": "9811122233", "segment": "residential", "system_capacity_kw": "5"})
        add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="5kW Kit", description="", hsn_code="8541", unit_of_measure="set", quantity=Decimal("1"), unit_price_inr=Decimal("250000"), gst_rate_pct=Decimal("12"))
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="in_review")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="approved")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="sent")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="accepted")
        qid, uid = str(q.id), str(user.id)

    # Convert to Project
    assert client.post(f"/projects/convert/{qid}", data={"csrf_token": csrf}).status_code == 302

    with app.app_context():
        proj = db.session.query(Project).first()
        pid = str(proj.id)
        stage_id = str(proj.stages[0].id)
        # Custom template was included in stages!
        assert any(s.stage_key == "quality_audit" for s in proj.stages)

    # Update Project details + Stage responsible user & target date
    assert client.post(
        f"/projects/{pid}",
        data={
            "csrf_token": csrf,
            "action": "update_project",
            "project_name": "Patil Residence 5kW",
            "status": "on_hold",
            "assigned_pm_id": uid,
            "target_start_date": "2027-03-01",
            "expected_completion_date": "2027-03-25",
            "site_address": "Aundh, Pune",
            "notes": "Customer painting roof",
        },
    ).status_code == 302

    assert client.post(
        f"/projects/{pid}",
        data={
            "csrf_token": csrf,
            "action": "update_stage_details",
            "stage_id": stage_id,
            "responsible_user_id": uid,
            "target_due_date": "2027-03-05",
            "notes": "Checklist verified",
        },
    ).status_code == 302

    with app.app_context():
        proj = db.session.get(Project, uuid.UUID(pid))
        assert proj.project_name == "Patil Residence 5kW"
        assert proj.status == "on_hold"
        assert proj.site_address == "Aundh, Pune"
        st = db.session.get(ProjectStage, uuid.UUID(stage_id))
        assert st.responsible_user_id == uuid.UUID(uid)
        assert st.target_due_date.isoformat() == "2027-03-05"


def test_phase3_inventory_valuation_two_step_transfers_damage_queue_and_grn_project(app, client):
    csrf = _setup_owner(client, email="p3inv@solar.in")

    # Create two warehouses, supplier, product, and a project
    assert client.post("/inventory/warehouses", data={"csrf_token": csrf, "code": "MAIN", "name": "Main Hub", "is_default": "on"}).status_code == 302
    assert client.post("/inventory/warehouses", data={"csrf_token": csrf, "code": "SITE", "name": "Site Store"}).status_code == 302
    assert client.post("/suppliers/new", data={"csrf_token": csrf, "name": "SunTech Supply", "city": "Mumbai"}).status_code == 302
    assert client.post(
        "/products/new",
        data={
            "csrf_token": csrf,
            "name": "5kW Hybrid Inverter",
            "category": "hybrid_inverter",
            "base_selling_price_inr": "55000",
            "gst_rate_pct": "12",
            "is_serial_tracked": "on",
        },
    ).status_code == 302

    with app.app_context():
        user = db.session.query(User).filter_by(email="p3inv@solar.in").one()
        comp = db.session.query(Company).first()
        ctx = WorkspaceAuthorizationContext(
            user_id=str(user.id),
            company_id=str(comp.id),
            company_name=comp.name,
            company_slug=comp.slug,
            business_type=comp.business_type,
            role="owner",
            status="active",
        )
        q = create_draft_quotation(ctx=ctx, actor=user, data={"customer_name": "Site Client", "customer_phone": "9900001111"})
        add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="5kW", description="", hsn_code="8504", unit_of_measure="unit", quantity=Decimal("1"), unit_price_inr=Decimal("60000"), gst_rate_pct=Decimal("12"))
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="in_review")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="approved")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="sent")
        transition_quotation_status(ctx=ctx, actor=user, quotation=q, target_status="accepted")
        qid = str(q.id)

    assert client.post(f"/projects/convert/{qid}", data={"csrf_token": csrf}).status_code == 302

    with app.app_context():
        wh_main = db.session.query(Warehouse).filter_by(code="MAIN").one()
        wh_site = db.session.query(Warehouse).filter_by(code="SITE").one()
        prod = db.session.query(CompanyProduct).first()
        sup = db.session.query(Supplier).first()
        proj = db.session.query(Project).first()
        mid, sid, pid, sup_id, proj_id = str(wh_main.id), str(wh_site.id), str(prod.id), str(sup.id), str(proj.id)

    # Opening Stock eligibility API before & after
    assert client.get(f"/api/inventory/opening-stock-eligibility?warehouseId={mid}&productId={pid}").get_json()["eligible"] is True

    # Opening stock: 4 units @ ₹1000
    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "opening_stock",
            "warehouse_id": mid,
            "product_id": pid,
            "qty": "4",
            "unit_cost_inr": "1000",
            "serial_numbers": "INV-1,INV-2,INV-3,INV-4",
            "reason": "Init",
        },
    ).status_code == 302
    assert client.get(f"/api/inventory/opening-stock-eligibility?warehouseId={mid}&productId={pid}").get_json()["eligible"] is False

    # GRN Receipt: 2 units @ ₹1300 -> weighted avg becomes (4000+2600)/6 = 1100.00
    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "grn_receipt",
            "warehouse_id": mid,
            "product_id": pid,
            "supplier_id": sup_id,
            "qty": "2",
            "unit_cost_inr": "1300",
            "serial_numbers": "INV-5,INV-6",
            "reason": "PO-101 GRN",
        },
    ).status_code == 302

    with app.app_context():
        val_main = db.session.query(InventoryValuation).filter_by(warehouse_id=uuid.UUID(mid), company_product_id=uuid.UUID(pid)).one()
        assert val_main.total_stock_value_inr == Decimal("6600.00")
        assert val_main.weighted_avg_unit_cost_inr == Decimal("1100.00")
        sn_map = {s.serial_number: str(s.id) for s in db.session.query(InventorySerialNumber).all()}

    # Two-step transfer: Dispatch INV-1, INV-2, INV-3 (3 units -> ₹3300 leaves MAIN; MAIN left with 3 units = ₹3300)
    assert client.post(
        "/inventory/transfers",
        data={
            "csrf_token": csrf,
            "action": "dispatch",
            "warehouse_id": mid,
            "to_warehouse_id": sid,
            "product_id": pid,
            "qty": "3",
            "serial_ids": [sn_map["INV-1"], sn_map["INV-2"], sn_map["INV-3"]],
            "notes": "Batch 1",
        },
    ).status_code == 302

    with app.app_context():
        tr = db.session.query(InventoryTransfer).filter_by(mode="two_step").one()
        tr_id = str(tr.id)
        bal_site = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(sid), company_product_id=uuid.UUID(pid)).one()
        assert bal_site.in_transit_qty == Decimal("3.000")
        val_main = db.session.query(InventoryValuation).filter_by(warehouse_id=uuid.UUID(mid), company_product_id=uuid.UUID(pid)).one()
        assert val_main.total_stock_value_inr == Decimal("3300.00")

    # Receive 2 good + 1 damaged (INV-3 damaged in transit)
    assert client.post(
        "/inventory/transfers",
        data={
            "csrf_token": csrf,
            "action": "receive",
            "transfer_id": tr_id,
            "received_good_qty": "2",
            "damaged_in_transit_qty": "1",
            "damaged_serial_ids": [sn_map["INV-3"]],
            "notes": "INV-3 cracked glass",
        },
    ).status_code == 302

    with app.app_context():
        bal_site = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(sid), company_product_id=uuid.UUID(pid)).one()
        assert bal_site.in_transit_qty == Decimal("0.000")
        assert bal_site.on_hand_qty == Decimal("2.000")
        assert bal_site.damaged_qty == Decimal("1.000")
        val_site = db.session.query(InventoryValuation).filter_by(warehouse_id=uuid.UUID(sid), company_product_id=uuid.UUID(pid)).one()
        assert val_site.total_stock_value_inr == Decimal("2200.00")

    # Request damage recovery on INV-3 @ SITE and Approve on /inventory/damage queue
    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "request_recovery",
            "warehouse_id": sid,
            "product_id": pid,
            "qty": "1",
            "serial_ids": [sn_map["INV-3"]],
            "reason": "Glass replaced under warranty",
        },
    ).status_code == 302

    with app.app_context():
        dmg_req = db.session.query(InventoryDamageRecoveryRequest).first()
        req_id = str(dmg_req.id)

    assert client.post(
        "/inventory/damage",
        data={"csrf_token": csrf, "request_id": req_id, "decision": "approve", "review_notes": "Verified working"},
    ).status_code == 302

    with app.app_context():
        bal_site = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(sid), company_product_id=uuid.UUID(pid)).one()
        assert bal_site.on_hand_qty == Decimal("3.000")
        assert bal_site.damaged_qty == Decimal("0.000")

    # Project Issue INV-4 from MAIN -> Return good back to MAIN -> Supplier Return INV-5 from MAIN
    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "project_issue",
            "warehouse_id": mid,
            "product_id": pid,
            "project_id": proj_id,
            "qty": "1",
            "serial_ids": [sn_map["INV-4"]],
            "reason": "Install dispatch",
        },
    ).status_code == 302
    assert len(client.get(f"/api/inventory/issued-serials?productId={pid}").get_json()["serials"]) == 1

    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "project_return_good",
            "warehouse_id": mid,
            "product_id": pid,
            "project_id": proj_id,
            "qty": "1",
            "serial_ids": [sn_map["INV-4"]],
            "reason": "Unused unit",
        },
    ).status_code == 302

    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf,
            "action": "supplier_return",
            "warehouse_id": mid,
            "product_id": pid,
            "supplier_id": sup_id,
            "qty": "1",
            "serial_ids": [sn_map["INV-5"]],
            "reason": "DOA unit",
        },
    ).status_code == 302

    with app.app_context():
        mvs = {m.movement_type for m in db.session.query(InventoryMovement).all()}
        assert {"opening_stock", "grn_receipt", "warehouse_transfer_out", "warehouse_transfer_in", "damage_recovery", "project_issue", "project_return_good", "supplier_return"} <= mvs
        # Movement cost entries exist for outbound & inbound
        assert db.session.query(InventoryMovementCost).count() >= 5


def test_phase3_profile_password_reset_workspace_settings_and_team_ownership(app, client):
    csrf = _setup_owner(client, email="p3admin@solar.in")

    # Profile update + password change + email verification
    assert client.post(
        "/profile",
        data={"csrf_token": csrf, "action": "update_profile", "full_name": "Updated Owner", "phone": "9876500000"},
    ).status_code == 302
    assert client.post(
        "/profile",
        data={"csrf_token": csrf, "action": "change_password", "current_password": "Password123!", "new_password": "NewPassword456!"},
    ).status_code == 302

    prof_html = client.post("/profile", data={"csrf_token": csrf, "action": "request_verification"}).get_data(as_text=True)
    m_ver = re.search(r'href="[^"]*(/verify-email/[^"]+)"', prof_html)
    assert m_ver is not None
    assert client.get(m_ver.group(1)).status_code == 302
    with app.app_context():
        owner = db.session.query(User).filter_by(email="p3admin@solar.in").one()
        assert owner.email_verified_at is not None

    # Workspace settings update
    assert client.post(
        "/workspace/settings",
        data={
            "csrf_token": csrf,
            "action": "update_workspace",
            "name": "Phase3 Renamed Solar",
            "business_type": "commercial",
            "contact_email": "hello@p3renamed.in",
            "contact_phone": "9123456789",
            "currency_code": "INR",
            "timezone": "Asia/Kolkata",
        },
    ).status_code == 302
    with app.app_context():
        comp = db.session.query(Company).first()
        assert comp.name == "Phase3 Renamed Solar"
        assert comp.business_type == "commercial"
        assert db.session.get(CompanySettings, comp.id).timezone == "Asia/Kolkata"

    # Team invite + suspend + ownership transfer + remove member
    assert client.post(
        "/workspace/team",
        data={"csrf_token": csrf, "action": "upsert_member", "email": "admin2@solar.in", "full_name": "Second Admin", "role": "company_admin", "status": "active"},
    ).status_code == 302
    assert client.post(
        "/workspace/team",
        data={"csrf_token": csrf, "action": "upsert_member", "email": "temp@solar.in", "full_name": "Temp Staff", "role": "sales_executive", "status": "active"},
    ).status_code == 302

    with app.app_context():
        u_admin2 = db.session.query(User).filter_by(email="admin2@solar.in").one()
        m_admin2 = db.session.query(CompanyMembership).filter_by(user_id=u_admin2.id).one()
        u_temp = db.session.query(User).filter_by(email="temp@solar.in").one()
        m_temp = db.session.query(CompanyMembership).filter_by(user_id=u_temp.id).one()
        m_admin2_id, m_temp_id = str(m_admin2.id), str(m_temp.id)

    assert client.post("/workspace/team", data={"csrf_token": csrf, "action": "set_status", "membership_id": m_temp_id, "target_status": "suspended"}).status_code == 302
    assert client.post("/workspace/team", data={"csrf_token": csrf, "action": "remove_member", "membership_id": m_temp_id}).status_code == 302
    assert client.post("/workspace/settings", data={"csrf_token": csrf, "action": "transfer_ownership", "target_membership_id": m_admin2_id}).status_code == 302

    with app.app_context():
        assert db.session.get(CompanyMembership, uuid.UUID(m_temp_id)) is None
        assert db.session.get(CompanyMembership, uuid.UUID(m_admin2_id)).role == "owner"
        owner = db.session.query(User).filter_by(email="p3admin@solar.in").one()
        assert db.session.query(CompanyMembership).filter_by(user_id=owner.id).one().role == "company_admin"

    # Logout and test /forgot-password + /reset-password/<token> + login with new password
    assert client.post("/logout", data={"csrf_token": csrf}).status_code == 302
    fp_csrf = _csrf_form(client.get("/forgot-password").get_data(as_text=True))
    fp_html = client.post("/forgot-password", data={"csrf_token": fp_csrf, "email": "p3admin@solar.in"}).get_data(as_text=True)
    m_rst = re.search(r'href="[^"]*(/reset-password/[^"]+)"', fp_html)
    assert m_rst is not None
    rst_path = m_rst.group(1)
    rst_csrf = _csrf_form(client.get(rst_path).get_data(as_text=True))
    assert client.post(
        rst_path,
        data={"csrf_token": rst_csrf, "password": "ResetPassword789!", "confirm_password": "ResetPassword789!"},
    ).status_code == 302

    login_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    assert client.post("/login", data={"csrf_token": login_csrf, "email": "p3admin@solar.in", "password": "ResetPassword789!"}).status_code == 302
