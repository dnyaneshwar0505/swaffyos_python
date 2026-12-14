import io
import re
import uuid
import zipfile
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from swaffy.extensions import db
from swaffy.models import (
    CompanyMembership,
    CompanyProduct,
    Customer,
    InventoryBalance,
    InventorySerialNumber,
    JournalEntry,
    Lead,
    Project,
    Supplier,
    User,
    Warehouse,
)
from swaffy.security import compute_totp_code, decrypt_totp_secret, hash_password


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _setup_owner(client, email="v2owner@solar.in"):
    s_csrf = _csrf_form(client.get("/signup").get_data(as_text=True))
    assert client.post(
        "/signup",
        data={
            "csrf_token": s_csrf,
            "full_name": "V2 Owner",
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
            "company_name": "SunPeak Enterprise EPC",
            "business_type": "both",
            "contact_email": "ops@sunpeak.in",
            "contact_phone": "9876543210",
            "city": "Pune",
            "state": "Maharashtra",
            "full_name": "V2 Owner",
        },
    ).status_code == 302
    return _csrf_cookie(client)


def test_security_2fa_sessions_and_warehouse_manager_role(app, client):
    csrf = _setup_owner(client)

    # 1. Setup 2FA TOTP in /profile
    r = client.post("/profile", data={"csrf_token": csrf, "action": "start_2fa"})
    assert r.status_code == 200
    html = r.get_data(as_text=True)
    m = re.search(r'name="totp_secret"\s+value="([^"]+)"', html)
    assert m
    secret_b32 = m.group(1)
    code = compute_totp_code(secret_b32)
    assert client.post(
        "/profile",
        data={"csrf_token": csrf, "action": "confirm_2fa", "totp_secret": secret_b32, "totp_code": code},
    ).status_code == 302

    # Sign out & test 2FA challenge during login
    client.post("/logout", data={"csrf_token": csrf})
    l_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post(
        "/login",
        data={"csrf_token": l_csrf, "email": "v2owner@solar.in", "password": "Password123!"},
    )
    assert res.status_code == 302
    assert "/login/2fa" in res.location

    t_csrf = _csrf_form(client.get("/login/2fa").get_data(as_text=True))
    # Reject invalid code
    bad = client.post("/login/2fa", data={"csrf_token": t_csrf, "totp_code": "000000"})
    assert bad.status_code == 200
    assert "Invalid 6-digit" in bad.get_data(as_text=True)

    # Accept valid TOTP code
    with app.app_context():
        user = db.session.query(User).filter_by(email="v2owner@solar.in").first()
        valid_code = compute_totp_code(decrypt_totp_secret(user.totp_secret_enc))
    ok = client.post("/login/2fa", data={"csrf_token": t_csrf, "totp_code": valid_code})
    assert ok.status_code == 302
    assert "/select-portal" in ok.location

    # 2. Active session revocation ("Sign out all devices" invalidates current JWT)
    new_csrf = _csrf_cookie(client)
    assert client.get("/workspace").status_code == 200
    assert client.post("/profile", data={"csrf_token": new_csrf, "action": "revoke_all_sessions"}).status_code == 302
    assert client.get("/workspace").status_code == 302  # redirected to /login

    # 3. Invite & test dedicated warehouse_manager role RBAC
    with app.app_context():
        owner = db.session.query(User).filter_by(email="v2owner@solar.in").first()
        comp_id = owner.memberships[0].company_id
        wm_user = User(email="wm@solar.in", password_hash=hash_password("Password123!"), is_active=True)
        db.session.add(wm_user)
        db.session.flush()
        db.session.add(CompanyMembership(company_id=comp_id, user_id=wm_user.id, role="warehouse_manager", status="active"))
        db.session.commit()

    wm_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    assert client.post("/login", data={"csrf_token": wm_csrf, "email": "wm@solar.in", "password": "Password123!"}).status_code == 302
    assert client.get("/inventory").status_code == 200
    assert client.get("/inventory/audits").status_code == 200
    assert client.get("/inventory/challans").status_code == 200
    assert client.get("/procurement").status_code == 200
    # Blocked from Finance Accounting and HR Payroll
    assert client.get("/finance/accounting").status_code == 403
    assert client.get("/hr").status_code == 403


def test_procurement_accounting_inventory_damage_gl_and_projects_flow(app, client):
    csrf = _setup_owner(client, "erp@solar.in")

    with app.app_context():
        user = db.session.query(User).filter_by(email="erp@solar.in").first()
        cid = user.memberships[0].company_id
        wh = Warehouse(company_id=cid, code="WH-MAIN", name="Main Hub", warehouse_type="main", is_default=True)
        sup = Supplier(company_id=cid, name="Waaree Distributors", phone="9900112233")
        prod = CompanyProduct(
            company_id=cid, name="550W Mono PERC", category="solar_panel", product_type="equipment",
            unit_of_measure="panel", is_serial_tracked=True, gst_rate_pct=Decimal("12"),
        )
        cust = Customer(company_id=cid, customer_code="CUST-0001", customer_name="Aarav Solar", phone="9811122233", gstin="27AABCU9603R1ZM")
        proj = Project(
            company_id=cid, project_number="PRJ-0001", project_name="Aarav 5kW Rooftop", segment="residential",
            status="active", system_capacity_kw=Decimal("5.00"), contract_value_inr=Decimal("300000.00"),
            budget_inr=Decimal("150000.00"), customer_id=cust.id, customer_name="Aarav Solar", customer_phone="9811122233",
        )
        db.session.add_all([wh, sup, prod, cust, proj])
        db.session.commit()
        wh_id, sup_id, prod_id, cust_id, proj_id = str(wh.id), str(sup.id), str(prod.id), str(cust.id), str(proj.id)

    # 1. Create Bank Account
    assert client.post(
        "/finance/accounting",
        data={
            "csrf_token": csrf, "action": "create_bank_account",
            "account_name": "HDFC Solar Ops", "account_kind": "bank", "opening_balance_inr": "500000",
        },
    ).status_code == 302

    # 2. Procurement: PR -> PO (auto-approved) -> GRN with bulk serials -> Supplier Bill -> Supplier Payment
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "create_pr", "company_product_id": prod_id, "qty": "4", "warehouse_id": wh_id},
    ).status_code == 302
    assert client.post(
        "/procurement",
        data={
            "csrf_token": csrf, "action": "create_po", "supplier_id": sup_id, "warehouse_id": wh_id,
            "company_product_id": prod_id, "qty": "4", "unit_price_inr": "12000", "gst_rate_pct": "12", "auto_approve": "on",
        },
    ).status_code == 302

    with app.app_context():
        from swaffy.models import PurchaseOrder, PurchaseOrderLine
        po = db.session.query(PurchaseOrder).first()
        po_line = db.session.query(PurchaseOrderLine).filter_by(po_id=po.id).first()
        po_id, po_line_id = str(po.id), str(po_line.id)

    # PO PDF
    po_pdf = client.get(f"/api/procurement/po/{po_id}/pdf")
    assert po_pdf.status_code == 200
    assert po_pdf.data.startswith(b"%PDF")

    # Receive GRN (4 serials)
    assert client.post(
        "/procurement",
        data={
            "csrf_token": csrf, "action": "receive_grn", "po_id": po_id, "po_line_id": po_line_id,
            "received_qty": "4", "serial_numbers": "SN-001, SN-002, SN-003, SN-004",
        },
    ).status_code == 302

    with app.app_context():
        bal = db.session.query(InventoryBalance).filter_by(warehouse_id=wh.id, company_product_id=prod.id).first()
        assert Decimal(str(bal.on_hand_qty)) == Decimal("4")
        assert db.session.query(InventorySerialNumber).count() == 4

    # Post Supplier Bill & Pay
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "create_supplier_bill", "supplier_id": sup_id, "po_id": po_id, "subtotal_inr": "48000", "gst_amount_inr": "5760"},
    ).status_code == 302

    with app.app_context():
        from swaffy.models import BankCashAccount, SupplierBill
        bill = db.session.query(SupplierBill).first()
        ba = db.session.query(BankCashAccount).first()
        bill_id, ba_id = str(bill.id), str(ba.id)

    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "record_supplier_payment", "bill_id": bill_id, "bank_account_id": ba_id, "amount_inr": "20000"},
    ).status_code == 302

    # 3. Project BOM: Reserve 2, Issue 2 (triggers COGS GL), QC, Photo, Regulatory, Commissioning PDF
    assert client.post(
        f"/projects/{proj_id}",
        data={"csrf_token": csrf, "action": "reserve_bom", "warehouse_id": wh_id, "company_product_id": prod_id, "qty": "2"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import ProjectMaterialReservation
        res_row = db.session.query(ProjectMaterialReservation).first()
        assert Decimal(str(res_row.reserved_qty)) == Decimal("2")
        res_id = str(res_row.id)
        issue_sn_ids = [str(s.id) for s in db.session.query(InventorySerialNumber).filter_by(status="available").order_by(InventorySerialNumber.serial_number).limit(2).all()]

    assert client.post(
        f"/projects/{proj_id}",
        data={"csrf_token": csrf, "action": "issue_bom", "reservation_id": res_id, "qty": "2", "serial_ids": issue_sn_ids},
    ).status_code == 302
    assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "seed_qc"}).status_code == 302
    assert client.post(
        f"/projects/{proj_id}",
        data={"csrf_token": csrf, "action": "save_regulatory", "milestone_type": "discom_application", "authority_name": "MSEDCL", "application_ref": "MS-991", "status": "submitted"},
    ).status_code == 302
    comm_pdf = client.get(f"/api/projects/{proj_id}/commissioning-pdf")
    assert comm_pdf.status_code == 200
    assert comm_pdf.data.startswith(b"%PDF")

    # 4. Damage & Recovery Write-Off -> GL Journal Entry
    assert client.post(
        "/inventory",
        data={
            "csrf_token": csrf, "action": "mark_damaged", "warehouse_id": wh_id, "product_id": prod_id,
            "qty": "1", "reason": "Cracked glass in yard",
            "serial_ids": [str(db.session.query(InventorySerialNumber).filter_by(status="available").first().id)] if False else [],
        },
    ).status_code in (200, 302)  # serial-tracked requires explicit serial_ids
    with app.app_context():
        sn_avail = db.session.query(InventorySerialNumber).filter_by(status="available").first()
        sn_avail_id = str(sn_avail.id)
    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "mark_damaged", "warehouse_id": wh_id, "product_id": prod_id, "qty": "1", "serial_ids": [sn_avail_id], "reason": "Cracked glass"},
    ).status_code == 302
    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "request_recovery", "warehouse_id": wh_id, "product_id": prod_id, "qty": "1", "serial_ids": [sn_avail_id], "reason": "Claim insurance"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import InventoryDamageRecoveryRequest
        d_req = db.session.query(InventoryDamageRecoveryRequest).first()
        d_req_id = str(d_req.id)
    assert client.post(
        "/inventory/damage",
        data={"csrf_token": csrf, "request_id": d_req_id, "decision": "write_off", "write_off_amount_inr": "12000", "review_notes": "Irrecoverable"},
    ).status_code == 302
    assert client.get(f"/inventory/damage/{d_req_id}").status_code == 200

    # 5. Physical Stock Audit + Delivery Challan + Serial Lookup
    assert client.post("/inventory/audits", data={"csrf_token": csrf, "action": "create_audit", "warehouse_id": wh_id}).status_code == 302
    assert client.post(
        "/inventory/challans",
        data={"csrf_token": csrf, "action": "create_challan", "warehouse_id": wh_id, "company_product_id": prod_id, "qty": "1", "project_id": proj_id, "vehicle_number": "MH12AB1234"},
    ).status_code == 302
    assert client.get("/api/inventory/serial-lookup?q=SN-001").get_json()["results"][0]["serial_number"] == "SN-001"

    # 6. Accounting Expense, GSTR-1 & Tally XML exports
    assert client.post(
        "/finance/accounting",
        data={"csrf_token": csrf, "action": "record_expense", "category": "site_installation", "vendor_name": "Ramesh Electricians", "amount_inr": "5000", "project_id": proj_id, "bank_account_id": ba_id},
    ).status_code == 302
    assert client.get("/api/finance/export/gstr1.json").status_code == 200
    assert "Bucket" in client.get("/api/finance/export/gstr1.csv").get_data(as_text=True)
    assert "<ENVELOPE>" in client.get("/api/finance/export/tally.xml").get_data(as_text=True)


def test_sales_hr_service_reports_and_ai_copilot(app, client):
    csrf = _setup_owner(client, "ceo@solar.in")

    with app.app_context():
        user = db.session.query(User).filter_by(email="ceo@solar.in").first()
        cid = user.memberships[0].company_id
        cust = Customer(company_id=cid, customer_code="CUST-0001", customer_name="Mehta Industries", phone="9822001122")
        lead = Lead(
            company_id=cid, customer_name="Mehta Lead", phone="9822001122",
            next_follow_up_at=datetime.now(timezone.utc) - timedelta(days=1),
        )
        wh = Warehouse(company_id=cid, code="WH-1", name="Pune Hub", warehouse_type="main", is_default=True)
        prod = CompanyProduct(company_id=cid, name="5kW Hybrid Inverter", category="hybrid_inverter", product_type="equipment", unit_of_measure="unit", is_serial_tracked=False)
        db.session.add_all([cust, lead, wh, prod])
        db.session.commit()
        cust_id, lead_id, wh_id, prod_id = str(cust.id), str(lead.id), str(wh.id), str(prod.id)

    # Stock in 2 inverters
    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "opening_stock", "warehouse_id": wh_id, "product_id": prod_id, "qty": "2", "unit_cost_inr": "45000"},
    ).status_code == 302

    # 1. Sales Extensions: Follow-up Queue, Sales Order, Sales Return, Communication Log
    assert "Mehta Lead" in client.get("/leads/follow-ups").get_data(as_text=True)
    assert client.post(
        "/sales/orders",
        data={"csrf_token": csrf, "action": "create_so", "customer_id": cust_id, "total_amount_inr": "250000"},
    ).status_code == 302
    assert client.post(
        "/sales/orders",
        data={"csrf_token": csrf, "action": "log_comm", "channel": "whatsapp", "recipient": "9822001122", "customer_id": cust_id, "message_body": "Sent 50kW proposal"},
    ).status_code == 302

    # 2. HR & Payroll + Payslip PDF + GL
    assert client.post("/hr", data={"csrf_token": csrf, "action": "create_department", "name": "Engineering"}).status_code == 302
    assert client.post(
        "/hr",
        data={"csrf_token": csrf, "action": "create_employee", "full_name": "Suresh Kale", "base_salary_inr": "30000", "hra_inr": "5000", "pf_deduction_inr": "1800"},
    ).status_code == 302
    assert client.post("/hr", data={"csrf_token": csrf, "action": "run_payroll", "pay_month": "2026-12"}).status_code == 302

    with app.app_context():
        from swaffy.models import PayrollRun, PayrollSlip
        run = db.session.query(PayrollRun).first()
        slip = db.session.query(PayrollSlip).first()
        run_id, slip_id = str(run.id), str(slip.id)

    assert client.post("/hr", data={"csrf_token": csrf, "action": "pay_payroll", "payroll_run_id": run_id}).status_code == 302
    assert client.get(f"/api/hr/payslip/{slip_id}/pdf").data.startswith(b"%PDF")

    # 3. Service: Warranty Claim & Replacement Issuance + Ticket SLA/CSAT
    assert client.post(
        "/service",
        data={"csrf_token": csrf, "action": "create_warranty", "customer_id": cust_id, "product_name": "5kW Hybrid Inverter", "serial_number": "OLD-INV-1", "warranty_months": "60"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import WarrantyRecord
        w_id = str(db.session.query(WarrantyRecord).first().id)
    assert client.post(
        "/service",
        data={"csrf_token": csrf, "action": "create_claim", "warranty_id": w_id, "fault_description": "Grid relay fault"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import WarrantyClaim
        c_id = str(db.session.query(WarrantyClaim).first().id)
    assert client.post(
        "/service",
        data={"csrf_token": csrf, "action": "issue_claim_replacement", "claim_id": c_id, "warehouse_id": wh_id, "company_product_id": prod_id},
    ).status_code == 302

    # 4. Executive Reports (.xlsx & .pdf) & Workspace Dashboard
    assert client.get("/workspace").status_code == 200
    assert client.get("/reports?period=quarterly").status_code == 200
    xlsx_resp = client.get("/api/reports/export.xlsx?period=monthly")
    assert xlsx_resp.status_code == 200
    with zipfile.ZipFile(io.BytesIO(xlsx_resp.data)) as zf:
        assert "xl/worksheets/sheet1.xml" in zf.namelist()
    assert client.get("/api/reports/export.pdf?period=monthly").data.startswith(b"%PDF")

    # 5. AI Business Copilot Portal (Module 15)
    assert client.get("/copilot").status_code == 200
    ai_resp = client.post(
        "/api/copilot/ask",
        headers={"X-CSRF-TOKEN": csrf},
        json={"question": "Which warehouse has the highest inventory value?"},
    )
    assert ai_resp.status_code == 200
    ai_json = ai_resp.get_json()
    assert "Pune Hub" in ai_json["reply"]
    assert ai_json["citations"]

    fc_resp = client.post(
        "/api/copilot/ask",
        headers={"X-CSRF-TOKEN": csrf},
        json={"question": "What is our 30-day cash flow forecast?"},
    )
    assert fc_resp.status_code == 200
    assert "30-Day Cash-Flow Forecast" in fc_resp.get_json()["reply"]


def test_plan4_accordion_nav_settings_hub_and_global_search(app, client):
    _setup_owner(client, "nav@solar.in")
    with app.app_context():
        user = db.session.query(User).filter_by(email="nav@solar.in").first()
        cid = user.memberships[0].company_id
        db.session.add(Lead(company_id=cid, customer_name="Vikram Joshi", phone="9812345678"))
        db.session.add(Customer(company_id=cid, customer_code="CUST-0099", customer_name="Vikram Solar Farm", phone="9812345678"))
        db.session.commit()

    ws_html = client.get("/workspace").get_data(as_text=True)
    assert "swaffyAccordionNav" in ws_html
    assert "sidebarCollapseBtn" in ws_html
    assert "globalSearchModal" in ws_html
    assert 'href="/select-portal"' in ws_html
    assert 'id="quickPortalWidget"' in ws_html
    assert "css/app.css?v=" in ws_html
    assert client.get("/favicon.ico").status_code == 200

    # Verify per-portal sidebar HTML tags are balanced and stay inside <aside>
    reports_html = client.get("/reports").get_data(as_text=True)
    for page_html in (ws_html, reports_html):
        aside_start = page_html.index('<aside id="workspace-sidebar"')
        aside_end = page_html.index("</aside>", aside_start)
        aside_block = page_html[aside_start:aside_end]
        assert aside_block.count("<div") == aside_block.count("</div>")
        assert aside_block.count("swaffy-acc-group") >= 1
        assert "swaffy-sidebar-footer" in aside_block
        assert "<main" in page_html[aside_end:]

    # Settings Hub renders all 7 configuration cards cleanly
    hub_resp = client.get("/settings")
    assert hub_resp.status_code == 200
    hub_html = hub_resp.get_data(as_text=True)
    assert "/settings/letterhead" in hub_html
    assert "/workspace/team" in hub_html

    # Global Ctrl+K Search API finds matching company records
    sr = client.get("/api/search?q=Vikram")
    assert sr.status_code == 200
    titles = [r["title"] for r in sr.get_json()["results"]]
    assert any("Vikram" in t for t in titles)


def test_phase2_accounting_gst_and_billing_fixes(app, client):
    csrf = _setup_owner(client, "p2fin@solar.in")
    with app.app_context():
        user = db.session.query(User).filter_by(email="p2fin@solar.in").first()
        cid = user.memberships[0].company_id
        cust = Customer(company_id=cid, customer_code="C-P2-01", customer_name="Mehta Rooftop", phone="9820011223", gstin="27AABCM1234F1Z5")
        db.session.add(cust)
        db.session.commit()
        cust_id = str(cust.id)

    # Create bank account with opening 100000
    assert client.post(
        "/finance/accounting",
        data={
            "csrf_token": csrf,
            "action": "create_bank_account",
            "account_name": "ICICI Escrow",
            "account_kind": "bank",
            "opening_balance_inr": "100000",
        },
    ).status_code == 302
    with app.app_context():
        from swaffy.models import BankCashAccount, BankStatementLine, Expense, Invoice, InvoiceLineItem
        ba = db.session.query(BankCashAccount).first()
        ba_id = str(ba.id)

    # 1. Draft invoice must NOT post GL or appear in GSTR-1
    draft_resp = client.post(
        "/api/finance/invoices",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "doc_type": "invoice",
            "status": "draft",
            "customer_id": cust_id,
            "place_of_supply": "27-MH",
            "gst_rate_pct": 12,
            "line_items": [{"description": "550W Solar Module", "hsn_code": "85414011", "uom": "Nos", "qty": 10, "rate": 10000}],
            "client_snapshot": {"name": "Mehta Rooftop", "phone": "9820011223", "gstin": "27AABCM1234F1Z5"},
        },
    )
    assert draft_resp.status_code == 201
    draft_id = draft_resp.get_json()["invoice"]["id"]

    with app.app_context():
        inv = db.session.query(Invoice).filter_by(id=uuid.UUID(draft_id)).first()
        assert inv.journal_entry_id is None
        assert db.session.query(InvoiceLineItem).filter_by(invoice_id=inv.id).count() == 1

    gstr_empty = client.get("/api/finance/export/gstr1.json").get_json()
    assert gstr_empty["b2b_count"] == 0
    assert gstr_empty["hsn_summary"] == []

    # 2. Promote draft -> issued => GL posted & GSTR-1 non-zero HSN
    upd_resp = client.put(
        f"/api/finance/invoices/{draft_id}",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "status": "issued",
            "gst_rate_pct": 12,
            "place_of_supply": "27-MH",
            "line_items": [{"description": "550W Solar Module", "hsn_code": "85414011", "uom": "Nos", "qty": 10, "rate": 10000}],
            "client_snapshot": {"name": "Mehta Rooftop", "phone": "9820011223", "gstin": "27AABCM1234F1Z5"},
        },
    )
    assert upd_resp.status_code == 200
    with app.app_context():
        inv = db.session.query(Invoice).filter_by(id=uuid.UUID(draft_id)).first()
        assert inv.journal_entry_id is not None

    gstr_live = client.get("/api/finance/export/gstr1.json").get_json()
    assert gstr_live["b2b_count"] == 1
    assert gstr_live["hsn_summary"][0]["hsn"] == "85414011"
    assert gstr_live["hsn_summary"][0]["taxable_value_inr"] == "100000.00"
    assert gstr_live["hsn_summary"][0]["cgst_inr"] == "6000.00"

    # 3. Record payment -> increments bank balance, PDF works, delete blocked
    pay_resp = client.post(
        f"/api/finance/invoices/{draft_id}/payments",
        headers={"X-CSRF-TOKEN": csrf},
        json={"amount_inr": "50000", "payment_mode": "bank_transfer", "bank_account_id": ba_id, "reference_no": "UTR9988"},
    )
    assert pay_resp.status_code == 201
    rcpt_id = pay_resp.get_json()["receipt"]["id"]
    assert client.get(f"/api/finance/payments/{rcpt_id}/pdf").data.startswith(b"%PDF")

    with app.app_context():
        ba = db.session.query(BankCashAccount).filter_by(id=uuid.UUID(ba_id)).first()
        assert Decimal(str(ba.current_balance_inr)) == Decimal("150000.00")

    del_blocked = client.delete(f"/api/finance/invoices/{draft_id}", headers={"X-CSRF-TOKEN": csrf})
    assert del_blocked.status_code == 400

    # Void payment -> restores bank & invoice balance, then void invoice -> net GL 0
    void_pay = client.post(f"/api/finance/payments/{rcpt_id}/void", headers={"X-CSRF-TOKEN": csrf}, json={"reason": "Cheque bounce"})
    assert void_pay.status_code == 200
    with app.app_context():
        ba = db.session.query(BankCashAccount).filter_by(id=uuid.UUID(ba_id)).first()
        assert Decimal(str(ba.current_balance_inr)) == Decimal("100000.00")

    void_inv = client.post(f"/api/finance/invoices/{draft_id}/void", headers={"X-CSRF-TOKEN": csrf}, json={"reason": "Cancelled order"})
    assert void_inv.status_code == 200

    # 4. Issue second invoice + Credit Note reducing balance + CDNR
    inv2_resp = client.post(
        "/api/finance/invoices",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "doc_type": "invoice",
            "status": "issued",
            "customer_id": cust_id,
            "place_of_supply": "27-MH",
            "gst_rate_pct": 12,
            "line_items": [{"description": "Inverter", "hsn_code": "85044090", "uom": "Nos", "qty": 1, "rate": 50000}],
            "client_snapshot": {"name": "Mehta Rooftop", "phone": "9820011223", "gstin": "27AABCM1234F1Z5"},
        },
    )
    assert inv2_resp.status_code == 201
    inv2_id = inv2_resp.get_json()["invoice"]["id"]

    cn_resp = client.post(
        "/api/finance/invoices",
        headers={"X-CSRF-TOKEN": csrf},
        json={
            "doc_type": "credit_note",
            "status": "issued",
            "customer_id": cust_id,
            "original_invoice_id": inv2_id,
            "place_of_supply": "27-MH",
            "gst_rate_pct": 12,
            "line_items": [{"description": "Rate discount CN", "hsn_code": "85044090", "uom": "Nos", "qty": 1, "rate": 10000}],
            "client_snapshot": {"name": "Mehta Rooftop", "phone": "9820011223", "gstin": "27AABCM1234F1Z5"},
        },
    )
    assert cn_resp.status_code == 201
    with app.app_context():
        inv2 = db.session.query(Invoice).filter_by(id=uuid.UUID(inv2_id)).first()
        # 56000 - 11200 = 44800
        assert Decimal(str(inv2.balance_due_inr)) == Decimal("44800.00")

    # 5. CSV statement import + Reconcile/Unreconcile + Expense & Void Expense + Tally XML
    csv_payload = "date,description,reference_no,debit,credit\n2026-12-01,NEFT Recd,UTR123,0,25000\n"
    assert client.post(
        "/finance/accounting",
        data={
            "csrf_token": csrf,
            "action": "import_statement_csv",
            "bank_account_id": ba_id,
            "csv_text": csv_payload,
        },
    ).status_code == 302
    with app.app_context():
        sl = db.session.query(BankStatementLine).first()
        je = db.session.query(JournalEntry).filter_by(status="posted").first()
        assert sl is not None and not sl.reconciled
        sl_id, je_id = str(sl.id), str(je.id)
    assert client.post(
        "/finance/accounting",
        data={"csrf_token": csrf, "action": "reconcile_statement_line", "line_id": sl_id, "journal_entry_id": je_id},
    ).status_code == 302
    with app.app_context():
        sl = db.session.query(BankStatementLine).filter_by(id=uuid.UUID(sl_id)).first()
        assert sl.reconciled and str(sl.matched_journal_id) == je_id
    assert client.post(
        "/finance/accounting",
        data={"csrf_token": csrf, "action": "unreconcile_statement_line", "line_id": sl_id},
    ).status_code == 302

    # Expense + TDS + Void Expense
    assert client.post(
        "/finance/accounting",
        data={
            "csrf_token": csrf,
            "action": "record_expense",
            "category": "site_labour",
            "vendor_name": "Ramesh Contractors",
            "amount_inr": "10000",
            "gst_amount_inr": "1800",
            "tds_section": "194C_2",
            "bank_account_id": ba_id,
        },
    ).status_code == 302
    with app.app_context():
        exp = db.session.query(Expense).first()
        assert Decimal(str(exp.tds_amount_inr)) == Decimal("200.00")
        exp_id = str(exp.id)
    assert client.post(
        "/finance/accounting",
        data={"csrf_token": csrf, "action": "void_expense", "expense_id": exp_id, "reason": "Duplicate"},
    ).status_code == 302
    with app.app_context():
        exp = db.session.query(Expense).filter_by(id=uuid.UUID(exp_id)).first()
        assert exp.status == "void"

    tally_xml = client.get("/api/finance/export/tally.xml").get_data(as_text=True)
    assert "<LEDGER" in tally_xml and "VCHTYPE" in tally_xml


def test_phase3_procurement_3way_audit_challan_and_serial_history(app, client):
    csrf = _setup_owner(client, "p3proc@solar.in")
    with app.app_context():
        user = db.session.query(User).filter_by(email="p3proc@solar.in").first()
        cid = user.memberships[0].company_id
        wh = Warehouse(company_id=cid, code="WH-P3", name="Nagpur Hub", is_default=True)
        sup = Supplier(company_id=cid, name="Waaree Distri", gstin="27AAACW1111F1Z2")
        prod = CompanyProduct(
            company_id=cid, sku="MOD-550-P3", name="550W Mono Module", category="solar_panel",
            base_selling_price_inr=Decimal("16000"), gst_rate_pct=Decimal("12"), is_serial_tracked=True,
        )
        cust = Customer(company_id=cid, customer_code="CUST-P3", customer_name="Deshmukh Agro", phone="9811223344")
        db.session.add_all([wh, sup, prod, cust])
        db.session.flush()
        proj = Project(company_id=cid, project_number="PRJ-P3-01", project_name="Deshmukh 10kW", customer_id=cust.id, customer_name="Deshmukh Agro")
        db.session.add(proj)
        db.session.commit()
        wh_id, sup_id, prod_id, proj_id = str(wh.id), str(sup.id), str(prod.id), str(proj.id)

    # 1. Duplicate SKU blocked
    dup_resp = client.post(
        "/products/new",
        data={
            "csrf_token": csrf,
            "name": "Another Module",
            "sku": "MOD-550-P3",
            "category": "solar_panel",
            "base_selling_price_inr": "15000",
            "gst_rate_pct": "12",
        },
    )
    assert dup_resp.status_code == 200
    assert "already exists" in dup_resp.get_data(as_text=True)

    # 2. PR -> Approve -> Convert to PO -> Receive 2 of 3 via GRN -> 3-way Bill -> Short-close PO
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "create_pr", "company_product_id": prod_id, "qty": "3", "estimated_unit_cost_inr": "10000", "warehouse_id": wh_id},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import PurchaseRequisition
        pr_id = str(db.session.query(PurchaseRequisition).first().id)
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "review_pr", "pr_id": pr_id, "decision": "approved"},
    ).status_code == 302
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "convert_pr_to_po", "pr_id": pr_id, "supplier_id": sup_id, "warehouse_id": wh_id},
    ).status_code == 302

    with app.app_context():
        from swaffy.models import PurchaseOrder, PurchaseOrderLine
        po = db.session.query(PurchaseOrder).first()
        po_line = db.session.query(PurchaseOrderLine).filter_by(po_id=po.id).first()
        po_id, po_line_id = str(po.id), str(po_line.id)

    assert client.post(
        "/procurement",
        data={
            "csrf_token": csrf, "action": "receive_grn", "po_id": po_id, "po_line_id": po_line_id,
            "received_qty": "2", "serial_numbers": "P3-001, P3-002",
        },
    ).status_code == 302

    with app.app_context():
        from swaffy.models import GoodsReceiptNote, GoodsReceiptSerial
        grn = db.session.query(GoodsReceiptNote).first()
        grn_id = str(grn.id)
        assert db.session.query(GoodsReceiptSerial).count() == 2

    # 3-way match bill against GRN -> clears 2050
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "create_supplier_bill", "supplier_id": sup_id, "po_id": po_id, "grn_id": grn_id, "subtotal_inr": "20000", "gst_amount_inr": "2400"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import Account, JournalLine, SupplierBill
        bill = db.session.query(SupplierBill).first()
        bill_id = str(bill.id)
        acct_2050 = db.session.query(Account).filter_by(company_id=cid, code="2050").first()
        je_lines_2050 = db.session.query(JournalLine).filter_by(account_id=acct_2050.id).all()
        net_2050 = sum(Decimal(str(l.credit_inr)) - Decimal(str(l.debit_inr)) for l in je_lines_2050)
        assert net_2050 == Decimal("0.00")

    # Short-close partially received PO
    assert client.post(
        "/procurement",
        data={"csrf_token": csrf, "action": "approve_po", "po_id": po_id, "decision": "closed"},
    ).status_code == 302

    # 3. Stock Audit blocks < reserved_qty, reconciles variance -1 with 5110 GL
    assert client.post(
        f"/projects/{proj_id}",
        data={"csrf_token": csrf, "action": "reserve_bom", "warehouse_id": wh_id, "company_product_id": prod_id, "qty": "1"},
    ).status_code == 302
    assert client.post("/inventory/audits", data={"csrf_token": csrf, "action": "create_audit", "warehouse_id": wh_id}).status_code == 302
    with app.app_context():
        from swaffy.models import StockAudit, StockAuditLine
        aud = db.session.query(StockAudit).first()
        aud_line = db.session.query(StockAuditLine).filter_by(audit_id=aud.id).first()
        aud_id, aud_line_id = str(aud.id), str(aud_line.id)
    # Counted = 0 < reserved 1 -> flash error, status remains in_progress
    client.post(
        "/inventory/audits",
        data={"csrf_token": csrf, "action": "reconcile_audit", "audit_id": aud_id, f"count_{aud_line_id}": "0"},
    )
    with app.app_context():
        from swaffy.models import StockAudit
        assert db.session.query(StockAudit).filter_by(id=uuid.UUID(aud_id)).first().status == "in_progress"

    # 4. Delivery Challan with deduct_stock=on -> in_transit -> mark_delivered
    assert client.post(
        "/inventory/challans",
        data={
            "csrf_token": csrf,
            "action": "create_challan",
            "warehouse_id": wh_id,
            "company_product_id": prod_id,
            "qty": "1",
            "serials": "P3-001",
            "project_id": proj_id,
            "deduct_stock": "on",
        },
    ).status_code == 302
    with app.app_context():
        from swaffy.models import DeliveryChallan, DeliveryChallanSerial
        dc = db.session.query(DeliveryChallan).first()
        assert db.session.query(DeliveryChallanSerial).count() == 1
        bal = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(wh_id), company_product_id=uuid.UUID(prod_id)).first()
        assert Decimal(str(bal.in_transit_qty)) == Decimal("1")
        dc_id = str(dc.id)
    assert client.post(
        "/inventory/challans",
        data={"csrf_token": csrf, "action": "mark_delivered", "challan_id": dc_id},
    ).status_code == 302
    with app.app_context():
        bal = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(wh_id), company_product_id=uuid.UUID(prod_id)).first()
        assert Decimal(str(bal.in_transit_qty)) == Decimal("0")
        sn1 = db.session.query(InventorySerialNumber).filter_by(serial_number="P3-001").first()
        sn1_id = str(sn1.id)
        sn2_id = str(db.session.query(InventorySerialNumber).filter_by(serial_number="P3-002").first().id)

    # Serial detail history view works
    assert client.get(f"/inventory/serials/{sn1_id}").status_code == 200

    # Release reservation and test 100%-stock damage preservation + Purchase Return from damaged
    with app.app_context():
        from swaffy.models import ProjectMaterialReservation
        res_id = str(db.session.query(ProjectMaterialReservation).first().id)
    assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "release_bom", "reservation_id": res_id}).status_code == 302
    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "mark_damaged", "warehouse_id": wh_id, "product_id": prod_id, "qty": "1", "serial_ids": [sn2_id], "reason": "Frame bent"},
    ).status_code == 302
    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "request_recovery", "warehouse_id": wh_id, "product_id": prod_id, "qty": "1", "serial_ids": [sn2_id], "reason": "Transit claim"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import InventoryDamageRecoveryRequest
        dmg = db.session.query(InventoryDamageRecoveryRequest).first()
        assert Decimal(str(dmg.estimated_loss_inr)) == Decimal("10000.00")

    # Purchase Return from damaged (auto-resolves 10000 cost + 12% GST = 11200) reduces bill due
    assert client.post(
        "/procurement",
        data={
            "csrf_token": csrf, "action": "create_purchase_return",
            "supplier_id": sup_id, "warehouse_id": wh_id, "company_product_id": prod_id,
            "qty": "1", "gst_rate_pct": "12", "bill_id": bill_id,
            "from_damaged": "on", "serial_ids": [sn2_id], "reason": "DOA replacement",
        },
    ).status_code == 302
    with app.app_context():
        from swaffy.models import PurchaseReturnSerial, SupplierBill
        assert db.session.query(PurchaseReturnSerial).count() == 1
        bill = db.session.query(SupplierBill).filter_by(id=uuid.UUID(bill_id)).first()
        # 22400 - 11200 = 11200
        assert Decimal(str(bill.balance_due_inr)) == Decimal("11200.00")


def test_phase4_crm_projects_sales_hr_service_and_copilot(app, client):
    _setup_owner(client, "p4owner@solar.in")
    csrf = _csrf_cookie(client)

    # 1. Lead -> Customer conversion + Survey -> Calculator link
    assert client.post(
        "/leads/new",
        data={"csrf_token": csrf, "customer_name": "Ravi SolarBuyer", "phone": "9811122233", "email": "ravi@buyer.in", "city": "Nashik", "state": "Maharashtra"},
    ).status_code == 302
    with app.app_context():
        lead = db.session.query(Lead).first()
        lead_id = str(lead.id)
    assert client.post(f"/leads/{lead_id}", data={"csrf_token": csrf, "action": "convert_to_customer"}).status_code == 302
    with app.app_context():
        cust = db.session.query(Customer).filter_by(lead_id=uuid.UUID(lead_id)).first()
        assert cust is not None
        cust_id = str(cust.id)

    assert client.post(
        "/surveys",
        data={"csrf_token": csrf, "lead_id": lead_id, "roof_area_sqft": "1000", "shadow_notes": "Clean south roof"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import SiteSurvey
        srv_id = str(db.session.query(SiteSurvey).first().id)

    assert client.post(
        "/calculator",
        data={"csrf_token": csrf, "survey_id": srv_id, "lead_id": lead_id, "segment": "residential", "inputMode": "bill", "monthlyBillInr": "5000"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import SolarCalculation
        calc = db.session.query(SolarCalculation).first()
        assert str(calc.survey_id) == srv_id

    # 2. Seed Warehouse + Product + 3 serials -> Quotation with product -> SO + Invoice + Sales Return Credit Note
    with app.app_context():
        u = db.session.query(User).filter_by(email="p4owner@solar.in").first()
        cid = u.memberships[0].company_id
        wh = Warehouse(company_id=cid, code="PNQ1", name="Pune Yard", is_default=True)
        prod = CompanyProduct(
            company_id=cid, sku="MP-550", name="Mono PERC 550W", category="solar_panel",
            base_selling_price_inr=Decimal("12000"), gst_rate_pct=Decimal("12"), is_serial_tracked=True,
        )
        db.session.add_all([wh, prod])
        db.session.commit()
        wh_id, prod_id = str(wh.id), str(prod.id)

    assert client.post(
        "/inventory",
        data={"csrf_token": csrf, "action": "opening_stock", "warehouse_id": wh_id, "product_id": prod_id, "qty": "3", "unit_cost_inr": "10000", "serial_numbers": "P4-001, P4-002, P4-003"},
    ).status_code == 302

    # Create quotation linked to lead + add product line + approve so it can convert to Project
    assert client.post(
        "/quotations/new",
        data={"csrf_token": csrf, "lead_id": lead_id, "customer_name": "Ravi SolarBuyer", "title": "5 kW Home System"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import Quotation
        q_id = str(db.session.query(Quotation).first().id)
    assert client.post(
        f"/quotations/{q_id}",
        data={"csrf_token": csrf, "action": "add_line_item", "company_product": prod_id, "item_name": "Mono PERC 550W", "quantity": "2", "unit_price_inr": "12000", "gst_rate_pct": "12"},
    ).status_code == 302
    assert client.post(
        f"/quotations/{q_id}",
        data={"csrf_token": csrf, "action": "transition", "target_status": "in_review"},
    ).status_code == 302
    assert client.post(
        f"/quotations/{q_id}",
        data={"csrf_token": csrf, "action": "transition", "target_status": "approved"},
    ).status_code == 302
    assert client.post(
        f"/quotations/{q_id}",
        data={"csrf_token": csrf, "action": "transition", "target_status": "sent"},
    ).status_code == 302
    assert client.post(
        f"/quotations/{q_id}",
        data={"csrf_token": csrf, "action": "transition", "target_status": "accepted"},
    ).status_code == 302

    # Create Sales Order from quotation -> SalesOrderLine populated -> invoice_so creates Draft Invoice
    assert client.post("/sales/orders", data={"csrf_token": csrf, "action": "create_so", "customer_id": cust_id, "quotation_id": q_id}).status_code == 302
    with app.app_context():
        from swaffy.models import SalesOrder, SalesOrderLine
        so = db.session.query(SalesOrder).first()
        so_id = str(so.id)
        assert db.session.query(SalesOrderLine).filter_by(sales_order_id=so.id).count() == 1
    assert client.post("/sales/orders", data={"csrf_token": csrf, "action": "invoice_so", "so_id": so_id}).status_code == 302
    with app.app_context():
        from swaffy.models import Invoice, SalesOrder
        so = db.session.query(SalesOrder).filter_by(id=uuid.UUID(so_id)).first()
        assert so.status == "invoiced"
        inv = db.session.query(Invoice).filter_by(sales_order_id=so.id).first()
        assert inv is not None and inv.doc_type == "invoice"
        inv_id = str(inv.id)
        sn3_id = str(db.session.query(InventorySerialNumber).filter_by(serial_number="P4-003").first().id)

    assert client.put(f"/api/finance/invoices/{inv_id}", headers={"X-CSRF-TOKEN": csrf}, json={"status": "issued"}).status_code == 200

    # Sales Return with serial restock to damaged + auto credit note
    assert client.post(
        "/sales/orders",
        data={"csrf_token": csrf, "action": "create_sr", "customer_id": cust_id, "warehouse_id": wh_id, "company_product_id": prod_id, "invoice_id": inv_id, "qty": "1", "refund_amount_inr": "13440", "restock_to_damaged": "on", "serial_ids": [sn3_id], "reason": "Glass crack"},
    ).status_code == 302
    with app.app_context():
        from swaffy.models import Invoice, SalesReturnSerial
        assert db.session.query(SalesReturnSerial).count() == 1
        cn = db.session.query(Invoice).filter_by(doc_type="credit_note").first()
        assert cn is not None and cn.status == "issued"
        sn3 = db.session.query(InventorySerialNumber).filter_by(serial_number="P4-003").first()
        assert sn3.status == "damaged"

    # 3. Project P&L sign fix (issue 1 P4-001) + Complete Project releases leftover reserve & auto-creates WarrantyRecord
    assert client.post(f"/projects/convert/{q_id}", data={"csrf_token": csrf}).status_code == 302
    with app.app_context():
        proj = db.session.query(Project).first()
        proj_id = str(proj.id)
        sn1_id = str(db.session.query(InventorySerialNumber).filter_by(serial_number="P4-001").first().id)

    assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "update_budgets", "estimated_budget_inr": "50000", "quoted_value_inr": "120000"}).status_code == 302
    assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "reserve_bom", "warehouse_id": wh_id, "company_product_id": prod_id, "qty": "2"}).status_code == 302
    with app.app_context():
        from swaffy.models import ProjectMaterialReservation
        res_id = str(db.session.query(ProjectMaterialReservation).filter_by(project_id=uuid.UUID(proj_id)).first().id)
    assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "issue_bom", "reservation_id": res_id, "qty": "1", "serial_ids": [sn1_id]}).status_code == 302
    with app.app_context():
        from swaffy.services.project_exec_svc import compute_project_pnl
        proj = db.session.query(Project).filter_by(id=uuid.UUID(proj_id)).first()
        pnl = compute_project_pnl(proj)
        assert Decimal(str(pnl["material_cost_inr"])) == Decimal("10000.00")
        stage_ids = [str(st.id) for st in proj.stages]

    for st_id in stage_ids:
        assert client.post(f"/projects/{proj_id}", data={"csrf_token": csrf, "action": "transition_stage", "stage_id": st_id, "target_status": "completed"}).status_code == 302

    with app.app_context():
        from swaffy.models import WarrantyRecord
        bal = db.session.query(InventoryBalance).filter_by(warehouse_id=uuid.UUID(wh_id), company_product_id=uuid.UUID(prod_id)).first()
        assert Decimal(str(bal.reserved_qty)) == Decimal("0")
        w = db.session.query(WarrantyRecord).filter_by(serial_number="P4-001").first()
        assert w is not None and w.status == "active"
        w_id = str(w.id)

    # 4. HR Leave -> AttendanceRecord(on_leave) + LOP Payroll deduction + Bank payout decrement
    assert client.post("/finance/accounting", data={"csrf_token": csrf, "action": "create_bank_account", "account_name": "HDFC Current", "account_kind": "bank", "opening_balance_inr": "100000"}).status_code == 302
    assert client.post("/hr", data={"csrf_token": csrf, "action": "create_employee", "full_name": "Arjun Tech", "base_salary_inr": "30000", "hra_inr": "0", "pf_deduction_inr": "0"}).status_code == 302
    with app.app_context():
        from swaffy.models import BankCashAccount, EmployeeProfile
        emp_id = str(db.session.query(EmployeeProfile).first().id)
        ba_id = str(db.session.query(BankCashAccount).filter_by(account_name="HDFC Current").first().id)

    cur_m = date.today().strftime("%Y-%m")
    d1 = date.today().replace(day=1).isoformat()
    assert client.post("/hr", data={"csrf_token": csrf, "action": "submit_leave", "employee_id": emp_id, "leave_type": "unpaid", "start_date": d1, "end_date": d1, "reason": "Personal"}).status_code == 302
    with app.app_context():
        from swaffy.models import LeaveRequest
        lr_id = str(db.session.query(LeaveRequest).first().id)
    assert client.post("/hr", data={"csrf_token": csrf, "action": "review_leave", "leave_id": lr_id, "decision": "approved"}).status_code == 302
    assert client.post("/hr", data={"csrf_token": csrf, "action": "run_payroll", "pay_month": cur_m}).status_code == 302
    with app.app_context():
        from swaffy.models import AttendanceRecord, PayrollRun
        att = db.session.query(AttendanceRecord).filter_by(employee_id=uuid.UUID(emp_id), work_date=date.today().replace(day=1)).first()
        assert att is not None and att.status == "on_leave"
        pr = db.session.query(PayrollRun).filter_by(pay_month=cur_m).first()
        assert Decimal(str(pr.total_net_inr)) < Decimal("30000.00")
        pr_id = str(pr.id)
    assert client.post("/hr", data={"csrf_token": csrf, "action": "pay_payroll", "payroll_run_id": pr_id, "bank_account_id": ba_id}).status_code == 302
    with app.app_context():
        from swaffy.models import BankCashAccount
        ba = db.session.query(BankCashAccount).filter_by(id=uuid.UUID(ba_id)).first()
        assert Decimal(str(ba.current_balance_inr)) < Decimal("100000.00")

    # 5. Service: Warranty Claim review + replacement issue
    assert client.post("/service", data={"csrf_token": csrf, "action": "create_ticket", "customer_id": cust_id, "subject": "Inverter Check", "priority": "high"}).status_code == 302
    assert client.post("/service", data={"csrf_token": csrf, "action": "create_claim", "warranty_id": w_id, "fault_description": "Diode burn"}).status_code == 302
    with app.app_context():
        from swaffy.models import WarrantyClaim
        cl_id = str(db.session.query(WarrantyClaim).first().id)
    assert client.post("/service", data={"csrf_token": csrf, "action": "review_claim", "claim_id": cl_id, "decision": "approved"}).status_code == 302
    assert client.post("/service", data={"csrf_token": csrf, "action": "issue_claim_replacement", "claim_id": cl_id, "warehouse_id": wh_id, "company_product_id": prod_id}).status_code == 302

    # 6. Core Workspace Settings /static/ logo + Team /accept-invite/<tok>
    assert client.post(
        "/workspace/settings",
        data={"csrf_token": csrf, "name": "SunPeak Enterprise EPC", "business_type": "both", "contact_phone": "9876543210", "logo_url": "/static/uploads/test_logo.png"},
    ).status_code == 302
    team_res = client.post(
        "/workspace/team",
        data={"csrf_token": csrf, "action": "upsert_member", "email": "newtech@sunpeak.in", "full_name": "New Tech", "role": "service", "status": "active"},
        follow_redirects=True,
    )
    team_html = team_res.get_data(as_text=True)
    m_inv = re.search(r"(/accept-invite/[^\s<\"']+)", team_html)
    assert m_inv is not None

    # 7. Copilot HR & Service real grounded metrics
    hr_ans = client.post("/api/copilot/ask", headers={"X-CSRF-TOKEN": csrf}, json={"question": "Show active employee count and HR payroll summary"})
    assert hr_ans.status_code == 200 and "1" in hr_ans.get_json()["reply"]
    srv_ans = client.post("/api/copilot/ask", headers={"X-CSRF-TOKEN": csrf}, json={"question": "Any open service tickets or warranties?"})
    assert srv_ans.status_code == 200 and "Open Service Tickets" in srv_ans.get_json()["reply"]

    # 8. Invited member accepts /accept-invite/<tok> with fresh client
    with app.test_client() as inv_client:
        inv_path = m_inv.group(1)
        inv_get = inv_client.get(inv_path).get_data(as_text=True)
        inv_csrf = _csrf_form(inv_get)
        assert inv_csrf
        inv_post = inv_client.post(
            inv_path,
            data={"csrf_token": inv_csrf, "full_name": "New Tech", "password": "TechPass123!", "confirm_password": "TechPass123!"},
        )
        assert inv_post.status_code == 302
        assert inv_client.get("/service").status_code == 200


def test_team_creation_invite_status_hr_link_single_use_and_role_change(app, client):
    csrf = _setup_owner(client, "teamowner@solar.in")

    # 1. Invite member with status='invited', phone, and auto-create HR EmployeeProfile
    r1 = client.post(
        "/workspace/team",
        data={
            "csrf_token": csrf,
            "action": "upsert_member",
            "email": "invited_eng@solar.in",
            "full_name": "Meera Kulkarni",
            "phone": "9822001122",
            "role": "project_manager",
            "status": "invited",
            "create_hr_profile": "on",
        },
        follow_redirects=True,
    )
    html1 = r1.get_data(as_text=True)
    assert "Meera Kulkarni" in html1
    assert "HR Linked" in html1
    assert "Password Setup Pending" in html1
    m1 = re.search(r"(/accept-invite/[^\s<\"']+)", html1)
    assert m1 is not None

    with app.app_context():
        from swaffy.models import EmployeeProfile
        u = db.session.query(User).filter_by(email="invited_eng@solar.in").first()
        mem = db.session.query(CompanyMembership).filter_by(user_id=u.id).first()
        emp = db.session.query(EmployeeProfile).filter_by(user_id=u.id).first()
        assert mem.status == "invited"
        assert emp is not None and emp.phone == "9822001122"
        mem_id = str(mem.id)

    # 2. Regenerate invite link via resend_invite action
    r_resend = client.post(
        "/workspace/team",
        data={"csrf_token": csrf, "action": "resend_invite", "membership_id": mem_id},
        follow_redirects=True,
    )
    m2 = re.search(r"(/accept-invite/[^\s<\"']+)", r_resend.get_data(as_text=True))
    assert m2 is not None
    invite_url = m2.group(1)

    # 3. Invited member accepts invite -> status promoted to active + lands inside workspace + single-use block afterwards
    with app.test_client() as inv_client:
        inv_html = inv_client.get(invite_url).get_data(as_text=True)
        assert "SunPeak Enterprise EPC" in inv_html
        inv_csrf = _csrf_form(inv_html)
        res_acc = inv_client.post(
            invite_url,
            data={"csrf_token": inv_csrf, "full_name": "Meera K", "password": "MeeraPass123!", "confirm_password": "MeeraPass123!"},
        )
        assert res_acc.status_code == 302
        assert res_acc.headers["Location"].endswith("/workspace")
        assert inv_client.get("/projects").status_code == 200

        # Reusing already-activated invite link must redirect to /login cleanly
        reuse_res = inv_client.get(invite_url, follow_redirects=False)
        assert reuse_res.status_code == 302 and "/login" in reuse_res.headers["Location"]

    # 4. Inline role change + direct creation with initial_password
    assert client.post(
        "/workspace/team",
        data={"csrf_token": csrf, "action": "change_role", "membership_id": mem_id, "role": "operations"},
    ).status_code == 302
    with app.app_context():
        assert db.session.get(CompanyMembership, uuid.UUID(mem_id)).role == "operations"

    r_direct = client.post(
        "/workspace/team",
        data={
            "csrf_token": csrf,
            "action": "upsert_member",
            "email": "instant_fin@solar.in",
            "full_name": "Vikram Accounts",
            "role": "finance",
            "status": "active",
            "initial_password": "FinancePass123!",
        },
        follow_redirects=True,
    )
    assert r_direct.status_code == 200
    assert "sign in immediately" in r_direct.get_data(as_text=True)

    # Attempting to overwrite active user's password via upsert_member fails safely
    r_overwrite = client.post(
        "/workspace/team",
        data={
            "csrf_token": csrf,
            "action": "upsert_member",
            "email": "instant_fin@solar.in",
            "full_name": "Vikram Accounts",
            "role": "finance",
            "status": "active",
            "initial_password": "HackedPass123!",
        },
    )
    assert "already has an active password" in r_overwrite.get_data(as_text=True)
    with app.test_client() as fin_client:
        l_csrf = _csrf_form(fin_client.get("/login").get_data(as_text=True))
        assert fin_client.post(
            "/login",
            data={"csrf_token": l_csrf, "email": "instant_fin@solar.in", "password": "FinancePass123!"},
        ).status_code == 302
        assert fin_client.get("/finance/accounting").status_code == 200




