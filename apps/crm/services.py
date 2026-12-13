"""Tenant-isolated CRM and site survey services."""
from __future__ import annotations

from django.db.models import Q, QuerySet
from django.utils import timezone

from apps.core.db import portable_atomic
from apps.core.models import User
from apps.core.permissions import (
    AuthorizationError,
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from apps.core.validators import is_valid_media_url

from .models import Lead, LeadActivity, SiteSurvey, SiteSurveyAttachment


class CrmServiceError(Exception):
    pass


def visible_leads_queryset(ctx: WorkspaceAuthorizationContext, actor: User) -> QuerySet[Lead]:
    require_any_active_workspace_permission(ctx, ("leads:read_all", "leads:read_assigned"))
    qs = Lead.objects.filter(company_id=ctx.company_id).select_related("assigned_to", "created_by")
    if ctx.has("leads:read_all"):
        return qs
    return qs.filter(Q(assigned_to=actor) | Q(created_by=actor))


def get_visible_lead_or_raise(
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    lead_id: str,
) -> Lead:
    lead = visible_leads_queryset(ctx, actor).filter(id=lead_id).first()
    if lead is None:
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


def create_lead(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict) -> Lead:
    require_active_workspace_permission(ctx, "leads:create")
    assigned_to = data.get("assigned_to")
    if assigned_to and not ctx.has("leads:assign"):
        assigned_to = actor

    with portable_atomic():
        lead = Lead.objects.create(
            company_id=ctx.company_id,
            customer_name=data["customer_name"],
            phone=data["phone"],
            email=data.get("email"),
            city=data.get("city", ""),
            state=data.get("state", ""),
            address=data.get("address", ""),
            customer_type=data.get("customer_type", "homeowner"),
            requirement_type=data.get("requirement_type", "residential"),
            monthly_bill_inr=data.get("monthly_bill_inr"),
            monthly_consumption_kwh=data.get("monthly_consumption_kwh"),
            expected_capacity_kw=data.get("expected_capacity_kw"),
            commercial_business_name=data.get("commercial_business_name", ""),
            gst_number=data.get("gst_number", ""),
            roof_ownership=data.get("roof_ownership") or None,
            lead_source=data.get("lead_source", "manual"),
            status=data.get("status", "new"),
            assigned_to=assigned_to,
            created_by=actor,
            next_follow_up_at=data.get("next_follow_up_at"),
            notes=data.get("notes", ""),
        )
        LeadActivity.objects.create(
            company_id=ctx.company_id,
            lead=lead,
            activity_type="lead_created",
            summary=f"Lead created for {lead.customer_name} ({lead.requirement_type}).",
            actor_user=actor,
        )
    return lead


def update_lead(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead, data: dict) -> Lead:
    if not can_edit_lead(ctx, actor, lead):
        raise AuthorizationError("You do not have permission to update this lead.")

    previous_status = lead.status
    with portable_atomic():
        for field in (
            "customer_name",
            "phone",
            "email",
            "city",
            "state",
            "address",
            "customer_type",
            "requirement_type",
            "monthly_bill_inr",
            "monthly_consumption_kwh",
            "expected_capacity_kw",
            "commercial_business_name",
            "gst_number",
            "roof_ownership",
            "lead_source",
            "status",
            "next_follow_up_at",
            "notes",
        ):
            if field in data:
                setattr(lead, field, data[field])

        if "assigned_to" in data and ctx.has("leads:assign"):
            lead.assigned_to = data["assigned_to"]

        lead.save()
        LeadActivity.objects.create(
            company_id=ctx.company_id,
            lead=lead,
            activity_type="status_changed" if previous_status != lead.status else "lead_updated",
            summary=(
                f"Status updated from {previous_status} to {lead.status}."
                if previous_status != lead.status
                else "Lead details updated."
            ),
            actor_user=actor,
        )
    return lead


def add_lead_note(*, ctx: WorkspaceAuthorizationContext, actor: User, lead: Lead, note: str) -> LeadActivity:
    if not can_edit_lead(ctx, actor, lead):
        raise AuthorizationError("You do not have permission to add notes to this lead.")
    clean = note.strip()
    if not clean:
        raise CrmServiceError("Note cannot be empty.")
    return LeadActivity.objects.create(
        company_id=ctx.company_id,
        lead=lead,
        activity_type="note_added",
        summary=clean[:500],
        actor_user=actor,
    )


def visible_surveys_queryset(ctx: WorkspaceAuthorizationContext, actor: User) -> QuerySet[SiteSurvey]:
    require_any_active_workspace_permission(ctx, ("surveys:read_all", "surveys:read_assigned"))
    qs = SiteSurvey.objects.filter(company_id=ctx.company_id).select_related("lead", "surveyor")
    if ctx.has("surveys:read_all"):
        return qs
    return qs.filter(Q(surveyor=actor) | Q(lead__assigned_to=actor) | Q(created_by=actor))


def create_or_update_survey(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    lead: Lead,
    data: dict,
    survey: SiteSurvey | None = None,
) -> SiteSurvey:
    target_status = data.get("status", "scheduled")
    if target_status == "approved":
        require_active_workspace_permission(ctx, "surveys:approve")
    else:
        require_any_active_workspace_permission(ctx, ("surveys:submit", "surveys:approve"))

    with portable_atomic():
        if survey is None:
            survey = SiteSurvey(company_id=ctx.company_id, lead=lead, created_by=actor)

        for field in (
            "status",
            "surveyor",
            "scheduled_at",
            "roof_type",
            "shadow_free_area_sqft",
            "shading_assessment",
            "connection_type",
            "sanctioned_load_kw",
            "discom_name",
            "consumer_number",
            "recommended_capacity_kw",
            "notes",
        ):
            if field in data:
                setattr(survey, field, data[field])

        if survey.status in ("completed", "approved") and survey.completed_at is None:
            survey.completed_at = timezone.now()

        survey.save()

        # Sync lead pipeline status safely
        if survey.status == "scheduled" and lead.status in ("new", "contacted", "qualified"):
            lead.status = "survey_scheduled"
            lead.save(update_fields=["status", "updated_at"])
        elif survey.status in ("completed", "approved") and lead.status in (
            "new",
            "contacted",
            "qualified",
            "survey_scheduled",
        ):
            lead.status = "survey_completed"
            lead.save(update_fields=["status", "updated_at"])

        LeadActivity.objects.create(
            company_id=ctx.company_id,
            lead=lead,
            activity_type="survey_completed" if survey.status in ("completed", "approved") else "survey_scheduled",
            summary=f"Site survey {survey.status} ({survey.get_roof_type_display()}).",
            actor_user=actor,
        )
    return survey


def add_survey_attachment(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    survey: SiteSurvey,
    attachment_kind: str,
    title: str,
    file_url: str,
    notes: str = "",
) -> SiteSurveyAttachment:
    require_any_active_workspace_permission(ctx, ("surveys:submit", "surveys:approve"))
    if str(survey.company_id) != ctx.company_id:
        raise CrmServiceError("Survey does not belong to active workspace.")
    if not is_valid_media_url(file_url.strip()):
        raise CrmServiceError("Attachment URL must be a valid HTTPS URL or workspace media path.")

    return SiteSurveyAttachment.objects.create(
        company_id=ctx.company_id,
        survey=survey,
        attachment_kind=attachment_kind,
        title=title.strip()[:160],
        file_url=file_url.strip(),
        notes=notes.strip()[:500],
        uploaded_by=actor,
    )
