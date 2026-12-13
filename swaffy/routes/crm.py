"""CRM Leads & Site Surveys blueprint."""
from __future__ import annotations

import uuid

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
from ..models import Campaign, CompanyMembership, Customer, Lead, Quotation, SiteSurvey, SolarCalculation, User
from ..security import AuthorizationError, any_permission_required, permission_required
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


@crm_bp.get("/leads")
@any_permission_required(("leads:read_all", "leads:read_assigned"))
def leads_list():
    ctx = g.workspace_ctx
    q = visible_leads_query(ctx, g.current_user)
    status_f = (request.args.get("status") or "").strip()
    seg_f = (request.args.get("segment") or "").strip()
    search = (request.args.get("q") or "").strip()

    if status_f:
        q = q.filter(Lead.status == status_f)
    if seg_f in ("residential", "commercial"):
        q = q.filter(Lead.requirement_type == seg_f)
    if search:
        like = f"%{search}%"
        q = q.filter(or_(Lead.customer_name.ilike(like), Lead.phone.ilike(like), Lead.city.ilike(like)))

    pg = paginate_query(q, page=parse_page_arg(request.args.get("page")))
    return render_template(
        "crm/leads_list.html",
        active_nav="leads",
        page_title="Leads",
        leads=pg.items,
        pagination=pg,
        statuses=LEAD_STATUSES,
        status_filter=status_f,
        segment_filter=seg_f,
        query=search,
        can_create=ctx.has("leads:create"),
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
