"""Projects list, detail, conversion, stage transition, and team assignment views."""
from __future__ import annotations

from datetime import date

from django.contrib import messages
from django.http import HttpRequest, HttpResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_POST

from apps.core.decorators import (
    workspace_any_permission_required,
    workspace_permission_required,
)
from apps.core.models import CompanyMembership, User
from apps.core.permissions import AuthorizationError
from apps.quotations.models import Quotation

from .models import (
    PROJECT_ASSIGNMENT_ROLES,
    PROJECT_STAGE_STATUSES,
    PROJECT_STATUSES,
    Project,
    ProjectStage,
    ProjectTeamMember,
)
from .services import (
    ProjectServiceError,
    assign_project_member,
    convert_quotation_to_project,
    transition_project_stage,
    visible_projects_queryset,
)


@workspace_any_permission_required(("projects:read_all", "projects:read_assigned"))
def projects_list_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    qs = visible_projects_queryset(ctx, request.user)
    status_filter = (request.GET.get("status") or "").strip()
    if status_filter:
        qs = qs.filter(status=status_filter)

    return render(
        request,
        "projects/list.html",
        {
            "active_nav": "projects",
            "page_title": "Projects",
            "projects": qs[:100],
            "statuses": PROJECT_STATUSES,
            "status_filter": status_filter,
        },
    )


@require_POST
@workspace_permission_required("projects:manage")
def convert_quotation_view(request: HttpRequest, quotation_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    quotation = get_object_or_404(Quotation, id=quotation_id, company_id=ctx.company_id)

    def _d(val: str | None) -> date | None:
        if not val:
            return None
        try:
            return date.fromisoformat(val)
        except ValueError:
            return None

    try:
        project, already = convert_quotation_to_project(
            ctx=ctx,
            actor=request.user,
            quotation=quotation,
            project_name=request.POST.get("project_name", ""),
            target_start_date=_d(request.POST.get("target_start_date")),
            expected_completion_date=_d(request.POST.get("expected_completion_date")),
            notes=request.POST.get("notes", ""),
        )
        messages.success(
            request,
            f"Project {project.project_number} already existed." if already else f"Project {project.project_number} created.",
        )
        return redirect(f"/projects/{project.id}/")
    except (AuthorizationError, ProjectServiceError) as exc:
        messages.error(request, str(exc))
        return redirect(f"/quotations/{quotation.id}/")


@workspace_any_permission_required(("projects:read_all", "projects:read_assigned"))
def project_detail_view(request: HttpRequest, project_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    project = get_object_or_404(visible_projects_queryset(ctx, request.user), id=project_id)
    can_manage = ctx.has("projects:manage")

    if request.method == "POST":
        if not can_manage:
            messages.error(request, "You do not have permission to update this project.")
            return redirect(f"/projects/{project.id}/")
        action = request.POST.get("action", "")
        try:
            if action == "transition_stage":
                stage = get_object_or_404(
                    ProjectStage, id=request.POST.get("stage_id"), project=project
                )
                transition_project_stage(
                    ctx=ctx,
                    actor=request.user,
                    project=project,
                    stage=stage,
                    target_status=request.POST.get("target_status", ""),
                    blocker_reason=request.POST.get("blocker_reason", ""),
                    notes=request.POST.get("notes", ""),
                )
                messages.success(request, f"Stage '{stage.title}' updated.")
                return redirect(f"/projects/{project.id}/")
            if action == "assign_member":
                member_user = get_object_or_404(User, id=request.POST.get("user_id"))
                assign_project_member(
                    ctx=ctx,
                    actor=request.user,
                    project=project,
                    user=member_user,
                    assignment_role=request.POST.get("assignment_role", "site_engineer"),
                )
                messages.success(request, "Team member assigned.")
                return redirect(f"/projects/{project.id}/")
            if action == "remove_member":
                ProjectTeamMember.objects.filter(
                    id=request.POST.get("member_id"), project=project, company_id=ctx.company_id
                ).delete()
                messages.info(request, "Team member removed.")
                return redirect(f"/projects/{project.id}/")
        except (AuthorizationError, ProjectServiceError) as exc:
            messages.error(request, str(exc))

    member_ids = CompanyMembership.objects.filter(
        company_id=ctx.company_id, status="active"
    ).values_list("user_id", flat=True)
    company_users = User.objects.filter(id__in=member_ids).select_related("profile")

    return render(
        request,
        "projects/detail.html",
        {
            "active_nav": "projects",
            "page_title": project.project_number,
            "project": project,
            "stages": project.stages.all(),
            "team_members": project.team_members.select_related("user", "user__profile"),
            "history": project.stage_history.select_related("stage", "actor_user")[:20],
            "stage_statuses": PROJECT_STAGE_STATUSES,
            "assignment_roles": PROJECT_ASSIGNMENT_ROLES,
            "company_users": company_users,
            "can_manage": can_manage,
        },
    )
