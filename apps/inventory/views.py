"""Inventory, Warehouses, Movements, and Serial lookup API views."""
from __future__ import annotations

from decimal import Decimal, InvalidOperation

from django.contrib import messages
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.views.decorators.http import require_GET

from apps.catalog.models import CompanyProduct
from apps.core.decorators import workspace_permission_required
from apps.core.permissions import AuthorizationError

from .models import (
    WAREHOUSE_TYPES,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryMovement,
    InventorySerialNumber,
    InventoryTransfer,
    Warehouse,
)
from .services import (
    InventoryServiceError,
    create_warehouse,
    mark_inventory_damaged,
    record_opening_stock,
    record_stock_adjustment_in,
    record_stock_adjustment_out,
    recover_damaged_inventory,
    request_damage_recovery_review,
    set_reorder_level,
    transfer_inventory_direct,
    write_off_damaged_inventory,
)


def _dec(val: str | None, default: str = "0") -> Decimal:
    try:
        return Decimal((val or default).strip())
    except (InvalidOperation, ValueError):
        return Decimal(default)


def _split_serials(raw: str | None) -> list[str]:
    if not raw:
        return []
    return [line.strip() for line in raw.replace(",", "\n").splitlines() if line.strip()]


@workspace_permission_required("inventory:read_balances")
def inventory_overview_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx

    if request.method == "POST":
        action = request.POST.get("action", "")
        try:
            wh = get_object_or_404(Warehouse, id=request.POST.get("warehouse_id"), company_id=ctx.company_id)
            prod = get_object_or_404(
                CompanyProduct, id=request.POST.get("product_id"), company_id=ctx.company_id
            )
            qty = _dec(request.POST.get("qty"))
            if action == "reorder_level":
                set_reorder_level(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    reorder_level=_dec(request.POST.get("reorder_level")),
                )
                messages.success(request, "Reorder level updated.")
            elif action == "opening_stock":
                cost_raw = (request.POST.get("unit_cost_inr") or "").strip()
                record_opening_stock(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    unit_cost_inr=_dec(cost_raw) if cost_raw else None,
                    serial_numbers=_split_serials(request.POST.get("serial_numbers")),
                    reason=request.POST.get("reason") or "Opening stock balance",
                )
                messages.success(request, "Opening stock recorded.")
            elif action == "adjust_in":
                cost_raw = (request.POST.get("unit_cost_inr") or "").strip()
                record_stock_adjustment_in(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    unit_cost_inr=_dec(cost_raw) if cost_raw else None,
                    serial_numbers=_split_serials(request.POST.get("serial_numbers")),
                    reason=request.POST.get("reason", ""),
                )
                messages.success(request, "Positive stock adjustment recorded.")
            elif action == "adjust_out":
                record_stock_adjustment_out(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    reason=request.POST.get("reason", ""),
                )
                messages.success(request, "Negative stock adjustment recorded.")
            elif action == "direct_transfer":
                dst = get_object_or_404(
                    Warehouse, id=request.POST.get("to_warehouse_id"), company_id=ctx.company_id
                )
                transfer_inventory_direct(
                    ctx=ctx,
                    actor=request.user,
                    from_warehouse=wh,
                    to_warehouse=dst,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    notes=request.POST.get("reason", ""),
                )
                messages.success(request, "Warehouse transfer completed.")
            elif action == "mark_damaged":
                mark_inventory_damaged(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    reason=request.POST.get("reason", ""),
                )
                messages.success(request, "Stock marked damaged.")
            elif action == "request_recovery":
                request_damage_recovery_review(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    reason=request.POST.get("reason", ""),
                )
                messages.success(request, "Damage recovery review requested.")
            elif action == "recover_damaged":
                recover_damaged_inventory(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    reason=request.POST.get("reason") or "Recovered to usable stock",
                )
                messages.success(request, "Damaged stock recovered.")
            elif action == "write_off":
                write_off_damaged_inventory(
                    ctx=ctx,
                    actor=request.user,
                    warehouse=wh,
                    product=prod,
                    qty=qty,
                    serial_ids=request.POST.getlist("serial_ids"),
                    reason=request.POST.get("reason") or "Written off",
                )
                messages.success(request, "Damaged stock written off.")
            return redirect("/inventory/")
        except (AuthorizationError, InventoryServiceError) as exc:
            messages.error(request, str(exc))

    balances = (
        InventoryBalance.objects.filter(company_id=ctx.company_id)
        .select_related("warehouse", "company_product")
        .order_by("company_product__name", "warehouse__name")
    )
    warehouses = Warehouse.objects.filter(company_id=ctx.company_id, is_active=True)
    products = CompanyProduct.objects.filter(company_id=ctx.company_id, is_active=True)
    damage_requests = InventoryDamageRecoveryRequest.objects.filter(
        company_id=ctx.company_id
    ).select_related("warehouse", "company_product")[:15]
    transfers = InventoryTransfer.objects.filter(company_id=ctx.company_id).select_related(
        "from_warehouse", "to_warehouse"
    )[:15]

    return render(
        request,
        "inventory/overview.html",
        {
            "active_nav": "inventory",
            "page_title": "Inventory",
            "balances": balances,
            "warehouses": warehouses,
            "products": products,
            "damage_requests": damage_requests,
            "transfers": transfers,
            "can_financial": ctx.has("inventory:manage_financial_stock"),
            "can_transfers": ctx.has("inventory:manage_transfers"),
            "can_damage": ctx.has("inventory:manage_damage"),
            "can_reorder": ctx.has("inventory:manage_reorder_levels"),
        },
    )


@workspace_permission_required("inventory:read_balances")
def inventory_movements_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    movements = (
        InventoryMovement.objects.filter(company_id=ctx.company_id)
        .select_related("warehouse", "company_product", "actor_user")
        .order_by("-created_at")[:100]
    )
    return render(
        request,
        "inventory/movements.html",
        {
            "active_nav": "inventory",
            "page_title": "Stock Movements",
            "movements": movements,
        },
    )


@workspace_permission_required("inventory:read_balances")
def warehouses_view(request: HttpRequest) -> HttpResponse:
    ctx = request.workspace_ctx
    can_manage = ctx.has("inventory:manage_warehouses")
    if request.method == "POST":
        if not can_manage:
            messages.error(request, "You do not have permission to manage warehouses.")
            return redirect("/inventory/warehouses/")
        try:
            create_warehouse(
                ctx=ctx,
                actor=request.user,
                code=request.POST.get("code", ""),
                name=request.POST.get("name", ""),
                warehouse_type=request.POST.get("warehouse_type", "main"),
                city=request.POST.get("city", ""),
                state=request.POST.get("state", ""),
                pin_code=request.POST.get("pin_code", ""),
                address=request.POST.get("address", ""),
                is_default=request.POST.get("is_default") == "on",
            )
            messages.success(request, "Warehouse created.")
            return redirect("/inventory/warehouses/")
        except (AuthorizationError, InventoryServiceError) as exc:
            messages.error(request, str(exc))

    warehouses = Warehouse.objects.filter(company_id=ctx.company_id).order_by("-is_default", "name")
    return render(
        request,
        "inventory/warehouses.html",
        {
            "active_nav": "inventory",
            "page_title": "Warehouses",
            "warehouses": warehouses,
            "warehouse_types": WAREHOUSE_TYPES,
            "can_manage": can_manage,
        },
    )


@require_GET
@workspace_permission_required("inventory:read_balances")
def available_serials_api(request: HttpRequest) -> JsonResponse:
    ctx = request.workspace_ctx
    wh_id = request.GET.get("warehouseId", "").strip()
    prod_id = request.GET.get("productId", "").strip()
    serials = list(
        InventorySerialNumber.objects.filter(
            company_id=ctx.company_id,
            warehouse_id=wh_id,
            company_product_id=prod_id,
            status="available",
        )
        .values("id", "serial_number", "status")
        .order_by("serial_number")[:200]
    )
    return JsonResponse({"serials": serials})


@require_GET
@workspace_permission_required("inventory:read_balances")
def damaged_serials_api(request: HttpRequest) -> JsonResponse:
    ctx = request.workspace_ctx
    wh_id = request.GET.get("warehouseId", "").strip()
    prod_id = request.GET.get("productId", "").strip()
    serials = list(
        InventorySerialNumber.objects.filter(
            company_id=ctx.company_id,
            warehouse_id=wh_id,
            company_product_id=prod_id,
            status="damaged",
        )
        .values("id", "serial_number", "status")
        .order_by("serial_number")[:200]
    )
    return JsonResponse({"serials": serials})


@require_GET
@workspace_permission_required("inventory:read_balances")
def opening_stock_eligibility_api(request: HttpRequest) -> JsonResponse:
    ctx = request.workspace_ctx
    wh_id = request.GET.get("warehouseId", "").strip()
    prod_id = request.GET.get("productId", "").strip()
    has_movements = InventoryMovement.objects.filter(
        company_id=ctx.company_id, warehouse_id=wh_id, company_product_id=prod_id
    ).exists()
    return JsonResponse({"eligible": not has_movements})
