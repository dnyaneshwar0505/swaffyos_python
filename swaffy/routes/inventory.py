"""Inventory, Warehouses, Movements, and Serial lookup APIs blueprint."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, jsonify, redirect, render_template, request

from ..constants import CHALLAN_TYPES, RECOVERY_SOURCES, WAREHOUSE_TYPES
from ..db_utils import paginate_query, parse_page_arg, portable_atomic
from ..extensions import db
from ..models import (
    CompanyMembership,
    CompanyProduct,
    DeliveryChallan,
    DeliveryChallanSerial,
    InventoryBalance,
    InventoryDamageRecoveryRequest,
    InventoryDamageRecoveryRequestSerial,
    InventoryMovement,
    InventoryMovementCost,
    InventoryMovementSerial,
    InventorySerialNumber,
    InventoryTransfer,
    InventoryTransferLine,
    InventoryTransferSerial,
    InventoryValuation,
    JournalEntry,
    Project,
    StockAudit,
    Supplier,
    User,
    Warehouse,
    WarrantyRecord,
)
from ..security import AuthorizationError, permission_required
from ..services.inventory_svc import (
    InventoryServiceError,
    cancel_inventory_transfer,
    create_warehouse,
    dispatch_inventory_transfer,
    mark_inventory_damaged,
    receive_inventory_transfer,
    record_grn_receipt,
    record_opening_stock,
    record_project_material_issue,
    record_project_material_return,
    record_stock_adjustment_in,
    record_stock_adjustment_out,
    record_supplier_return,
    recover_damaged_inventory,
    request_damage_recovery_review,
    review_damage_recovery_request,
    set_reorder_level,
    transfer_inventory_direct,
    write_off_damaged_inventory,
)
from ..services.warehouse_ops_svc import (
    WarehouseOpsError,
    create_delivery_challan,
    create_stock_audit,
    mark_challan_delivered,
    reconcile_stock_audit,
    render_challan_pdf_bytes,
    review_inventory_transfer_approval,
)
from ..validators import parse_uuid

inventory_bp = Blueprint("inventory", __name__)


def _dec(val: str | None, default: str = "0") -> Decimal:
    try:
        return Decimal((val or default).strip())
    except (InvalidOperation, ValueError):
        return Decimal(default)


def _split_serials(raw: str | None) -> list[str]:
    if not raw:
        return []
    return [line.strip() for line in raw.replace(",", "\n").splitlines() if line.strip()]


def _process_stock_operation_post(ctx, cid: uuid.UUID) -> bool:
    action = request.form.get("action", "")
    wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
    prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("product_id")), company_id=cid).first()
    if not wh or not prod:
        raise InventoryServiceError("Select a valid warehouse and product.")
    qty = _dec(request.form.get("qty"))

    if action == "reorder_level":
        set_reorder_level(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, reorder_level=_dec(request.form.get("reorder_level")))
        flash("Reorder level updated.", "success")
    elif action == "opening_stock":
        cost_raw = (request.form.get("unit_cost_inr") or "").strip()
        record_opening_stock(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, unit_cost_inr=_dec(cost_raw) if cost_raw else None, serial_numbers=_split_serials(request.form.get("serial_numbers")), reason=request.form.get("reason") or "Opening stock")
        flash("Opening stock recorded.", "success")
    elif action == "adjust_in":
        cost_raw = (request.form.get("unit_cost_inr") or "").strip()
        record_stock_adjustment_in(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, unit_cost_inr=_dec(cost_raw) if cost_raw else None, serial_numbers=_split_serials(request.form.get("serial_numbers")), reason=request.form.get("reason") or "")
        flash("Stock adjustment in recorded.", "success")
    elif action == "adjust_out":
        record_stock_adjustment_out(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, serial_ids=request.form.getlist("serial_ids"), reason=request.form.get("reason") or "")
        flash("Stock adjustment out recorded.", "success")
    elif action == "direct_transfer":
        dst = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("to_warehouse_id")), company_id=cid).first()
        if not dst:
            raise InventoryServiceError("Select a valid destination warehouse.")
        transfer_inventory_direct(ctx=ctx, actor=g.current_user, from_warehouse=wh, to_warehouse=dst, product=prod, qty=qty, serial_ids=request.form.getlist("serial_ids"), notes=request.form.get("reason") or "")
        flash("Warehouse transfer completed.", "success")
    elif action == "mark_damaged":
        mark_inventory_damaged(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, serial_ids=request.form.getlist("serial_ids"), reason=request.form.get("reason") or "")
        flash("Stock marked damaged.", "success")
    elif action == "request_recovery":
        est_raw = (request.form.get("estimated_loss_inr") or "").strip()
        request_damage_recovery_review(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            qty=qty,
            serial_ids=request.form.getlist("serial_ids"),
            reason=request.form.get("reason") or "",
            recovery_source=request.form.get("recovery_source") or "other",
            estimated_loss_inr=_dec(est_raw) if est_raw else None,
        )
        flash("Damage recovery review requested.", "success")
    elif action == "recover_damaged":
        recover_damaged_inventory(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, serial_ids=request.form.getlist("serial_ids"), reason=request.form.get("reason") or "Recovered")
        flash("Damaged stock recovered.", "success")
    elif action == "write_off":
        write_off_damaged_inventory(ctx=ctx, actor=g.current_user, warehouse=wh, product=prod, qty=qty, serial_ids=request.form.getlist("serial_ids"), reason=request.form.get("reason") or "Written off")
        flash("Damaged stock written off.", "success")
    elif action == "grn_receipt":
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        cost_raw = (request.form.get("unit_cost_inr") or "").strip()
        record_grn_receipt(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            qty=qty,
            supplier=sup,
            unit_cost_inr=_dec(cost_raw) if cost_raw else None,
            serial_numbers=_split_serials(request.form.get("serial_numbers")),
            reason=request.form.get("reason") or "GRN Receipt",
        )
        flash("GRN stock receipt recorded.", "success")
    elif action == "project_issue":
        proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
        if not proj:
            raise InventoryServiceError("Select a valid project.")
        record_project_material_issue(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            project=proj,
            qty=qty,
            serial_ids=request.form.getlist("serial_ids"),
            reason=request.form.get("reason") or "",
        )
        flash(f"Material issued to {proj.project_number}.", "success")
    elif action in ("project_return_good", "project_return_damaged"):
        proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
        if not proj:
            raise InventoryServiceError("Select a valid project.")
        cond = "good" if action == "project_return_good" else "damaged"
        record_project_material_return(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            project=proj,
            qty=qty,
            condition=cond,
            serial_ids=request.form.getlist("serial_ids"),
            reason=request.form.get("reason") or "",
        )
        flash(f"Project material return ({cond}) recorded.", "success")
    elif action in ("supplier_return", "supplier_return_damaged"):
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        if not sup:
            raise InventoryServiceError("Select a valid supplier.")
        record_supplier_return(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            supplier=sup,
            qty=qty,
            from_damaged=(action == "supplier_return_damaged"),
            serial_ids=request.form.getlist("serial_ids"),
            reason=request.form.get("reason") or "",
        )
        flash(f"Returned stock to {sup.name}.", "success")
    return True


def _shared_inventory_refs(ctx, cid: uuid.UUID) -> dict:
    return {
        "warehouses": db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        "products": db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        "suppliers": db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all(),
        "projects": db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        "recovery_sources": RECOVERY_SOURCES,
        "pending_damage_count": db.session.query(InventoryDamageRecoveryRequest).filter_by(company_id=cid, status="pending").count(),
        "dispatched_transfer_count": db.session.query(InventoryTransfer).filter_by(company_id=cid, status="dispatched", mode="two_step").count(),
        "can_financial": ctx.has("inventory:manage_financial_stock"),
        "can_transfers": ctx.has("inventory:manage_transfers"),
        "can_damage": ctx.has("inventory:manage_damage"),
        "can_reorder": ctx.has("inventory:manage_reorder_levels"),
    }


@inventory_bp.route("/inventory", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_overview():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)

    if request.method == "POST":
        try:
            _process_stock_operation_post(ctx, cid)
            return redirect("/inventory")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    wh_filter = parse_uuid(request.args.get("warehouse_id"))
    q_filter = (request.args.get("q") or "").strip()
    bal_q = (
        db.session.query(InventoryBalance)
        .join(CompanyProduct, InventoryBalance.company_product_id == CompanyProduct.id)
        .filter(InventoryBalance.company_id == cid)
    )
    if wh_filter:
        bal_q = bal_q.filter(InventoryBalance.warehouse_id == wh_filter)
    if q_filter:
        like = f"%{q_filter}%"
        bal_q = bal_q.filter(CompanyProduct.name.ilike(like) | CompanyProduct.sku.ilike(like))
    balances = bal_q.all()
    valuations = {
        (v.warehouse_id, v.company_product_id): v
        for v in db.session.query(InventoryValuation).filter_by(company_id=cid).all()
    }
    total_val = sum((Decimal(str(v.total_stock_value_inr or 0)) for v in valuations.values()), Decimal("0.00"))
    low_stock_count = sum(1 for b in balances if b.reorder_level > 0 and b.on_hand_qty <= b.reorder_level)
    total_available_qty = sum((Decimal(str(b.available_qty or 0)) for b in balances), Decimal("0"))
    total_reserved_qty = sum((Decimal(str(b.reserved_qty or 0)) for b in balances), Decimal("0"))
    total_damaged_qty = sum((Decimal(str(b.damaged_qty or 0)) for b in balances), Decimal("0"))

    return render_template(
        "inventory/overview.html",
        active_nav="inventory",
        page_title="Stock & Valuations",
        balances=balances,
        valuations=valuations,
        total_stock_value_inr=total_val,
        low_stock_count=low_stock_count,
        total_available_qty=total_available_qty,
        total_reserved_qty=total_reserved_qty,
        total_damaged_qty=total_damaged_qty,
        wh_filter=str(wh_filter) if wh_filter else "",
        q_filter=q_filter,
        **_shared_inventory_refs(ctx, cid),
    )


@inventory_bp.route("/inventory/operations", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_operations():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)

    if request.method == "POST":
        try:
            _process_stock_operation_post(ctx, cid)
            return redirect("/inventory/operations")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    recent_movements = (
        db.session.query(InventoryMovement)
        .filter_by(company_id=cid)
        .order_by(InventoryMovement.created_at.desc())
        .limit(15)
        .all()
    )
    cost_map = {
        mc.movement_id: mc
        for mc in db.session.query(InventoryMovementCost)
        .filter(InventoryMovementCost.movement_id.in_([m.id for m in recent_movements]))
        .all()
    } if recent_movements else {}

    return render_template(
        "inventory/operations.html",
        active_nav="inv_operations",
        page_title="Stock Operations Console",
        recent_movements=recent_movements,
        cost_map=cost_map,
        preselected_action=(request.args.get("action") or "").strip(),
        **_shared_inventory_refs(ctx, cid),
    )


@inventory_bp.route("/inventory/transfers", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_transfers():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_transfers = ctx.has("inventory:manage_transfers")

    if request.method == "POST":
        if not can_transfers:
            flash("Missing inventory:manage_transfers permission.", "danger")
            return redirect("/inventory/transfers")
        action = request.form.get("action", "")
        try:
            if action == "dispatch":
                src = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                dst = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("to_warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("product_id")), company_id=cid).first()
                if not src or not dst or not prod:
                    raise InventoryServiceError("Select valid source, destination, and product.")
                tr = dispatch_inventory_transfer(
                    ctx=ctx,
                    actor=g.current_user,
                    from_warehouse=src,
                    to_warehouse=dst,
                    product=prod,
                    qty=_dec(request.form.get("qty")),
                    serial_ids=request.form.getlist("serial_ids"),
                    notes=request.form.get("notes") or "",
                )
                with portable_atomic():
                    tr.vehicle_number = (request.form.get("vehicle_number") or "").strip()[:40]
                    tr.driver_name = (request.form.get("driver_name") or "").strip()[:120]
                    tr.challan_number = (request.form.get("challan_number") or "").strip()[:40]
                flash(f"Dispatched {tr.transfer_number}.", "success")
            elif action == "approve_transfer":
                tr = db.session.query(InventoryTransfer).filter_by(id=parse_uuid(request.form.get("transfer_id")), company_id=cid).first()
                if not tr:
                    raise InventoryServiceError("Transfer not found.")
                review_inventory_transfer_approval(ctx=ctx, actor=g.current_user, transfer=tr, decision=request.form.get("decision") or "approved")
                flash(f"Transfer {tr.transfer_number} {tr.approval_status}.", "success")
            elif action == "receive":
                tr = db.session.query(InventoryTransfer).filter_by(id=parse_uuid(request.form.get("transfer_id")), company_id=cid).first()
                if not tr:
                    raise InventoryServiceError("Transfer not found.")
                receive_inventory_transfer(
                    ctx=ctx,
                    actor=g.current_user,
                    transfer=tr,
                    received_good_qty=_dec(request.form.get("received_good_qty")),
                    damaged_in_transit_qty=_dec(request.form.get("damaged_in_transit_qty")),
                    damaged_serial_ids=request.form.getlist("damaged_serial_ids"),
                    notes=request.form.get("notes") or "",
                )
                flash(f"Transfer {tr.transfer_number} received.", "success")
            elif action == "cancel":
                tr = db.session.query(InventoryTransfer).filter_by(id=parse_uuid(request.form.get("transfer_id")), company_id=cid).first()
                if not tr:
                    raise InventoryServiceError("Transfer not found.")
                cancel_inventory_transfer(
                    ctx=ctx,
                    actor=g.current_user,
                    transfer=tr,
                    notes=request.form.get("notes") or "",
                )
                flash(f"Transfer {tr.transfer_number} cancelled.", "info")
            return redirect("/inventory/transfers")
        except (AuthorizationError, InventoryServiceError, WarehouseOpsError) as exc:
            flash(str(exc), "danger")

    transfers = db.session.query(InventoryTransfer).filter_by(company_id=cid).order_by(InventoryTransfer.dispatched_at.desc()).limit(50).all()
    t_ids = [t.id for t in transfers]
    lines = db.session.query(InventoryTransferLine).filter(InventoryTransferLine.transfer_id.in_(t_ids)).all() if t_ids else []
    products_map = {p.id: p for p in db.session.query(CompanyProduct).filter_by(company_id=cid).all()}
    lines_by_transfer: dict[uuid.UUID, list[InventoryTransferLine]] = {}
    line_ids = []
    for ln in lines:
        lines_by_transfer.setdefault(ln.transfer_id, []).append(ln)
        line_ids.append(ln.id)
    tr_serial_rows = db.session.query(InventoryTransferSerial, InventorySerialNumber).join(
        InventorySerialNumber, InventoryTransferSerial.serial_id == InventorySerialNumber.id
    ).filter(InventoryTransferSerial.transfer_line_id.in_(line_ids)).all() if line_ids else []
    serials_by_line: dict[uuid.UUID, list[tuple[InventoryTransferSerial, InventorySerialNumber]]] = {}
    for ts, sn in tr_serial_rows:
        serials_by_line.setdefault(ts.transfer_line_id, []).append((ts, sn))

    return render_template(
        "inventory/transfers.html",
        active_nav="inventory",
        page_title="Warehouse Transfers",
        transfers=transfers,
        lines_by_transfer=lines_by_transfer,
        serials_by_line=serials_by_line,
        products_map=products_map,
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        can_transfers=can_transfers,
        can_approve=ctx.has_any(("inventory:manage_financial_stock", "inventory:manage_warehouses")),
    )


@inventory_bp.route("/inventory/damage", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_damage_queue():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_financial = ctx.has("inventory:manage_financial_stock")
    can_damage = ctx.has("inventory:manage_damage")

    if request.method == "POST":
        req_id = parse_uuid(request.form.get("request_id"))
        req_obj = db.session.query(InventoryDamageRecoveryRequest).filter_by(id=req_id, company_id=cid).first() if req_id else None
        try:
            if not req_obj:
                raise InventoryServiceError("Recovery request not found.")
            rec_amt = _dec(request.form.get("recovered_amount_inr")) if request.form.get("recovered_amount_inr") else None
            wo_amt = _dec(request.form.get("write_off_amount_inr")) if request.form.get("write_off_amount_inr") else None
            review_damage_recovery_request(
                ctx=ctx,
                actor=g.current_user,
                request_obj=req_obj,
                decision=request.form.get("decision") or "",
                review_notes=request.form.get("review_notes") or "",
                recovered_amount_inr=rec_amt,
                write_off_amount_inr=wo_amt,
            )
            flash(f"Recovery request {req_obj.status}.", "success")
            return redirect("/inventory/damage")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    reqs = db.session.query(InventoryDamageRecoveryRequest).filter_by(company_id=cid).order_by(InventoryDamageRecoveryRequest.created_at.desc()).limit(50).all()
    r_ids = [r.id for r in reqs]
    sn_rows = db.session.query(InventoryDamageRecoveryRequestSerial, InventorySerialNumber).join(
        InventorySerialNumber, InventoryDamageRecoveryRequestSerial.serial_id == InventorySerialNumber.id
    ).filter(InventoryDamageRecoveryRequestSerial.recovery_request_id.in_(r_ids)).all() if r_ids else []
    serials_by_req: dict[uuid.UUID, list[InventorySerialNumber]] = {}
    for link, sn in sn_rows:
        serials_by_req.setdefault(link.recovery_request_id, []).append(sn)

    total_est_loss = sum((Decimal(str(r.estimated_loss_inr or 0)) for r in reqs), Decimal("0.00"))
    total_recovered = sum((Decimal(str(r.recovered_amount_inr or 0)) for r in reqs), Decimal("0.00"))
    total_written_off = sum((Decimal(str(r.write_off_amount_inr or 0)) for r in reqs), Decimal("0.00"))
    pending_count = sum(1 for r in reqs if r.status == "pending")

    return render_template(
        "inventory/damage.html",
        active_nav="inventory",
        page_title="Damage & Recovery Queue",
        requests=reqs,
        serials_by_req=serials_by_req,
        warehouses_map={w.id: w for w in db.session.query(Warehouse).filter_by(company_id=cid).all()},
        products_map={p.id: p for p in db.session.query(CompanyProduct).filter_by(company_id=cid).all()},
        can_financial=can_financial,
        can_damage=can_damage,
        recovery_sources=RECOVERY_SOURCES,
        analytics={
            "pending_count": pending_count,
            "estimated_loss_inr": total_est_loss,
            "recovered_inr": total_recovered,
            "written_off_inr": total_written_off,
        },
    )


@inventory_bp.get("/inventory/damage/<req_id>")
@permission_required("inventory:read_balances")
def inventory_damage_detail(req_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    rid = parse_uuid(req_id)
    req_obj = db.session.query(InventoryDamageRecoveryRequest).filter_by(id=rid, company_id=cid).first() if rid else None
    if not req_obj:
        flash("Damage recovery request not found.", "danger")
        return redirect("/inventory/damage")
    sn_rows = db.session.query(InventorySerialNumber).join(
        InventoryDamageRecoveryRequestSerial, InventoryDamageRecoveryRequestSerial.serial_id == InventorySerialNumber.id
    ).filter(InventoryDamageRecoveryRequestSerial.recovery_request_id == req_obj.id).all()
    journal_obj = db.session.get(JournalEntry, req_obj.finance_journal_id) if req_obj.finance_journal_id else None
    return render_template(
        "inventory/damage_detail.html",
        active_nav="inventory",
        page_title=f"Damage Request {str(req_obj.id)[:8]}",
        req=req_obj,
        warehouse=db.session.get(Warehouse, req_obj.warehouse_id),
        product=db.session.get(CompanyProduct, req_obj.company_product_id),
        serials=sn_rows,
        requested_by=db.session.get(User, req_obj.requested_by_id) if req_obj.requested_by_id else None,
        reviewed_by=db.session.get(User, req_obj.reviewed_by_id) if req_obj.reviewed_by_id else None,
        journal_obj=journal_obj,
        can_financial=g.workspace_ctx.has("inventory:manage_financial_stock"),
    )


@inventory_bp.get("/inventory/movements")
@permission_required("inventory:read_balances")
def inventory_movements():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    wh_filter = parse_uuid(request.args.get("warehouse_id"))
    mv_type = (request.args.get("movement_type") or "").strip()
    q = db.session.query(InventoryMovement).filter_by(company_id=cid)
    if wh_filter:
        q = q.filter(InventoryMovement.warehouse_id == wh_filter)
    if mv_type:
        q = q.filter(InventoryMovement.movement_type == mv_type)
    pg = paginate_query(q.order_by(InventoryMovement.created_at.desc()), page=parse_page_arg(request.args.get("page")))
    mv_ids = [m.id for m in pg.items]
    cost_map = {
        c.movement_id: c
        for c in (db.session.query(InventoryMovementCost).filter(InventoryMovementCost.movement_id.in_(mv_ids)).all() if mv_ids else [])
    }
    actor_ids = {m.actor_user_id for m in pg.items if m.actor_user_id}
    users_map = {
        u.id: u
        for u in (db.session.query(User).filter(User.id.in_(actor_ids)).all() if actor_ids else [])
    }
    return render_template(
        "inventory/movements.html",
        active_nav="inventory",
        page_title="Stock Movements",
        movements=pg.items,
        pagination=pg,
        cost_map=cost_map,
        users_map=users_map,
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.name).all(),
        wh_filter=str(wh_filter) if wh_filter else "",
        mv_type=mv_type,
    )


@inventory_bp.route("/inventory/warehouses", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def warehouses_list():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("inventory:manage_warehouses")
    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/inventory/warehouses")
        action = request.form.get("action", "create_warehouse")
        try:
            if action == "assign_manager":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not wh:
                    raise InventoryServiceError("Warehouse not found.")
                with portable_atomic():
                    wh.manager_user_id = parse_uuid(request.form.get("manager_user_id"))
                flash("Warehouse manager updated.", "success")
                return redirect("/inventory/warehouses")
            wh = create_warehouse(
                ctx=ctx,
                actor=g.current_user,
                code=request.form.get("code") or "",
                name=request.form.get("name") or "",
                warehouse_type=request.form.get("warehouse_type") or "main",
                city=request.form.get("city") or "",
                state=request.form.get("state") or "",
                pin_code=request.form.get("pin_code") or "",
                address=request.form.get("address") or "",
                is_default=request.form.get("is_default") == "on",
            )
            mgr_id = parse_uuid(request.form.get("manager_user_id"))
            if mgr_id:
                with portable_atomic():
                    wh.manager_user_id = mgr_id
            flash("Warehouse created.", "success")
            return redirect("/inventory/warehouses")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    company_users = db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()
    return render_template(
        "inventory/warehouses.html",
        active_nav="inventory",
        page_title="Warehouses",
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        warehouse_types=WAREHOUSE_TYPES,
        company_users=company_users,
        users_map={u.id: u for u in company_users},
        can_manage=can_manage,
    )


@inventory_bp.route("/inventory/audits", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_audits():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_audit = ctx.has_any(("inventory:audit", "inventory:manage_warehouses", "inventory:manage_financial_stock"))
    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "create_audit":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not wh:
                    raise WarehouseOpsError("Select a valid warehouse.")
                audit = create_stock_audit(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    audit_date=date.fromisoformat(request.form["audit_date"]) if request.form.get("audit_date") else None,
                    notes=request.form.get("notes") or "",
                )
                flash(f"Stock audit {audit.audit_number} started.", "success")
            elif action == "reconcile_audit":
                audit = db.session.query(StockAudit).filter_by(id=parse_uuid(request.form.get("audit_id")), company_id=cid).first()
                if not audit:
                    raise WarehouseOpsError("Audit not found.")
                counts: dict[str, Decimal] = {}
                for k, v in request.form.items():
                    if k.startswith("count_"):
                        counts[k[len("count_") :]] = _dec(v)
                reconcile_stock_audit(ctx=ctx, actor=g.current_user, audit=audit, counts_by_line_id=counts)
                flash(f"Audit {audit.audit_number} reconciled.", "success")
            return redirect("/inventory/audits")
        except (AuthorizationError, WarehouseOpsError, ValueError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "inventory/audits.html",
        active_nav="inventory",
        page_title="Physical Stock Audits",
        audits=db.session.query(StockAudit).filter_by(company_id=cid).order_by(StockAudit.created_at.desc()).limit(25).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.name).all(),
        can_audit=can_audit,
    )


@inventory_bp.route("/inventory/challans", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def inventory_challans():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("inventory:manage_transfers", "inventory:manage_warehouses"))
    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "create_challan":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not wh:
                    raise WarehouseOpsError("Select a valid warehouse.")
                prod_ids = request.form.getlist("company_product_id")
                qtys = request.form.getlist("qty")
                serial_blocks = request.form.getlist("serials")
                sn_id_pick = request.form.getlist("serial_ids")
                dc_items = []
                for idx, pid_raw in enumerate(prod_ids):
                    prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(pid_raw), company_id=cid).first()
                    if not prod:
                        continue
                    q_val = _dec(qtys[idx] if idx < len(qtys) else "0")
                    if q_val <= 0:
                        continue
                    raw_sn = serial_blocks[idx] if idx < len(serial_blocks) else ""
                    dc_items.append(
                        {
                            "company_product_id": prod.id,
                            "qty": q_val,
                            "serials": _split_serials(raw_sn),
                            "serial_ids": sn_id_pick if idx == 0 else [],
                        }
                    )
                if not dc_items:
                    raise WarehouseOpsError("Select valid product and positive quantity.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                dc = create_delivery_challan(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    challan_type=request.form.get("challan_type") or "project_dispatch",
                    items=dc_items,
                    project=proj,
                    recipient_name=request.form.get("recipient_name") or "",
                    delivery_address=request.form.get("delivery_address") or "",
                    vehicle_number=request.form.get("vehicle_number") or "",
                    transporter_name=request.form.get("transporter_name") or "",
                    driver_phone=request.form.get("driver_phone") or "",
                    deduct_stock=(request.form.get("deduct_stock") == "on"),
                    notes=request.form.get("notes") or "",
                )
                flash(f"Delivery Challan {dc.challan_number} created.", "success")
            elif action == "mark_delivered":
                dc = db.session.query(DeliveryChallan).filter_by(id=parse_uuid(request.form.get("challan_id")), company_id=cid).first()
                if not dc:
                    raise WarehouseOpsError("Challan not found.")
                mark_challan_delivered(ctx=ctx, challan=dc, received_by_name=request.form.get("received_by_name") or "")
                flash(f"Challan {dc.challan_number} marked delivered.", "success")
            return redirect("/inventory/challans")
        except (AuthorizationError, WarehouseOpsError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "inventory/challans.html",
        active_nav="inventory",
        page_title="Delivery Challans & Dispatch",
        challans=db.session.query(DeliveryChallan).filter_by(company_id=cid).order_by(DeliveryChallan.created_at.desc()).limit(30).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(40).all(),
        challan_types=CHALLAN_TYPES,
        can_manage=can_manage,
    )


@inventory_bp.get("/api/inventory/challans/<challan_id>/pdf")
@permission_required("inventory:read_balances")
def download_challan_pdf(challan_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    did = parse_uuid(challan_id)
    dc = db.session.query(DeliveryChallan).filter_by(id=did, company_id=cid).first() if did else None
    if not dc:
        return Response("Delivery challan not found.", status=404)
    resp = Response(render_challan_pdf_bytes(dc), mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="{dc.challan_number}.pdf"'
    return resp


@inventory_bp.get("/api/inventory/serial-lookup")
@permission_required("inventory:read_balances")
def serial_lookup_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    q = (request.args.get("q") or "").strip()
    if not q:
        return jsonify({"results": []})
    rows = (
        db.session.query(InventorySerialNumber, CompanyProduct, Warehouse)
        .join(CompanyProduct, InventorySerialNumber.company_product_id == CompanyProduct.id)
        .join(Warehouse, InventorySerialNumber.warehouse_id == Warehouse.id)
        .filter(InventorySerialNumber.company_id == cid, InventorySerialNumber.serial_number.ilike(f"%{q}%"))
        .limit(20)
        .all()
    )
    return jsonify(
        {
            "results": [
                {
                    "id": str(sn.id),
                    "serial_number": sn.serial_number,
                    "status": sn.status,
                    "product": prod.name,
                    "warehouse": f"{wh.code} — {wh.name}",
                }
                for sn, prod, wh in rows
            ]
        }
    )


@inventory_bp.get("/api/inventory/available-serials")
@inventory_bp.get("/api/inventory/damage/usable-serials")
@permission_required("inventory:read_balances")
def available_serials_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    wh_id = parse_uuid(request.args.get("warehouseId"))
    prod_id = parse_uuid(request.args.get("productId"))
    if not wh_id or not prod_id:
        return jsonify({"serials": []})
    rows = db.session.query(InventorySerialNumber).filter_by(
        company_id=cid, warehouse_id=wh_id, company_product_id=prod_id, status="available"
    ).order_by(InventorySerialNumber.serial_number).limit(200).all()
    return jsonify({"serials": [{"id": str(r.id), "serial_number": r.serial_number, "status": r.status} for r in rows]})


@inventory_bp.get("/api/inventory/damage/damaged-serials")
@permission_required("inventory:read_balances")
def damaged_serials_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    wh_id = parse_uuid(request.args.get("warehouseId"))
    prod_id = parse_uuid(request.args.get("productId"))
    if not wh_id or not prod_id:
        return jsonify({"serials": []})
    rows = db.session.query(InventorySerialNumber).filter_by(
        company_id=cid, warehouse_id=wh_id, company_product_id=prod_id, status="damaged"
    ).order_by(InventorySerialNumber.serial_number).limit(200).all()
    return jsonify({"serials": [{"id": str(r.id), "serial_number": r.serial_number, "status": r.status} for r in rows]})


@inventory_bp.get("/api/inventory/opening-stock-eligibility")
@permission_required("inventory:read_balances")
def opening_stock_eligibility_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    wh_id = parse_uuid(request.args.get("warehouseId"))
    prod_id = parse_uuid(request.args.get("productId"))
    if not wh_id or not prod_id:
        return jsonify({"eligible": False})
    exists = db.session.query(InventoryMovement).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id).first() is not None
    return jsonify({"eligible": not exists})


@inventory_bp.get("/api/inventory/issued-serials")
@permission_required("inventory:read_balances")
def issued_serials_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    prod_id = parse_uuid(request.args.get("productId"))
    if not prod_id:
        return jsonify({"serials": []})
    rows = db.session.query(InventorySerialNumber).filter_by(
        company_id=cid, company_product_id=prod_id, status="issued_to_project"
    ).order_by(InventorySerialNumber.serial_number).limit(200).all()
    return jsonify({"serials": [{"id": str(r.id), "serial_number": r.serial_number, "status": r.status} for r in rows]})


@inventory_bp.get("/inventory/serials/<serial_id>")
@permission_required("inventory:read_balances")
def inventory_serial_detail(serial_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    sid = parse_uuid(serial_id)
    sn = db.session.query(InventorySerialNumber).filter_by(id=sid, company_id=cid).first() if sid else None
    if not sn:
        flash("Serial number not found.", "danger")
        return redirect("/inventory")
    mv_rows = (
        db.session.query(InventoryMovement)
        .join(InventoryMovementSerial, InventoryMovementSerial.movement_id == InventoryMovement.id)
        .filter(InventoryMovementSerial.serial_id == sn.id, InventoryMovement.company_id == cid)
        .order_by(InventoryMovement.created_at.desc())
        .all()
    )
    dmg_reqs = (
        db.session.query(InventoryDamageRecoveryRequest)
        .join(InventoryDamageRecoveryRequestSerial, InventoryDamageRecoveryRequestSerial.recovery_request_id == InventoryDamageRecoveryRequest.id)
        .filter(InventoryDamageRecoveryRequestSerial.serial_id == sn.id, InventoryDamageRecoveryRequest.company_id == cid)
        .all()
    )
    warranties = (
        db.session.query(WarrantyRecord)
        .filter_by(company_id=cid, serial_number=sn.serial_number)
        .all()
    )
    return render_template(
        "inventory/serial_detail.html",
        active_nav="inventory",
        page_title=f"Serial {sn.serial_number}",
        serial=sn,
        product=db.session.get(CompanyProduct, sn.company_product_id),
        warehouse=db.session.get(Warehouse, sn.warehouse_id),
        movements=mv_rows,
        damage_requests=dmg_reqs,
        warranties=warranties,
    )
