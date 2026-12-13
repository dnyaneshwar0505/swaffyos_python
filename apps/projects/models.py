"""Projects, execution stage templates, milestones, team members, and stage history models."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.core.models import Company
from apps.crm.models import Lead
from apps.quotations.models import Quotation

PROJECT_STATUSES = (
    ("active", "Active"),
    ("on_hold", "On Hold"),
    ("completed", "Completed"),
    ("cancelled", "Cancelled"),
)

PROJECT_STAGE_STATUSES = (
    ("pending", "Pending"),
    ("in_progress", "In Progress"),
    ("blocked", "Blocked"),
    ("delayed", "Delayed"),
    ("completed", "Completed"),
    ("skipped", "Skipped"),
)

PROJECT_ASSIGNMENT_ROLES = (
    ("project_manager", "Project Manager"),
    ("site_engineer", "Site Engineer"),
    ("coordinator", "Coordinator"),
    ("technician", "Technician"),
    ("observer", "Observer"),
)

PROJECT_SEGMENTS = (
    ("residential", "Residential"),
    ("commercial", "Commercial & Industrial"),
)


class CompanyProjectCounter(models.Model):
    company = models.OneToOneField(
        Company, on_delete=models.CASCADE, primary_key=True, related_name="project_counter"
    )
    last_number = models.PositiveIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_project_counters"


class CompanyProjectStageTemplate(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="stage_templates")
    segment = models.CharField(max_length=24, choices=PROJECT_SEGMENTS, default="residential")
    stage_order = models.PositiveIntegerField()
    stage_key = models.CharField(max_length=64)
    title = models.CharField(max_length=120)
    description = models.CharField(max_length=300, blank=True, default="")
    is_active = models.BooleanField(default=True)

    class Meta:
        db_table = "company_project_stage_templates"
        ordering = ["stage_order"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "segment", "stage_key"],
                name="uq_company_stage_template_key",
            )
        ]


class Project(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="projects")
    quotation = models.OneToOneField(
        Quotation, on_delete=models.PROTECT, null=True, blank=True, related_name="project"
    )
    lead = models.ForeignKey(Lead, on_delete=models.SET_NULL, null=True, blank=True, related_name="projects")
    project_number = models.CharField(max_length=40)
    project_name = models.CharField(max_length=160)
    segment = models.CharField(max_length=24, choices=PROJECT_SEGMENTS, default="residential")
    status = models.CharField(max_length=24, choices=PROJECT_STATUSES, default="active")
    system_capacity_kw = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    contract_value_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    customer_name = models.CharField(max_length=120)
    customer_phone = models.CharField(max_length=20, blank=True, default="")
    site_address = models.CharField(max_length=500, blank=True, default="")
    assigned_pm = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="managed_projects",
    )
    target_start_date = models.DateField(null=True, blank=True)
    expected_completion_date = models.DateField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    notes = models.TextField(blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_projects",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "projects"
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "project_number"],
                name="uq_project_company_number",
            )
        ]

    def __str__(self) -> str:
        return f"{self.project_number} — {self.project_name}"


class ProjectStage(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="stages")
    stage_order = models.PositiveIntegerField()
    stage_key = models.CharField(max_length=64)
    title = models.CharField(max_length=120)
    status = models.CharField(max_length=24, choices=PROJECT_STAGE_STATUSES, default="pending")
    responsible_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    target_due_date = models.DateField(null=True, blank=True)
    blocker_reason = models.CharField(max_length=1000, blank=True, default="")
    notes = models.TextField(blank=True, default="")
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "project_stages"
        ordering = ["stage_order"]


class ProjectTeamMember(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="team_members")
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    assignment_role = models.CharField(max_length=32, choices=PROJECT_ASSIGNMENT_ROLES)
    assigned_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="project_assignments_made",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "project_team_members"
        constraints = [
            models.UniqueConstraint(
                fields=["project", "user"],
                name="uq_project_team_member",
            )
        ]


class ProjectStageHistory(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="stage_history")
    stage = models.ForeignKey(ProjectStage, on_delete=models.CASCADE, related_name="history")
    from_status = models.CharField(max_length=24)
    to_status = models.CharField(max_length=24)
    reason = models.CharField(max_length=1000, blank=True, default="")
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "project_stage_history"
        ordering = ["-created_at"]
