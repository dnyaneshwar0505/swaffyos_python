"""Products & Suppliers views."""
from __future__ import annotations

from django.contrib import messages
from django.db.models import Q
from django.http import HttpRequest, HttpResponse
from django.shortcuts import get_object_or_404, redirect, render

from apps.core.decorators import workspace_permission_required
from apps.core.permissions import AuthorizationError

from .forms import CompanyProductForm, SupplierForm
from .models import PRODUCT_CATEGORIES, CompanyProduct, CompanyProductCost, Supplier
from .services import (
    CatalogServiceError,
    create_company_product_with_cost,
    create_supplier,
    update_company_product_with_cost,
)


@workspace_permission_required("products:read")
def products_list_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    qs = CompanyProduct.objects.filter(company_id=ctx.company_id).select_related("preferred_supplier")
    category = (request.GET.get("category") or "").strip()
    q = (request.GET.get("q") or "").strip()
    if category:
        qs = qs.filter(category=category)
    if q:
        qs = qs.filter(Q(name__icontains=q) | Q(brand__icontains=q) | Q(sku__icontains=q))

    can_view_cost = ctx.has("products:view_cost")
    products = list(qs[:100])
    cost_map: dict = {}
    if can_view_cost and products:
        cost_map = {
            c.company_product_id: c
            for c in CompanyProductCost.objects.filter(
                company_id=ctx.company_id, company_product_id__in=[p.id for p in products]
            )
        }

    return render(
        request,
        "catalog/products_list.html",
        {
            "active_nav": "products",
            "page_title": "Products",
            "products": products,
            "categories": PRODUCT_CATEGORIES,
            "category_filter": category,
            "query": q,
            "can_manage": ctx.has("products:manage"),
            "can_view_cost": can_view_cost,
            "cost_map": cost_map,
        },
    )


@workspace_permission_required("products:manage")
def product_create_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    can_manage_pricing = ctx.has("products:manage_pricing")
    form = CompanyProductForm(request.POST or None, company_id=ctx.company_id)

    if request.method == "POST" and form.is_valid():
        try:
            product = create_company_product_with_cost(
                ctx=ctx,
                actor=request.user,
                data=form.cleaned_data,
                purchase_cost_inr=(
                    form.cleaned_data.get("purchase_cost_inr") if can_manage_pricing else None
                ),
                internal_pricing_notes=(
                    form.cleaned_data.get("internal_pricing_notes", "") if can_manage_pricing else ""
                ),
            )
            messages.success(request, f"Product '{product.name}' created.")
            return redirect(f"/products/{product.id}/")
        except (AuthorizationError, CatalogServiceError) as exc:
            form.add_error(None, str(exc))

    return render(
        request,
        "catalog/product_form.html",
        {
            "active_nav": "products",
            "page_title": "New Product",
            "form": form,
            "can_manage_pricing": can_manage_pricing,
            "is_edit": False,
        },
    )


@workspace_permission_required("products:read")
def product_detail_view(request: HttpRequest, product_id: str) -> HttpResponse:
    ctx = request.workspace_ctx
    product = get_object_or_404(CompanyProduct, id=product_id, company_id=ctx.company_id)
    can_manage = ctx.has("products:manage")
    can_view_cost = ctx.has("products:view_cost")
    can_manage_pricing = ctx.has("products:manage_pricing")
    cost_record = (
        CompanyProductCost.objects.filter(company_id=ctx.company_id, company_product=product).first()
        if can_view_cost
        else None
    )

    initial = {}
    if cost_record:
        initial["purchase_cost_inr"] = cost_record.purchase_cost_inr
        initial["internal_pricing_notes"] = cost_record.internal_pricing_notes

    form = CompanyProductForm(
        request.POST or None, instance=product, initial=initial, company_id=ctx.company_id
    )

    if request.method == "POST":
        if not can_manage:
            messages.error(request, "You do not have permission to edit products.")
            return redirect(f"/products/{product.id}/")
        if form.is_valid():
            try:
                update_company_product_with_cost(
                    ctx=ctx,
                    actor=request.user,
                    product=product,
                    data=form.cleaned_data,
                    purchase_cost_inr=form.cleaned_data.get("purchase_cost_inr"),
                    internal_pricing_notes=form.cleaned_data.get("internal_pricing_notes", ""),
                    update_cost=can_manage_pricing,
                )
                messages.success(request, "Product updated.")
                return redirect(f"/products/{product.id}/")
            except (AuthorizationError, CatalogServiceError) as exc:
                form.add_error(None, str(exc))

    return render(
        request,
        "catalog/product_detail.html",
        {
            "active_nav": "products",
            "page_title": product.name,
            "product": product,
            "cost_record": cost_record,
            "form": form,
            "can_manage": can_manage,
            "can_view_cost": can_view_cost,
            "can_manage_pricing": can_manage_pricing,
        },
    )


@workspace_permission_required("suppliers:read")
def suppliers_list_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    suppliers = Supplier.objects.filter(company_id=ctx.company_id).order_by("name")
    return render(
        request,
        "catalog/suppliers_list.html",
        {
            "active_nav": "suppliers",
            "page_title": "Suppliers",
            "suppliers": suppliers,
            "can_manage": ctx.has("suppliers:manage"),
        },
    )


@workspace_permission_required("suppliers:manage")
def supplier_create_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    form = SupplierForm(request.POST or None)
    if request.method == "POST" and form.is_valid():
        try:
            supplier = create_supplier(ctx=ctx, actor=request.user, data=form.cleaned_data)
            messages.success(request, f"Supplier '{supplier.name}' added.")
            return redirect("/suppliers/")
        except (AuthorizationError, CatalogServiceError) as exc:
            form.add_error(None, str(exc))

    return render(
        request,
        "catalog/supplier_form.html",
        {
            "active_nav": "suppliers",
            "page_title": "New Supplier",
            "form": form,
        },
    )
