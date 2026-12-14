import io
import re
import uuid
from decimal import Decimal

from swaffy.extensions import db
from swaffy.models import (
    AuditLog,
    Company,
    CompanyMembership,
    Customer,
    EmployeeProfile,
    Invoice,
    Lead,
    Role,
    User,
    UserNotification,
)
from swaffy.security import hash_password
from swaffy.services.rbac_svc import create_notification


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def test_cross_tenant_isolation_orm_api_and_files(app, client):
    with app.app_context():
        u1 = User(email="a_owner@acme.in", password_hash=hash_password("Password123!"), is_active=True)
        u2 = User(email="b_owner@globex.in", password_hash=hash_password("Password123!"), is_active=True)
        db.session.add_all([u1, u2])
        db.session.flush()

        c1 = Company(
            name="Acme Solar",
            slug="acme-solar",
            business_type="both",
            owner_user_id=u1.id,
            contact_email="hi@acme.in",
            contact_phone="9876543210",
            hq_location="MUMBAI",
            primary_color="#fc012e",
            enabled_portals_json=["admin", "crm", "operations", "inventory", "finance", "hr", "support"],
            status="active",
        )
        c2 = Company(
            name="Globex Power",
            slug="globex-power",
            business_type="both",
            owner_user_id=u2.id,
            contact_email="hi@globex.in",
            contact_phone="9123456780",
            hq_location="BENGALURU",
            primary_color="#0ea5e9",
            enabled_portals_json=["admin", "crm", "operations", "inventory", "finance", "hr", "support"],
            status="active",
        )
        db.session.add_all([c1, c2])
        db.session.flush()

        db.session.add_all([
            CompanyMembership(company_id=c1.id, user_id=u1.id, role="owner", status="active"),
            CompanyMembership(company_id=c2.id, user_id=u2.id, role="owner", status="active"),
        ])
        lead_a = Lead(company_id=c1.id, customer_name="Acme Secret Lead", phone="9990001111", requirement_type="residential")
        emp_a = EmployeeProfile(company_id=c1.id, employee_code="EMP-0001", full_name="Acme Employee", phone="9990002222")
        emp_b = EmployeeProfile(company_id=c2.id, employee_code="EMP-0001", full_name="Globex Employee", phone="9990003333")
        cust_a = Customer(company_id=c1.id, customer_code="CUST-0001", customer_name="Acme Client", phone="9990004444")
        cust_b = Customer(company_id=c2.id, customer_code="CUST-0001", customer_name="Globex Client", phone="9990005555")
        db.session.add_all([lead_a, emp_a, emp_b, cust_a, cust_b])
        db.session.flush()
        inv_a = Invoice(
            company_id=c1.id,
            customer_id=cust_a.id,
            invoice_number="INV-0001",
            total_amount_inr=Decimal("50000.00"),
            balance_due_inr=Decimal("50000.00"),
            status="issued",
        )
        inv_b = Invoice(
            company_id=c2.id,
            customer_id=cust_b.id,
            invoice_number="INV-0001",
            total_amount_inr=Decimal("75000.00"),
            balance_due_inr=Decimal("75000.00"),
            status="issued",
        )
        db.session.add_all([inv_a, inv_b])
        db.session.commit()
        c1_id, lead_a_id, inv_a_id = str(c1.id), str(lead_a.id), str(inv_a.id)

    # Sign in as Company B owner
    csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post("/login", data={"csrf_token": csrf, "email": "b_owner@globex.in", "password": "Password123!"})
    assert res.status_code == 302
    assert "/select-portal" in res.location

    # Company B cannot see Company A's leads, invoices, or employees
    leads_html = client.get("/leads").get_data(as_text=True)
    assert "Acme Secret Lead" not in leads_html
    assert client.get(f"/leads/{lead_a_id}").status_code in (302, 404)

    inv_res = client.get(f"/api/finance/invoices/{inv_a_id}")
    assert inv_res.status_code in (403, 404)

    hr_html = client.get("/hr").get_data(as_text=True)
    assert "Globex Employee" in hr_html
    assert "Acme Employee" not in hr_html

    search_res = client.get("/api/search?q=Acme").get_json()
    assert search_res["results"] == []

    # Cross-tenant HR static file access must return 403
    hr_file_res = client.get(f"/static/uploads/hr/{c1_id}/passport.pdf")
    assert hr_file_res.status_code == 403


def test_granular_3tier_rbac_readonly_and_ui_hiding(app, client):
    with app.app_context():
        owner = User(email="rbac_owner@acme.in", password_hash=hash_password("Password123!"), is_active=True)
        viewer = User(email="hr_viewer@acme.in", password_hash=hash_password("Password123!"), is_active=True)
        db.session.add_all([owner, viewer])
        db.session.flush()

        comp = Company(
            name="Matrix Corp",
            slug="matrix-corp",
            business_type="both",
            owner_user_id=owner.id,
            contact_email="ops@matrix.in",
            contact_phone="9876500000",
            enabled_portals_json=["admin", "crm", "operations", "inventory", "finance", "hr", "support"],
            status="active",
        )
        db.session.add(comp)
        db.session.flush()
        cid = comp.id

        db.session.add(CompanyMembership(company_id=cid, user_id=owner.id, role="owner", status="active"))
        viewer_m = CompanyMembership(
            company_id=cid,
            user_id=viewer.id,
            role="operations",
            status="active",
            permissions_json=["hr:employees:read", "operations:dashboard:read"],
            portals_json=["hr", "operations"],
            hidden_portals_json=["finance"],
            hidden_pages_json=["copilot"],
        )
        db.session.add(viewer_m)
        db.session.commit()
        viewer_mid = str(viewer_m.id)

    # Log in as hr_viewer
    l_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post("/login", data={"csrf_token": l_csrf, "email": "hr_viewer@acme.in", "password": "Password123!"})
    assert res.status_code == 302
    assert "/select-portal" in res.location

    # Orbital Hub shows HR & Operations as accessible, hides Finance (hidden_portals)
    hub_html = client.get("/select-portal").get_data(as_text=True)
    assert 'id="orbitalHub"' in hub_html
    orbital_json = hub_html.split('id="orbitalPortalsData"')[1].split("</script>")[0]
    assert '"key": "hr"' in orbital_json
    assert '"key": "finance"' not in orbital_json

    # /hr is readable (200) and marked Read-Only in bootstrap JSON
    hr_res = client.get("/hr")
    assert hr_res.status_code == 200
    hr_html = hr_res.get_data(as_text=True)
    assert '"isReadOnly": true' in hr_html
    # Per-portal sidebar on /hr contains ONLY HR links (not Finance or CRM links)
    assert "/finance/invoices" not in hr_html.split('id="swaffyAccordionNav"')[1].split("</nav>")[0]

    # Mutating POST /hr is rejected with 403 for Read-Only user
    j_csrf = _csrf_cookie(client)
    post_hr = client.post("/hr", data={"csrf_token": j_csrf, "action": "create_department", "name": "Ops"})
    assert post_hr.status_code == 403

    # Sibling / hidden routes return 403
    assert client.get("/finance/invoices").status_code == 403
    assert client.get("/copilot").status_code == 403
    assert client.get("/admin/roles").status_code == 403

    # /api/auth/me reflects readOnly and branding
    me = client.get("/api/auth/me").get_json()
    assert me["tenant"]["name"] == "Matrix Corp"
    assert me["portals"]["hr"]["pages"]["hr"]["readOnly"] is True

    # Log in as Owner -> test Custom Role Manager & Matrix UI submission
    client.post("/logout", data={"csrf_token": j_csrf})
    l2_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    client.post("/login", data={"csrf_token": l2_csrf, "email": "rbac_owner@acme.in", "password": "Password123!"})
    o_csrf = _csrf_cookie(client)

    assert client.post(
        "/admin/roles",
        data={
            "csrf_token": o_csrf,
            "action": "create_role",
            "name": "CRM Auditor",
            "description": "Read-only CRM",
            "color": "#3b82f6",
            "perm_keys": ["crm:leads:read", "crm:quotations:read"],
        },
    ).status_code == 302
    roles_html = client.get("/admin/roles").get_data(as_text=True)
    assert "CRM Auditor" in roles_html

    assert client.post(
        f"/admin/users/{viewer_mid}/matrix",
        data={"csrf_token": o_csrf, "matrix_mode": "reset_role"},
    ).status_code == 302

    audits_html = client.get("/admin/audit-logs").get_data(as_text=True)
    assert "CRM Auditor" in audits_html


def test_3column_login_multitenant_picker_superadmin_and_notifications(app, client):
    # Verify 3-column glassmorphic login & zero emojis
    login_html = client.get("/login").get_data(as_text=True)
    assert "portal-topbar" in login_html
    assert "hero-section" in login_html
    assert "login-glass-card" in login_html
    assert "info-panel" in login_html
    assert "fiber-wave-container" in login_html
    assert "portal-footer" in login_html
    assert "&#x1F44B;" not in login_html

    with app.app_context():
        sa = User(email="root@swaffy.io", password_hash=hash_password("SuperPass123!"), is_active=True, is_super_admin=True)
        multi = User(email="multi@group.in", password_hash=hash_password("Password123!"), is_active=True)
        db.session.add_all([sa, multi])
        db.session.flush()

        c1 = Company(name="Alpha Solar", slug="alpha", business_type="both", owner_user_id=multi.id, contact_email="a@a.in", contact_phone="9000000001", status="active")
        c2 = Company(name="Beta Energy", slug="beta", business_type="both", owner_user_id=multi.id, contact_email="b@b.in", contact_phone="9000000002", status="active")
        db.session.add_all([c1, c2])
        db.session.flush()
        db.session.add_all([
            CompanyMembership(company_id=c1.id, user_id=multi.id, role="owner", status="active"),
            CompanyMembership(company_id=c2.id, user_id=multi.id, role="company_admin", status="active"),
        ])
        create_notification(company_id=c1.id, user_id=multi.id, title="Welcome Alpha", message="Tenant ready", portal="admin", href="/admin")
        db.session.commit()

    # Multi-company user on API login gets requires_tenant_selection
    api_sel = client.post("/api/auth/login", json={"email": "multi@group.in", "password": "Password123!"})
    assert api_sel.status_code == 200
    assert api_sel.get_json()["status"] == "requires_tenant_selection"
    assert len(api_sel.get_json()["tenants"]) == 2

    # Multi-company user on browser login with workspace_code=beta lands on /select-portal for Beta Energy
    l_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post(
        "/login",
        data={"csrf_token": l_csrf, "email": "multi@group.in", "password": "Password123!", "workspace_code": "beta"},
    )
    assert res.status_code == 302
    assert "/select-portal" in res.location
    assert "Beta Energy" in client.get("/select-portal").get_data(as_text=True)

    # Non-super-admin blocked from /platform/tenants
    assert client.get("/platform/tenants").status_code == 403

    # Check QuickPortalWidget present on /workspace and absent on /select-portal
    assert 'id="quickPortalWidget"' in client.get("/workspace").get_data(as_text=True)
    assert 'id="quickPortalWidget"' not in client.get("/select-portal").get_data(as_text=True)

    # Log in as Super-Admin and provision a new tenant
    j_csrf = _csrf_cookie(client)
    client.post("/logout", data={"csrf_token": j_csrf})
    sa_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    sa_res = client.post("/login", data={"csrf_token": sa_csrf, "email": "root@swaffy.io", "password": "SuperPass123!"})
    assert sa_res.status_code == 302
    assert "/platform/tenants" in sa_res.location

    p_html = client.get("/platform/tenants").get_data(as_text=True)
    p_csrf = _csrf_form(p_html)
    prov = client.post(
        "/platform/tenants",
        data={
            "csrf_token": p_csrf,
            "action": "provision",
            "company_name": "Gamma Renewables",
            "slug": "gamma-renewables",
            "contact_email": "ops@gamma.in",
            "contact_phone": "9888877777",
            "hq_location": "DELHI",
            "enabled_portals": ["admin", "hr", "finance"],
            "admin_name": "Gamma Admin",
            "admin_email": "admin@gamma.in",
            "admin_password": "GammaPassword123!",
        },
    )
    assert prov.status_code == 302
    assert "Gamma Renewables" in client.get("/platform/tenants").get_data(as_text=True)


def test_redesigned_minimal_admin_portal_all_pages(app, client):
    with app.app_context():
        owner = User(email="adm_ui@acme.in", password_hash=hash_password("Password123!"), is_active=True)
        db.session.add(owner)
        db.session.flush()
        comp = Company(
            name="Minimal Admin Co",
            slug="minimal-adm",
            business_type="both",
            owner_user_id=owner.id,
            contact_email="hi@minimal.in",
            contact_phone="9876543210",
            enabled_portals_json=["admin", "crm", "operations", "inventory", "finance", "hr", "support"],
            status="active",
        )
        db.session.add(comp)
        db.session.flush()
        db.session.add(CompanyMembership(company_id=comp.id, user_id=owner.id, role="owner", status="active"))
        db.session.commit()

    l_csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    assert client.post("/login", data={"csrf_token": l_csrf, "email": "adm_ui@acme.in", "password": "Password123!"}).status_code == 302

    for path in (
        "/admin",
        "/workspace/team",
        "/admin/roles",
        "/admin/audit-logs",
        "/workspace/settings",
        "/settings",
        "/settings/quotations",
        "/settings/letterhead",
        "/settings/projects",
        "/settings/calculator",
        "/profile",
    ):
        res = client.get(path)
        assert res.status_code == 200, f"{path} failed with {res.status_code}"
        html = res.get_data(as_text=True)
        assert "adm-shell" in html
        assert "adm-rail" in html
        assert "adm-topbar" in html
        assert "adm-page-head" in html
        assert "admin_portal.css" in html

    # Verify unified Add/Edit User & Portal Permission Cards + CSV Export
    j_csrf = _csrf_cookie(client)
    team_html = client.get("/workspace/team").get_data(as_text=True)
    assert 'id="operatorModal"' in team_html
    assert "Select All Portals" in team_html
    assert "Assigned Portals &amp; Store" in team_html

    up_res = client.post(
        "/workspace/team",
        data={
            "csrf_token": j_csrf,
            "action": "upsert_member",
            "matrix_submitted": "1",
            "email": "ops_operator@acme.in",
            "full_name": "Nikhil Operator",
            "phone": "9811122233",
            "role": "operations",
            "status": "active",
            "initial_password": "Password123!",
            "assigned_portals": ["crm", "finance"],
            "perm_keys": ["crm:leads:read", "crm:leads:write", "finance:invoices:read"],
            "hidden_portals": ["hr"],
            "hidden_pages": ["marketing"],
        },
        follow_redirects=True,
    )
    assert up_res.status_code == 200
    up_html = up_res.get_data(as_text=True)
    assert "Nikhil Operator" in up_html
    assert "1/8 PAGES (0 Write)" in up_html

    csv_res = client.get("/admin/users/export.csv")
    assert csv_res.status_code == 200
    assert "ops_operator@acme.in" in csv_res.get_data(as_text=True)


