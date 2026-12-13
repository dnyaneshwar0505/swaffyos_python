"""CRM Leads & Site Surveys views."""
from __future__ import annotations

from django.contrib import messages
from django.db.models import Q
from django.http import HttpRequest, HttpResponse
from django.shortcuts import get_object_or_404, redirect, render

from apps.core.decorators import (
    workspace_any_permission_required,
    workspace_permission_required,
)
from apps.core.permissions import AuthorizationError

from .forms import LeadForm, SiteSurveyForm, SurveyAttachmentForm
from .models import LEAD_STATUSES, SiteSurvey
from .services import (
    CrmServiceError,
    add_lead_note,
    add_survey_attachment,
    can_edit_lead,
    create_lead,
    create_or_update_survey,
    get_visible_lead_or_raise,
    update_lead,
    visible_leads_queryset,
    visible_surveys_queryset,
)


@workspace_any_permission_required(("leads:read_all", "leads:read_assigned"))
def leads_list_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    qs = visible_leads_queryset(ctx, request.user)

    status_filter = (request.GET.get("status") or "").strip()
    segment_filter = (request.GET.get("segment") or "").strip()
    query = (request.GET.get("q") or "").strip()

    if status_filter:
        qs = qs.filter(status=status_filter)
    if segment_filter in ("residential", "commercial"):
        qs = qs.filter(requirement_type=segment_filter)
    if query:
        qs = qs.filter(
            Q(customer_name__icontains=query)
            | Q(phone__icontains=query)
            | Q(city__icontains=query)
            | Q(commercial_business_name__icontains=query)
        )

    return render(
        request,
        "crm/leads_list.html",
        {
            "active_nav": "leads",
            "page_title": "Leads",
            "leads": qs[:100],
            "statuses": LEAD_STATUSES,
            "status_filter": status_filter,
            "segment_filter": segment_filter,
            "query": query,
            "can_create": ctx.has("leads:create"),
        },
    )


@workspace_permission_required("leads:create")
def lead_create_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    form = LeadForm(request.POST or None, company_id=ctx.company_id)
    if request.method == "POST" and form.is_valid():
        lead = create_lead(ctx=ctx, actor=request.user, data=form.cleaned_data)
        messages.success(request, f"Lead '{lead.customer_name}' created.")
        return redirect(f"/leads/{lead.id}/")

    return render(
        request,
        "crm/lead_form.html",
        {
            "active_nav": "leads",
            "page_title": "New Lead",
            "form": form,
            "is_edit": False,
        },
    )


@workspace_any_permission_required(("leads:read_all", "leads:read_assigned"))
def lead_detail_view(request: HttpRequest, lead_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    try:
        lead = get_visible_lead_or_raise(ctx, request.user, lead_id)
    except CrmServiceError as exc:
        messages.error(request, str(exc))
        return redirect("/leads/")

    editable = can_edit_lead(ctx, request.user, lead)
    form = LeadForm(request.POST or None, instance=lead, company_id=ctx.company_id)

    if request.method == "POST":
        action = request.POST.get("action", "update_lead")
        if action == "add_note":
            try:
                add_lead_note(
                    ctx=ctx,
                    actor=request.user,
                    lead=lead,
                    note=request.POST.get("note", ""),
                )
                messages.success(request, "Activity note added.")
                return redirect(f"/leads/{lead.id}/")
            except (AuthorizationError, CrmServiceError) as exc:
                messages.error(request, str(exc))
        elif action == "update_lead":
            if form.is_valid():
                try:
                    update_lead(ctx=ctx, actor=request.user, lead=lead, data=form.cleaned_data)
                    messages.success(request, "Lead updated.")
                    return redirect(f"/leads/{lead.id}/")
                except AuthorizationError as exc:
                    messages.error(request, str(exc))

    from apps.calculator.models import SolarCalculation
    from apps.quotations.models import Quotation

    calculations = SolarCalculation.objects.filter(
        company_id=ctx.company_id, lead=lead
    ).order_by("-created_at")[:10]
    quotations = Quotation.objects.filter(
        company_id=ctx.company_id, lead=lead
    ).order_by("-created_at")[:10]
    surveys = lead.surveys.select_related("surveyor").order_by("-created_at")
    activities = lead.activities.select_related("actor_user").order_by("-created_at")[:30]

    return render(
        request,
        "crm/lead_detail.html",
        {
            "active_nav": "leads",
            "page_title": lead.customer_name,
            "lead": lead,
            "form": form,
            "editable": editable,
            "surveys": surveys,
            "activities": activities,
            "calculations": calculations,
            "quotations": quotations,
        },
    )


@workspace_any_permission_required(("surveys:read_all", "surveys:read_assigned"))
def surveys_workspace_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    lead_id = (request.GET.get("lead_id") or request.POST.get("lead") or "").strip()
    initial = {"lead": lead_id} if lead_id else {}
    form = SiteSurveyForm(request.POST or None, initial=initial, company_id=ctx.company_id)
    attachment_form = SurveyAttachmentForm()

    if request.method == "POST":
        action = request.POST.get("action", "save_survey")
        if action == "add_attachment":
            survey = get_object_or_404(
                SiteSurvey, id=request.POST.get("survey_id"), company_id=ctx.company_id
            )
            attachment_form = SurveyAttachmentForm(request.POST)
            if attachment_form.is_valid():
                try:
                    add_survey_attachment(
                        ctx=ctx,
                        actor=request.user,
                        survey=survey,
                        attachment_kind=attachment_form.cleaned_data["attachment_kind"],
                        title=attachment_form.cleaned_data["title"],
                        file_url=attachment_form.cleaned_data["file_url"],
                        notes=attachment_form.cleaned_data.get("notes", ""),
                    )
                    messages.success(request, "Survey attachment saved.")
                    return redirect("/surveys/")
                except (AuthorizationError, CrmServiceError) as exc:
                    messages.error(request, str(exc))
        elif form.is_valid():
            try:
                lead = get_visible_lead_or_raise(ctx, request.user, str(form.cleaned_data["lead"].id))
                survey_id = (request.POST.get("survey_id") or "").strip()
                existing = (
                    SiteSurvey.objects.filter(id=survey_id, company_id=ctx.company_id).first()
                    if survey_id
                    else None
                )
                create_or_update_survey(
                    ctx=ctx,
                    actor=request.user,
                    lead=lead,
                    data=form.cleaned_data,
                    survey=existing,
                )
                messages.success(request, "Site survey saved.")
                return redirect("/surveys/")
            except (AuthorizationError, CrmServiceError) as exc:
                messages.error(request, str(exc))

    surveys = visible_surveys_queryset(ctx, request.user).prefetch_related("attachments")[:50]
    return render(
        request,
        "crm/surveys.html",
        {
            "active_nav": "surveys",
            "page_title": "Site Surveys",
            "surveys": surveys,
            "form": form,
            "attachment_form": attachment_form,
            "can_submit": ctx.has_any(("surveys:submit", "surveys:approve")),
        },
    )
