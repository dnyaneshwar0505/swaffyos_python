"""Quotation & Quotation Settings Django forms."""
from __future__ import annotations

from django import forms

from apps.calculator.models import SolarCalculation
from apps.core.validators import (
    BANK_ACCOUNT_PATTERN,
    GSTIN_PATTERN,
    HEX_COLOR_PATTERN,
    IFSC_PATTERN,
    PAN_PATTERN,
    PIN_CODE_PATTERN,
)
from apps.crm.models import Lead

from .models import (
    CHARGE_CATEGORIES,
    QUOTATION_SEGMENTS,
    QUOTATION_TAX_MODES,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
)


class CompanyBusinessProfileForm(forms.ModelForm):
    class Meta:
        model = CompanyBusinessProfile
        fields = [
            "legal_name",
            "gstin",
            "registered_address",
            "city",
            "state",
            "pin_code",
            "contact_email",
            "contact_phone",
            "signatory_name",
            "signatory_designation",
            "primary_color",
            "quotation_prefix",
            "default_validity_days",
            "residential_terms_and_conditions",
            "commercial_terms_and_conditions",
            "default_customer_notes",
            "default_footer_text",
        ]
        widgets = {
            "residential_terms_and_conditions": forms.Textarea(attrs={"rows": 3}),
            "commercial_terms_and_conditions": forms.Textarea(attrs={"rows": 3}),
            "default_customer_notes": forms.Textarea(attrs={"rows": 2}),
            "default_footer_text": forms.Textarea(attrs={"rows": 2}),
        }

    def clean_gstin(self) -> str | None:
        val = (self.cleaned_data.get("gstin") or "").strip().upper()
        if val and not GSTIN_PATTERN.match(val):
            raise forms.ValidationError("Enter a valid 15-character Indian GSTIN.")
        return val or None

    def clean_pin_code(self) -> str | None:
        val = (self.cleaned_data.get("pin_code") or "").strip()
        if val and not PIN_CODE_PATTERN.match(val):
            raise forms.ValidationError("Enter a valid 6-digit Indian PIN code.")
        return val or None

    def clean_primary_color(self) -> str | None:
        val = (self.cleaned_data.get("primary_color") or "").strip()
        if val and not HEX_COLOR_PATTERN.match(val):
            raise forms.ValidationError("Primary color must be a 6-digit hex (e.g. #0F766E).")
        return val or None


class CompanyFinancialProfileForm(forms.ModelForm):
    class Meta:
        model = CompanyFinancialProfile
        fields = [
            "pan",
            "bank_account_holder_name",
            "bank_name",
            "bank_account_number",
            "bank_ifsc_code",
            "bank_branch",
        ]

    def clean_pan(self) -> str | None:
        val = (self.cleaned_data.get("pan") or "").strip().upper()
        if val and not PAN_PATTERN.match(val):
            raise forms.ValidationError("Enter a valid 10-character Indian PAN.")
        return val or None

    def clean_bank_account_number(self) -> str | None:
        val = (self.cleaned_data.get("bank_account_number") or "").replace(" ", "").strip()
        if val and not BANK_ACCOUNT_PATTERN.match(val):
            raise forms.ValidationError("Bank account number must be 6–24 alphanumeric chars.")
        return val or None

    def clean_bank_ifsc_code(self) -> str | None:
        val = (self.cleaned_data.get("bank_ifsc_code") or "").strip().upper()
        if val and not IFSC_PATTERN.match(val):
            raise forms.ValidationError("Enter a valid 11-character IFSC code.")
        return val or None


class QuotationCreateForm(forms.Form):
    title = forms.CharField(min_length=2, max_length=160)
    segment = forms.ChoiceField(choices=QUOTATION_SEGMENTS)
    tax_mode = forms.ChoiceField(choices=QUOTATION_TAX_MODES)
    lead = forms.ModelChoiceField(queryset=Lead.objects.none(), required=False)
    calculation = forms.ModelChoiceField(queryset=SolarCalculation.objects.none(), required=False)
    system_capacity_kw = forms.DecimalField(max_digits=10, decimal_places=2, min_value=0, initial=3)
    valid_until = forms.DateField(required=False, widget=forms.DateInput(attrs={"type": "date"}))
    discount_inr = forms.DecimalField(max_digits=14, decimal_places=2, min_value=0, initial=0)
    subsidy_inr = forms.DecimalField(max_digits=14, decimal_places=2, min_value=0, initial=0)
    customer_name = forms.CharField(min_length=2, max_length=120)
    customer_phone = forms.CharField(required=False, max_length=20)
    customer_email = forms.EmailField(required=False, max_length=254)
    customer_address = forms.CharField(required=False, max_length=400)
    customer_gstin = forms.CharField(required=False, max_length=15)
    customer_notes = forms.CharField(required=False, widget=forms.Textarea(attrs={"rows": 2}))
    terms_and_conditions = forms.CharField(required=False, widget=forms.Textarea(attrs={"rows": 3}))

    def __init__(self, *args, company_id: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        if company_id:
            self.fields["lead"].queryset = Lead.objects.filter(company_id=company_id)
            self.fields["calculation"].queryset = SolarCalculation.objects.filter(company_id=company_id)


class QuotationCustomChargeForm(forms.Form):
    category = forms.ChoiceField(choices=CHARGE_CATEGORIES)
    label = forms.CharField(min_length=2, max_length=160)
    amount_inr = forms.DecimalField(max_digits=14, decimal_places=2, min_value=0)
    gst_rate_pct = forms.DecimalField(max_digits=5, decimal_places=2, min_value=0, max_value=28, initial=18)
