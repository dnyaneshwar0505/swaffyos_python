"""Catalog & Supplier atomic services with cost-visibility isolation."""
from __future__ import annotations

from decimal import Decimal

from apps.core.db import portable_atomic
from apps.core.models import User
from apps.core.permissions import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
)

from .models import CompanyProduct, CompanyProductCost, Supplier


class CatalogServiceError(Exception):
    pass


def create_company_product_with_cost(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict,
    purchase_cost_inr: Decimal | None = None,
    internal_pricing_notes: str = "",
) -> CompanyProduct:
    require_active_workspace_permission(ctx, "products:manage")
    if purchase_cost_inr is not None or internal_pricing_notes.strip():
        require_active_workspace_permission(ctx, "products:manage_pricing")

    with portable_atomic():
        product = CompanyProduct.objects.create(
            company_id=ctx.company_id,
            preferred_supplier=data.get("preferred_supplier"),
            sku=data.get("sku", ""),
            name=data["name"],
            brand=data.get("brand", ""),
            model_number=data.get("model_number", ""),
            category=data["category"],
            product_type=data.get("product_type", "equipment"),
            unit_of_measure=data.get("unit_of_measure", "piece"),
            segment_compatibility=data.get("segment_compatibility", "both"),
            hsn_code=data.get("hsn_code", ""),
            gst_rate_pct=data.get("gst_rate_pct", Decimal("12.00")),
            base_selling_price_inr=data.get("base_selling_price_inr", Decimal("0.00")),
            is_serial_tracked=bool(data.get("is_serial_tracked", False)),
            specs=data.get("specs") or {},
            description=data.get("description", ""),
            is_active=bool(data.get("is_active", True)),
            created_by=actor,
        )
        if purchase_cost_inr is not None or internal_pricing_notes.strip():
            CompanyProductCost.objects.create(
                company_id=ctx.company_id,
                company_product=product,
                purchase_cost_inr=purchase_cost_inr,
                internal_pricing_notes=internal_pricing_notes.strip(),
                updated_by=actor,
            )
    return product


def update_company_product_with_cost(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    product: CompanyProduct,
    data: dict,
    purchase_cost_inr: Decimal | None = None,
    internal_pricing_notes: str = "",
    update_cost: bool = False,
) -> CompanyProduct:
    require_active_workspace_permission(ctx, "products:manage")
    if str(product.company_id) != ctx.company_id:
        raise CatalogServiceError("Product not found in active workspace.")

    if update_cost:
        require_active_workspace_permission(ctx, "products:manage_pricing")

    with portable_atomic():
        for field in (
            "preferred_supplier",
            "sku",
            "name",
            "brand",
            "model_number",
            "category",
            "product_type",
            "unit_of_measure",
            "segment_compatibility",
            "hsn_code",
            "gst_rate_pct",
            "base_selling_price_inr",
            "is_serial_tracked",
            "specs",
            "description",
            "is_active",
        ):
            if field in data:
                setattr(product, field, data[field])
        product.save()

        if update_cost:
            CompanyProductCost.objects.update_or_create(
                company_product=product,
                defaults={
                    "company_id": ctx.company_id,
                    "purchase_cost_inr": purchase_cost_inr,
                    "internal_pricing_notes": internal_pricing_notes.strip(),
                    "updated_by": actor,
                },
            )
    return product


def create_supplier(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict) -> Supplier:
    require_active_workspace_permission(ctx, "suppliers:manage")
    name = data["name"].strip()
    if Supplier.objects.filter(company_id=ctx.company_id, name__iexact=name).exists():
        raise CatalogServiceError(f"Supplier '{name}' already exists in this workspace.")
    return Supplier.objects.create(
        company_id=ctx.company_id,
        name=name,
        contact_person=data.get("contact_person", ""),
        phone=data.get("phone", ""),
        email=data.get("email", ""),
        gstin=data.get("gstin", ""),
        city=data.get("city", ""),
        state=data.get("state", ""),
        address=data.get("address", ""),
        notes=data.get("notes", ""),
        is_active=bool(data.get("is_active", True)),
        created_by=actor,
    )
