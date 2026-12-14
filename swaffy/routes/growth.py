"""Customers Directory, Marketing Campaigns, and Executive Reports blueprint."""
from __future__ import annotations

import uuid

from datetime import date

from flask import Blueprint, Response, flash, g, redirect, render_template, request
from sqlalchemy import or_

from ..constants import (
    CAMPAIGN_CHANNELS,
    CAMPAIGN_STATUSES,
    LEAD_CUSTOMER_TYPES,
    LEAD_REQUIREMENT_TYPES,
)
from ..db_utils import paginate_query, parse_page_arg
from ..extensions import db
from ..models import (
    Campaign,
    CompanyMembership,
    Customer,
    Invoice,
    Project,
    ServiceTicket,
    User,
)
from ..security import AuthorizationError, any_permission_required, permission_required
from ..services.growth_svc import (
    GrowthServiceError,
    build_executive_excel_bytes,
    build_executive_pdf_bytes,
    build_executive_reports,
    compute_campaign_roi_rows,
    create_campaign,
    create_customer,
    update_campaign,
    update_customer,
    visible_customers_query,
)
from ..validators import parse_uuid

growth_bp = Blueprint("growth", __name__)


def _company_users(company_id: str) -> list[User]:
    cid = uuid.UUID(company_id)
    return (
        db.session.query(User)
        .join(CompanyMembership, CompanyMembership.user_id == User.id)
        .filter(CompanyMembership.company_id == cid, CompanyMembership.status == "active")
        .all()
    )


@growth_bp.get("/customers")
@any_permission_required(("customers:read_all", "customers:read_assigned"))
def customers_list():
    ctx = g.workspace_ctx
    all_visible = visible_customers_query(ctx, g.current_user).all()
    q = visible_customers_query(ctx, g.current_user)
    search = (request.args.get("q") or "").strip()
    seg_f = (request.args.get("segment") or "").strip()
    status_f = (request.args.get("status") or "").strip()
    if seg_f in ("residential", "commercial"):
        q = q.filter(Customer.segment == seg_f)
    if status_f == "active":
        q = q.filter(Customer.is_active.is_(True))
    elif status_f == "inactive":
        q = q.filter(Customer.is_active.is_(False))
    if search:
        like = f"%{search}%"
        q = q.filter(
            or_(
                Customer.customer_name.ilike(like),
                Customer.phone.ilike(like),
                Customer.customer_code.ilike(like),
                Customer.email.ilike(like),
                Customer.city.ilike(like),
                Customer.gstin.ilike(like),
            )
        )
    pg = paginate_query(q, page=parse_page_arg(request.args.get("page")))
    kpis = {
        "total": len(all_visible),
        "active": sum(1 for c in all_visible if c.is_active),
        "commercial": sum(1 for c in all_visible if c.segment == "commercial"),
        "residential": sum(1 for c in all_visible if c.segment == "residential"),
    }
    return render_template(
        "growth/customers_list.html",
        active_nav="customers",
        page_title="Customers Directory",
        customers=pg.items,
        pagination=pg,
        query=search,
        segment_filter=seg_f,
        status_filter=status_f,
        kpis=kpis,
        can_manage=ctx.has("customers:manage"),
    )


@growth_bp.route("/customers/new", methods=["GET", "POST"])
@permission_required("customers:manage")
def customer_create():
    ctx = g.workspace_ctx
    error = None
    if request.method == "POST":
        try:
            c = create_customer(ctx=ctx, actor=g.current_user, data=request.form.to_dict())
            flash(f"Customer '{c.customer_name}' ({c.customer_code}) added.", "success")
            return redirect(f"/customers/{c.id}")
        except (AuthorizationError, GrowthServiceError) as exc:
            error = str(exc)
    return render_template(
        "growth/customer_form.html",
        active_nav="customers",
        page_title="New Customer",
        error=error,
        customer_types=LEAD_CUSTOMER_TYPES,
        segments=LEAD_REQUIREMENT_TYPES,
        company_users=_company_users(ctx.company_id),
    )


@growth_bp.route("/customers/<customer_id>", methods=["GET", "POST"])
@any_permission_required(("customers:read_all", "customers:read_assigned"))
def customer_detail(customer_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    cust_id = parse_uuid(customer_id)
    cust = visible_customers_query(ctx, g.current_user).filter(Customer.id == cust_id).first() if cust_id else None
    if not cust:
        flash("Customer not found or access denied.", "danger")
        return redirect("/customers")

    can_manage = ctx.has("customers:manage")
    if request.method == "POST":
        if not can_manage:
            flash("Missing customers:manage permission.", "danger")
            return redirect(f"/customers/{cust.id}")
        try:
            update_customer(
                ctx=ctx,
                customer=cust,
                data={**request.form.to_dict(), "is_active": request.form.get("is_active") == "on"},
            )
            flash("Customer updated.", "success")
            return redirect(f"/customers/{cust.id}")
        except (AuthorizationError, GrowthServiceError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "growth/customer_detail.html",
        active_nav="customers",
        page_title=f"{cust.customer_code} — {cust.customer_name}",
        customer=cust,
        customer_types=LEAD_CUSTOMER_TYPES,
        segments=LEAD_REQUIREMENT_TYPES,
        company_users=_company_users(ctx.company_id),
        projects=db.session.query(Project).filter_by(company_id=cid, customer_id=cust.id).order_by(Project.created_at.desc()).all(),
        invoices=db.session.query(Invoice).filter_by(company_id=cid, customer_id=cust.id).order_by(Invoice.created_at.desc()).all(),
        tickets=db.session.query(ServiceTicket).filter_by(company_id=cid, customer_id=cust.id).order_by(ServiceTicket.created_at.desc()).all(),
        can_manage=can_manage,
    )


@growth_bp.route("/marketing", methods=["GET", "POST"])
@permission_required("marketing:read")
def marketing_campaigns():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("marketing:manage")
    if request.method == "POST":
        if not can_manage:
            flash("Missing marketing:manage permission.", "danger")
            return redirect("/marketing")
        action = request.form.get("action", "create")
        try:
            if action == "update":
                camp = db.session.query(Campaign).filter_by(id=parse_uuid(request.form.get("campaign_id")), company_id=cid).first()
                if not camp:
                    raise GrowthServiceError("Campaign not found.")
                update_campaign(ctx=ctx, campaign=camp, data=request.form.to_dict())
                flash("Campaign updated.", "success")
            else:
                create_campaign(ctx=ctx, actor=g.current_user, data=request.form.to_dict())
                flash("Campaign created.", "success")
            return redirect("/marketing")
        except (AuthorizationError, GrowthServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "growth/marketing.html",
        active_nav="marketing",
        page_title="Marketing & Campaigns",
        roi_rows=compute_campaign_roi_rows(cid),
        channels=CAMPAIGN_CHANNELS,
        statuses=CAMPAIGN_STATUSES,
        can_manage=can_manage,
    )


def _opt_date(raw: str | None) -> date | None:
    if not raw or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


@growth_bp.get("/reports")
@permission_required("reports:read")
def reports_dashboard():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    period = (request.args.get("period") or "monthly").strip()
    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    rpt = build_executive_reports(cid, period=period, start_date=start_dt, end_date=end_dt)
    return render_template(
        "growth/reports.html",
        active_nav="reports",
        page_title="Reports & Executive Analytics",
        report=rpt,
        period=rpt["period"],
        start_date=start_dt.isoformat() if start_dt else "",
        end_date=end_dt.isoformat() if end_dt else "",
    )


@growth_bp.get("/api/reports/export.xlsx")
@permission_required("reports:read")
def export_reports_xlsx():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    period = (request.args.get("period") or "monthly").strip()
    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    data = build_executive_excel_bytes(cid, period=period, start_date=start_dt, end_date=end_dt)
    resp = Response(data, mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
    resp.headers["Content-Disposition"] = f'attachment; filename="swaffy_executive_report_{period}.xlsx"'
    return resp


@growth_bp.get("/api/reports/export.pdf")
@permission_required("reports:read")
def export_reports_pdf():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    period = (request.args.get("period") or "monthly").strip()
    start_dt = _opt_date(request.args.get("from"))
    end_dt = _opt_date(request.args.get("to"))
    data = build_executive_pdf_bytes(cid, g.workspace_ctx.company_name, period=period, start_date=start_dt, end_date=end_dt)
    resp = Response(data, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'attachment; filename="swaffy_executive_report_{period}.pdf"'
    return resp
