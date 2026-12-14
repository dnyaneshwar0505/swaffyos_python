"""CRM Leads & Site Surveys blueprint."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal

from flask import Blueprint, flash, g, redirect, render_template, request
from sqlalchemy import or_

from ..db_utils import paginate_query, parse_page_arg

from ..constants import (
    ATTACHMENT_KINDS,
    CONNECTION_TYPES,
    LEAD_CUSTOMER_TYPES,
    LEAD_REQUIREMENT_TYPES,
    LEAD_SOURCES,
    LEAD_STATUSES,
    ROOF_OWNERSHIP_CHOICES,
    ROOF_TYPES,
    SHADING_OPTIONS,
    SURVEY_STATUSES,
)
from ..extensions import db
from ..models import (
    Campaign,
    CompanyMembership,
    Customer,
    Lead,
    Quotation,
    SalesOrder,
    SiteSurvey,
    SolarCalculation,
    User,
)
from ..security import AuthorizationError, any_permission_required, permission_required, workspace_required
from ..services.crm_svc import (
    CrmServiceError,
    add_lead_note,
    add_survey_attachment,
    can_edit_lead,
    convert_lead_to_customer,
    create_lead,
    create_site_survey,
    get_visible_lead_or_raise,
    update_lead,
    update_site_survey,
    visible_leads_query,
    visible_surveys_query,
)

crm_bp = Blueprint("crm", __name__)


def _company_users(company_id: str) -> list[User]:
    cid = uuid.UUID(company_id)
    return db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()


@crm_bp.get("/crm")
@workspace_required
def crm_dashboard():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    try:
        all_leads = visible_leads_query(ctx, g.current_user).all()
    except AuthorizationError:
        all_leads = db.session.query(Lead).filter_by(company_id=cid).order_by(Lead.created_at.desc()).all() if ctx.can_access_page("crm", "crm_dashboard") else []
    try:
        all_surveys = visible_surveys_query(ctx, g.current_user).all()
    except AuthorizationError:
        all_surveys = []
    all_quotes = db.session.query(Quotation).filter_by(company_id=cid).order_by(Quotation.created_at.desc()).all()
    all_orders = db.session.query(SalesOrder).filter_by(company_id=cid).order_by(SalesOrder.created_at.desc()).all()
    total_customers = db.session.query(Customer).filter_by(company_id=cid, is_active=True).count()
    active_campaigns = db.session.query(Campaign).filter_by(company_id=cid, status="active").count()

    now = datetime.now(timezone.utc)
    today = now.date()
    overdue_followups = 0
    due_today_followups = 0
    stage_counts: dict[str, int] = {k: 0 for k, _ in LEAD_STATUSES}
    source_counts: dict[str, int] = {}
    est_kw_pipeline = Decimal("0")

    for ld in all_leads:
        stage_counts[ld.status] = stage_counts.get(ld.status, 0) + 1
        src = ld.lead_source or "other"
        source_counts[src] = source_counts.get(src, 0) + 1
        if ld.status not in ("lost",):
            est_kw_pipeline += Decimal(str(ld.expected_capacity_kw or 0))
        if ld.status not in ("won", "lost") and ld.next_follow_up_at:
            fdt = ld.next_follow_up_at
            if fdt.tzinfo is None:
                fdt = fdt.replace(tzinfo=timezone.utc)
            if fdt.date() < today or (fdt.date() == today and fdt < now):
                overdue_followups += 1
            elif fdt.date() == today:
                due_today_followups += 1

    active_quote_val = sum((Decimal(str(q.grand_total_inr or 0)) for q in all_quotes if q.status in ("approved", "sent")), Decimal("0.00"))
    won_quote_val = sum((Decimal(str(q.grand_total_inr or 0)) for q in all_quotes if q.status in ("accepted", "converted")), Decimal("0.00"))
    orders_total_val = sum((Decimal(str(o.total_amount_inr or 0)) for o in all_orders), Decimal("0.00"))

    pending_surveys = [s for s in all_surveys if s.status in ("scheduled", "in_progress", "completed")]
    approved_surveys = [s for s in all_surveys if s.status == "approved"]

    stage_breakdown = [
        {"key": k, "label": lbl, "count": stage_counts.get(k, 0)}
        for k, lbl in LEAD_STATUSES
    ]
    source_labels = dict(LEAD_SOURCES)
    source_breakdown = sorted(
        [{"key": k, "label": source_labels.get(k, k.replace("_", " ").title()), "count": v} for k, v in source_counts.items()],
        key=lambda row: row["count"],
        reverse=True,
    )

    return render_template(
        "crm/dashboard.html",
        active_nav="crm_dashboard",
        page_title="Sales & CRM Overview",
        total_leads=len(all_leads),
        active_leads=sum(v for k, v in stage_counts.items() if k not in ("won", "lost")),
        won_leads=stage_counts.get("won", 0),
        overdue_followups=overdue_followups,
        due_today_followups=due_today_followups,
        est_kw_pipeline=est_kw_pipeline,
        total_surveys=len(all_surveys),
        pending_surveys_count=len(pending_surveys),
        approved_surveys_count=len(approved_surveys),
        total_quotes=len(all_quotes),
        active_quote_val=active_quote_val,
        won_quote_val=won_quote_val,
        total_orders=len(all_orders),
        orders_total_val=orders_total_val,
        total_customers=total_customers,
        active_campaigns=active_campaigns,
        stage_breakdown=stage_breakdown,
        source_breakdown=source_breakdown[:6],
        recent_leads=all_leads[:8],
        recent_quotes=all_quotes[:8],
        can_create_lead=ctx.has("leads:create"),
        can_draft_quote=ctx.has("quotations:draft"),
    )


@crm_bp.get("/leads")
@any_permission_required(("leads:read_all", "leads:read_assigned"))
def leads_list():
    ctx = g.workspace_ctx
    all_visible = visible_leads_query(ctx, g.current_user).all()
    q = visible_leads_query(ctx, g.current_user)
    status_f = (request.args.get("status") or "").strip()
    seg_f = (request.args.get("segment") or "").strip()
    src_f = (request.args.get("source") or "").strip()
    search = (request.args.get("q") or "").strip()

    if status_f:
        q = q.filter(Lead.status == status_f)
    if seg_f in ("residential", "commercial"):
        q = q.filter(Lead.requirement_type == seg_f)
    if src_f:
        q = q.filter(Lead.lead_source == src_f)
    if search:
        like = f"%{search}%"
        q = q.filter(
            or_(
                Lead.customer_name.ilike(like),
                Lead.phone.ilike(like),
                Lead.email.ilike(like),
                Lead.city.ilike(like),
                Lead.commercial_business_name.ilike(like),
            )
        )

    pg = paginate_query(q, page=parse_page_arg(request.args.get("page")))
    kpis = {
        "total": len(all_visible),
        "new_count": sum(1 for ld in all_visible if ld.status == "new"),
        "qualified_count": sum(1 for ld in all_visible if ld.status in ("qualified", "survey_scheduled", "survey_completed", "quoted")),
        "monthly_bill_total": sum((Decimal(str(ld.monthly_bill_inr or 0)) for ld in all_visible if ld.status != "lost"), Decimal("0")),
    }
    return render_template(
        "crm/leads_list.html",
        active_nav="leads",
        page_title="Leads Pipeline",
        leads=pg.items,
        pagination=pg,
        statuses=LEAD_STATUSES,
        lead_sources=LEAD_SOURCES,
        customer_types=LEAD_CUSTOMER_TYPES,
        requirement_types=LEAD_REQUIREMENT_TYPES,
        roof_ownerships=ROOF_OWNERSHIP_CHOICES,
        company_users=_company_users(ctx.company_id),
        campaigns=db.session.query(Campaign).filter_by(company_id=uuid.UUID(ctx.company_id)).order_by(Campaign.name).all(),
        status_filter=status_f,
        segment_filter=seg_f,
        source_filter=src_f,
        query=search,
        kpis=kpis,
        can_create=ctx.has("leads:create"),
        can_assign=ctx.has("leads:assign"),
    )


@crm_bp.route("/leads/new", methods=["GET", "POST"])
@permission_required("leads:create")
def lead_create():
    ctx = g.workspace_ctx
    error = None
    if request.method == "POST":
        try:
            lead = create_lead(ctx=ctx, actor=g.current_user, data=request.form.to_dict())
            flash(f"Lead '{lead.customer_name}' created.", "success")
            return redirect(f"/leads/{lead.id}")
        except CrmServiceError as exc:
            error = str(exc)

    return render_template(
        "crm/lead_form.html",
        active_nav="leads",
        page_title="New Lead",
        error=error,
        customer_types=LEAD_CUSTOMER_TYPES,
        requirement_types=LEAD_REQUIREMENT_TYPES,
        lead_sources=LEAD_SOURCES,
        statuses=LEAD_STATUSES,
        roof_ownerships=ROOF_OWNERSHIP_CHOICES,
        company_users=_company_users(ctx.company_id),
        campaigns=db.session.query(Campaign).filter_by(company_id=uuid.UUID(ctx.company_id)).order_by(Campaign.name).all(),
        can_assign=ctx.has("leads:assign"),
    )


@crm_bp.route("/leads/<lead_id>", methods=["GET", "POST"])
@any_permission_required(("leads:read_all", "leads:read_assigned"))
def lead_detail(lead_id: str):
    ctx = g.workspace_ctx
    try:
        lead = get_visible_lead_or_raise(ctx, g.current_user, lead_id)
    except CrmServiceError as exc:
        flash(str(exc), "danger")
        return redirect("/leads")

    editable = can_edit_lead(ctx, g.current_user, lead)
    if request.method == "POST":
        action = request.form.get("action", "update_lead")
        try:
            if action == "add_note":
                add_lead_note(ctx=ctx, actor=g.current_user, lead=lead, note=request.form.get("note") or "")
                flash("Activity note added.", "success")
            elif action == "convert_to_customer":
                cust, created = convert_lead_to_customer(ctx=ctx, actor=g.current_user, lead=lead)
                flash(
                    f"Converted to customer {cust.customer_code}." if created else f"Already linked to customer {cust.customer_code}.",
                    "success" if created else "info",
                )
                return redirect(f"/customers/{cust.id}")
            else:
                update_lead(ctx=ctx, actor=g.current_user, lead=lead, data=request.form.to_dict())
                flash("Lead updated.", "success")
            return redirect(f"/leads/{lead.id}")
        except (AuthorizationError, CrmServiceError) as exc:
            flash(str(exc), "danger")

    cid = uuid.UUID(ctx.company_id)
    converted_customer = db.session.query(Customer).filter_by(company_id=cid, lead_id=lead.id).first()
    return render_template(
        "crm/lead_detail.html",
        active_nav="leads",
        page_title=lead.customer_name,
        lead=lead,
        converted_customer=converted_customer,
        editable=editable,
        customer_types=LEAD_CUSTOMER_TYPES,
        requirement_types=LEAD_REQUIREMENT_TYPES,
        lead_sources=LEAD_SOURCES,
        statuses=LEAD_STATUSES,
        roof_ownerships=ROOF_OWNERSHIP_CHOICES,
        company_users=_company_users(ctx.company_id),
        campaigns=db.session.query(Campaign).filter_by(company_id=cid).order_by(Campaign.name).all(),
        can_assign=ctx.has("leads:assign"),
        surveys=db.session.query(SiteSurvey).filter_by(company_id=cid, lead_id=lead.id).order_by(SiteSurvey.created_at.desc()).all(),
        calculations=db.session.query(SolarCalculation).filter_by(company_id=cid, lead_id=lead.id).order_by(SolarCalculation.created_at.desc()).limit(10).all(),
        quotations=db.session.query(Quotation).filter_by(company_id=cid, lead_id=lead.id).order_by(Quotation.created_at.desc()).limit(10).all(),
    )


@crm_bp.route("/surveys", methods=["GET", "POST"])
@any_permission_required(("surveys:read_all", "surveys:read_assigned"))
def surveys_workspace():
    ctx = g.workspace_ctx
    if request.method == "POST":
        action = request.form.get("action", "save_survey")
        try:
            if action == "add_attachment":
                sid = uuid.UUID(request.form.get("survey_id") or "")
                survey = db.session.query(SiteSurvey).filter_by(id=sid, company_id=uuid.UUID(ctx.company_id)).first()
                if not survey:
                    raise CrmServiceError("Survey not found.")
                add_survey_attachment(
                    ctx=ctx,
                    actor=g.current_user,
                    survey=survey,
                    attachment_kind=request.form.get("attachment_kind") or "site_photo",
                    title=request.form.get("title") or "",
                    file_url=request.form.get("file_url") or "",
                    notes=request.form.get("notes") or "",
                )
                flash("Survey attachment added.", "success")
            elif action == "update_survey":
                sid = uuid.UUID(request.form.get("survey_id") or "")
                survey = visible_surveys_query(ctx, g.current_user).filter(SiteSurvey.id == sid).first()
                if not survey:
                    raise CrmServiceError("Survey not found or access denied.")
                update_site_survey(ctx=ctx, actor=g.current_user, survey=survey, data=request.form.to_dict())
                flash("Site survey updated.", "success")
            elif action == "approve_survey":
                sid = uuid.UUID(request.form.get("survey_id") or "")
                survey = visible_surveys_query(ctx, g.current_user).filter(SiteSurvey.id == sid).first()
                if not survey:
                    raise CrmServiceError("Survey not found or access denied.")
                update_site_survey(ctx=ctx, actor=g.current_user, survey=survey, data={"status": "approved"})
                flash("Site survey approved.", "success")
            else:
                lead = get_visible_lead_or_raise(ctx, g.current_user, request.form.get("lead_id") or "")
                create_site_survey(ctx=ctx, actor=g.current_user, lead=lead, data=request.form.to_dict())
                flash("Site survey saved.", "success")
            return redirect("/surveys")
        except (AuthorizationError, CrmServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "crm/surveys.html",
        active_nav="surveys",
        page_title="Site Surveys",
        surveys=visible_surveys_query(ctx, g.current_user).limit(50).all(),
        leads=visible_leads_query(ctx, g.current_user).limit(50).all(),
        preselected_lead_id=request.args.get("lead_id", ""),
        survey_statuses=SURVEY_STATUSES,
        roof_types=ROOF_TYPES,
        shading_options=SHADING_OPTIONS,
        connection_types=CONNECTION_TYPES,
        attachment_kinds=ATTACHMENT_KINDS,
        company_users=_company_users(ctx.company_id),
        can_submit=ctx.has_any(("surveys:submit", "surveys:approve")),
        can_approve=ctx.has("surveys:approve"),
    )
