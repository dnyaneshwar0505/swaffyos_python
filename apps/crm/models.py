"""CRM Leads, Activity Audit Log, Site Surveys, and Survey Attachment models."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.core.models import Company

LEAD_CUSTOMER_TYPES = (
    ("homeowner", "Homeowner"),
    ("housing_society", "Housing Society / RWA"),
    ("business", "Commercial Business"),
    ("industrial", "Industrial / Factory"),
    ("institution", "School / Hospital / Institution"),
    ("other", "Other"),
)

LEAD_REQUIREMENT_TYPES = (
    ("residential", "Residential Solar"),
    ("commercial", "Commercial & Industrial Solar"),
)

LEAD_SOURCES = (
    ("website", "Website Inquiry"),
    ("referral", "Customer Referral"),
    ("phone_inquiry", "Phone Inquiry"),
    ("walk_in", "Walk-in"),
    ("social_media", "Social Media"),
    ("advertisement", "Advertisement"),
    ("partner", "Channel Partner"),
    ("manual", "Direct / Manual Entry"),
    ("other", "Other"),
)

LEAD_STATUSES = (
    ("new", "New"),
    ("contacted", "Contacted"),
    ("qualified", "Qualified"),
    ("survey_scheduled", "Survey Scheduled"),
    ("survey_completed", "Survey Completed"),
    ("quoted", "Quoted"),
    ("won", "Won"),
    ("lost", "Lost"),
)

ROOF_OWNERSHIP_CHOICES = (
    ("owned", "Owned Roof"),
    ("shared", "Shared / Society Roof"),
    ("rented", "Leased / Rented"),
)

SURVEY_STATUSES = (
    ("scheduled", "Scheduled"),
    ("in_progress", "In Progress"),
    ("completed", "Completed"),
    ("approved", "Approved"),
    ("cancelled", "Cancelled"),
)

ROOF_TYPES = (
    ("rcc_flat", "RCC Flat Roof"),
    ("tin_shed", "Tin / Metal Shed"),
    ("sloped_tile", "Sloped / Tile Roof"),
    ("ground_mount", "Ground Mount"),
    ("carport", "Carport Structure"),
    ("other", "Other"),
)

SHADING_OPTIONS = (
    ("none", "No Significant Shading"),
    ("partial", "Partial / Time-of-Day Shading"),
    ("heavy", "Heavy Shading"),
    ("unknown", "Needs Further Assessment"),
)

CONNECTION_TYPES = (
    ("single_phase", "Single Phase (LT)"),
    ("three_phase", "Three Phase (LT)"),
    ("lt_commercial", "LT Commercial"),
    ("ht_industrial", "HT Industrial"),
    ("off_grid", "Off-Grid / Backup"),
    ("unknown", "Not Verified Yet"),
)

ATTACHMENT_KINDS = (
    ("site_photo", "Site / Roof Photograph"),
    ("electricity_bill", "Electricity Bill"),
    ("roof_layout", "Roof Layout / Sketch"),
    ("document", "Technical Document"),
    ("other", "Other"),
)


class Lead(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="leads")
    customer_name = models.CharField(max_length=120)
    phone = models.CharField(max_length=20)
    email = models.EmailField(max_length=254, null=True, blank=True)
    city = models.CharField(max_length=80, blank=True, default="")
    state = models.CharField(max_length=80, blank=True, default="")
    address = models.CharField(max_length=300, blank=True, default="")
    customer_type = models.CharField(max_length=32, choices=LEAD_CUSTOMER_TYPES, default="homeowner")
    requirement_type = models.CharField(max_length=24, choices=LEAD_REQUIREMENT_TYPES, default="residential")
    monthly_bill_inr = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    monthly_consumption_kwh = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    expected_capacity_kw = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    commercial_business_name = models.CharField(max_length=120, blank=True, default="")
    gst_number = models.CharField(max_length=20, blank=True, default="")
    roof_ownership = models.CharField(max_length=16, choices=ROOF_OWNERSHIP_CHOICES, null=True, blank=True)
    lead_source = models.CharField(max_length=32, choices=LEAD_SOURCES, default="manual")
    status = models.CharField(max_length=24, choices=LEAD_STATUSES, default="new")
    assigned_to = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="assigned_leads",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_leads",
    )
    next_follow_up_at = models.DateTimeField(null=True, blank=True)
    notes = models.TextField(blank=True, default="")
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "leads"
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["company", "status"]),
            models.Index(fields=["company", "assigned_to"]),
        ]

    def __str__(self) -> str:
        return f"{self.customer_name} ({self.status})"


class LeadActivity(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="lead_activities")
    lead = models.ForeignKey(Lead, on_delete=models.CASCADE, related_name="activities")
    activity_type = models.CharField(max_length=64)
    summary = models.CharField(max_length=500)
    metadata = models.JSONField(default=dict, blank=True)
    actor_user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="lead_activities",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "lead_activities"
        ordering = ["-created_at"]


class SiteSurvey(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="site_surveys")
    lead = models.ForeignKey(Lead, on_delete=models.CASCADE, related_name="surveys")
    status = models.CharField(max_length=24, choices=SURVEY_STATUSES, default="scheduled")
    surveyor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="assigned_surveys",
    )
    scheduled_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    roof_type = models.CharField(max_length=24, choices=ROOF_TYPES, default="rcc_flat")
    shadow_free_area_sqft = models.DecimalField(max_digits=12, decimal_places=2, null=True, blank=True)
    shading_assessment = models.CharField(max_length=24, choices=SHADING_OPTIONS, default="unknown")
    connection_type = models.CharField(max_length=24, choices=CONNECTION_TYPES, default="unknown")
    sanctioned_load_kw = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    discom_name = models.CharField(max_length=120, blank=True, default="")
    consumer_number = models.CharField(max_length=80, blank=True, default="")
    recommended_capacity_kw = models.DecimalField(max_digits=10, decimal_places=2, null=True, blank=True)
    notes = models.TextField(blank=True, default="")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_surveys",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "site_surveys"
        ordering = ["-created_at"]


class SiteSurveyAttachment(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="survey_attachments")
    survey = models.ForeignKey(SiteSurvey, on_delete=models.CASCADE, related_name="attachments")
    attachment_kind = models.CharField(max_length=32, choices=ATTACHMENT_KINDS, default="site_photo")
    title = models.CharField(max_length=160)
    file_url = models.CharField(max_length=2048)
    notes = models.CharField(max_length=500, blank=True, default="")
    uploaded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="uploaded_survey_attachments",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "site_survey_attachments"
        ordering = ["-created_at"]
