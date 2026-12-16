"""Inventory, Warehouses, Movements, and Serial lookup APIs blueprint."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, jsonify, redirect, render_template, request

from ..constants import (
    CHALLAN_TYPES,
    MOVEMENT_TYPE_LABELS,
    PRODUCT_CATEGORIES,
    PRODUCT_UNITS,
    RECOVERY_SOURCES,
    SERIAL_STATUSES,
    WAREHOUSE_TYPES,
)
from ..db_utils import paginate_query, parse_page_arg, portable_atomic
from ..extensions import db
from ..models import (
    CompanyMembership,
    CompanyProduct,
    Customer,
    DeliveryChallan,
    DeliveryChallanSerial,
    GoodsReceiptNote,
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
    ProjectMaterialReservation,
    SalesOrder,
    StockAudit,
    Supplier,
    User,
    Warehouse,
    WarrantyRecord,
)
from ..security import AuthorizationError, any_permission_required, permission_required
from ..services.inventory_reports_svc import (
    REPORT_DEFINITIONS,
    build_inventory_report,
    compute_inventory_alerts,
    report_to_csv_bytes,
)
from ..services.inventory_svc import (
    InventoryServiceError,
    cancel_inventory_transfer,
    create_warehouse,
    dispatch_approved_transfer,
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
    submit_transfer_request,
    transfer_inventory_direct,
    update_warehouse,
    write_off_damaged_inventory,
)
from ..services.service_svc import ServiceModuleError, create_warranty
from ..services.warehouse_ops_svc import (
    WarehouseOpsError,
    create_delivery_challan,
    create_stock_audit,
    issue_reserved_project_material,
    mark_challan_delivered,
    mark_project_material_installed,
    reconcile_stock_audit,
    record_project_material_damage,
    release_project_reservation,
    render_challan_pdf_bytes,
    reserve_project_material,
    review_inventory_transfer_approval,
    sync_project_bom_from_quotation,
    sync_project_bom_from_sales_order,
    upsert_project_material_requirement,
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
        min_raw = (request.form.get("min_stock_level") or "").strip()
        max_raw = (request.form.get("max_stock_level") or "").strip()
        sugg_raw = (request.form.get("suggested_reorder_qty") or "").strip()
        set_reorder_level(
            ctx=ctx,
            actor=g.current_user,
            warehouse=wh,
            product=prod,
            reorder_level=_dec(request.form.get("reorder_level")),
            min_stock_level=_dec(min_raw) if min_raw else None,
            max_stock_level=_dec(max_raw) if max_raw else None,
            suggested_reorder_qty=_dec(sugg_raw) if sugg_raw else None,
            preferred_supplier_id=parse_uuid(request.form.get("preferred_supplier_id")),
            bin_location=request.form.get("bin_location"),
        )
        flash("Reorder & threshold levels updated.", "success")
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
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    return {
        "warehouses": db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        "products": db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        "suppliers": db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all(),
        "projects": db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        "recovery_sources": RECOVERY_SOURCES,
        "pending_damage_count": db.session.query(InventoryDamageRecoveryRequest).filter_by(company_id=cid, status="pending").count(),
        "dispatched_transfer_count": db.session.query(InventoryTransfer).filter_by(company_id=cid, status="dispatched", mode="two_step").count(),
        "can_financial": ctx.has("inventory:manage_financial_stock"),
        "can_view_cost": can_view_cost,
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
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    valuations = (
        {
            (v.warehouse_id, v.company_product_id): v
            for v in db.session.query(InventoryValuation).filter_by(company_id=cid).all()
        }
        if can_view_cost
        else {}
    )
    total_val = sum((Decimal(str(v.total_stock_value_inr or 0)) for v in valuations.values()), Decimal("0.00"))
    alerts = compute_inventory_alerts(cid)
    low_stock_count = len(alerts["out_of_stock"]) + len(alerts["below_reorder"])
    total_available_qty = sum((Decimal(str(b.available_qty or 0)) for b in balances), Decimal("0"))
    total_reserved_qty = sum((Decimal(str(b.reserved_qty or 0)) for b in balances), Decimal("0"))
    total_damaged_qty = sum((Decimal(str(b.damaged_qty or 0)) for b in balances), Decimal("0"))

    return render_template(
        "inventory/overview.html",
        active_nav="inventory",
        page_title="Inventory Overview",
        balances=balances,
        valuations=valuations,
        total_stock_value_inr=total_val,
        low_stock_count=low_stock_count,
        alerts=alerts,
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
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    cost_map = (
        {
            mc.movement_id: mc
            for mc in db.session.query(InventoryMovementCost)
            .filter(InventoryMovementCost.movement_id.in_([m.id for m in recent_movements]))
            .all()
        }
        if (recent_movements and can_view_cost)
        else {}
    )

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
            if action == "request_transfer":
                src = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                dst = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("to_warehouse_id")), company_id=cid).first()
                if not src or not dst:
                    raise InventoryServiceError("Select valid source and destination warehouses.")
                prod_ids = request.form.getlist("company_product_id") or request.form.getlist("product_id")
                qtys = request.form.getlist("qty")
                items = []
                for idx, pid_raw in enumerate(prod_ids):
                    pid = parse_uuid(pid_raw)
                    if not pid:
                        continue
                    items.append({"company_product_id": pid, "qty": _dec(qtys[idx] if idx < len(qtys) else "0")})
                tr = submit_transfer_request(
                    ctx=ctx,
                    actor=g.current_user,
                    from_warehouse=src,
                    to_warehouse=dst,
                    items=items,
                    require_approval=(request.form.get("require_approval", "on") == "on"),
                    vehicle_number=request.form.get("vehicle_number") or "",
                    driver_name=request.form.get("driver_name") or "",
                    challan_number=request.form.get("challan_number") or "",
                    notes=request.form.get("notes") or "",
                )
                flash(f"Transfer request {tr.transfer_number} submitted.", "success")
            elif action == "dispatch_requested":
                tr = db.session.query(InventoryTransfer).filter_by(id=parse_uuid(request.form.get("transfer_id")), company_id=cid).first()
                if not tr:
                    raise InventoryServiceError("Transfer not found.")
                serial_map: dict[str, list[str]] = {}
                for k in request.form:
                    if k.startswith("serial_ids_"):
                        line_key = k[len("serial_ids_"):]
                        serial_map[line_key] = request.form.getlist(k)
                dispatch_approved_transfer(
                    ctx=ctx,
                    actor=g.current_user,
                    transfer=tr,
                    serial_ids_by_line=serial_map,
                    vehicle_number=request.form.get("vehicle_number") or "",
                    driver_name=request.form.get("driver_name") or "",
                    challan_number=request.form.get("challan_number") or "",
                )
                flash(f"Dispatched {tr.transfer_number}.", "success")
            elif action == "dispatch":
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
        active_nav="transfers",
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
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    wh_filter = parse_uuid(request.args.get("warehouse_id"))
    prod_filter = parse_uuid(request.args.get("product_id"))
    proj_filter = parse_uuid(request.args.get("project_id"))
    mv_type = (request.args.get("movement_type") or "").strip()
    date_from_raw = (request.args.get("date_from") or "").strip()
    date_to_raw = (request.args.get("date_to") or "").strip()

    q = db.session.query(InventoryMovement).filter_by(company_id=cid)
    if wh_filter:
        q = q.filter(InventoryMovement.warehouse_id == wh_filter)
    if prod_filter:
        q = q.filter(InventoryMovement.company_product_id == prod_filter)
    if proj_filter:
        q = q.filter(InventoryMovement.project_id == proj_filter)
    if mv_type:
        q = q.filter(InventoryMovement.movement_type == mv_type)
    try:
        if date_from_raw:
            d_from = date.fromisoformat(date_from_raw)
            q = q.filter(InventoryMovement.created_at >= datetime.combine(d_from, datetime.min.time(), tzinfo=timezone.utc))
        if date_to_raw:
            d_to = date.fromisoformat(date_to_raw)
            q = q.filter(InventoryMovement.created_at <= datetime.combine(d_to, datetime.max.time(), tzinfo=timezone.utc))
    except ValueError:
        pass

    pg = paginate_query(q.order_by(InventoryMovement.created_at.desc()), page=parse_page_arg(request.args.get("page")))
    mv_ids = [m.id for m in pg.items]
    cost_map = (
        {
            c.movement_id: c
            for c in db.session.query(InventoryMovementCost).filter(InventoryMovementCost.movement_id.in_(mv_ids)).all()
        }
        if (mv_ids and can_view_cost)
        else {}
    )
    actor_ids = {m.actor_user_id for m in pg.items if m.actor_user_id}
    users_map = {
        u.id: u
        for u in (db.session.query(User).filter(User.id.in_(actor_ids)).all() if actor_ids else [])
    }
    proj_ids = {m.project_id for m in pg.items if m.project_id}
    projects_map = {
        p.id: p
        for p in (db.session.query(Project).filter(Project.id.in_(proj_ids)).all() if proj_ids else [])
    }
    return render_template(
        "inventory/movements.html",
        active_nav="movements",
        page_title="Stock Movements",
        movements=pg.items,
        pagination=pg,
        cost_map=cost_map,
        users_map=users_map,
        projects_map=projects_map,
        movement_type_labels=MOVEMENT_TYPE_LABELS,
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        wh_filter=str(wh_filter) if wh_filter else "",
        prod_filter=str(prod_filter) if prod_filter else "",
        proj_filter=str(proj_filter) if proj_filter else "",
        mv_type=mv_type,
        date_from=date_from_raw,
        date_to=date_to_raw,
        can_view_cost=can_view_cost,
    )


@inventory_bp.route("/inventory/warehouses", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def warehouses_list():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("inventory:manage_warehouses")
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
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
            if action == "edit_warehouse":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not wh:
                    raise InventoryServiceError("Warehouse not found.")
                update_warehouse(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    code=request.form.get("code") or wh.code,
                    name=request.form.get("name") or wh.name,
                    warehouse_type=request.form.get("warehouse_type") or wh.warehouse_type,
                    city=request.form.get("city") or "",
                    state=request.form.get("state") or "",
                    pin_code=request.form.get("pin_code") or "",
                    address=request.form.get("address") or "",
                    gstin=request.form.get("gstin") or "",
                    manager_user_id=parse_uuid(request.form.get("manager_user_id")),
                    is_default=request.form.get("is_default") == "on",
                    is_active=request.form.get("is_active") == "on",
                )
                flash(f"Warehouse '{wh.name}' updated.", "success")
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
                gstin=request.form.get("gstin") or "",
                manager_user_id=parse_uuid(request.form.get("manager_user_id")),
                is_default=request.form.get("is_default") == "on",
            )
            flash("Warehouse created.", "success")
            return redirect("/inventory/warehouses")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    company_users = db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()
    warehouses = db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.is_default.desc(), Warehouse.name).all()
    wh_stats: dict[uuid.UUID, dict] = {}
    for w in warehouses:
        bals = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=w.id).all()
        val_sum = Decimal("0.00")
        if can_view_cost:
            val_sum = sum(
                (Decimal(str(v.total_stock_value_inr or 0)) for v in db.session.query(InventoryValuation).filter_by(company_id=cid, warehouse_id=w.id).all()),
                Decimal("0.00"),
            )
        wh_stats[w.id] = {
            "skus": len(bals),
            "available": sum((Decimal(str(b.available_qty or 0)) for b in bals), Decimal("0")),
            "reserved": sum((Decimal(str(b.reserved_qty or 0)) for b in bals), Decimal("0")),
            "damaged": sum((Decimal(str(b.damaged_qty or 0)) for b in bals), Decimal("0")),
            "valuation_inr": val_sum,
        }
    return render_template(
        "inventory/warehouses.html",
        active_nav="warehouses",
        page_title="Warehouse Management",
        warehouses=warehouses,
        wh_stats=wh_stats,
        warehouse_types=WAREHOUSE_TYPES,
        company_users=company_users,
        users_map={u.id: u for u in company_users},
        can_manage=can_manage,
        can_view_cost=can_view_cost,
    )


@inventory_bp.route("/inventory/warehouses/<wh_id>", methods=["GET", "POST"])
@permission_required("inventory:read_balances")
def warehouse_detail(wh_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    wid = parse_uuid(wh_id)
    wh = db.session.query(Warehouse).filter_by(id=wid, company_id=cid).first() if wid else None
    if not wh:
        flash("Warehouse not found.", "danger")
        return redirect("/inventory/warehouses")

    can_manage = ctx.has("inventory:manage_warehouses")
    can_reorder = ctx.has("inventory:manage_reorder_levels")
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))

    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "edit_warehouse":
                update_warehouse(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    code=request.form.get("code") or wh.code,
                    name=request.form.get("name") or wh.name,
                    warehouse_type=request.form.get("warehouse_type") or wh.warehouse_type,
                    city=request.form.get("city") or "",
                    state=request.form.get("state") or "",
                    pin_code=request.form.get("pin_code") or "",
                    address=request.form.get("address") or "",
                    gstin=request.form.get("gstin") or "",
                    manager_user_id=parse_uuid(request.form.get("manager_user_id")),
                    is_default=request.form.get("is_default") == "on",
                    is_active=request.form.get("is_active") == "on",
                )
                flash("Warehouse updated.", "success")
            elif action == "save_thresholds":
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("product_id")), company_id=cid).first()
                if not prod:
                    raise InventoryServiceError("Product not found.")
                set_reorder_level(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    product=prod,
                    reorder_level=_dec(request.form.get("reorder_level")),
                    min_stock_level=_dec(request.form.get("min_stock_level")),
                    max_stock_level=_dec(request.form.get("max_stock_level")),
                    suggested_reorder_qty=_dec(request.form.get("suggested_reorder_qty")),
                    preferred_supplier_id=parse_uuid(request.form.get("preferred_supplier_id")),
                    bin_location=request.form.get("bin_location") or "",
                )
                flash(f"Thresholds updated for {prod.name}.", "success")
            return redirect(f"/inventory/warehouses/{wh.id}")
        except (AuthorizationError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    balances = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=wh.id).all()
    valuations = (
        {v.company_product_id: v for v in db.session.query(InventoryValuation).filter_by(company_id=cid, warehouse_id=wh.id).all()}
        if can_view_cost
        else {}
    )
    total_val = sum((Decimal(str(v.total_stock_value_inr or 0)) for v in valuations.values()), Decimal("0.00"))
    company_users = db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()
    return render_template(
        "inventory/warehouse_detail.html",
        active_nav="warehouses",
        page_title=f"{wh.code} — {wh.name}",
        wh=wh,
        balances=balances,
        valuations=valuations,
        total_val=total_val,
        warehouse_types=WAREHOUSE_TYPES,
        company_users=company_users,
        suppliers=db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        can_manage=can_manage,
        can_reorder=can_reorder,
        can_view_cost=can_view_cost,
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
    can_view_cost = g.workspace_ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    return render_template(
        "inventory/serial_detail.html",
        active_nav="serials",
        page_title=f"Serial {sn.serial_number}",
        serial=sn,
        product=db.session.get(CompanyProduct, sn.company_product_id),
        warehouse=db.session.get(Warehouse, sn.warehouse_id),
        supplier=db.session.get(Supplier, sn.supplier_id) if sn.supplier_id else None,
        grn=db.session.get(GoodsReceiptNote, sn.grn_id) if sn.grn_id else None,
        project=db.session.get(Project, sn.project_id) if sn.project_id else None,
        customer=db.session.get(Customer, sn.customer_id) if sn.customer_id else None,
        movements=mv_rows,
        damage_requests=dmg_reqs,
        warranties=warranties,
        can_view_cost=can_view_cost,
    )


# ==============================================================================
# PROJECT MATERIAL ALLOCATION, SERIALS & WARRANTY REGISTRY, AND INVENTORY REPORTS
# ==============================================================================
@inventory_bp.route("/inventory/allocations", methods=["GET", "POST"])
@any_permission_required(("inventory:read_balances", "inventory:read_availability", "projects:read_all", "projects:read_assigned"))
def inventory_allocations():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("inventory:reserve", "projects:manage", "inventory:manage_transfers"))
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied for material allocation mutations.", "danger")
            return redirect("/inventory/allocations")
        action = request.form.get("action", "")
        try:
            if action == "upsert_requirement":
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                if not proj or not wh or not prod:
                    raise WarehouseOpsError("Select valid project, warehouse, and product.")
                upsert_project_material_requirement(
                    ctx=ctx,
                    actor=g.current_user,
                    project=proj,
                    warehouse=wh,
                    product=prod,
                    planned_qty=_dec(request.form.get("planned_qty")),
                    unit_of_measure=request.form.get("unit_of_measure") or "",
                    notes=request.form.get("notes") or "",
                )
                flash("Project material requirement saved.", "success")
            elif action == "reserve_material":
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                if not proj or not wh or not prod:
                    raise WarehouseOpsError("Select valid project, warehouse, and product.")
                reserve_project_material(
                    ctx=ctx,
                    actor=g.current_user,
                    project=proj,
                    warehouse=wh,
                    product=prod,
                    qty=_dec(request.form.get("qty")),
                    planned_qty=_dec(request.form.get("planned_qty")) if request.form.get("planned_qty") else None,
                )
                flash("Material reserved for project.", "success")
            elif action == "release_reservation":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Allocation record not found.")
                rel_q = _dec(request.form.get("qty")) if request.form.get("qty") else None
                release_project_reservation(ctx=ctx, reservation=res, qty=rel_q, actor=g.current_user)
                flash("Reserved material released back to available stock.", "info")
            elif action == "issue_material":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Allocation record not found.")
                issue_reserved_project_material(
                    ctx=ctx,
                    actor=g.current_user,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    serial_ids=request.form.getlist("serial_ids"),
                )
                flash("Material issued to project installation team.", "success")
            elif action == "record_consumption":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Allocation record not found.")
                mark_project_material_installed(
                    ctx=ctx,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    actor=g.current_user,
                    serial_ids=request.form.getlist("serial_ids"),
                )
                flash("Project material consumption recorded.", "success")
            elif action == "return_material":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Allocation record not found.")
                proj = db.session.get(Project, res.project_id)
                wh = db.session.get(Warehouse, res.warehouse_id)
                prod = db.session.get(CompanyProduct, res.company_product_id)
                if not proj or not wh or not prod:
                    raise WarehouseOpsError("Allocation references missing.")
                record_project_material_return(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh,
                    product=prod,
                    project=proj,
                    qty=_dec(request.form.get("qty")),
                    condition=request.form.get("condition") or "good",
                    serial_ids=request.form.getlist("serial_ids"),
                    reason=request.form.get("reason") or "Returned from project site",
                )
                flash("Project material return recorded.", "success")
            elif action == "record_damage":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Allocation record not found.")
                record_project_material_damage(
                    ctx=ctx,
                    actor=g.current_user,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    serial_ids=request.form.getlist("serial_ids"),
                    reason=request.form.get("reason") or "Damaged at project site",
                )
                flash("Project damaged material recorded.", "warning")
            elif action == "sync_from_quotation":
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not proj:
                    raise WarehouseOpsError("Select a project.")
                cnt = sync_project_bom_from_quotation(ctx=ctx, project=proj, warehouse=wh)
                flash(f"Synced {cnt} material requirement(s) from quotation.", "success")
            elif action == "sync_from_sales_order":
                so = db.session.query(SalesOrder).filter_by(id=parse_uuid(request.form.get("sales_order_id")), company_id=cid).first()
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                if not so:
                    raise WarehouseOpsError("Select a valid Sales Order.")
                cnt = sync_project_bom_from_sales_order(ctx=ctx, sales_order=so, project=proj, warehouse=wh)
                flash(f"Synced {cnt} material requirement(s) from {so.so_number}.", "success")
            proj_q = request.form.get("redirect_project_id") or ""
            return redirect(f"/inventory/allocations?project_id={proj_q}" if proj_q else "/inventory/allocations")
        except (AuthorizationError, WarehouseOpsError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    proj_filter = parse_uuid(request.args.get("project_id"))
    wh_filter = parse_uuid(request.args.get("warehouse_id"))
    status_filter = (request.args.get("status") or "").strip()

    aq = db.session.query(ProjectMaterialReservation).filter_by(company_id=cid)
    if proj_filter:
        aq = aq.filter(ProjectMaterialReservation.project_id == proj_filter)
    if wh_filter:
        aq = aq.filter(ProjectMaterialReservation.warehouse_id == wh_filter)
    if status_filter:
        aq = aq.filter(ProjectMaterialReservation.status == status_filter)
    allocations = aq.order_by(ProjectMaterialReservation.updated_at.desc()).limit(150).all()

    bal_map = {
        (b.warehouse_id, b.company_product_id): b
        for b in db.session.query(InventoryBalance).filter_by(company_id=cid).all()
    }
    avail_serials_map: dict[tuple[uuid.UUID, uuid.UUID], list[InventorySerialNumber]] = {}
    for sn in db.session.query(InventorySerialNumber).filter_by(company_id=cid, status="available").all():
        avail_serials_map.setdefault((sn.warehouse_id, sn.company_product_id), []).append(sn)
    issued_serials_map: dict[tuple[uuid.UUID, uuid.UUID], list[InventorySerialNumber]] = {}
    for sn in db.session.query(InventorySerialNumber).filter_by(company_id=cid, status="issued_to_project").all():
        if sn.project_id:
            issued_serials_map.setdefault((sn.project_id, sn.company_product_id), []).append(sn)

    total_req = sum((Decimal(str(a.planned_qty or 0)) for a in allocations), Decimal("0"))
    total_res = sum((Decimal(str(a.reserved_qty or 0)) for a in allocations), Decimal("0"))
    total_iss = sum((Decimal(str(a.issued_qty or 0)) for a in allocations), Decimal("0"))
    total_inst = sum((Decimal(str(a.installed_qty or 0)) for a in allocations), Decimal("0"))
    total_ret = sum((Decimal(str(a.returned_qty or 0)) for a in allocations), Decimal("0"))
    total_dmg = sum((Decimal(str(a.damaged_qty or 0)) for a in allocations), Decimal("0"))
    total_cost = sum((Decimal(str(a.material_cost_inr or 0)) for a in allocations), Decimal("0.00")) if can_view_cost else Decimal("0.00")

    return render_template(
        "inventory/allocations.html",
        active_nav="allocations",
        page_title="Project Material Allocation",
        allocations=allocations,
        bal_map=bal_map,
        avail_serials_map=avail_serials_map,
        issued_serials_map=issued_serials_map,
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(60).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        sales_orders=db.session.query(SalesOrder).filter_by(company_id=cid).order_by(SalesOrder.created_at.desc()).limit(40).all(),
        product_units=PRODUCT_UNITS,
        proj_filter=str(proj_filter) if proj_filter else "",
        wh_filter=str(wh_filter) if wh_filter else "",
        status_filter=status_filter,
        summary={
            "required": total_req,
            "reserved": total_res,
            "issued": total_iss,
            "consumed": total_inst,
            "returned": total_ret,
            "damaged": total_dmg,
            "pending": max(Decimal("0"), total_req - (total_iss - total_ret)),
            "cost_inr": total_cost,
        },
        can_manage=can_manage,
        can_view_cost=can_view_cost,
    )


@inventory_bp.get("/api/inventory/warehouse-availability")
@any_permission_required(("inventory:read_balances", "inventory:read_availability", "projects:read_all", "projects:read_assigned"))
def warehouse_availability_api():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    wh_id = parse_uuid(request.args.get("warehouseId"))
    prod_id = parse_uuid(request.args.get("productId"))
    if not wh_id or not prod_id:
        return jsonify({"available": 0, "on_hand": 0, "reserved": 0})
    bal = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=wh_id, company_product_id=prod_id).first()
    if not bal:
        return jsonify({"available": 0, "on_hand": 0, "reserved": 0})
    return jsonify({
        "available": float(bal.available_qty),
        "on_hand": float(bal.on_hand_qty),
        "reserved": float(bal.reserved_qty),
        "damaged": float(bal.damaged_qty),
    })


@inventory_bp.route("/inventory/serials", methods=["GET", "POST"])
@any_permission_required(("inventory:read_balances", "service:read"))
def inventory_serials():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("inventory:manage_warehouses", "inventory:manage_financial_stock", "service:manage_tickets"))
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/inventory/serials")
        action = request.form.get("action", "")
        try:
            if action == "register_warranty":
                sn = db.session.query(InventorySerialNumber).filter_by(id=parse_uuid(request.form.get("serial_id")), company_id=cid).first()
                if not sn:
                    raise InventoryServiceError("Serial number not found.")
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                if not cust:
                    raise InventoryServiceError("Select a customer to register warranty.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                prod = db.session.get(CompanyProduct, sn.company_product_id)
                starts_on = date.fromisoformat(request.form.get("starts_on") or date.today().isoformat())
                months = max(1, int(request.form.get("warranty_months") or (prod.default_warranty_months if prod else 60) or 60))
                w = create_warranty(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    project=proj,
                    product_name=prod.name if prod else "Solar Equipment",
                    serial_number=sn.serial_number,
                    warranty_months=months,
                    starts_on=starts_on,
                    notes=request.form.get("notes") or "",
                )
                with portable_atomic():
                    sn.customer_id = cust.id
                    if proj:
                        sn.project_id = proj.id
                    sn.warranty_starts_on = w.starts_on
                    sn.warranty_expires_on = w.expires_on
                    w.company_product_id = sn.company_product_id
                    w.serial_id = sn.id
                flash(f"Warranty registered for {sn.serial_number} (expires {w.expires_on}).", "success")
            return redirect("/inventory/serials")
        except (AuthorizationError, InventoryServiceError, ServiceModuleError, ValueError) as exc:
            flash(str(exc), "danger")

    q_str = (request.args.get("q") or "").strip()
    status_f = (request.args.get("status") or "").strip()
    cat_f = (request.args.get("category") or "").strip()
    wh_f = parse_uuid(request.args.get("warehouse_id"))
    w_state = (request.args.get("warranty") or "").strip()
    today = date.today()
    soon = today + timedelta(days=90)

    sq = (
        db.session.query(InventorySerialNumber)
        .join(CompanyProduct, InventorySerialNumber.company_product_id == CompanyProduct.id)
        .filter(InventorySerialNumber.company_id == cid)
    )
    if q_str:
        like = f"%{q_str}%"
        sq = sq.filter(
            InventorySerialNumber.serial_number.ilike(like)
            | CompanyProduct.name.ilike(like)
            | CompanyProduct.brand.ilike(like)
            | CompanyProduct.model_number.ilike(like)
        )
    if status_f:
        sq = sq.filter(InventorySerialNumber.status == status_f)
    if cat_f:
        sq = sq.filter(CompanyProduct.category == cat_f)
    if wh_f:
        sq = sq.filter(InventorySerialNumber.warehouse_id == wh_f)
    if w_state == "expiring":
        sq = sq.filter(InventorySerialNumber.warranty_expires_on.isnot(None), InventorySerialNumber.warranty_expires_on >= today, InventorySerialNumber.warranty_expires_on <= soon)
    elif w_state == "expired":
        sq = sq.filter(InventorySerialNumber.warranty_expires_on.isnot(None), InventorySerialNumber.warranty_expires_on < today)
    elif w_state == "active":
        sq = sq.filter(InventorySerialNumber.warranty_expires_on.isnot(None), InventorySerialNumber.warranty_expires_on >= today)

    pg = paginate_query(sq.order_by(InventorySerialNumber.created_at.desc()), page=parse_page_arg(request.args.get("page")))
    items = pg.items
    prod_map = {p.id: p for p in db.session.query(CompanyProduct).filter_by(company_id=cid).all()}
    wh_map = {w.id: w for w in db.session.query(Warehouse).filter_by(company_id=cid).all()}
    sup_map = {s.id: s for s in db.session.query(Supplier).filter_by(company_id=cid).all()}
    grn_ids = {s.grn_id for s in items if s.grn_id}
    grn_map = {g_row.id: g_row for g_row in (db.session.query(GoodsReceiptNote).filter(GoodsReceiptNote.id.in_(grn_ids)).all() if grn_ids else [])}
    proj_ids = {s.project_id for s in items if s.project_id}
    proj_map = {p.id: p for p in (db.session.query(Project).filter(Project.id.in_(proj_ids)).all() if proj_ids else [])}
    cust_ids = {s.customer_id for s in items if s.customer_id}
    cust_map = {c.id: c for c in (db.session.query(Customer).filter(Customer.id.in_(cust_ids)).all() if cust_ids else [])}

    return render_template(
        "inventory/serials.html",
        active_nav="serials",
        page_title="Serial Numbers & Warranty",
        serials=items,
        pagination=pg,
        prod_map=prod_map,
        wh_map=wh_map,
        sup_map=sup_map,
        grn_map=grn_map,
        proj_map=proj_map,
        cust_map=cust_map,
        serial_statuses=SERIAL_STATUSES,
        categories=PRODUCT_CATEGORIES,
        warehouses=list(wh_map.values()),
        customers=db.session.query(Customer).filter_by(company_id=cid).order_by(Customer.customer_name).limit(100).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(60).all(),
        q_str=q_str,
        status_f=status_f,
        cat_f=cat_f,
        wh_f=str(wh_f) if wh_f else "",
        w_state=w_state,
        today_dt=today,
        soon_dt=soon,
        can_manage=can_manage,
        can_view_cost=can_view_cost,
    )


def _report_params_from_request() -> dict:
    def _opt_dt(key: str) -> date | None:
        raw = (request.args.get(key) or "").strip()
        if not raw:
            return None
        try:
            return date.fromisoformat(raw)
        except ValueError:
            return None

    return {
        "report_type": (request.args.get("report") or "current_stock").strip(),
        "date_from": _opt_dt("date_from"),
        "date_to": _opt_dt("date_to"),
        "product_id": parse_uuid(request.args.get("product_id")),
        "supplier_id": parse_uuid(request.args.get("supplier_id")),
        "warehouse_id": parse_uuid(request.args.get("warehouse_id")),
        "project_id": parse_uuid(request.args.get("project_id")),
        "movement_type": (request.args.get("movement_type") or "").strip(),
    }


@inventory_bp.get("/inventory/reports")
@any_permission_required(("inventory:read_balances", "reports:read"))
def inventory_reports():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    can_view_sup_fin = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock", "finance:read"))
    params = _report_params_from_request()
    report = build_inventory_report(
        cid,
        params["report_type"],
        can_view_cost=can_view_cost,
        can_view_sup_fin=can_view_sup_fin,
        date_from=params["date_from"],
        date_to=params["date_to"],
        product_id=params["product_id"],
        supplier_id=params["supplier_id"],
        warehouse_id=params["warehouse_id"],
        project_id=params["project_id"],
        movement_type=params["movement_type"],
    )
    return render_template(
        "inventory/reports.html",
        active_nav="reports",
        page_title="Inventory Reports",
        report_definitions=REPORT_DEFINITIONS,
        report=report,
        movement_types=MOVEMENT_TYPE_LABELS,
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid).order_by(Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        suppliers=db.session.query(Supplier).filter_by(company_id=cid).order_by(Supplier.name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(60).all(),
        filters={
            "report": report["report_type"],
            "date_from": params["date_from"].isoformat() if params["date_from"] else "",
            "date_to": params["date_to"].isoformat() if params["date_to"] else "",
            "product_id": str(params["product_id"]) if params["product_id"] else "",
            "supplier_id": str(params["supplier_id"]) if params["supplier_id"] else "",
            "warehouse_id": str(params["warehouse_id"]) if params["warehouse_id"] else "",
            "project_id": str(params["project_id"]) if params["project_id"] else "",
            "movement_type": params["movement_type"],
        },
        can_view_cost=can_view_cost,
    )


@inventory_bp.get("/inventory/reports/export.csv")
@any_permission_required(("inventory:read_balances", "reports:read"))
def inventory_reports_csv():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_view_cost = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock"))
    can_view_sup_fin = ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock", "finance:read"))
    params = _report_params_from_request()
    report = build_inventory_report(
        cid,
        params["report_type"],
        can_view_cost=can_view_cost,
        can_view_sup_fin=can_view_sup_fin,
        date_from=params["date_from"],
        date_to=params["date_to"],
        product_id=params["product_id"],
        supplier_id=params["supplier_id"],
        warehouse_id=params["warehouse_id"],
        project_id=params["project_id"],
        movement_type=params["movement_type"],
    )
    if report.get("restricted"):
        return Response("Forbidden: financial permission required for this report.", status=403)
    csv_bytes = report_to_csv_bytes(report)
    resp = Response(csv_bytes, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = f'attachment; filename="inventory_{report["report_type"]}.csv"'
    return resp
