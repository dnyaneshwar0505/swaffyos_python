"""Solar Calculation persistence model."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.core.models import Company
from apps.crm.models import Lead, SiteSurvey

CALCULATOR_SEGMENTS = (
    ("residential", "Residential"),
    ("commercial", "Commercial & Industrial"),
)


class SolarCalculation(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="solar_calculations")
    lead = models.ForeignKey(Lead, on_delete=models.SET_NULL, null=True, blank=True, related_name="calculations")
    survey = models.ForeignKey(
        SiteSurvey, on_delete=models.SET_NULL, null=True, blank=True, related_name="calculations"
    )
    title = models.CharField(max_length=160, blank=True, default="")
    segment = models.CharField(max_length=24, choices=CALCULATOR_SEGMENTS, default="residential")
    recommended_system_kw = models.DecimalField(max_digits=10, decimal_places=2, default=0)
    gross_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    subsidy_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    net_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    payback_years = models.DecimalField(max_digits=6, decimal_places=1, null=True, blank=True)
    inputs_snapshot = models.JSONField(default=dict)
    assumptions_snapshot = models.JSONField(default=dict)
    outputs_snapshot = models.JSONField(default=dict)
    submission_token = models.UUIDField(null=True, blank=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="solar_calculations",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "solar_calculations"
        ordering = ["-created_at"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "submission_token"],
                condition=models.Q(submission_token__isnull=False),
                name="uq_solar_calc_company_submission_token",
            )
        ]

    def __str__(self) -> str:
        return self.title or f"{self.segment.title()} {self.recommended_system_kw} kW"
