"""Products, Company Pricing/Costs, and Supplier Directory models."""
from __future__ import annotations

import uuid

from django.conf import settings
from django.db import models

from apps.core.models import Company

PRODUCT_CATEGORIES = (
    ("solar_panel", "Solar Panels"),
    ("on_grid_inverter", "On-Grid Inverters"),
    ("hybrid_inverter", "Hybrid Inverters"),
    ("off_grid_inverter", "Off-Grid Inverters"),
    ("battery", "Batteries & Storage"),
    ("mounting_structure", "Mounting Structures"),
    ("dc_cable", "DC Cables"),
    ("ac_cable", "AC Cables"),
    ("dcdb", "DCDB"),
    ("acdb", "ACDB"),
    ("earthing", "Earthing Equipment"),
    ("lightning_protection", "Lightning Protection"),
    ("solar_accessory", "Solar Accessories"),
    ("installation_material", "Installation Materials"),
)

PRODUCT_TYPES = (
    ("equipment", "Core Equipment"),
    ("electrical_component", "Electrical / BOS Component"),
    ("accessory", "Accessory"),
    ("consumable", "Consumable / Material"),
    ("service_package", "Service Package"),
)

PRODUCT_UNITS = (
    ("piece", "Piece"),
    ("panel", "Panel"),
    ("unit", "Unit"),
    ("set", "Set"),
    ("meter", "Meter"),
    ("coil", "Coil"),
    ("kit", "Kit"),
    ("watt", "Watt (Wp)"),
    ("kw", "Kilowatt (kW)"),
    ("lot", "Lot"),
)

PRODUCT_SEGMENTS = (
    ("residential", "Residential"),
    ("commercial", "Commercial"),
    ("both", "Residential & Commercial"),
)


class SharedProduct(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    name = models.CharField(max_length=160)
    brand = models.CharField(max_length=80, blank=True, default="")
    model_number = models.CharField(max_length=80, blank=True, default="")
    category = models.CharField(max_length=32, choices=PRODUCT_CATEGORIES)
    product_type = models.CharField(max_length=32, choices=PRODUCT_TYPES, default="equipment")
    unit_of_measure = models.CharField(max_length=24, choices=PRODUCT_UNITS, default="piece")
    segment_compatibility = models.CharField(max_length=24, choices=PRODUCT_SEGMENTS, default="both")
    hsn_code = models.CharField(max_length=16, blank=True, default="")
    default_gst_rate_pct = models.DecimalField(max_digits=5, decimal_places=2, default=12)
    specs = models.JSONField(default=dict, blank=True)
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "shared_products"
        ordering = ["name"]

    def __str__(self) -> str:
        return f"{self.brand} {self.name}".strip()


class Supplier(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="suppliers")
    name = models.CharField(max_length=160)
    contact_person = models.CharField(max_length=120, blank=True, default="")
    phone = models.CharField(max_length=20, blank=True, default="")
    email = models.EmailField(max_length=254, blank=True, default="")
    gstin = models.CharField(max_length=15, blank=True, default="")
    city = models.CharField(max_length=80, blank=True, default="")
    state = models.CharField(max_length=80, blank=True, default="")
    address = models.CharField(max_length=300, blank=True, default="")
    notes = models.TextField(blank=True, default="")
    is_active = models.BooleanField(default=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "suppliers"
        ordering = ["name"]
        constraints = [
            models.UniqueConstraint(
                fields=["company", "name"],
                name="uq_supplier_company_name",
            )
        ]

    def __str__(self) -> str:
        return self.name


class CompanyProduct(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="products")
    shared_product = models.ForeignKey(
        SharedProduct, on_delete=models.SET_NULL, null=True, blank=True, related_name="company_products"
    )
    preferred_supplier = models.ForeignKey(
        Supplier, on_delete=models.SET_NULL, null=True, blank=True, related_name="products"
    )
    sku = models.CharField(max_length=64, blank=True, default="")
    name = models.CharField(max_length=160)
    brand = models.CharField(max_length=80, blank=True, default="")
    model_number = models.CharField(max_length=80, blank=True, default="")
    category = models.CharField(max_length=32, choices=PRODUCT_CATEGORIES)
    product_type = models.CharField(max_length=32, choices=PRODUCT_TYPES, default="equipment")
    unit_of_measure = models.CharField(max_length=24, choices=PRODUCT_UNITS, default="piece")
    segment_compatibility = models.CharField(max_length=24, choices=PRODUCT_SEGMENTS, default="both")
    hsn_code = models.CharField(max_length=16, blank=True, default="")
    gst_rate_pct = models.DecimalField(max_digits=5, decimal_places=2, default=12)
    base_selling_price_inr = models.DecimalField(max_digits=14, decimal_places=2, default=0)
    is_serial_tracked = models.BooleanField(default=False)
    specs = models.JSONField(default=dict, blank=True)
    description = models.TextField(blank=True, default="")
    is_active = models.BooleanField(default=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_products"
        ordering = ["name"]
        indexes = [
            models.Index(fields=["company", "category"]),
            models.Index(fields=["company", "is_active"]),
        ]

    def __str__(self) -> str:
        return f"{self.name} ({self.get_category_display()})"


class CompanyProductCost(models.Model):
    """Confidential purchase cost record separated from sales-visible CompanyProduct."""

    company = models.ForeignKey(Company, on_delete=models.CASCADE, related_name="product_costs")
    company_product = models.OneToOneField(
        CompanyProduct, on_delete=models.CASCADE, primary_key=True, related_name="cost_record"
    )
    purchase_cost_inr = models.DecimalField(max_digits=14, decimal_places=2, null=True, blank=True)
    internal_pricing_notes = models.TextField(blank=True, default="")
    updated_by = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True
    )
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "company_product_costs"
