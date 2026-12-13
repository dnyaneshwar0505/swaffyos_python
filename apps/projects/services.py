"""Transactional project conversion, stage transitions, and team management services."""
from __future__ import annotations

from datetime import date

from django.db.models import Q, QuerySet
from django.utils import timezone

from apps.core.db import lock_queryset, portable_atomic
from apps.core.models import Company, User
from apps.core.permissions import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from apps.crm.models import LeadActivity
from apps.quotations.models import Quotation

from .models import (
    PROJECT_ASSIGNMENT_ROLES,
    PROJECT_STAGE_STATUSES,
    PROJECT_STATUSES,
    CompanyProjectCounter,
    CompanyProjectStageTemplate,
    Project,
    ProjectStage,
    ProjectStageHistory,
    ProjectTeamMember,
)


class ProjectServiceError(Exception):
    pass


DEFAULT_STAGE_TEMPLATES = {
    "residential": [
        (1, "handover", "Site Handover & Engineering Review"),
        (2, "discom_feasibility", "DISCOM Feasibility & Portal Application"),
        (3, "material_dispatch", "Material Dispatch to Site"),
        (4, "installation", "Structure, Module & Inverter Installation"),
        (5, "net_metering", "Net Metering & Safety Inspection"),
        (6, "commissioning", "Commissioning & Customer Handover"),
        (7, "subsidy_claim", "PM Surya Ghar Subsidy Claim"),
    ],
    "commercial": [
        (1, "handover", "Engineering Kickoff & BoM Freeze"),
        (2, "discom_ceig", "DISCOM & CEIG / Electrical Inspector Approval"),
        (3, "procurement_dispatch", "Procurement & Site Material Dispatch"),
        (4, "installation", "Mechanical Mounting & Electrical Installation"),
        (5, "testing_commissioning", "Testing, Synchronization & Commissioning"),
        (6, "handover", "As-Built Documentation & Handover"),
    ],
}


def visible_projects_queryset(ctx: WorkspaceAuthorizationContext, actor: User) -> QuerySet[Project]:
    require_any_active_workspace_permission(ctx, ("projects:read_all", "projects:read_assigned"))
    qs = Project.objects.filter(company_id=ctx.company_id).select_related("assigned_pm", "quotation")
    if ctx.has("projects:read_all"):
        return qs
    return qs.filter(Q(assigned_pm=actor) | Q(team_members__user=actor)).distinct()


def convert_quotation_to_project(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    quotation: Quotation,
    project_name: str = "",
    assigned_pm: User | None = None,
    target_start_date: date | None = None,
    expected_completion_date: date | None = None,
    notes: str = "",
) -> tuple[Project, bool]:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(quotation.company_id) != ctx.company_id:
        raise ProjectServiceError("Quotation not found in active workspace.")
    if target_start_date and expected_completion_date and expected_completion_date < target_start_date:
        raise ProjectServiceError("Expected completion date cannot precede target start date.")

    with portable_atomic():
        q = lock_queryset(Quotation.objects.filter(id=quotation.id, company_id=ctx.company_id)).get()
        existing = Project.objects.filter(company_id=ctx.company_id, quotation=q).first()
        if existing:
            return existing, True
        if q.status != "accepted":
            raise ProjectServiceError("Only accepted quotations can be converted into a project.")

        company = Company.objects.get(id=ctx.company_id)
        counter, _ = CompanyProjectCounter.objects.get_or_create(company=company)
        counter = lock_queryset(CompanyProjectCounter.objects.filter(company=company)).get()
        counter.last_number += 1
        counter.save(update_fields=["last_number", "updated_at"])
        proj_num = f"PRJ-{counter.last_number:04d}"

        project = Project.objects.create(
            company=company,
            quotation=q,
            lead=q.lead,
            project_number=proj_num,
            project_name=(project_name.strip() or f"{q.customer_name} ({q.system_capacity_kw} kW)"),
            segment=q.segment,
            status="active",
            system_capacity_kw=q.system_capacity_kw,
            contract_value_inr=q.grand_total_inr,
            customer_name=q.customer_name,
            customer_phone=q.customer_phone,
            site_address=q.customer_address,
            assigned_pm=assigned_pm or actor,
            target_start_date=target_start_date,
            expected_completion_date=expected_completion_date,
            notes=notes.strip(),
            created_by=actor,
        )

        templates = list(
            CompanyProjectStageTemplate.objects.filter(
                company=company, segment=q.segment, is_active=True
            ).order_by("stage_order")
        )
        if not templates:
            for order, key, title in DEFAULT_STAGE_TEMPLATES.get(q.segment, DEFAULT_STAGE_TEMPLATES["residential"]):
                templates.append(
                    CompanyProjectStageTemplate.objects.create(
                        company=company,
                        segment=q.segment,
                        stage_order=order,
                        stage_key=key,
                        title=title,
                    )
                )

        for tmpl in templates:
            ProjectStage.objects.create(
                company=company,
                project=project,
                stage_order=tmpl.stage_order,
                stage_key=tmpl.stage_key,
                title=tmpl.title,
                status="pending",
            )

        if assigned_pm or actor:
            pm_user = assigned_pm or actor
            ProjectTeamMember.objects.create(
                company=company,
                project=project,
                user=pm_user,
                assignment_role="project_manager",
                assigned_by=actor,
            )

        q.status = "converted"
        q.save(update_fields=["status", "updated_at"])
        if q.lead:
            LeadActivity.objects.create(
                company=company,
                lead=q.lead,
                activity_type="project_created",
                summary=f"Converted {q.quotation_number} into project {proj_num}.",
                actor_user=actor,
            )

        return project, False


def transition_project_stage(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    stage: ProjectStage,
    target_status: str,
    blocker_reason: str = "",
    notes: str = "",
) -> ProjectStage:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id or stage.project_id != project.id:
        raise ProjectServiceError("Project stage not found in active workspace.")
    if target_status not in dict(PROJECT_STAGE_STATUSES):
        raise ProjectServiceError("Invalid project stage status.")
    if target_status in ("blocked", "delayed") and len(blocker_reason.strip()) < 5:
        raise ProjectServiceError(
            f"Please provide a reason (at least 5 characters) when marking a stage {target_status}."
        )

    with portable_atomic():
        st = lock_queryset(ProjectStage.objects.filter(id=stage.id, project=project)).get()
        prev = st.status
        st.status = target_status
        if blocker_reason.strip():
            st.blocker_reason = blocker_reason.strip()[:1000]
        elif target_status in ("in_progress", "completed", "skipped"):
            st.blocker_reason = ""
        if notes.strip():
            st.notes = notes.strip()[:1500]
        if target_status == "in_progress" and st.started_at is None:
            st.started_at = timezone.now()
        if target_status == "completed":
            st.completed_at = timezone.now()
        st.save()

        ProjectStageHistory.objects.create(
            company_id=ctx.company_id,
            project=project,
            stage=st,
            from_status=prev,
            to_status=target_status,
            reason=blocker_reason.strip()[:1000],
            actor_user=actor,
        )

        # Auto-complete project if all stages are completed or skipped
        all_done = not project.stages.exclude(status__in=["completed", "skipped"]).exists()
        if all_done and project.status == "active":
            project.status = "completed"
            project.completed_at = timezone.now()
            project.save(update_fields=["status", "completed_at", "updated_at"])

    return st


def assign_project_member(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    user: User,
    assignment_role: str,
) -> ProjectTeamMember:
    require_active_workspace_permission(ctx, "projects:manage")
    if assignment_role not in dict(PROJECT_ASSIGNMENT_ROLES):
        raise ProjectServiceError("Invalid project assignment role.")
    member, _ = ProjectTeamMember.objects.update_or_create(
        project=project,
        user=user,
        defaults={
            "company_id": ctx.company_id,
            "assignment_role": assignment_role,
            "assigned_by": actor,
        },
    )
    return member
