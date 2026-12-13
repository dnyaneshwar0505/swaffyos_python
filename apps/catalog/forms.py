"""Product & Supplier Django forms."""
from __future__ import annotations

from django import forms

from apps.core.validators import GSTIN_PATTERN, PHONE_CHARACTER_PATTERN

from .models import CompanyProduct, Supplier


class CompanyProductForm(forms.ModelForm):
    purchase_cost_inr = forms.DecimalField(
        required=False,
        max_digits=14,
        decimal_places=2,
        min_value=0,
        label="Purchase cost (₹, restricted)",
    )
    internal_pricing_notes = forms.CharField(
        required=False,
        widget=forms.Textarea(attrs={"rows": 2}),
        label="Internal pricing notes (restricted)",
    )

    class Meta:
        model = CompanyProduct
        fields = [
            "name",
            "brand",
            "model_number",
            "sku",
            "category",
            "product_type",
            "unit_of_measure",
            "segment_compatibility",
            "preferred_supplier",
            "hsn_code",
            "gst_rate_pct",
            "base_selling_price_inr",
            "is_serial_tracked",
            "description",
            "is_active",
        ]
        widgets = {"description": forms.Textarea(attrs={"rows": 2})}

    def __init__(self, *args, company_id: str | None = None, **kwargs):
        super().__init__(*args, **kwargs)
        if company_id:
            self.fields["preferred_supplier"].queryset = Supplier.objects.filter(
                company_id=company_id, is_active=True
            )
        self.fields["preferred_supplier"].required = False


class SupplierForm(forms.ModelForm):
    class Meta:
        model = Supplier
        fields = [
            "name",
            "contact_person",
            "phone",
            "email",
            "gstin",
            "city",
            "state",
            "address",
            "notes",
            "is_active",
        ]
        widgets = {"notes": forms.Textarea(attrs={"rows": 2})}

    def clean_gstin(self) -> str:
        val = (self.cleaned_data.get("gstin") or "").strip().upper()
        if val and not GSTIN_PATTERN.match(val):
            raise forms.ValidationError("Enter a valid 15-character Indian GSTIN.")
        return val

    def clean_phone(self) -> str:
        val = (self.cleaned_data.get("phone") or "").strip()
        if val and (not (7 <= len(val) <= 20) or not PHONE_CHARACTER_PATTERN.match(val)):
            raise forms.ValidationError("Phone number must be 7–20 valid phone characters.")
        return val
