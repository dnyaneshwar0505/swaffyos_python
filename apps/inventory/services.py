"""Transactional inventory ledger, valuation, serials, transfers, and damage lifecycle services."""
from __future__ import annotations

import uuid
from decimal import Decimal, ROUND_HALF_UP

from django.utils import timezone

from apps.catalog.models import CompanyProduct
from apps.core.db import lock_queryset, portable_atomic
from apps.core.models import Company, User
from apps.core.permissions import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
)

from .models import (
    CompanyTransferCounter,
    InventoryActionIdempotency,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryDamageRecoveryRequestSerial,
    InventoryMovement,
    InventoryMovementCost,
    InventoryMovementSerial,
    InventoryReorderAuditLog,
    InventorySerialNumber,
    InventoryTransfer,
    InventoryTransferLine,
    InventoryTransferSerial,
    InventoryValuation,
    Warehouse,
)


class InventoryServiceError(Exception):
    pass


TWO_DP = Decimal("0.01")


def _get_or_create_balance_locked(
    company_id: str, warehouse: Warehouse, product: CompanyProduct
) -> InventoryBalance:
    bal, _ = InventoryBalance.objects.get_or_create(
        company_id=company_id, warehouse=warehouse, company_product=product
    )
    return lock_queryset(InventoryBalance.objects.filter(id=bal.id)).get()


def _update_weighted_avg_valuation(
    *,
    company_id: str,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty_added: Decimal,
    unit_cost_inr: Decimal | None,
    movement: InventoryMovement,
) -> None:
    if unit_cost_inr is None or qty_added <= 0:
        return
    val_obj, _ = InventoryValuation.objects.get_or_create(
        company_id=company_id, warehouse=warehouse, company_product=product
    )
    val_obj = lock_queryset(InventoryValuation.objects.filter(id=val_obj.id)).get()
    added_value = (qty_added * unit_cost_inr).quantize(TWO_DP, rounding=ROUND_HALF_UP)
    bal = InventoryBalance.objects.get(
        company_id=company_id, warehouse=warehouse, company_product=product
    )
    new_total_val = val_obj.total_stock_value_inr + added_value
    new_avg = (
        (new_total_val / bal.on_hand_qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)
        if bal.on_hand_qty > 0
        else Decimal("0.00")
    )
    val_obj.total_stock_value_inr = new_total_val
    val_obj.weighted_avg_unit_cost_inr = new_avg
    val_obj.save(update_fields=["total_stock_value_inr", "weighted_avg_unit_cost_inr", "updated_at"])

    InventoryMovementCost.objects.create(
        company_id=company_id,
        movement=movement,
        unit_cost_inr=unit_cost_inr,
        total_cost_inr=added_value,
    )


def create_warehouse(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    code: str,
    name: str,
    warehouse_type: str = "main",
    city: str = "",
    state: str = "",
    pin_code: str = "",
    address: str = "",
    is_default: bool = False,
) -> Warehouse:
    require_active_workspace_permission(ctx, "inventory:manage_warehouses")
    clean_code = code.strip().upper()
    if Warehouse.objects.filter(company_id=ctx.company_id, code=clean_code).exists():
        raise InventoryServiceError(f"Warehouse code '{clean_code}' already exists.")

    with portable_atomic():
        if is_default:
            Warehouse.objects.filter(company_id=ctx.company_id, is_default=True).update(is_default=False)
        elif not Warehouse.objects.filter(company_id=ctx.company_id).exists():
            is_default = True
        return Warehouse.objects.create(
            company_id=ctx.company_id,
            code=clean_code,
            name=name.strip(),
            warehouse_type=warehouse_type,
            city=city.strip(),
            state=state.strip(),
            pin_code=pin_code.strip(),
            address=address.strip(),
            is_default=is_default,
            created_by=actor,
        )


def set_reorder_level(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    reorder_level: Decimal,
) -> InventoryBalance:
    require_active_workspace_permission(ctx, "inventory:manage_reorder_levels")
    if reorder_level < 0:
        raise InventoryServiceError("Reorder level cannot be negative.")
    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        prev = bal.reorder_level
        bal.reorder_level = reorder_level
        bal.save(update_fields=["reorder_level", "updated_at"])
        InventoryReorderAuditLog.objects.create(
            company_id=ctx.company_id,
            balance=bal,
            previous_level=prev,
            new_level=reorder_level,
            actor_user=actor,
        )
        return bal


def _validate_serials_for_inflow(
    *, product: CompanyProduct, qty: Decimal, serial_numbers: list[str], company_id: str
) -> list[str]:
    clean = [s.strip() for s in serial_numbers if s.strip()]
    if product.is_serial_tracked:
        if qty != int(qty):
            raise InventoryServiceError("Serial-tracked products require whole-number quantities.")
        if len(clean) != int(qty):
            raise InventoryServiceError(
                f"Expected {int(qty)} unique serial numbers, received {len(clean)}."
            )
        if len(set(clean)) != len(clean):
            raise InventoryServiceError("Duplicate serial numbers in submission.")
        existing = list(
            InventorySerialNumber.objects.filter(
                company_id=company_id, company_product=product, serial_number__in=clean
            ).values_list("serial_number", flat=True)
        )
        if existing:
            raise InventoryServiceError(f"Serial number(s) already registered: {', '.join(existing)}.")
    return clean


def record_opening_stock(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    unit_cost_inr: Decimal | None = None,
    serial_numbers: list[str] | None = None,
    reason: str = "Opening stock balance",
    submission_token: uuid.UUID | None = None,
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Opening stock quantity must be greater than zero.")

    with portable_atomic():
        if submission_token:
            existing_idemp = InventoryActionIdempotency.objects.filter(
                company_id=ctx.company_id, submission_token=submission_token
            ).first()
            if existing_idemp and existing_idemp.resource_id:
                return InventoryMovement.objects.get(id=existing_idemp.resource_id)

        if InventoryMovement.objects.filter(
            company_id=ctx.company_id, warehouse=warehouse, company_product=product
        ).exists():
            raise InventoryServiceError(
                "Opening stock is only permitted before any stock movements exist for this product/warehouse."
            )

        clean_serials = _validate_serials_for_inflow(
            product=product, qty=qty, serial_numbers=serial_numbers or [], company_id=ctx.company_id
        )
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        bal.on_hand_qty += qty
        bal.save(update_fields=["on_hand_qty", "updated_at"])

        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="opening_stock",
            qty_delta=qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        _update_weighted_avg_valuation(
            company_id=ctx.company_id,
            warehouse=warehouse,
            product=product,
            qty_added=qty,
            unit_cost_inr=unit_cost_inr,
            movement=mv,
        )
        for sn in clean_serials:
            s_obj = InventorySerialNumber.objects.create(
                company_id=ctx.company_id,
                company_product=product,
                warehouse=warehouse,
                serial_number=sn,
                status="available",
                unit_cost_inr=unit_cost_inr,
            )
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )

        if submission_token:
            InventoryActionIdempotency.objects.create(
                company_id=ctx.company_id,
                action_name="opening_stock",
                submission_token=submission_token,
                resource_id=mv.id,
                response_message="Opening stock recorded.",
                actor_user=actor,
            )
        return mv


def record_stock_adjustment_in(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    unit_cost_inr: Decimal | None = None,
    serial_numbers: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Adjustment quantity must be greater than zero.")
    if not reason.strip():
        raise InventoryServiceError("Adjustment reason is required.")

    with portable_atomic():
        clean_serials = _validate_serials_for_inflow(
            product=product, qty=qty, serial_numbers=serial_numbers or [], company_id=ctx.company_id
        )
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        bal.on_hand_qty += qty
        bal.save(update_fields=["on_hand_qty", "updated_at"])

        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="stock_adjustment_in",
            qty_delta=qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        _update_weighted_avg_valuation(
            company_id=ctx.company_id,
            warehouse=warehouse,
            product=product,
            qty_added=qty,
            unit_cost_inr=unit_cost_inr,
            movement=mv,
        )
        for sn in clean_serials:
            s_obj = InventorySerialNumber.objects.create(
                company_id=ctx.company_id,
                company_product=product,
                warehouse=warehouse,
                serial_number=sn,
                status="available",
                unit_cost_inr=unit_cost_inr,
            )
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )
        return mv


def record_stock_adjustment_out(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Adjustment quantity must be greater than zero.")
    if not reason.strip():
        raise InventoryServiceError("Adjustment reason is required.")

    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        if bal.available_qty < qty:
            raise InventoryServiceError(
                f"Insufficient available stock ({bal.available_qty}) to adjust out {qty}."
            )
        selected_serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            clean_ids = [s.strip() for s in (serial_ids or []) if s.strip()]
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact available serial numbers matching quantity.")
            selected_serials = list(
                lock_queryset(
                    InventorySerialNumber.objects.filter(
                        company_id=ctx.company_id,
                        warehouse=warehouse,
                        company_product=product,
                        status="available",
                        id__in=clean_ids,
                    )
                )
            )
            if len(selected_serials) != int(qty):
                raise InventoryServiceError("One or more selected serials are no longer available.")

        bal.on_hand_qty -= qty
        bal.save(update_fields=["on_hand_qty", "updated_at"])
        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="stock_adjustment_out",
            qty_delta=-qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        for s_obj in selected_serials:
            s_obj.status = "adjusted_out"
            s_obj.save(update_fields=["status", "updated_at"])
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )
        return mv


def transfer_inventory_direct(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    from_warehouse: Warehouse,
    to_warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    notes: str = "",
) -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if from_warehouse.id == to_warehouse.id:
        raise InventoryServiceError("Source and destination warehouses must differ.")
    if qty <= 0:
        raise InventoryServiceError("Transfer quantity must be positive.")

    with portable_atomic():
        src_bal = _get_or_create_balance_locked(ctx.company_id, from_warehouse, product)
        if src_bal.available_qty < qty:
            raise InventoryServiceError(
                f"Insufficient available stock in {from_warehouse.code} ({src_bal.available_qty})."
            )
        dst_bal = _get_or_create_balance_locked(ctx.company_id, to_warehouse, product)

        selected_serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            clean_ids = [s.strip() for s in (serial_ids or []) if s.strip()]
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact available serial numbers for transfer.")
            selected_serials = list(
                lock_queryset(
                    InventorySerialNumber.objects.filter(
                        company_id=ctx.company_id,
                        warehouse=from_warehouse,
                        company_product=product,
                        status="available",
                        id__in=clean_ids,
                    )
                )
            )
            if len(selected_serials) != int(qty):
                raise InventoryServiceError("Some selected serials are unavailable.")

        company = Company.objects.get(id=ctx.company_id)
        counter, _ = CompanyTransferCounter.objects.get_or_create(company=company)
        counter = lock_queryset(CompanyTransferCounter.objects.filter(company=company)).get()
        counter.last_number += 1
        counter.save(update_fields=["last_number", "updated_at"])
        tr_num = f"TRF-{counter.last_number:04d}"

        transfer = InventoryTransfer.objects.create(
            company=company,
            transfer_number=tr_num,
            from_warehouse=from_warehouse,
            to_warehouse=to_warehouse,
            mode="direct",
            status="received",
            notes=notes.strip()[:500],
            dispatched_by=actor,
            received_by=actor,
            received_at=timezone.now(),
        )
        line = InventoryTransferLine.objects.create(
            company=company,
            transfer=transfer,
            company_product=product,
            dispatched_qty=qty,
            received_good_qty=qty,
        )

        src_bal.on_hand_qty -= qty
        src_bal.save(update_fields=["on_hand_qty", "updated_at"])
        dst_bal.on_hand_qty += qty
        dst_bal.save(update_fields=["on_hand_qty", "updated_at"])

        mv_out = InventoryMovement.objects.create(
            company=company,
            warehouse=from_warehouse,
            company_product=product,
            movement_type="warehouse_transfer_out",
            qty_delta=-qty,
            reference_type="inventory_transfer",
            reference_id=transfer.id,
            reason=f"Direct transfer {tr_num} to {to_warehouse.code}",
            actor_user=actor,
        )
        mv_in = InventoryMovement.objects.create(
            company=company,
            warehouse=to_warehouse,
            company_product=product,
            movement_type="warehouse_transfer_in",
            qty_delta=qty,
            reference_type="inventory_transfer",
            reference_id=transfer.id,
            reason=f"Direct transfer {tr_num} from {from_warehouse.code}",
            actor_user=actor,
        )

        for s_obj in selected_serials:
            s_obj.warehouse = to_warehouse
            s_obj.save(update_fields=["warehouse", "updated_at"])
            InventoryTransferSerial.objects.create(
                company=company,
                transfer_line=line,
                serial=s_obj,
                disposition="received_good",
            )
            InventoryMovementSerial.objects.create(company=company, movement=mv_out, serial=s_obj)
            InventoryMovementSerial.objects.create(company=company, movement=mv_in, serial=s_obj)

        return transfer


def mark_inventory_damaged(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_damage")
    if qty <= 0:
        raise InventoryServiceError("Damaged quantity must be positive.")
    if not reason.strip():
        raise InventoryServiceError("Damage reason is required.")

    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        if bal.available_qty < qty:
            raise InventoryServiceError(
                f"Insufficient available stock ({bal.available_qty}) to mark {qty} damaged."
            )
        selected_serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            clean_ids = [s.strip() for s in (serial_ids or []) if s.strip()]
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact available serials to mark damaged.")
            selected_serials = list(
                lock_queryset(
                    InventorySerialNumber.objects.filter(
                        company_id=ctx.company_id,
                        warehouse=warehouse,
                        company_product=product,
                        status="available",
                        id__in=clean_ids,
                    )
                )
            )
            if len(selected_serials) != int(qty):
                raise InventoryServiceError("One or more selected serials are unavailable.")

        bal.on_hand_qty -= qty
        bal.damaged_qty += qty
        bal.save(update_fields=["on_hand_qty", "damaged_qty", "updated_at"])

        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="damage_mark",
            qty_delta=-qty,
            damaged_qty_delta=qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        for s_obj in selected_serials:
            s_obj.status = "damaged"
            s_obj.save(update_fields=["status", "updated_at"])
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )
        return mv


def request_damage_recovery_review(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryDamageRecoveryRequest:
    require_active_workspace_permission(ctx, "inventory:manage_damage")
    if qty <= 0 or not reason.strip():
        raise InventoryServiceError("Positive quantity and reason are required.")

    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(
                f"Damaged stock ({bal.damaged_qty}) is less than requested recovery quantity ({qty})."
            )
        req = InventoryDamageRecoveryRequest.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            qty=qty,
            status="pending",
            reason=reason.strip()[:500],
            requested_by=actor,
        )
        if product.is_serial_tracked and serial_ids:
            serials = InventorySerialNumber.objects.filter(
                company_id=ctx.company_id,
                warehouse=warehouse,
                company_product=product,
                status="damaged",
                id__in=serial_ids,
            )
            for s_obj in serials:
                InventoryDamageRecoveryRequestSerial.objects.create(
                    company_id=ctx.company_id, recovery_request=req, serial=s_obj
                )
        return req


def recover_damaged_inventory(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "Recovered to usable stock",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Recovery quantity must be positive.")

    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available to recover.")

        selected_serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            clean_ids = [s.strip() for s in (serial_ids or []) if s.strip()]
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact damaged serials to recover.")
            selected_serials = list(
                lock_queryset(
                    InventorySerialNumber.objects.filter(
                        company_id=ctx.company_id,
                        warehouse=warehouse,
                        company_product=product,
                        status="damaged",
                        id__in=clean_ids,
                    )
                )
            )
            if len(selected_serials) != int(qty):
                raise InventoryServiceError("One or more selected serials are not in damaged state.")

        bal.damaged_qty -= qty
        bal.on_hand_qty += qty
        bal.save(update_fields=["damaged_qty", "on_hand_qty", "updated_at"])

        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="damage_recovery",
            qty_delta=qty,
            damaged_qty_delta=-qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        for s_obj in selected_serials:
            s_obj.status = "available"
            s_obj.save(update_fields=["status", "updated_at"])
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )
        return mv


def write_off_damaged_inventory(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "Damaged stock written off",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Write-off quantity must be positive.")

    with portable_atomic():
        bal = _get_or_create_balance_locked(ctx.company_id, warehouse, product)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available to write off.")

        selected_serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            clean_ids = [s.strip() for s in (serial_ids or []) if s.strip()]
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact damaged serials to write off.")
            selected_serials = list(
                lock_queryset(
                    InventorySerialNumber.objects.filter(
                        company_id=ctx.company_id,
                        warehouse=warehouse,
                        company_product=product,
                        status="damaged",
                        id__in=clean_ids,
                    )
                )
            )
            if len(selected_serials) != int(qty):
                raise InventoryServiceError("One or more selected serials are not in damaged state.")

        bal.damaged_qty -= qty
        bal.save(update_fields=["damaged_qty", "updated_at"])

        mv = InventoryMovement.objects.create(
            company_id=ctx.company_id,
            warehouse=warehouse,
            company_product=product,
            movement_type="damage_writeoff",
            qty_delta=Decimal("0"),
            damaged_qty_delta=-qty,
            reason=reason.strip()[:500],
            actor_user=actor,
        )
        for s_obj in selected_serials:
            s_obj.status = "written_off"
            s_obj.save(update_fields=["status", "updated_at"])
            InventoryMovementSerial.objects.create(
                company_id=ctx.company_id, movement=mv, serial=s_obj
            )
        return mv
