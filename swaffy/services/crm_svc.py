"""CRM Leads, Activity Audit Log, and Site Survey services."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal

from sqlalchemy import or_

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import Campaign, CompanyMembership, Lead, LeadActivity, SiteSurvey, SiteSurveyAttachment, User
from ..security import (
    AuthorizationError,
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from ..sockets import emit_workspace_event
from ..validators import is_valid_media_url, is_valid_phone, parse_uuid


class CrmServiceError(Exception):
    pass


def visible_leads_query(ctx: WorkspaceAuthorizationContext, actor: User):
    require_any_active_workspace_permission(ctx, ("leads:read_all", "leads:read_assigned"))
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(Lead).filter(Lead.company_id == cid)
    if not ctx.has("leads:read_all"):
        q = q.filter(or_(Lead.assigned_to_id == actor.id, Lead.created_by_id == actor.id))
    return q.order_by(Lead.created_at.desc())


def get_visible_lead_or_raise(ctx: WorkspaceAuthorizationContext, actor: User, lead_id: str) -> Lead:
    lid = parse_uuid(lead_id)
    if not lid:
        raise CrmServiceError("Invalid lead ID.")
    lead = visible_leads_query(ctx, actor).filter(Lead.id == lid).first()
    if not lead:
        raise CrmServiceError("Lead not found in your active workspace or access denied.")
    return lead


def can_edit_lead(ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead) -> bool:
    if str(lead.company_id) != ctx.company_id:
        return False
    if ctx.has("leads:update_all"):
        return True
    if ctx.has("leads:update_assigned"):
        return lead.assigned_to_id == actor.id or lead.created_by_id == actor.id
    return False


def _opt_decimal(val) -> Decimal | None:
    if val is None or str(val).strip() == "":
        return None
    return Decimal(str(val).strip())


def _opt_datetime(val) -> datetime | None:
    raw = (val or "").strip() if isinstance(val, str) else ""
    if not raw:
        return None
    dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def create_lead(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict) -> Lead:
    require_active_workspace_permission(ctx, "leads:create")
    name = (data.get("customer_name") or "").strip()
    phone = (data.get("phone") or "").strip()
    if len(name) < 2:
        raise CrmServiceError("Customer name must be at least 2 characters.")
    if not is_valid_phone(phone):
        raise CrmServiceError("Phone number must be 7–20 valid phone characters.")

    assigned_uid = parse_uuid(data.get("assigned_to_id")) if ctx.has("leads:assign") else actor.id
    cid = uuid.UUID(ctx.company_id)
    campaign_uid = parse_uuid(data.get("campaign_id"))
    if assigned_uid and not db.session.query(CompanyMembership).filter_by(company_id=cid, user_id=assigned_uid, status="active").first():
        raise CrmServiceError("Assigned user does not belong to this workspace.")
    if campaign_uid and not db.session.query(Campaign).filter_by(company_id=cid, id=campaign_uid).first():
        raise CrmServiceError("Campaign does not belong to this workspace.")

    with portable_atomic():
        lead = Lead(
            company_id=cid,
            customer_name=name[:120],
            phone=phone[:20],
            email=(data.get("email") or "").strip().lower() or None,
            city=(data.get("city") or "").strip()[:80],
            state=(data.get("state") or "").strip()[:80],
            address=(data.get("address") or "").strip()[:300],
            customer_type=data.get("customer_type") or "homeowner",
            requirement_type=data.get("requirement_type") or "residential",
            monthly_bill_inr=_opt_decimal(data.get("monthly_bill_inr")),
            monthly_consumption_kwh=_opt_decimal(data.get("monthly_consumption_kwh")),
            expected_capacity_kw=_opt_decimal(data.get("expected_capacity_kw")),
            commercial_business_name=(data.get("commercial_business_name") or "").strip()[:120],
            gst_number=(data.get("gst_number") or "").strip().upper()[:20],
            roof_ownership=(data.get("roof_ownership") or "").strip() or None,
            lead_source=data.get("lead_source") or "manual",
            status=data.get("status") or "new",
            assigned_to_id=assigned_uid,
            created_by_id=actor.id,
            campaign_id=campaign_uid,
            notes=(data.get("notes") or "").strip(),
        )
        db.session.add(lead)
        db.session.flush()
        db.session.add(
            LeadActivity(
                company_id=cid,
                lead_id=lead.id,
                activity_type="lead_created",
                summary=f"Lead created for {lead.customer_name} ({lead.requirement_type}).",
                actor_user_id=actor.id,
            )
        )

    emit_workspace_event(ctx.company_id, "lead_created", f"New lead: {lead.customer_name}", lead.requirement_type)
    return lead


def update_lead(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead, data: dict) -> Lead:
    if not can_edit_lead(ctx, actor, lead):
        raise AuthorizationError("You do not have permission to update this lead.")

    prev_status = lead.status
    with portable_atomic():
        for f in ("customer_name", "phone", "city", "state", "address", "customer_type", "requirement_type", "commercial_business_name", "lead_source", "status", "notes"):
            if f in data and data[f] is not None:
                setattr(lead, f, str(data[f]).strip())
        if "email" in data:
            lead.email = (data["email"] or "").strip().lower() or None
        if "gst_number" in data:
            lead.gst_number = (data["gst_number"] or "").strip().upper()[:20]
        if "roof_ownership" in data:
            lead.roof_ownership = (data["roof_ownership"] or "").strip() or None
        for num_f in ("monthly_bill_inr", "monthly_consumption_kwh", "expected_capacity_kw"):
            if num_f in data:
                setattr(lead, num_f, _opt_decimal(data[num_f]))
        if "assigned_to_id" in data and ctx.has("leads:assign"):
            uid = parse_uuid(data["assigned_to_id"])
            if uid and not db.session.query(CompanyMembership).filter_by(company_id=lead.company_id, user_id=uid, status="active").first():
                raise CrmServiceError("Assigned user does not belong to this workspace.")
            lead.assigned_to_id = uid
        if "campaign_id" in data:
            camp_uid = parse_uuid(data["campaign_id"])
            if camp_uid and not db.session.query(Campaign).filter_by(company_id=lead.company_id, id=camp_uid).first():
                raise CrmServiceError("Campaign does not belong to this workspace.")
            lead.campaign_id = camp_uid

        db.session.add(
            LeadActivity(
                company_id=lead.company_id,
                lead_id=lead.id,
                activity_type="status_changed" if prev_status != lead.status else "lead_updated",
                summary=f"Status changed {prev_status} -> {lead.status}." if prev_status != lead.status else "Lead updated.",
                actor_user_id=actor.id,
            )
        )

    emit_workspace_event(ctx.company_id, "lead_updated", f"Lead updated: {lead.customer_name}", lead.status)
    return lead


def add_lead_note(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead, note: str) -> LeadActivity:
    if not can_edit_lead(ctx, actor, lead):
        raise AuthorizationError("You do not have permission to add notes.")
    clean = note.strip()
    if not clean:
        raise CrmServiceError("Note cannot be empty.")
    with portable_atomic():
        act = LeadActivity(
            company_id=lead.company_id,
            lead_id=lead.id,
            activity_type="note_added",
            summary=clean[:500],
            actor_user_id=actor.id,
        )
        db.session.add(act)
    return act


def convert_lead_to_customer(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead):
    require_any_active_workspace_permission(ctx, ("customers:manage", "leads:update_all", "leads:update_assigned"))
    if str(lead.company_id) != ctx.company_id:
        raise CrmServiceError("Lead not found.")
    from ..models import Customer
    from .growth_svc import create_customer

    cid = uuid.UUID(ctx.company_id)
    existing = db.session.query(Customer).filter_by(company_id=cid, lead_id=lead.id).first()
    if existing:
        if lead.status != "won":
            with portable_atomic():
                lead.status = "won"
        return existing, False

    cust = create_customer(
        ctx=ctx,
        actor=actor,
        data={
            "lead_id": str(lead.id),
            "customer_name": lead.customer_name,
            "company_name": lead.commercial_business_name,
            "customer_type": lead.customer_type,
            "segment": lead.requirement_type,
            "phone": lead.phone,
            "email": lead.email or "",
            "gstin": lead.gst_number or "",
            "city": lead.city,
            "state": lead.state,
            "address": lead.address,
            "account_owner_id": str(lead.assigned_to_id) if lead.assigned_to_id else "",
            "notes": lead.notes,
        },
    )
    with portable_atomic():
        lead.status = "won"
        db.session.add(
            LeadActivity(
                company_id=cid,
                lead_id=lead.id,
                activity_type="lead_converted",
                summary=f"Converted to customer {cust.customer_code} ({cust.customer_name}).",
                actor_user_id=actor.id,
            )
        )
    return cust, True


def visible_surveys_query(ctx: WorkspaceAuthorizationContext, actor: User):
    require_any_active_workspace_permission(ctx, ("surveys:read_all", "surveys:read_assigned"))
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(SiteSurvey).join(Lead).filter(SiteSurvey.company_id == cid)
    if not ctx.has("surveys:read_all"):
        q = q.filter(or_(SiteSurvey.surveyor_id == actor.id, Lead.assigned_to_id == actor.id, SiteSurvey.created_by_id == actor.id))
    return q.order_by(SiteSurvey.created_at.desc())


def create_site_survey(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead, data: dict) -> SiteSurvey:
    target_status = data.get("status") or "scheduled"
    if target_status == "approved":
        require_active_workspace_permission(ctx, "surveys:approve")
    else:
        require_any_active_workspace_permission(ctx, ("surveys:submit", "surveys:approve"))

    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        survey = SiteSurvey(
            company_id=cid,
            lead_id=lead.id,
            status=target_status,
            surveyor_id=parse_uuid(data.get("surveyor_id")),
            scheduled_at=_opt_datetime(data.get("scheduled_at")),
            roof_type=data.get("roof_type") or "rcc_flat",
            shadow_free_area_sqft=_opt_decimal(data.get("shadow_free_area_sqft")),
            shading_assessment=data.get("shading_assessment") or "unknown",
            connection_type=data.get("connection_type") or "unknown",
            sanctioned_load_kw=_opt_decimal(data.get("sanctioned_load_kw")),
            discom_name=(data.get("discom_name") or "").strip()[:120],
            consumer_number=(data.get("consumer_number") or "").strip()[:80],
            recommended_capacity_kw=_opt_decimal(data.get("recommended_capacity_kw")),
            notes=(data.get("notes") or "").strip(),
            created_by_id=actor.id,
            completed_at=datetime.now(timezone.utc) if target_status in ("completed", "approved") else None,
        )
        db.session.add(survey)
        if target_status == "scheduled" and lead.status in ("new", "contacted", "qualified"):
            lead.status = "survey_scheduled"
        elif target_status in ("completed", "approved") and lead.status in ("new", "contacted", "qualified", "survey_scheduled"):
            lead.status = "survey_completed"

        db.session.add(
            LeadActivity(
                company_id=cid,
                lead_id=lead.id,
                activity_type="survey_completed" if target_status in ("completed", "approved") else "survey_scheduled",
                summary=f"Site survey {target_status} ({survey.roof_type}).",
                actor_user_id=actor.id,
            )
        )
    emit_workspace_event(ctx.company_id, "survey_saved", f"Survey {target_status}", lead.customer_name)
    return survey


def update_site_survey(*, ctx: WorkspaceAuthorizationContext, actor: User, survey: SiteSurvey, data: dict) -> SiteSurvey:
    if str(survey.company_id) != ctx.company_id:
        raise CrmServiceError("Survey does not belong to active workspace.")
    target_status = data.get("status") or survey.status
    if target_status == "approved":
        require_active_workspace_permission(ctx, "surveys:approve")
    else:
        require_any_active_workspace_permission(ctx, ("surveys:submit", "surveys:approve"))

    with portable_atomic():
        survey.status = target_status
        if "surveyor_id" in data:
            survey.surveyor_id = parse_uuid(data.get("surveyor_id"))
        if "scheduled_at" in data:
            survey.scheduled_at = _opt_datetime(data.get("scheduled_at"))
        for f in ("roof_type", "shading_assessment", "connection_type"):
            if f in data and data[f]:
                setattr(survey, f, str(data[f]).strip())
        for num_f in ("shadow_free_area_sqft", "sanctioned_load_kw", "recommended_capacity_kw"):
            if num_f in data:
                setattr(survey, num_f, _opt_decimal(data[num_f]))
        if "discom_name" in data:
            survey.discom_name = (data.get("discom_name") or "").strip()[:120]
        if "consumer_number" in data:
            survey.consumer_number = (data.get("consumer_number") or "").strip()[:80]
        if "notes" in data:
            survey.notes = (data.get("notes") or "").strip()
        if target_status in ("completed", "approved") and not survey.completed_at:
            survey.completed_at = datetime.now(timezone.utc)

        lead = db.session.get(Lead, survey.lead_id)
        if lead:
            if target_status in ("completed", "approved") and lead.status in ("new", "contacted", "qualified", "survey_scheduled"):
                lead.status = "survey_completed"
            db.session.add(
                LeadActivity(
                    company_id=survey.company_id,
                    lead_id=lead.id,
                    activity_type="survey_completed" if target_status in ("completed", "approved") else "survey_scheduled",
                    summary=f"Site survey updated to {target_status} ({survey.roof_type}).",
                    actor_user_id=actor.id,
                )
            )
    emit_workspace_event(ctx.company_id, "survey_saved", f"Survey {target_status}", str(survey.id))
    return survey


def add_survey_attachment(
    *, ctx: WorkspaceAuthorizationContext, actor: User, survey: SiteSurvey, attachment_kind: str, title: str, file_url: str, notes: str = ""
) -> SiteSurveyAttachment:
    require_any_active_workspace_permission(ctx, ("surveys:submit", "surveys:approve"))
    if str(survey.company_id) != ctx.company_id:
        raise CrmServiceError("Survey does not belong to active workspace.")
    if not is_valid_media_url(file_url.strip()):
        raise CrmServiceError("Attachment URL must be a valid HTTPS URL.")
    with portable_atomic():
        att = SiteSurveyAttachment(
            company_id=survey.company_id,
            survey_id=survey.id,
            attachment_kind=attachment_kind,
            title=title.strip()[:160],
            file_url=file_url.strip(),
            notes=notes.strip()[:500],
            uploaded_by_id=actor.id,
        )
        db.session.add(att)
    return att
