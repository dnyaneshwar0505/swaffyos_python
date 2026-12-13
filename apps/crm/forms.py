"""CRM & Site Survey Django forms."""
from __future__ import annotations

from django import forms

from apps.core.models import CompanyMembership, User
from apps.core.validators import PHONE_CHARACTER_PATTERN, is_valid_media_url

from .models import (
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
    Lead,
    SiteSurvey,
)


class LeadForm(forms.ModelForm):
    class Meta:
        model = Lead
        fields = [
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
            "assigned_to",
            "next_follow_up_at",
            "notes",
        ]
        widgets = {
            "next_follow_up_at": forms.DateTimeInput(attrs={"type": "datetime-local"}),
            "notes": forms.Textarea(rows=3) if hasattr(forms.Textarea, "rows") else forms.Textarea(attrs={"rows": 3}),
        }

    def __init__(self, *args, company_id: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields["customer_type"].choices = LEAD_CUSTOMER_TYPES
        self.fields["requirement_type"].choices = LEAD_REQUIREMENT_TYPES
        self.fields["lead_source"].choices = LEAD_SOURCES
        self.fields["status"].choices = LEAD_STATUSES
        self.fields["roof_ownership"].choices = [("", "— Select —"), *ROOF_OWNERSHIP_CHOICES]
        if company_id:
            member_ids = CompanyMembership.objects.filter(
                company_id=company_id, status="active"
            ).values_list("user_id", flat=True)
            self.fields["assigned_to"].queryset = User.objects.filter(id__in=member_ids)
        self.fields["assigned_to"].required = False

    def clean_phone(self) -> str:
        val = (self.cleaned_data.get("phone") or "").strip()
        if not (7 <= len(val) <= 20) or not PHONE_CHARACTER_PATTERN.match(val):
            raise forms.ValidationError("Phone number must be 7–20 valid phone characters.")
        return val


class SiteSurveyForm(forms.ModelForm):
    class Meta:
        model = SiteSurvey
        fields = [
            "lead",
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
        ]
        widgets = {
            "scheduled_at": forms.DateTimeInput(attrs={"type": "datetime-local"}),
            "notes": forms.Textarea(attrs={"rows": 3}),
        }

    def __init__(self, *args, company_id: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        self.fields["status"].choices = SURVEY_STATUSES
        self.fields["roof_type"].choices = ROOF_TYPES
        self.fields["shading_assessment"].choices = SHADING_OPTIONS
        self.fields["connection_type"].choices = CONNECTION_TYPES
        if company_id:
            self.fields["lead"].queryset = Lead.objects.filter(company_id=company_id)
            member_ids = CompanyMembership.objects.filter(
                company_id=company_id, status="active"
            ).values_list("user_id", flat=True)
            self.fields["surveyor"].queryset = User.objects.filter(id__in=member_ids)
        self.fields["surveyor"].required = False


class SurveyAttachmentForm(forms.Form):
    attachment_kind = forms.ChoiceField(choices=ATTACHMENT_KINDS)
    title = forms.CharField(min_length=2, max_length=160)
    file_url = forms.CharField(max_length=2048, label="HTTPS File / Photo URL")
    notes = forms.CharField(required=False, max_length=500)

    def clean_file_url(self) -> str:
        val = (self.cleaned_data.get("file_url") or "").strip()
        if not is_valid_media_url(val):
            raise forms.ValidationError("Enter a valid HTTPS URL (or workspace media path).")
        return val
