"""Warehouses, Stock Balances, Valuations, Serials, Transfers & Damage Lifecycle services."""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP

from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    CompanyProduct,
    CompanyProductCost,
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
    Project,
    ProjectMaterialReservation,
    Supplier,
    User,
    Warehouse,
)
from ..security import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from ..sockets import emit_workspace_event


class InventoryServiceError(Exception):
    pass


TWO_DP = Decimal("0.01")


def _get_or_create_balance_locked(cid: uuid.UUID, wh_id: uuid.UUID, prod_id: uuid.UUID) -> InventoryBalance:
    bal = db.session.execute(
        lock_select(db.select(InventoryBalance).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id))
    ).scalar_one_or_none()
    if not bal:
        bal = InventoryBalance(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id)
        db.session.add(bal)
        db.session.flush()
    return bal


def _update_weighted_avg(cid: uuid.UUID, wh_id: uuid.UUID, prod_id: uuid.UUID, qty_added: Decimal, unit_cost_inr: Decimal | None, mv: InventoryMovement) -> None:
    if unit_cost_inr is None or qty_added <= 0:
        return
    val_obj = db.session.execute(
        lock_select(db.select(InventoryValuation).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id))
    ).scalar_one_or_none()
    if not val_obj:
        val_obj = InventoryValuation(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id)
        db.session.add(val_obj)
        db.session.flush()

    added_val = (qty_added * unit_cost_inr).quantize(TWO_DP, rounding=ROUND_HALF_UP)
    bal = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id).one()
    val_obj.total_stock_value_inr = Decimal(str(val_obj.total_stock_value_inr)) + added_val
    val_obj.weighted_avg_unit_cost_inr = (
        (val_obj.total_stock_value_inr / bal.on_hand_qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)
        if bal.on_hand_qty > 0
        else Decimal("0.00")
    )
    db.session.add(InventoryMovementCost(company_id=cid, movement_id=mv.id, unit_cost_inr=unit_cost_inr, total_cost_inr=added_val))


def _consume_weighted_avg(cid: uuid.UUID, wh_id: uuid.UUID, prod_id: uuid.UUID, qty_removed: Decimal, mv: InventoryMovement) -> Decimal:
    if qty_removed <= 0:
        return Decimal("0.00")
    val_obj = db.session.execute(
        lock_select(db.select(InventoryValuation).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id))
    ).scalar_one_or_none()
    if not val_obj or Decimal(str(val_obj.weighted_avg_unit_cost_inr or 0)) <= 0:
        return Decimal("0.00")

    unit_cost = Decimal(str(val_obj.weighted_avg_unit_cost_inr))
    removed_val = min(
        Decimal(str(val_obj.total_stock_value_inr or 0)),
        (qty_removed * unit_cost).quantize(TWO_DP, rounding=ROUND_HALF_UP),
    )
    bal = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id).one()
    val_obj.total_stock_value_inr = max(Decimal("0.00"), Decimal(str(val_obj.total_stock_value_inr)) - removed_val)
    if bal.on_hand_qty <= 0:
        val_obj.total_stock_value_inr = Decimal("0.00")
        val_obj.weighted_avg_unit_cost_inr = Decimal("0.00")
    else:
        val_obj.weighted_avg_unit_cost_inr = (val_obj.total_stock_value_inr / bal.on_hand_qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)

    db.session.add(InventoryMovementCost(company_id=cid, movement_id=mv.id, unit_cost_inr=unit_cost, total_cost_inr=-removed_val))
    return unit_cost


def _current_unit_cost(cid: uuid.UUID, wh_id: uuid.UUID, prod_id: uuid.UUID, serials: list[InventorySerialNumber]) -> Decimal | None:
    for s in serials:
        if s.unit_cost_inr is not None and Decimal(str(s.unit_cost_inr)) > 0:
            return Decimal(str(s.unit_cost_inr))
    val_obj = db.session.query(InventoryValuation).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id).first()
    if val_obj and Decimal(str(val_obj.weighted_avg_unit_cost_inr or 0)) > 0:
        return Decimal(str(val_obj.weighted_avg_unit_cost_inr))
    last_mv_cost = (
        db.session.query(InventoryMovementCost)
        .join(InventoryMovement, InventoryMovement.id == InventoryMovementCost.movement_id)
        .filter(
            InventoryMovement.company_id == cid,
            InventoryMovement.warehouse_id == wh_id,
            InventoryMovement.company_product_id == prod_id,
            InventoryMovementCost.unit_cost_inr > 0,
        )
        .order_by(InventoryMovement.created_at.desc())
        .first()
    )
    if last_mv_cost:
        return Decimal(str(last_mv_cost.unit_cost_inr))
    cost_rec = db.session.get(CompanyProductCost, prod_id)
    if cost_rec and cost_rec.purchase_cost_inr and Decimal(str(cost_rec.purchase_cost_inr)) > 0:
        return Decimal(str(cost_rec.purchase_cost_inr))
    return None


def create_warehouse(*, ctx: WorkspaceAuthorizationContext, actor: User, code: str, name: str, warehouse_type: str = "main", city: str = "", state: str = "", pin_code: str = "", address: str = "", gstin: str = "", manager_user_id: uuid.UUID | None = None, is_default: bool = False) -> Warehouse:
    require_active_workspace_permission(ctx, "inventory:manage_warehouses")
    cid = uuid.UUID(ctx.company_id)
    clean_code = code.strip().upper()
    if not clean_code or not name.strip():
        raise InventoryServiceError("Warehouse code and name are required.")
    if db.session.query(Warehouse).filter_by(company_id=cid, code=clean_code).first():
        raise InventoryServiceError(f"Warehouse code '{clean_code}' already exists.")

    with portable_atomic():
        if is_default:
            db.session.query(Warehouse).filter_by(company_id=cid, is_default=True).update({"is_default": False})
        elif db.session.query(Warehouse).filter_by(company_id=cid).count() == 0:
            is_default = True
        wh = Warehouse(
            company_id=cid,
            code=clean_code,
            name=name.strip()[:120],
            warehouse_type=warehouse_type,
            city=city.strip()[:80],
            state=state.strip()[:80],
            pin_code=pin_code.strip()[:6],
            address=address.strip()[:300],
            gstin=gstin.strip().upper()[:15],
            manager_user_id=manager_user_id,
            is_default=is_default,
            created_by_id=actor.id,
        )
        db.session.add(wh)
    return wh


def update_warehouse(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    code: str,
    name: str,
    warehouse_type: str = "main",
    city: str = "",
    state: str = "",
    pin_code: str = "",
    address: str = "",
    gstin: str = "",
    manager_user_id: uuid.UUID | None = None,
    is_default: bool = False,
    is_active: bool = True,
) -> Warehouse:
    require_active_workspace_permission(ctx, "inventory:manage_warehouses")
    if str(warehouse.company_id) != ctx.company_id:
        raise InventoryServiceError("Warehouse not found.")
    cid = uuid.UUID(ctx.company_id)
    clean_code = code.strip().upper()[:24]
    if not clean_code or not name.strip():
        raise InventoryServiceError("Warehouse code and name are required.")
    dup = db.session.query(Warehouse).filter(
        Warehouse.company_id == cid, Warehouse.code == clean_code, Warehouse.id != warehouse.id
    ).first()
    if dup:
        raise InventoryServiceError(f"Warehouse code '{clean_code}' already exists.")
    with portable_atomic():
        if is_default:
            db.session.query(Warehouse).filter(Warehouse.company_id == cid, Warehouse.id != warehouse.id, Warehouse.is_default.is_(True)).update({"is_default": False})
        warehouse.code = clean_code
        warehouse.name = name.strip()[:120]
        warehouse.warehouse_type = warehouse_type
        warehouse.city = city.strip()[:80]
        warehouse.state = state.strip()[:80]
        warehouse.pin_code = pin_code.strip()[:6]
        warehouse.address = address.strip()[:300]
        warehouse.gstin = gstin.strip().upper()[:15]
        warehouse.manager_user_id = manager_user_id
        warehouse.is_default = is_default
        warehouse.is_active = is_active
        warehouse.updated_by_id = actor.id
    return warehouse


def set_reorder_level(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    reorder_level: Decimal,
    min_stock_level: Decimal | None = None,
    max_stock_level: Decimal | None = None,
    suggested_reorder_qty: Decimal | None = None,
    preferred_supplier_id: uuid.UUID | None = None,
    bin_location: str | None = None,
) -> InventoryBalance:
    require_active_workspace_permission(ctx, "inventory:manage_reorder_levels")
    if reorder_level < 0 or (min_stock_level is not None and min_stock_level < 0) or (max_stock_level is not None and max_stock_level < 0):
        raise InventoryServiceError("Stock threshold levels cannot be negative.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        prev = bal.reorder_level
        bal.reorder_level = reorder_level
        if min_stock_level is not None:
            bal.min_stock_level = min_stock_level
        if max_stock_level is not None:
            bal.max_stock_level = max_stock_level
        if suggested_reorder_qty is not None:
            bal.suggested_reorder_qty = max(Decimal("0"), suggested_reorder_qty)
        if preferred_supplier_id is not None or preferred_supplier_id is None:
            if preferred_supplier_id:
                sup = db.session.query(Supplier).filter_by(id=preferred_supplier_id, company_id=cid).first()
                bal.preferred_supplier_id = sup.id if sup else None
        if bin_location is not None:
            bal.bin_location = bin_location.strip()[:64]
        db.session.add(InventoryReorderAuditLog(company_id=cid, balance_id=bal.id, previous_level=prev, new_level=reorder_level, actor_user_id=actor.id))
    return bal


def _validate_serials_in(cid: uuid.UUID, product: CompanyProduct, qty: Decimal, serial_numbers: list[str]) -> list[str]:
    clean = [s.strip() for s in serial_numbers if s.strip()]
    if product.is_serial_tracked:
        if qty != int(qty) or len(clean) != int(qty) or len(set(clean)) != len(clean):
            raise InventoryServiceError(f"Provide {int(qty)} unique serial numbers for {product.name}.")
        existing = db.session.query(InventorySerialNumber.serial_number).filter(
            InventorySerialNumber.company_id == cid,
            InventorySerialNumber.company_product_id == product.id,
            InventorySerialNumber.serial_number.in_(clean),
        ).all()
        if existing:
            raise InventoryServiceError(f"Duplicate/existing serial(s): {', '.join(r[0] for r in existing)}")
    return clean


def record_opening_stock(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, unit_cost_inr: Decimal | None = None, serial_numbers: list[str] | None = None, reason: str = "Opening stock", submission_token: uuid.UUID | None = None) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Opening stock quantity must be positive.")
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        if submission_token:
            idem = db.session.query(InventoryActionIdempotency).filter_by(company_id=cid, submission_token=submission_token).first()
            if idem and idem.resource_id:
                return db.session.get(InventoryMovement, idem.resource_id)

        if db.session.query(InventoryMovement).filter_by(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id).first():
            raise InventoryServiceError("Opening stock is only allowed before any stock movements exist.")

        clean_sn = _validate_serials_in(cid, product, qty, serial_numbers or [])
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="opening_stock", qty_delta=qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        _update_weighted_avg(cid, warehouse.id, product.id, qty, unit_cost_inr, mv)
        for sn in clean_sn:
            s_obj = InventorySerialNumber(company_id=cid, company_product_id=product.id, warehouse_id=warehouse.id, serial_number=sn, status="available", unit_cost_inr=unit_cost_inr)
            db.session.add(s_obj)
            db.session.flush()
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
        if submission_token:
            db.session.add(InventoryActionIdempotency(company_id=cid, action_name="opening_stock", submission_token=submission_token, resource_id=mv.id, actor_user_id=actor.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Opening stock: {product.name}", f"+{qty} @ {warehouse.code}")
    return mv


def record_stock_adjustment_in(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, unit_cost_inr: Decimal | None = None, serial_numbers: list[str] | None = None, reason: str = "") -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0 or not reason.strip():
        raise InventoryServiceError("Positive quantity and reason are required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        clean_sn = _validate_serials_in(cid, product, qty, serial_numbers or [])
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="stock_adjustment_in", qty_delta=qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        _update_weighted_avg(cid, warehouse.id, product.id, qty, unit_cost_inr, mv)
        for sn in clean_sn:
            s_obj = InventorySerialNumber(company_id=cid, company_product_id=product.id, warehouse_id=warehouse.id, serial_number=sn, status="available", unit_cost_inr=unit_cost_inr)
            db.session.add(s_obj)
            db.session.flush()
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Stock in: {product.name}", f"+{qty} @ {warehouse.code}")
    return mv


def _pick_serials_locked(cid: uuid.UUID, wh_id: uuid.UUID, prod: CompanyProduct, qty: Decimal, serial_ids: list[str] | None, required_status: str) -> list[InventorySerialNumber]:
    if not prod.is_serial_tracked:
        return []
    clean_ids = [uuid.UUID(s.strip()) for s in (serial_ids or []) if s.strip()]
    if qty != int(qty) or len(clean_ids) != int(qty):
        raise InventoryServiceError("Select exact serial numbers matching quantity.")
    rows = db.session.execute(
        lock_select(
            db.select(InventorySerialNumber).filter(
                InventorySerialNumber.company_id == cid,
                InventorySerialNumber.warehouse_id == wh_id,
                InventorySerialNumber.company_product_id == prod.id,
                InventorySerialNumber.status == required_status,
                InventorySerialNumber.id.in_(clean_ids),
            )
        )
    ).scalars().all()
    if len(rows) != int(qty):
        raise InventoryServiceError(f"One or more selected serials are not {required_status}.")
    return list(rows)


def record_stock_adjustment_out(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, reason: str = "") -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0 or not reason.strip():
        raise InventoryServiceError("Positive quantity and reason are required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.available_qty < qty:
            raise InventoryServiceError(f"Insufficient available stock ({bal.available_qty}).")
        serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "available")
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="stock_adjustment_out", qty_delta=-qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        _consume_weighted_avg(cid, warehouse.id, product.id, qty, mv)
        for s_obj in serials:
            s_obj.status = "adjusted_out"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Stock out: {product.name}", f"-{qty} @ {warehouse.code}")
    return mv


def transfer_inventory_direct(*, ctx: WorkspaceAuthorizationContext, actor: User, from_warehouse: Warehouse, to_warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, notes: str = "") -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if from_warehouse.id == to_warehouse.id or qty <= 0:
        raise InventoryServiceError("Valid distinct warehouses and positive quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        src_bal = _get_or_create_balance_locked(cid, from_warehouse.id, product.id)
        if src_bal.available_qty < qty:
            raise InventoryServiceError(f"Insufficient stock in {from_warehouse.code} ({src_bal.available_qty}).")
        dst_bal = _get_or_create_balance_locked(cid, to_warehouse.id, product.id)
        serials = _pick_serials_locked(cid, from_warehouse.id, product, qty, serial_ids, "available")

        counter = db.session.execute(lock_select(db.select(CompanyTransferCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyTransferCounter(company_id=cid, last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        tr_num = f"TRF-{counter.last_number:04d}"

        tr = InventoryTransfer(company_id=cid, transfer_number=tr_num, from_warehouse_id=from_warehouse.id, to_warehouse_id=to_warehouse.id, mode="direct", status="received", notes=notes.strip()[:500], dispatched_by_id=actor.id, received_by_id=actor.id, received_at=datetime.now(timezone.utc))
        db.session.add(tr)
        db.session.flush()
        line = InventoryTransferLine(company_id=cid, transfer_id=tr.id, company_product_id=product.id, dispatched_qty=qty, received_good_qty=qty)
        db.session.add(line)
        db.session.flush()

        src_bal.on_hand_qty = Decimal(str(src_bal.on_hand_qty)) - qty
        dst_bal.on_hand_qty = Decimal(str(dst_bal.on_hand_qty)) + qty
        mv_out = InventoryMovement(company_id=cid, warehouse_id=from_warehouse.id, company_product_id=product.id, movement_type="warehouse_transfer_out", qty_delta=-qty, reference_type="inventory_transfer", reference_id=tr.id, reason=f"Transfer {tr_num} -> {to_warehouse.code}", actor_user_id=actor.id)
        mv_in = InventoryMovement(company_id=cid, warehouse_id=to_warehouse.id, company_product_id=product.id, movement_type="warehouse_transfer_in", qty_delta=qty, reference_type="inventory_transfer", reference_id=tr.id, reason=f"Transfer {tr_num} <- {from_warehouse.code}", actor_user_id=actor.id)
        db.session.add_all([mv_out, mv_in])
        db.session.flush()
        unit_cost = _consume_weighted_avg(cid, from_warehouse.id, product.id, qty, mv_out)
        if unit_cost > 0:
            _update_weighted_avg(cid, to_warehouse.id, product.id, qty, unit_cost, mv_in)
        for s_obj in serials:
            s_obj.warehouse_id = to_warehouse.id
            db.session.add(InventoryTransferSerial(company_id=cid, transfer_line_id=line.id, serial_id=s_obj.id, disposition="received_good"))
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_out.id, serial_id=s_obj.id))
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_in.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Transfer {tr.transfer_number}", f"{from_warehouse.code} → {to_warehouse.code}")
    return tr


def mark_inventory_damaged(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, reason: str = "") -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_damage")
    if qty <= 0 or not reason.strip():
        raise InventoryServiceError("Positive quantity and damage reason required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.available_qty < qty:
            raise InventoryServiceError(f"Insufficient available stock ({bal.available_qty}).")
        serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "available")
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
        bal.damaged_qty = Decimal(str(bal.damaged_qty)) + qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="damage_mark", qty_delta=-qty, damaged_qty_delta=qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        _consume_weighted_avg(cid, warehouse.id, product.id, qty, mv)
        for s_obj in serials:
            s_obj.status = "damaged"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Marked damaged: {product.name}", f"{qty} @ {warehouse.code}")
    return mv


def request_damage_recovery_review(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, reason: str = "", recovery_source: str = "other", estimated_loss_inr: Decimal | None = None) -> InventoryDamageRecoveryRequest:
    require_active_workspace_permission(ctx, "inventory:manage_damage")
    if qty <= 0 or not reason.strip():
        raise InventoryServiceError("Positive quantity and reason required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(f"Damaged stock ({bal.damaged_qty}) is less than {qty}.")
        sn_objs: list[InventorySerialNumber] = []
        if serial_ids:
            clean_sn_uuids = [uuid.UUID(s.strip()) for s in serial_ids if s.strip()]
            if clean_sn_uuids:
                sn_objs = db.session.query(InventorySerialNumber).filter(
                    InventorySerialNumber.company_id == cid,
                    InventorySerialNumber.id.in_(clean_sn_uuids),
                ).all()
        unit_cost = _current_unit_cost(cid, warehouse.id, product.id, sn_objs) or Decimal("0.00")
        est_loss = Decimal(str(estimated_loss_inr)) if estimated_loss_inr is not None else (unit_cost * qty).quantize(Decimal("0.01"))
        req = InventoryDamageRecoveryRequest(
            company_id=cid,
            warehouse_id=warehouse.id,
            company_product_id=product.id,
            qty=qty,
            status="pending",
            reason=reason.strip()[:500],
            estimated_loss_inr=max(Decimal("0.00"), est_loss),
            recovery_source=(recovery_source or "other")[:32],
            requested_by_id=actor.id,
        )
        db.session.add(req)
        db.session.flush()
        if product.is_serial_tracked and serial_ids:
            for sid in serial_ids:
                if sid.strip():
                    db.session.add(InventoryDamageRecoveryRequestSerial(company_id=cid, recovery_request_id=req.id, serial_id=uuid.UUID(sid.strip())))
    return req


def recover_damaged_inventory(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, reason: str = "Recovered to usable stock") -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Positive recovery quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available.")
        serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "damaged")
        bal.damaged_qty = Decimal(str(bal.damaged_qty)) - qty
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="damage_recovery", qty_delta=qty, damaged_qty_delta=-qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        rec_cost = _current_unit_cost(cid, warehouse.id, product.id, serials)
        if rec_cost is not None:
            _update_weighted_avg(cid, warehouse.id, product.id, qty, rec_cost, mv)
            rec_total = (rec_cost * qty).quantize(Decimal("0.01"))
            if rec_total > 0:
                from .accounting_svc import post_journal_in_tx

                post_journal_in_tx(
                    cid=cid,
                    actor_user_id=actor.id,
                    entry_date=None,
                    reference_type="damage_recovery",
                    reference_id=mv.id,
                    narration=f"Damage recovery: {qty} x {product.name} @ {warehouse.code}",
                    lines=[
                        {"account_code": "1200", "debit_inr": rec_total, "description": "Recovered stock asset"},
                        {"account_code": "4100", "credit_inr": rec_total, "description": "Damage recovery income"},
                    ],
                )
        for s_obj in serials:
            s_obj.status = "available"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Recovered: {product.name}", f"+{qty} @ {warehouse.code}")
    return mv


def write_off_damaged_inventory(*, ctx: WorkspaceAuthorizationContext, actor: User, warehouse: Warehouse, product: CompanyProduct, qty: Decimal, serial_ids: list[str] | None = None, reason: str = "Written off") -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("Positive write-off quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.damaged_qty < qty:
            raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available.")
        serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "damaged")
        bal.damaged_qty = Decimal(str(bal.damaged_qty)) - qty
        mv = InventoryMovement(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, movement_type="damage_writeoff", qty_delta=Decimal("0"), damaged_qty_delta=-qty, reason=reason.strip()[:500], actor_user_id=actor.id)
        db.session.add(mv)
        db.session.flush()
        unit_cost = _current_unit_cost(cid, warehouse.id, product.id, serials) or Decimal("0.00")
        write_off_val = (unit_cost * qty).quantize(Decimal("0.01"))
        if write_off_val > 0:
            from .accounting_svc import post_journal_in_tx

            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=None,
                reference_type="damage_writeoff",
                reference_id=mv.id,
                narration=f"Damage write-off: {qty} x {product.name} @ {warehouse.code}",
                lines=[
                    {"account_code": "5100", "debit_inr": write_off_val, "description": "Inventory write-off expense"},
                    {"account_code": "1200", "credit_inr": write_off_val, "description": "Damaged inventory written off"},
                ],
            )
        for s_obj in serials:
            s_obj.status = "written_off"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    return mv


def review_damage_recovery_request(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    request_obj: InventoryDamageRecoveryRequest,
    decision: str,
    review_notes: str = "",
    recovered_amount_inr: Decimal | None = None,
    write_off_amount_inr: Decimal | None = None,
) -> InventoryDamageRecoveryRequest:
    if str(request_obj.company_id) != ctx.company_id:
        raise InventoryServiceError("Damage recovery request not found.")
    if request_obj.status != "pending":
        raise InventoryServiceError("Only pending recovery requests can be reviewed.")
    if decision not in ("approve", "write_off", "reject", "cancel"):
        raise InventoryServiceError("Invalid decision.")
    if decision == "cancel":
        require_any_active_workspace_permission(ctx, ("inventory:manage_damage", "inventory:manage_financial_stock"))
    else:
        require_active_workspace_permission(ctx, "inventory:manage_financial_stock")

    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        req = db.session.execute(
            lock_select(db.select(InventoryDamageRecoveryRequest).filter_by(id=request_obj.id, company_id=cid))
        ).scalar_one()
        if req.status != "pending":
            raise InventoryServiceError("Request has already been processed.")

        if decision in ("approve", "write_off"):
            sn_links = db.session.query(InventoryDamageRecoveryRequestSerial).filter_by(recovery_request_id=req.id, company_id=cid).all()
            serial_ids = [str(link.serial_id) for link in sn_links]
            wh = db.session.get(Warehouse, req.warehouse_id)
            prod = db.session.get(CompanyProduct, req.company_product_id)
            if not wh or not prod:
                raise InventoryServiceError("Warehouse or product missing.")
            bal = _get_or_create_balance_locked(cid, wh.id, prod.id)
            if bal.damaged_qty < req.qty:
                raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available.")
            serials = _pick_serials_locked(cid, wh.id, prod, req.qty, serial_ids, "damaged")
            bal.damaged_qty = Decimal(str(bal.damaged_qty)) - req.qty

            if decision == "approve":
                bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + req.qty
                mv = InventoryMovement(
                    company_id=cid,
                    warehouse_id=wh.id,
                    company_product_id=prod.id,
                    movement_type="damage_recovery",
                    qty_delta=req.qty,
                    damaged_qty_delta=-req.qty,
                    reference_type="damage_recovery_request",
                    reference_id=req.id,
                    reason=review_notes.strip()[:500] or f"Approved recovery: {req.reason[:200]}",
                    actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                rec_cost = _current_unit_cost(cid, wh.id, prod.id, serials)
                if rec_cost is not None:
                    _update_weighted_avg(cid, wh.id, prod.id, req.qty, rec_cost, mv)
                rec_val = Decimal(str(recovered_amount_inr)) if recovered_amount_inr is not None else ((rec_cost or Decimal("0.00")) * req.qty).quantize(Decimal("0.01"))
                req.recovered_amount_inr = max(Decimal("0.00"), rec_val)
                if req.recovered_amount_inr > 0:
                    from .accounting_svc import post_journal_in_tx

                    j = post_journal_in_tx(
                        cid=cid,
                        actor_user_id=actor.id,
                        entry_date=None,
                        reference_type="damage_recovery_request",
                        reference_id=req.id,
                        narration=f"Recovery approved: {prod.name} x {req.qty}",
                        lines=[
                            {"account_code": "1200", "debit_inr": req.recovered_amount_inr, "description": "Recovered stock asset"},
                            {"account_code": "4100", "credit_inr": req.recovered_amount_inr, "description": f"Recovery ({req.recovery_source})"},
                        ],
                    )
                    req.finance_journal_id = j.id
                for s_obj in serials:
                    s_obj.status = "available"
                    db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                req.status = "approved"
            else:
                mv = InventoryMovement(
                    company_id=cid,
                    warehouse_id=wh.id,
                    company_product_id=prod.id,
                    movement_type="damage_writeoff",
                    qty_delta=Decimal("0"),
                    damaged_qty_delta=-req.qty,
                    reference_type="damage_recovery_request",
                    reference_id=req.id,
                    reason=review_notes.strip()[:500] or f"Written off: {req.reason[:200]}",
                    actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                unit_c = _current_unit_cost(cid, wh.id, prod.id, serials) or Decimal("0.00")
                wo_val = Decimal(str(write_off_amount_inr)) if write_off_amount_inr is not None else max(Decimal(str(req.estimated_loss_inr or 0)), (unit_c * req.qty).quantize(Decimal("0.01")))
                req.write_off_amount_inr = max(Decimal("0.00"), wo_val)
                if req.write_off_amount_inr > 0:
                    from .accounting_svc import post_journal_in_tx

                    j = post_journal_in_tx(
                        cid=cid,
                        actor_user_id=actor.id,
                        entry_date=None,
                        reference_type="damage_writeoff",
                        reference_id=req.id,
                        narration=f"Damage write-off: {prod.name} x {req.qty}",
                        lines=[
                            {"account_code": "5100", "debit_inr": req.write_off_amount_inr, "description": "Impairment / write-off expense"},
                            {"account_code": "1200", "credit_inr": req.write_off_amount_inr, "description": "Damaged stock written off"},
                        ],
                    )
                    req.finance_journal_id = j.id
                for s_obj in serials:
                    s_obj.status = "written_off"
                    db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                req.status = "written_off"
        elif decision == "reject":
            req.status = "rejected"
        else:
            req.status = "cancelled"

        req.reviewed_by_id = actor.id
        req.review_notes = review_notes.strip()[:500]
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Recovery request {req.status}", str(req.qty))
    return req


def submit_transfer_request(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    from_warehouse: Warehouse,
    to_warehouse: Warehouse,
    items: list[dict],
    require_approval: bool = True,
    vehicle_number: str = "",
    driver_name: str = "",
    challan_number: str = "",
    notes: str = "",
) -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if from_warehouse.id == to_warehouse.id or not items:
        raise InventoryServiceError("Valid distinct warehouses and at least one product line are required.")
    cid = uuid.UUID(ctx.company_id)
    if str(from_warehouse.company_id) != ctx.company_id or str(to_warehouse.company_id) != ctx.company_id:
        raise InventoryServiceError("Warehouse not found.")

    with portable_atomic():
        counter = db.session.execute(lock_select(db.select(CompanyTransferCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyTransferCounter(company_id=cid, last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        tr_num = f"TRF-{counter.last_number:04d}"

        tr = InventoryTransfer(
            company_id=cid,
            transfer_number=tr_num,
            from_warehouse_id=from_warehouse.id,
            to_warehouse_id=to_warehouse.id,
            mode="two_step",
            status="requested",
            approval_status="pending" if require_approval else "approved",
            approved_by_id=None if require_approval else actor.id,
            approved_at=None if require_approval else datetime.now(timezone.utc),
            vehicle_number=vehicle_number.strip()[:40],
            driver_name=driver_name.strip()[:120],
            challan_number=challan_number.strip()[:40],
            notes=notes.strip()[:500],
            requested_by_id=actor.id,
            requested_at=datetime.now(timezone.utc),
        )
        db.session.add(tr)
        db.session.flush()

        added = 0
        for row in items:
            prod = db.session.query(CompanyProduct).filter_by(id=row["company_product_id"], company_id=cid).first()
            qty = Decimal(str(row.get("qty") or 0))
            if not prod or qty <= 0:
                continue
            src_bal = _get_or_create_balance_locked(cid, from_warehouse.id, prod.id)
            if src_bal.available_qty < qty:
                raise InventoryServiceError(f"Insufficient available stock in {from_warehouse.code} for {prod.name} ({src_bal.available_qty}).")
            line = InventoryTransferLine(company_id=cid, transfer_id=tr.id, company_product_id=prod.id, dispatched_qty=qty)
            db.session.add(line)
            added += 1
        if added == 0:
            raise InventoryServiceError("At least one valid product and positive quantity is required.")
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Transfer Requested {tr.transfer_number}", f"{from_warehouse.code} → {to_warehouse.code}")
    return tr


def dispatch_approved_transfer(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    transfer: InventoryTransfer,
    serial_ids_by_line: dict[str, list[str]] | None = None,
    vehicle_number: str = "",
    driver_name: str = "",
    challan_number: str = "",
) -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if str(transfer.company_id) != ctx.company_id:
        raise InventoryServiceError("Transfer not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        tr = db.session.execute(lock_select(db.select(InventoryTransfer).filter_by(id=transfer.id, company_id=cid))).scalar_one()
        if tr.status not in ("requested", "approved"):
            raise InventoryServiceError("Only requested or approved transfers can be dispatched.")
        if tr.approval_status not in ("approved", "not_required"):
            raise InventoryServiceError("Transfer must be approved before dispatch.")
        lines = db.session.query(InventoryTransferLine).filter_by(transfer_id=tr.id, company_id=cid).all()
        if not lines:
            raise InventoryServiceError("Transfer has no line items.")

        if vehicle_number.strip():
            tr.vehicle_number = vehicle_number.strip()[:40]
        if driver_name.strip():
            tr.driver_name = driver_name.strip()[:120]
        if challan_number.strip():
            tr.challan_number = challan_number.strip()[:40]

        for line in lines:
            prod = db.session.get(CompanyProduct, line.company_product_id)
            if not prod:
                continue
            qty = Decimal(str(line.dispatched_qty))
            src_bal = _get_or_create_balance_locked(cid, tr.from_warehouse_id, prod.id)
            if src_bal.available_qty < qty:
                raise InventoryServiceError(f"Insufficient available stock for {prod.name} ({src_bal.available_qty}).")
            dst_bal = _get_or_create_balance_locked(cid, tr.to_warehouse_id, prod.id)
            sn_ids = (serial_ids_by_line or {}).get(str(line.id)) or (serial_ids_by_line or {}).get(str(prod.id)) or []
            serials = _pick_serials_locked(cid, tr.from_warehouse_id, prod, qty, sn_ids, "available")

            src_bal.on_hand_qty = Decimal(str(src_bal.on_hand_qty)) - qty
            dst_bal.in_transit_qty = Decimal(str(dst_bal.in_transit_qty)) + qty
            mv_out = InventoryMovement(
                company_id=cid,
                warehouse_id=tr.from_warehouse_id,
                company_product_id=prod.id,
                movement_type="warehouse_transfer_out",
                qty_delta=-qty,
                reference_type="inventory_transfer",
                reference_id=tr.id,
                reason=f"Two-step dispatch {tr.transfer_number} -> {tr.to_warehouse.code if tr.to_warehouse else ''}",
                actor_user_id=actor.id,
            )
            db.session.add(mv_out)
            db.session.flush()
            _consume_weighted_avg(cid, tr.from_warehouse_id, prod.id, qty, mv_out)
            for s_obj in serials:
                s_obj.status = "in_transit"
                db.session.add(InventoryTransferSerial(company_id=cid, transfer_line_id=line.id, serial_id=s_obj.id, disposition="in_transit"))
                db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_out.id, serial_id=s_obj.id))

        tr.status = "dispatched"
        tr.dispatched_by_id = actor.id
        tr.dispatched_at = datetime.now(timezone.utc)
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Dispatched {tr.transfer_number}", "Material in transit")
    return tr


def dispatch_inventory_transfer(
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
    if from_warehouse.id == to_warehouse.id or qty <= 0:
        raise InventoryServiceError("Valid distinct warehouses and positive quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        src_bal = _get_or_create_balance_locked(cid, from_warehouse.id, product.id)
        if src_bal.available_qty < qty:
            raise InventoryServiceError(f"Insufficient stock in {from_warehouse.code} ({src_bal.available_qty}).")
        dst_bal = _get_or_create_balance_locked(cid, to_warehouse.id, product.id)
        serials = _pick_serials_locked(cid, from_warehouse.id, product, qty, serial_ids, "available")

        counter = db.session.execute(lock_select(db.select(CompanyTransferCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyTransferCounter(company_id=cid, last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        tr_num = f"TRF-{counter.last_number:04d}"

        tr = InventoryTransfer(
            company_id=cid,
            transfer_number=tr_num,
            from_warehouse_id=from_warehouse.id,
            to_warehouse_id=to_warehouse.id,
            mode="two_step",
            status="dispatched",
            notes=notes.strip()[:500],
            dispatched_by_id=actor.id,
        )
        db.session.add(tr)
        db.session.flush()
        line = InventoryTransferLine(company_id=cid, transfer_id=tr.id, company_product_id=product.id, dispatched_qty=qty)
        db.session.add(line)
        db.session.flush()

        src_bal.on_hand_qty = Decimal(str(src_bal.on_hand_qty)) - qty
        dst_bal.in_transit_qty = Decimal(str(dst_bal.in_transit_qty)) + qty
        mv_out = InventoryMovement(
            company_id=cid,
            warehouse_id=from_warehouse.id,
            company_product_id=product.id,
            movement_type="warehouse_transfer_out",
            qty_delta=-qty,
            reference_type="inventory_transfer",
            reference_id=tr.id,
            reason=f"Two-step dispatch {tr_num} -> {to_warehouse.code}",
            actor_user_id=actor.id,
        )
        db.session.add(mv_out)
        db.session.flush()
        _consume_weighted_avg(cid, from_warehouse.id, product.id, qty, mv_out)
        for s_obj in serials:
            s_obj.status = "in_transit"
            db.session.add(InventoryTransferSerial(company_id=cid, transfer_line_id=line.id, serial_id=s_obj.id, disposition="in_transit"))
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_out.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Dispatched {tr.transfer_number}", f"{from_warehouse.code} → {to_warehouse.code}")
    return tr


def receive_inventory_transfer(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    transfer: InventoryTransfer,
    received_good_qty: Decimal = Decimal("0"),
    damaged_in_transit_qty: Decimal = Decimal("0"),
    damaged_serial_ids: list[str] | None = None,
    line_receipts: list[dict] | None = None,
    notes: str = "",
) -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if str(transfer.company_id) != ctx.company_id:
        raise InventoryServiceError("Transfer not found.")
    if received_good_qty < 0 or damaged_in_transit_qty < 0:
        raise InventoryServiceError("Quantities cannot be negative.")

    cid = uuid.UUID(ctx.company_id)
    dmg_id_set = {uuid.UUID(s.strip()) for s in (damaged_serial_ids or []) if s.strip()}

    with portable_atomic():
        tr = db.session.execute(lock_select(db.select(InventoryTransfer).filter_by(id=transfer.id, company_id=cid))).scalar_one()
        if tr.status != "dispatched" or tr.mode != "two_step":
            raise InventoryServiceError("Transfer is not awaiting receipt.")
        lines = db.session.query(InventoryTransferLine).filter_by(transfer_id=tr.id, company_id=cid).all()
        if not lines:
            raise InventoryServiceError("Transfer line missing.")

        receipt_map = {str(r["line_id"]): r for r in (line_receipts or []) if r.get("line_id")}
        for line in lines:
            if str(line.id) in receipt_map:
                r_row = receipt_map[str(line.id)]
                good_q = Decimal(str(r_row.get("received_good_qty") or 0))
                dmg_q = Decimal(str(r_row.get("damaged_in_transit_qty") or 0))
                line_dmg_ids = {uuid.UUID(s.strip()) for s in (r_row.get("damaged_serial_ids") or []) if s.strip()} | dmg_id_set
            elif len(lines) == 1:
                good_q = received_good_qty
                dmg_q = damaged_in_transit_qty
                line_dmg_ids = dmg_id_set
            else:
                good_q = Decimal(str(line.dispatched_qty))
                dmg_q = Decimal("0")
                line_dmg_ids = dmg_id_set

            if good_q < 0 or dmg_q < 0 or good_q + dmg_q != Decimal(str(line.dispatched_qty)):
                raise InventoryServiceError(f"Good + Damaged quantities must equal dispatched quantity ({line.dispatched_qty}).")

            prod = db.session.get(CompanyProduct, line.company_product_id)
            dst_bal = _get_or_create_balance_locked(cid, tr.to_warehouse_id, line.company_product_id)
            dst_bal.in_transit_qty = max(Decimal("0"), Decimal(str(dst_bal.in_transit_qty)) - Decimal(str(line.dispatched_qty)))
            dst_bal.on_hand_qty = Decimal(str(dst_bal.on_hand_qty)) + good_q
            dst_bal.damaged_qty = Decimal(str(dst_bal.damaged_qty)) + dmg_q

            line.received_good_qty = good_q
            line.damaged_in_transit_qty = dmg_q

            dispatch_mv = db.session.query(InventoryMovement).filter_by(
                company_id=cid, reference_type="inventory_transfer", reference_id=tr.id,
                company_product_id=line.company_product_id, movement_type="warehouse_transfer_out",
            ).first()
            dispatch_cost = db.session.query(InventoryMovementCost).filter_by(movement_id=dispatch_mv.id).first() if dispatch_mv else None
            unit_cost = Decimal(str(dispatch_cost.unit_cost_inr)) if dispatch_cost and Decimal(str(dispatch_cost.unit_cost_inr)) > 0 else None

            mv_in = None
            mv_dmg = None
            if good_q > 0:
                mv_in = InventoryMovement(
                    company_id=cid,
                    warehouse_id=tr.to_warehouse_id,
                    company_product_id=line.company_product_id,
                    movement_type="warehouse_transfer_in",
                    qty_delta=good_q,
                    reference_type="inventory_transfer",
                    reference_id=tr.id,
                    reason=f"Received {tr.transfer_number}" + (f" ({notes.strip()})" if notes.strip() else ""),
                    actor_user_id=actor.id,
                )
                db.session.add(mv_in)
                db.session.flush()
                if unit_cost is not None:
                    _update_weighted_avg(cid, tr.to_warehouse_id, line.company_product_id, good_q, unit_cost, mv_in)
            if dmg_q > 0:
                mv_dmg = InventoryMovement(
                    company_id=cid,
                    warehouse_id=tr.to_warehouse_id,
                    company_product_id=line.company_product_id,
                    movement_type="transfer_damage_in",
                    qty_delta=Decimal("0"),
                    damaged_qty_delta=dmg_q,
                    reference_type="inventory_transfer",
                    reference_id=tr.id,
                    reason=f"Damaged in transit {tr.transfer_number}",
                    actor_user_id=actor.id,
                )
                db.session.add(mv_dmg)
                db.session.flush()
                if unit_cost is not None and unit_cost > 0:
                    dmg_val = (unit_cost * dmg_q).quantize(TWO_DP, rounding=ROUND_HALF_UP)
                    db.session.add(InventoryMovementCost(company_id=cid, movement_id=mv_dmg.id, unit_cost_inr=unit_cost, total_cost_inr=dmg_val))
                    if dmg_val > 0:
                        from .accounting_svc import post_journal_in_tx

                        post_journal_in_tx(
                            cid=cid,
                            actor_user_id=actor.id,
                            entry_date=None,
                            reference_type="transfer_damage",
                            reference_id=tr.id,
                            narration=f"Transit damage {tr.transfer_number}: {dmg_q} x {prod.name if prod else ''}",
                            lines=[
                                {"account_code": "5100", "debit_inr": dmg_val, "description": f"Transit damage {tr.transfer_number}"},
                                {"account_code": "1200", "credit_inr": dmg_val, "description": f"Damaged in transit {tr.transfer_number}"},
                            ],
                        )

            tr_serials = db.session.query(InventoryTransferSerial).filter_by(transfer_line_id=line.id, company_id=cid).all()
            if prod and prod.is_serial_tracked and len(line_dmg_ids) != int(dmg_q):
                raise InventoryServiceError("Select exact damaged serial numbers matching damaged quantity.")
            for ts in tr_serials:
                s_obj = db.session.get(InventorySerialNumber, ts.serial_id)
                if not s_obj:
                    continue
                s_obj.warehouse_id = tr.to_warehouse_id
                if ts.serial_id in line_dmg_ids:
                    s_obj.status = "damaged"
                    ts.disposition = "damaged_in_transit"
                    if mv_dmg:
                        db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_dmg.id, serial_id=s_obj.id))
                else:
                    s_obj.status = "available"
                    ts.disposition = "received_good"
                    if mv_in:
                        db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_in.id, serial_id=s_obj.id))

        tr.status = "received"
        tr.received_by_id = actor.id
        tr.received_at = datetime.now(timezone.utc)
        if notes.strip():
            tr.notes = (tr.notes + " | " + notes.strip()).strip(" | ")[:500]
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Received {tr.transfer_number}", "Transfer completed")
    return tr


def cancel_inventory_transfer(*, ctx: WorkspaceAuthorizationContext, actor: User, transfer: InventoryTransfer, notes: str = "") -> InventoryTransfer:
    require_active_workspace_permission(ctx, "inventory:manage_transfers")
    if str(transfer.company_id) != ctx.company_id:
        raise InventoryServiceError("Transfer not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        tr = db.session.execute(lock_select(db.select(InventoryTransfer).filter_by(id=transfer.id, company_id=cid))).scalar_one()
        if tr.status == "requested":
            tr.status = "cancelled"
            if notes.strip():
                tr.notes = (tr.notes + " | " + notes.strip()).strip(" | ")[:500]
            return tr
        if tr.status != "dispatched":
            raise InventoryServiceError("Only requested or dispatched transfers can be cancelled.")
        lines = db.session.query(InventoryTransferLine).filter_by(transfer_id=tr.id, company_id=cid).all()
        if not lines:
            raise InventoryServiceError("Transfer line missing.")
        for line in lines:
            src_bal = _get_or_create_balance_locked(cid, tr.from_warehouse_id, line.company_product_id)
            dst_bal = _get_or_create_balance_locked(cid, tr.to_warehouse_id, line.company_product_id)
            dst_bal.in_transit_qty = max(Decimal("0"), Decimal(str(dst_bal.in_transit_qty)) - Decimal(str(line.dispatched_qty)))
            src_bal.on_hand_qty = Decimal(str(src_bal.on_hand_qty)) + Decimal(str(line.dispatched_qty))

            dispatch_mv = db.session.query(InventoryMovement).filter_by(
                company_id=cid, reference_type="inventory_transfer", reference_id=tr.id,
                company_product_id=line.company_product_id, movement_type="warehouse_transfer_out",
            ).first()
            dispatch_cost = db.session.query(InventoryMovementCost).filter_by(movement_id=dispatch_mv.id).first() if dispatch_mv else None
            unit_cost = Decimal(str(dispatch_cost.unit_cost_inr)) if dispatch_cost and Decimal(str(dispatch_cost.unit_cost_inr)) > 0 else None

            mv_cancel = InventoryMovement(
                company_id=cid,
                warehouse_id=tr.from_warehouse_id,
                company_product_id=line.company_product_id,
                movement_type="warehouse_transfer_cancel",
                qty_delta=line.dispatched_qty,
                reference_type="inventory_transfer",
                reference_id=tr.id,
                reason=f"Cancelled transfer {tr.transfer_number}" + (f": {notes.strip()}" if notes.strip() else ""),
                actor_user_id=actor.id,
            )
            db.session.add(mv_cancel)
            db.session.flush()
            if unit_cost is not None:
                _update_weighted_avg(cid, tr.from_warehouse_id, line.company_product_id, Decimal(str(line.dispatched_qty)), unit_cost, mv_cancel)

            for ts in db.session.query(InventoryTransferSerial).filter_by(transfer_line_id=line.id, company_id=cid).all():
                s_obj = db.session.get(InventorySerialNumber, ts.serial_id)
                if s_obj:
                    s_obj.status = "available"
                    s_obj.warehouse_id = tr.from_warehouse_id
                    db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv_cancel.id, serial_id=s_obj.id))
                ts.disposition = "cancelled"

        tr.status = "cancelled"
        if notes.strip():
            tr.notes = (tr.notes + " | " + notes.strip()).strip(" | ")[:500]
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Cancelled {tr.transfer_number}", "Stock restored to source")
    return tr


def record_grn_receipt(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    supplier: Supplier | None = None,
    unit_cost_inr: Decimal | None = None,
    serial_numbers: list[str] | None = None,
    reason: str = "GRN Receipt",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0:
        raise InventoryServiceError("GRN quantity must be positive.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        clean_sn = _validate_serials_in(cid, product, qty, serial_numbers or [])
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=warehouse.id,
            company_product_id=product.id,
            movement_type="grn_receipt",
            qty_delta=qty,
            reference_type="supplier" if supplier else "",
            reference_id=supplier.id if supplier else None,
            reason=reason.strip()[:500] or "GRN Receipt",
            actor_user_id=actor.id,
        )
        db.session.add(mv)
        db.session.flush()
        _update_weighted_avg(cid, warehouse.id, product.id, qty, unit_cost_inr, mv)
        if unit_cost_inr is not None and unit_cost_inr > 0:
            grn_val = (Decimal(str(qty)) * Decimal(str(unit_cost_inr))).quantize(TWO_DP, rounding=ROUND_HALF_UP)
            if grn_val > 0:
                from .accounting_svc import post_journal_in_tx

                post_journal_in_tx(
                    cid=cid,
                    actor_user_id=actor.id,
                    entry_date=None,
                    reference_type="grn",
                    reference_id=mv.id,
                    narration=f"GRN {product.name} x {qty} @ {warehouse.code}",
                    lines=[
                        {"account_code": "1200", "debit_inr": grn_val, "supplier_id": supplier.id if supplier else None, "description": f"GRN {product.name}"},
                        {"account_code": "2050", "credit_inr": grn_val, "supplier_id": supplier.id if supplier else None, "description": f"Unbilled GRN clearing {warehouse.code}"},
                    ],
                )
        for sn in clean_sn:
            s_obj = InventorySerialNumber(company_id=cid, company_product_id=product.id, warehouse_id=warehouse.id, serial_number=sn, status="available", unit_cost_inr=unit_cost_inr)
            db.session.add(s_obj)
            db.session.flush()
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"GRN: {product.name}", f"+{qty} @ {warehouse.code}")
    return mv


def record_project_material_issue(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    project: Project,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_any_active_workspace_permission(ctx, ("inventory:manage_financial_stock", "inventory:manage_transfers"))
    if qty <= 0 or str(project.company_id) != ctx.company_id:
        raise InventoryServiceError("Valid project and positive quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.available_qty < qty:
            raise InventoryServiceError(f"Insufficient available stock ({bal.available_qty}).")
        serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "available")
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=warehouse.id,
            company_product_id=product.id,
            project_id=project.id,
            movement_type="project_issue",
            qty_delta=-qty,
            reference_type="project",
            reference_id=project.id,
            reason=reason.strip()[:500] or f"Issued to {project.project_number}",
            actor_user_id=actor.id,
        )
        db.session.add(mv)
        db.session.flush()
        unit_cost = _consume_weighted_avg(cid, warehouse.id, product.id, qty, mv)
        cogs_total = (unit_cost * qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)
        if cogs_total > 0:
            from .accounting_svc import post_journal_in_tx

            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=None,
                reference_type="project_issue",
                reference_id=project.id,
                narration=f"Project issue: {qty} x {product.name} -> {project.project_number}",
                lines=[
                    {"account_code": "5000", "debit_inr": cogs_total, "project_id": project.id, "description": f"{project.project_number} material COGS"},
                    {"account_code": "1200", "credit_inr": cogs_total, "project_id": project.id, "description": f"Issued from {warehouse.code}"},
                ],
            )
        bom_res = db.session.execute(
            lock_select(
                db.select(ProjectMaterialReservation).filter_by(
                    company_id=cid, project_id=project.id, warehouse_id=warehouse.id, company_product_id=product.id
                )
            )
        ).scalar_one_or_none()
        if bom_res:
            bom_res.issued_qty = Decimal(str(bom_res.issued_qty)) + qty
            bom_res.material_cost_inr = (Decimal(str(bom_res.material_cost_inr or 0)) + cogs_total).quantize(TWO_DP)
            bom_res.status = "issued"
        for s_obj in serials:
            s_obj.status = "issued_to_project"
            s_obj.project_id = project.id
            s_obj.customer_id = project.customer_id
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Issued to {project.project_number}", f"-{qty} {product.name}")
    return mv


def record_project_material_return(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    project: Project,
    qty: Decimal,
    condition: str = "good",
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_any_active_workspace_permission(ctx, ("inventory:manage_financial_stock", "inventory:manage_transfers"))
    if qty <= 0 or condition not in ("good", "damaged") or str(project.company_id) != ctx.company_id:
        raise InventoryServiceError("Valid project, positive quantity, and return condition required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        clean_ids = [uuid.UUID(s.strip()) for s in (serial_ids or []) if s.strip()]
        serials: list[InventorySerialNumber] = []
        if product.is_serial_tracked:
            if qty != int(qty) or len(clean_ids) != int(qty):
                raise InventoryServiceError("Select exact issued serial numbers matching return quantity.")
            serials = list(
                db.session.execute(
                    lock_select(
                        db.select(InventorySerialNumber).filter(
                            InventorySerialNumber.company_id == cid,
                            InventorySerialNumber.company_product_id == product.id,
                            InventorySerialNumber.status == "issued_to_project",
                            InventorySerialNumber.id.in_(clean_ids),
                        )
                    )
                ).scalars().all()
            )
            if len(serials) != int(qty):
                raise InventoryServiceError("Selected serials are not currently issued to a project.")

        ret_total = Decimal("0.00")
        if condition == "good":
            bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
            mv = InventoryMovement(
                company_id=cid,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                project_id=project.id,
                movement_type="project_return_good",
                qty_delta=qty,
                reference_type="project",
                reference_id=project.id,
                reason=reason.strip()[:500] or f"Good return from {project.project_number}",
                actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            ret_cost = _current_unit_cost(cid, warehouse.id, product.id, serials)
            if ret_cost is not None:
                _update_weighted_avg(cid, warehouse.id, product.id, qty, ret_cost, mv)
                ret_total = (ret_cost * qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)
                if ret_total > 0:
                    from .accounting_svc import post_journal_in_tx

                    post_journal_in_tx(
                        cid=cid,
                        actor_user_id=actor.id,
                        entry_date=None,
                        reference_type="project_return_good",
                        reference_id=project.id,
                        narration=f"Project return: {qty} x {product.name} <- {project.project_number}",
                        lines=[
                            {"account_code": "1200", "debit_inr": ret_total, "project_id": project.id, "description": f"Returned to {warehouse.code}"},
                            {"account_code": "5000", "credit_inr": ret_total, "project_id": project.id, "description": f"{project.project_number} COGS credit"},
                        ],
                    )
            new_sn_status = "available"
        else:
            bal.damaged_qty = Decimal(str(bal.damaged_qty)) + qty
            mv = InventoryMovement(
                company_id=cid,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                project_id=project.id,
                movement_type="project_return_damaged",
                qty_delta=Decimal("0"),
                damaged_qty_delta=qty,
                reference_type="project",
                reference_id=project.id,
                reason=reason.strip()[:500] or f"Damaged return from {project.project_number}",
                actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            new_sn_status = "damaged"

        for s_obj in serials:
            s_obj.warehouse_id = warehouse.id
            s_obj.status = new_sn_status
            s_obj.project_id = None
            s_obj.customer_id = None
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
        bom_res = db.session.execute(
            lock_select(
                db.select(ProjectMaterialReservation).filter_by(
                    company_id=cid, project_id=project.id, warehouse_id=warehouse.id, company_product_id=product.id
                )
            )
        ).scalar_one_or_none()
        if bom_res:
            if condition == "good":
                bom_res.returned_qty = Decimal(str(bom_res.returned_qty)) + qty
                bom_res.material_cost_inr = max(Decimal("0.00"), Decimal(str(bom_res.material_cost_inr or 0)) - ret_total)
                if bom_res.returned_qty >= bom_res.issued_qty and bom_res.reserved_qty == 0:
                    bom_res.status = "returned"
            else:
                bom_res.damaged_qty = Decimal(str(bom_res.damaged_qty or 0)) + qty
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Project return ({condition})", f"+{qty} {product.name}")
    return mv


def record_supplier_return(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    product: CompanyProduct,
    supplier: Supplier,
    qty: Decimal,
    from_damaged: bool = False,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> InventoryMovement:
    require_active_workspace_permission(ctx, "inventory:manage_financial_stock")
    if qty <= 0 or not reason.strip() or str(supplier.company_id) != ctx.company_id:
        raise InventoryServiceError("Valid supplier, positive quantity, and return reason required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if from_damaged:
            if bal.damaged_qty < qty:
                raise InventoryServiceError(f"Only {bal.damaged_qty} damaged units available.")
            serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "damaged")
            bal.damaged_qty = Decimal(str(bal.damaged_qty)) - qty
            mv = InventoryMovement(
                company_id=cid,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                movement_type="supplier_return",
                qty_delta=Decimal("0"),
                damaged_qty_delta=-qty,
                reference_type="supplier",
                reference_id=supplier.id,
                reason=reason.strip()[:500],
                actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            ret_unit = _current_unit_cost(cid, warehouse.id, product.id, serials) or Decimal("0.00")
        else:
            if bal.available_qty < qty:
                raise InventoryServiceError(f"Insufficient available stock ({bal.available_qty}).")
            serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "available")
            bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
            mv = InventoryMovement(
                company_id=cid,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                movement_type="supplier_return",
                qty_delta=-qty,
                reference_type="supplier",
                reference_id=supplier.id,
                reason=reason.strip()[:500],
                actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            ret_unit = _consume_weighted_avg(cid, warehouse.id, product.id, qty, mv)

        ret_val = (ret_unit * qty).quantize(TWO_DP, rounding=ROUND_HALF_UP)
        if ret_val > 0:
            from .accounting_svc import post_journal_in_tx

            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=None,
                reference_type="supplier_return",
                reference_id=mv.id,
                narration=f"Supplier return: {qty} x {product.name} -> {supplier.name}",
                lines=[
                    {"account_code": "2000", "debit_inr": ret_val, "supplier_id": supplier.id, "description": f"Debit note {product.name}"},
                    {"account_code": "1200", "credit_inr": ret_val, "supplier_id": supplier.id, "description": f"Stock returned {warehouse.code}"},
                ],
            )
        for s_obj in serials:
            s_obj.status = "returned_to_supplier"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Returned to {supplier.name}", f"-{qty} {product.name}")
    return mv
