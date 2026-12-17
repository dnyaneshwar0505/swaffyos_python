"""Customers Directory, Marketing Campaigns, Attribution, and Executive Reports services."""
from __future__ import annotations

import io
import uuid
import zipfile
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any
from xml.sax.saxutils import escape as xml_escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdf_canvas
from sqlalchemy import func, or_

from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    AmcSchedule,
    BankCashAccount,
    Campaign,
    CompanyCustomerCounter,
    Customer,
    Expense,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryValuation,
    Invoice,
    Lead,
    PaymentReceipt,
    Project,
    ProjectStage,
    PurchaseOrder,
    Quotation,
    ServiceTicket,
    SiteSurvey,
    SupplierBill,
    User,
    WarrantyRecord,
)
from ..security import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from ..sockets import emit_workspace_event
from ..validators import GSTIN_PATTERN, is_valid_phone, parse_uuid


class GrowthServiceError(Exception):
    pass


def visible_customers_query(ctx: WorkspaceAuthorizationContext, actor: User):
    require_any_active_workspace_permission(ctx, ("customers:read_all", "customers:read_assigned"))
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(Customer).filter(Customer.company_id == cid)
    if not ctx.has("customers:read_all"):
        q = q.filter(or_(Customer.assigned_to_id == actor.id, Customer.created_by_id == actor.id))
    return q.order_by(Customer.created_at.desc())


def _next_customer_code(cid: uuid.UUID) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanyCustomerCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanyCustomerCounter(company_id=cid, last_number=0)
        db.session.add(counter)
        db.session.flush()
    counter.last_number += 1
    return f"CUST-{counter.last_number:04d}"


def ensure_customer_for_quotation(*, cid: uuid.UUID, actor: User, quotation: Quotation) -> Customer:
    existing = None
    if quotation.lead_id:
        existing = db.session.query(Customer).filter_by(company_id=cid, lead_id=quotation.lead_id).first()
    if not existing and quotation.customer_phone.strip():
        existing = db.session.query(Customer).filter_by(
            company_id=cid, phone=quotation.customer_phone.strip()[:20]
        ).first()
    if existing:
        return existing

    lead = db.session.get(Lead, quotation.lead_id) if quotation.lead_id else None
    cust = Customer(
        company_id=cid,
        lead_id=quotation.lead_id,
        assigned_to_id=(lead.assigned_to_id if lead else quotation.created_by_id) or actor.id,
        customer_code=_next_customer_code(cid),
        customer_name=(quotation.customer_name or "Solar Customer")[:120],
        phone=(quotation.customer_phone or "0000000000")[:20],
        email=(quotation.customer_email or "")[:254],
        customer_type=lead.customer_type if lead else ("business" if quotation.segment == "commercial" else "homeowner"),
        segment=quotation.segment,
        gstin=(quotation.customer_gstin or "")[:15],
        city=lead.city if lead else "",
        state=lead.state if lead else "",
        address=(quotation.customer_address or "")[:400],
        created_by_id=actor.id,
    )
    db.session.add(cust)
    db.session.flush()
    return cust


def create_customer(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict[str, Any]) -> Customer:
    require_active_workspace_permission(ctx, "customers:manage")
    name = (data.get("customer_name") or "").strip()
    phone = (data.get("phone") or "").strip()
    if len(name) < 2:
        raise GrowthServiceError("Customer name is required.")
    if not is_valid_phone(phone):
        raise GrowthServiceError("Phone number must be 7–20 valid phone characters.")
    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise GrowthServiceError("Enter a valid 15-character Indian GSTIN.")

    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        cust = Customer(
            company_id=cid,
            lead_id=parse_uuid(data.get("lead_id")),
            assigned_to_id=parse_uuid(data.get("assigned_to_id")) or actor.id,
            customer_code=_next_customer_code(cid),
            customer_name=name[:120],
            phone=phone[:20],
            email=(data.get("email") or "").strip().lower()[:254],
            customer_type=data.get("customer_type") or "homeowner",
            segment=data.get("segment") or "residential",
            gstin=gstin,
            city=(data.get("city") or "").strip()[:80],
            state=(data.get("state") or "").strip()[:80],
            address=(data.get("address") or "").strip()[:400],
            notes=(data.get("notes") or "").strip(),
            created_by_id=actor.id,
        )
        db.session.add(cust)
    emit_workspace_event(ctx.company_id, "customer_created", f"Customer {cust.customer_code}", cust.customer_name)
    return cust


def update_customer(*, ctx: WorkspaceAuthorizationContext, customer: Customer, data: dict[str, Any]) -> Customer:
    require_active_workspace_permission(ctx, "customers:manage")
    if str(customer.company_id) != ctx.company_id:
        raise GrowthServiceError("Customer not found.")
    name = (data.get("customer_name") or customer.customer_name).strip()
    phone = (data.get("phone") or customer.phone).strip()
    if len(name) < 2 or not is_valid_phone(phone):
        raise GrowthServiceError("Valid customer name and phone are required.")
    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise GrowthServiceError("Enter a valid 15-character Indian GSTIN.")

    with portable_atomic():
        customer.customer_name = name[:120]
        customer.phone = phone[:20]
        customer.email = (data.get("email") or "").strip().lower()[:254]
        customer.customer_type = data.get("customer_type") or customer.customer_type
        customer.segment = data.get("segment") or customer.segment
        customer.gstin = gstin
        customer.city = (data.get("city") or "").strip()[:80]
        customer.state = (data.get("state") or "").strip()[:80]
        customer.address = (data.get("address") or "").strip()[:400]
        customer.notes = (data.get("notes") or "").strip()
        if "assigned_to_id" in data:
            customer.assigned_to_id = parse_uuid(data.get("assigned_to_id"))
        if "is_active" in data:
            customer.is_active = bool(data["is_active"])
    return customer


def _opt_date(val: str | None) -> date | None:
    if not val or not str(val).strip():
        return None
    return date.fromisoformat(str(val).strip())


def create_campaign(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict[str, Any]) -> Campaign:
    require_active_workspace_permission(ctx, "marketing:manage")
    name = (data.get("name") or "").strip()
    if len(name) < 2:
        raise GrowthServiceError("Campaign name is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        camp = Campaign(
            company_id=cid,
            name=name[:160],
            channel=data.get("channel") or "google_ads",
            utm_source=(data.get("utm_source") or "").strip()[:80],
            utm_medium=(data.get("utm_medium") or "").strip()[:80],
            utm_campaign=(data.get("utm_campaign") or "").strip()[:120],
            budget_inr=max(Decimal("0"), Decimal(str(data.get("budget_inr") or "0"))),
            spend_inr=max(Decimal("0"), Decimal(str(data.get("spend_inr") or "0"))),
            status=data.get("status") or "active",
            starts_on=_opt_date(data.get("starts_on")),
            ends_on=_opt_date(data.get("ends_on")),
            notes=(data.get("notes") or "").strip(),
            created_by_id=actor.id,
        )
        db.session.add(camp)
    return camp


def update_campaign(*, ctx: WorkspaceAuthorizationContext, campaign: Campaign, data: dict[str, Any]) -> Campaign:
    require_active_workspace_permission(ctx, "marketing:manage")
    if str(campaign.company_id) != ctx.company_id:
        raise GrowthServiceError("Campaign not found.")
    with portable_atomic():
        if data.get("name"):
            campaign.name = str(data["name"]).strip()[:160]
        for f in ("channel", "utm_source", "utm_medium", "utm_campaign", "status", "notes"):
            if f in data and data[f] is not None:
                setattr(campaign, f, str(data[f]).strip())
        if "budget_inr" in data:
            campaign.budget_inr = max(Decimal("0"), Decimal(str(data["budget_inr"] or "0")))
        if "spend_inr" in data:
            campaign.spend_inr = max(Decimal("0"), Decimal(str(data["spend_inr"] or "0")))
    return campaign


def compute_campaign_roi_rows(cid: uuid.UUID) -> list[dict[str, Any]]:
    campaigns = db.session.query(Campaign).filter_by(company_id=cid).order_by(Campaign.created_at.desc()).all()
    rows: list[dict[str, Any]] = []
    for c in campaigns:
        leads = db.session.query(Lead).filter_by(company_id=cid, campaign_id=c.id).all()
        lead_ids = [l.id for l in leads]
        won_leads = sum(1 for l in leads if l.status == "won")
        proj_val = Decimal("0.00")
        collected = Decimal("0.00")
        if lead_ids:
            projs = db.session.query(Project).filter(Project.company_id == cid, Project.lead_id.in_(lead_ids)).all()
            proj_val = sum((Decimal(str(p.contract_value_inr or 0)) for p in projs), Decimal("0.00"))
            cust_ids = [p.customer_id for p in projs if p.customer_id]
            if cust_ids:
                rcts = db.session.query(PaymentReceipt).filter(
                    PaymentReceipt.company_id == cid, PaymentReceipt.customer_id.in_(cust_ids)
                ).all()
                collected = sum((Decimal(str(r.amount_inr or 0)) for r in rcts), Decimal("0.00"))
        spend = Decimal(str(c.spend_inr or 0))
        cpl = (spend / len(leads)).quantize(Decimal("0.01")) if leads else Decimal("0.00")
        roi_pct = (((collected - spend) / spend) * Decimal("100")).quantize(Decimal("0.1")) if spend > 0 else None
        rows.append(
            {
                "campaign": c,
                "leads_count": len(leads),
                "won_count": won_leads,
                "project_value_inr": proj_val,
                "collected_inr": collected,
                "cpl_inr": cpl,
                "roi_pct": roi_pct,
            }
        )
    return rows


def _period_bucket(dt: date, period: str) -> str:
    if period == "yearly":
        return str(dt.year)
    if period == "quarterly":
        q = (dt.month - 1) // 3 + 1
        return f"{dt.year}-Q{q}"
    return dt.strftime("%Y-%m")


def build_executive_reports(
    cid: uuid.UUID,
    *,
    period: str = "monthly",
    start_date: date | None = None,
    end_date: date | None = None,
) -> dict[str, Any]:
    today = date.today()
    if period not in ("monthly", "quarterly", "yearly"):
        period = "monthly"

    leads_total = db.session.query(Lead).filter_by(company_id=cid).count()
    leads_won = db.session.query(Lead).filter_by(company_id=cid, status="won").count()
    surveys_total = db.session.query(SiteSurvey).filter_by(company_id=cid).count()
    quotes_total = db.session.query(Quotation).filter_by(company_id=cid).count()
    quotes_accepted = db.session.query(Quotation).filter(
        Quotation.company_id == cid, Quotation.status.in_(["accepted", "converted"])
    ).count()
    projects = db.session.query(Project).filter_by(company_id=cid).all()
    projects_total = len(projects)
    projects_active = sum(1 for p in projects if p.status == "active")
    projects_completed = sum(1 for p in projects if p.status == "completed")
    delayed_stage_proj_ids = {
        r[0]
        for r in db.session.query(ProjectStage.project_id)
        .filter(ProjectStage.company_id == cid, ProjectStage.status.in_(["delayed", "blocked"]))
        .distinct()
        .all()
    }
    projects_delayed = sum(
        1 for p in projects if p.status == "active" and (p.id in delayed_stage_proj_ids or (p.expected_completion_date and p.expected_completion_date < today))
    )

    inv_q = db.session.query(Invoice).filter(Invoice.company_id == cid, Invoice.status != "void", Invoice.is_deleted.is_(False))
    if start_date:
        inv_q = inv_q.filter(Invoice.issue_date >= start_date)
    if end_date:
        inv_q = inv_q.filter(Invoice.issue_date <= end_date)
    invoices = inv_q.all()

    invoiced_total = sum((Decimal(str(i.total_amount_inr or 0)) for i in invoices if i.doc_type == "invoice"), Decimal("0.00"))
    collected_total = sum((Decimal(str(i.paid_amount_inr or 0)) for i in invoices), Decimal("0.00"))
    receivables_total = sum((Decimal(str(i.balance_due_inr or 0)) for i in invoices), Decimal("0.00"))
    overdue_count = sum(1 for i in invoices if i.balance_due_inr > 0 and i.due_date and i.due_date < today)

    # Purchases & Supplier Payables
    bill_q = db.session.query(SupplierBill).filter(SupplierBill.company_id == cid, SupplierBill.status != "void")
    if start_date:
        bill_q = bill_q.filter(SupplierBill.bill_date >= start_date)
    if end_date:
        bill_q = bill_q.filter(SupplierBill.bill_date <= end_date)
    bills = bill_q.all()
    purchases_total = sum((Decimal(str(b.total_amount_inr or 0)) for b in bills), Decimal("0.00"))
    payables_total = sum((Decimal(str(b.balance_due_inr or 0)) for b in bills), Decimal("0.00"))

    # Expenses
    exp_q = db.session.query(Expense).filter_by(company_id=cid)
    if start_date:
        exp_q = exp_q.filter(Expense.expense_date >= start_date)
    if end_date:
        exp_q = exp_q.filter(Expense.expense_date <= end_date)
    expenses = exp_q.all()
    expenses_total = sum((Decimal(str(e.total_inr or 0)) for e in expenses), Decimal("0.00"))

    # Cash & Bank + GL Profit
    bank_accts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).all()
    cash_bank_inr = sum((Decimal(str(b.current_balance_inr or 0)) for b in bank_accts), Decimal("0.00"))

    from .accounting_svc import compute_financial_statements

    stmts = compute_financial_statements(cid, start_date=start_date, end_date=end_date)
    gross_profit_inr = stmts["gross_profit_inr"] if stmts["total_income_inr"] > 0 else (invoiced_total - purchases_total)
    net_profit_inr = stmts["net_profit_inr"] if stmts["total_income_inr"] > 0 else (invoiced_total - purchases_total - expenses_total)

    # Inventory breakdown & Damage summary
    inv_value = (
        db.session.query(func.coalesce(func.sum(InventoryValuation.total_stock_value_inr), 0))
        .filter_by(company_id=cid)
        .scalar()
    )
    balances = db.session.query(InventoryBalance).filter_by(company_id=cid).all()
    low_stock = sum(1 for b in balances if b.reorder_level > 0 and b.on_hand_qty <= b.reorder_level)
    available_qty_total = sum((Decimal(str(b.available_qty)) for b in balances), Decimal("0"))
    reserved_qty_total = sum((Decimal(str(b.reserved_qty or 0)) for b in balances), Decimal("0"))
    damaged_qty_total = sum((Decimal(str(b.damaged_qty or 0)) for b in balances), Decimal("0"))

    dmg_reqs = db.session.query(InventoryDamageRecoveryRequest).filter_by(company_id=cid).all()
    damaged_est_value = sum((Decimal(str(r.estimated_loss_inr or 0)) for r in dmg_reqs if r.status == "pending"), Decimal("0.00"))
    recovered_value = sum((Decimal(str(r.recovered_amount_inr or 0)) for r in dmg_reqs), Decimal("0.00"))
    written_off_value = sum((Decimal(str(r.write_off_amount_inr or 0)) for r in dmg_reqs), Decimal("0.00"))

    open_tickets = db.session.query(ServiceTicket).filter(
        ServiceTicket.company_id == cid, ServiceTicket.status.in_(["open", "assigned", "in_progress"])
    ).count()
    active_warranties = db.session.query(WarrantyRecord).filter_by(company_id=cid, status="active").count()
    active_amcs = db.session.query(AmcSchedule).filter_by(company_id=cid, status="active").count()

    # Period trends
    trend_map: dict[str, dict[str, Decimal]] = {}
    for i in invoices:
        if i.doc_type != "invoice":
            continue
        k = _period_bucket(i.issue_date, period)
        b = trend_map.setdefault(k, {"revenue": Decimal("0.00"), "purchases": Decimal("0.00"), "expenses": Decimal("0.00")})
        b["revenue"] += Decimal(str(i.total_amount_inr or 0))
    for bl in bills:
        k = _period_bucket(bl.bill_date, period)
        b = trend_map.setdefault(k, {"revenue": Decimal("0.00"), "purchases": Decimal("0.00"), "expenses": Decimal("0.00")})
        b["purchases"] += Decimal(str(bl.total_amount_inr or 0))
    for ex in expenses:
        k = _period_bucket(ex.expense_date, period)
        b = trend_map.setdefault(k, {"revenue": Decimal("0.00"), "purchases": Decimal("0.00"), "expenses": Decimal("0.00")})
        b["expenses"] += Decimal(str(ex.total_inr or 0))
    sorted_keys = sorted(trend_map.keys())[-12:]

    return {
        "period": period,
        "funnel": {
            "leads_total": leads_total,
            "surveys_total": surveys_total,
            "quotes_total": quotes_total,
            "quotes_accepted": quotes_accepted,
            "projects_total": projects_total,
            "projects_active": projects_active,
            "projects_completed": projects_completed,
            "projects_delayed": projects_delayed,
            "leads_won": leads_won,
        },
        "finance": {
            "invoiced_total_inr": invoiced_total,
            "collected_total_inr": collected_total,
            "receivables_inr": receivables_total,
            "overdue_invoices_count": overdue_count,
            "purchases_total_inr": purchases_total,
            "payables_inr": payables_total,
            "expenses_total_inr": expenses_total,
            "cash_bank_inr": cash_bank_inr,
            "gross_profit_inr": gross_profit_inr,
            "net_profit_inr": net_profit_inr,
        },
        "inventory": {
            "total_stock_value_inr": Decimal(str(inv_value or 0)),
            "low_stock_count": low_stock,
            "available_qty_total": available_qty_total,
            "reserved_qty_total": reserved_qty_total,
            "damaged_qty_total": damaged_qty_total,
            "damaged_est_value_inr": damaged_est_value,
            "recovered_value_inr": recovered_value,
            "written_off_value_inr": written_off_value,
        },
        "service": {
            "open_tickets": open_tickets,
            "active_warranties": active_warranties,
            "active_amcs": active_amcs,
        },
        "trends": {
            "labels": sorted_keys,
            "revenue": [float(trend_map[k]["revenue"]) for k in sorted_keys],
            "purchases": [float(trend_map[k]["purchases"]) for k in sorted_keys],
            "expenses": [float(trend_map[k]["expenses"]) for k in sorted_keys],
        },
        "campaign_roi": compute_campaign_roi_rows(cid),
    }


def _xlsx_col_letter(idx: int) -> str:
    res = ""
    while idx > 0:
        idx, rem = divmod(idx - 1, 26)
        res = chr(65 + rem) + res
    return res


def build_executive_excel_bytes(
    cid: uuid.UUID,
    *,
    period: str = "monthly",
    start_date: date | None = None,
    end_date: date | None = None,
) -> bytes:
    """Generate a valid OpenXML .xlsx workbook with Summary & Trend sheets (zero extra dependencies)."""
    rpt = build_executive_reports(cid, period=period, start_date=start_date, end_date=end_date)
    rows: list[list[Any]] = [
        ["Swaffy Solar OS — Executive Report", f"Period: {period.title()}", f"Generated: {date.today().isoformat()}"],
        [],
        ["Metric", "Value"],
        ["Total Invoiced Revenue (INR)", float(rpt["finance"]["invoiced_total_inr"])],
        ["Collected Cash (INR)", float(rpt["finance"]["collected_total_inr"])],
        ["Customer Receivables (INR)", float(rpt["finance"]["receivables_inr"])],
        ["Total Purchases (INR)", float(rpt["finance"]["purchases_total_inr"])],
        ["Supplier Payables (INR)", float(rpt["finance"]["payables_inr"])],
        ["Operating Expenses (INR)", float(rpt["finance"]["expenses_total_inr"])],
        ["Gross Profit (INR)", float(rpt["finance"]["gross_profit_inr"])],
        ["Net Profit (INR)", float(rpt["finance"]["net_profit_inr"])],
        ["Cash & Bank Balances (INR)", float(rpt["finance"]["cash_bank_inr"])],
        ["Inventory Valuation (INR)", float(rpt["inventory"]["total_stock_value_inr"])],
        ["Available Stock Qty", float(rpt["inventory"]["available_qty_total"])],
        ["Reserved Stock Qty", float(rpt["inventory"]["reserved_qty_total"])],
        ["Damaged Stock Qty", float(rpt["inventory"]["damaged_qty_total"])],
        ["Recovered Inventory Value (INR)", float(rpt["inventory"]["recovered_value_inr"])],
        ["Written-Off Inventory Value (INR)", float(rpt["inventory"]["written_off_value_inr"])],
        [],
        ["Period", "Revenue (INR)", "Purchases (INR)", "Expenses (INR)"],
    ]
    for idx, lbl in enumerate(rpt["trends"]["labels"]):
        rows.append([lbl, rpt["trends"]["revenue"][idx], rpt["trends"]["purchases"][idx], rpt["trends"]["expenses"][idx]])

    sheet_rows_xml = []
    for r_idx, row in enumerate(rows, start=1):
        cells_xml = []
        for c_idx, val in enumerate(row, start=1):
            ref = f"{_xlsx_col_letter(c_idx)}{r_idx}"
            if isinstance(val, (int, float)):
                cells_xml.append(f'<c r="{ref}"><v>{val}</v></c>')
            else:
                cells_xml.append(f'<c r="{ref}" t="inlineStr"><is><t>{xml_escape(str(val))}</t></is></c>')
        sheet_rows_xml.append(f'<row r="{r_idx}">{"".join(cells_xml)}</row>')

    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{"".join(sheet_rows_xml)}</sheetData></worksheet>'
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
        zf.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>')
        zf.writestr("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Executive Summary" sheetId="1" r:id="rId1"/></sheets></workbook>')
        zf.writestr("xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
    return buf.getvalue()


def build_executive_pdf_bytes(
    cid: uuid.UUID,
    company_name: str,
    *,
    period: str = "monthly",
    start_date: date | None = None,
    end_date: date | None = None,
) -> bytes:
    from .letterhead_svc import draw_branded_pdf_header, get_letterhead_config

    lh = get_letterhead_config(cid)
    rpt = build_executive_reports(cid, period=period, start_date=start_date, end_date=end_date)
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    y = draw_branded_pdf_header(
        c,
        w=w,
        h=h,
        lh=lh,
        doc_title="EXECUTIVE BUSINESS REPORT",
        subtitle_left=f"{company_name} — Period: {period.title()}",
        subtitle_right_top=f"Generated: {date.today().isoformat()}",
        banner_height=68.0,
    ) - 6
    c.setFillColor(colors.black)
    sections = [
        ("Financial Overview", [
            ("Invoiced Revenue", f"INR {rpt['finance']['invoiced_total_inr']:,.2f}"),
            ("Collected Cash", f"INR {rpt['finance']['collected_total_inr']:,.2f}"),
            ("Customer Receivables", f"INR {rpt['finance']['receivables_inr']:,.2f}"),
            ("Total Purchases", f"INR {rpt['finance']['purchases_total_inr']:,.2f}"),
            ("Supplier Payables", f"INR {rpt['finance']['payables_inr']:,.2f}"),
            ("Operating Expenses", f"INR {rpt['finance']['expenses_total_inr']:,.2f}"),
            ("Gross Profit", f"INR {rpt['finance']['gross_profit_inr']:,.2f}"),
            ("Net Profit", f"INR {rpt['finance']['net_profit_inr']:,.2f}"),
            ("Cash & Bank Balances", f"INR {rpt['finance']['cash_bank_inr']:,.2f}"),
        ]),
        ("Inventory, Damage & Projects", [
            ("Total Stock Valuation", f"INR {rpt['inventory']['total_stock_value_inr']:,.2f}"),
            ("Available / Reserved / Damaged Qty", f"{rpt['inventory']['available_qty_total']} / {rpt['inventory']['reserved_qty_total']} / {rpt['inventory']['damaged_qty_total']}"),
            ("Recovered / Written-Off Value", f"INR {rpt['inventory']['recovered_value_inr']:,.2f} / INR {rpt['inventory']['written_off_value_inr']:,.2f}"),
            ("Projects (Active / Completed / Delayed)", f"{rpt['funnel']['projects_active']} / {rpt['funnel']['projects_completed']} / {rpt['funnel']['projects_delayed']}"),
        ]),
    ]
    for title, items in sections:
        c.setFont("Helvetica-Bold", 11)
        c.drawString(36, y, title)
        y -= 16
        c.setFont("Helvetica", 9)
        for lbl, val in items:
            c.drawString(44, y, lbl)
            c.drawRightString(w - 44, y, val)
            y -= 15
        y -= 12
    c.save()
    return buf.getvalue()
