"""Warehouse Operations & Project BOM Services: Stock Reservations, Physical Audits, Delivery Challans & Transfer Approvals."""
from __future__ import annotations

import calendar
import io
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdf_canvas

from ..constants import CHALLAN_TYPES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    CompanyInventoryDocCounter,
    CompanyProduct,
    DeliveryChallan,
    DeliveryChallanLine,
    DeliveryChallanSerial,
    InventoryBalance,
    InventoryMovement,
    InventoryMovementSerial,
    InventorySerialNumber,
    InventoryTransfer,
    InventoryTransferLine,
    InventoryTransferSerial,
    Project,
    ProjectMaterialReservation,
    QuotationLineItem,
    SalesOrder,
    SalesOrderLine,
    StockAudit,
    StockAuditLine,
    User,
    Warehouse,
    WarrantyRecord,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission, require_any_active_workspace_permission
from ..sockets import emit_workspace_event
from .accounting_svc import post_journal_in_tx
from .inventory_svc import _consume_weighted_avg, _current_unit_cost, _get_or_create_balance_locked, _pick_serials_locked, _update_weighted_avg
from .letterhead_svc import get_letterhead_config


class WarehouseOpsError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def _add_months(start_d: date, months: int) -> date:
    total_m = start_d.month - 1 + months
    year = start_d.year + total_m // 12
    month = total_m % 12 + 1
    day = min(start_d.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def _next_inv_doc_number(cid: uuid.UUID, kind: str) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanyInventoryDocCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanyInventoryDocCounter(company_id=cid, audit_last_number=0, challan_last_number=0)
        db.session.add(counter)
        db.session.flush()
    if kind == "audit":
        counter.audit_last_number += 1
        return f"AUD-{counter.audit_last_number:04d}"
    counter.challan_last_number += 1
    return f"DC-{counter.challan_last_number:04d}"


# ---------------------------------------------------------------------------
# Project BOM Planning, Reservations & Issue
# ---------------------------------------------------------------------------
def sync_project_bom_from_quotation(*, ctx: WorkspaceAuthorizationContext, project: Project, warehouse: Warehouse | None = None) -> int:
    require_any_active_workspace_permission(ctx, ("projects:manage", "inventory:reserve"))
    cid = uuid.UUID(ctx.company_id)
    if str(project.company_id) != ctx.company_id or not project.quotation_id:
        return 0
    wh = warehouse or db.session.query(Warehouse).filter_by(company_id=cid, is_default=True, is_active=True).first() or db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).first()
    if not wh:
        raise WarehouseOpsError("Create at least one active warehouse before syncing BOM.")

    lines = db.session.query(QuotationLineItem).filter_by(quotation_id=project.quotation_id, company_id=cid).all()
    created = 0
    with portable_atomic():
        for li in lines:
            if not li.company_product_id:
                continue
            existing = db.session.query(ProjectMaterialReservation).filter_by(
                company_id=cid, project_id=project.id, warehouse_id=wh.id, company_product_id=li.company_product_id
            ).first()
            if existing:
                continue
            prod = db.session.get(CompanyProduct, li.company_product_id)
            db.session.add(
                ProjectMaterialReservation(
                    company_id=cid,
                    project_id=project.id,
                    warehouse_id=wh.id,
                    company_product_id=li.company_product_id,
                    planned_qty=li.quantity,
                    unit_of_measure=(li.unit_of_measure or (prod.unit_of_measure if prod else "piece"))[:24],
                    status="planned",
                )
            )
            created += 1
    return created


def sync_project_bom_from_sales_order(*, ctx: WorkspaceAuthorizationContext, sales_order: SalesOrder, project: Project | None = None, warehouse: Warehouse | None = None) -> int:
    require_any_active_workspace_permission(ctx, ("projects:manage", "inventory:reserve", "quotations:draft", "quotations:approve"))
    cid = uuid.UUID(ctx.company_id)
    target_proj = project or (db.session.get(Project, sales_order.project_id) if sales_order.project_id else None)
    if not target_proj or str(target_proj.company_id) != ctx.company_id or str(sales_order.company_id) != ctx.company_id:
        return 0
    wh = (
        warehouse
        or (db.session.get(Warehouse, sales_order.warehouse_id) if sales_order.warehouse_id else None)
        or db.session.query(Warehouse).filter_by(company_id=cid, is_default=True, is_active=True).first()
        or db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).first()
    )
    if not wh:
        raise WarehouseOpsError("Create at least one active warehouse before syncing BOM from Sales Order.")

    lines = db.session.query(SalesOrderLine).filter_by(sales_order_id=sales_order.id, company_id=cid).all()
    created = 0
    with portable_atomic():
        for li in lines:
            if not li.company_product_id:
                continue
            existing = db.session.query(ProjectMaterialReservation).filter_by(
                company_id=cid, project_id=target_proj.id, warehouse_id=wh.id, company_product_id=li.company_product_id
            ).first()
            if existing:
                continue
            prod = db.session.get(CompanyProduct, li.company_product_id)
            db.session.add(
                ProjectMaterialReservation(
                    company_id=cid,
                    project_id=target_proj.id,
                    warehouse_id=wh.id,
                    company_product_id=li.company_product_id,
                    planned_qty=li.qty,
                    unit_of_measure=(li.unit_of_measure or (prod.unit_of_measure if prod else "piece"))[:24],
                    notes=f"From {sales_order.so_number}",
                    status="planned",
                )
            )
            created += 1
    return created


def upsert_project_material_requirement(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    warehouse: Warehouse,
    product: CompanyProduct,
    planned_qty: Decimal,
    unit_of_measure: str = "",
    notes: str = "",
) -> ProjectMaterialReservation:
    require_any_active_workspace_permission(ctx, ("inventory:reserve", "projects:manage", "inventory:manage_transfers"))
    if planned_qty <= 0 or str(project.company_id) != ctx.company_id or str(warehouse.company_id) != ctx.company_id:
        raise WarehouseOpsError("Valid project, warehouse, and positive required quantity are needed.")
    cid = uuid.UUID(ctx.company_id)
    uom = (unit_of_measure or product.unit_of_measure or "piece").strip()[:24]
    with portable_atomic():
        res = db.session.execute(
            lock_select(
                db.select(ProjectMaterialReservation).filter_by(
                    company_id=cid, project_id=project.id, warehouse_id=warehouse.id, company_product_id=product.id
                )
            )
        ).scalar_one_or_none()
        if not res:
            res = ProjectMaterialReservation(
                company_id=cid,
                project_id=project.id,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                planned_qty=planned_qty,
                unit_of_measure=uom,
                notes=notes.strip()[:400],
                status="planned",
                created_by_id=actor.id,
            )
            db.session.add(res)
        else:
            net_issued = max(Decimal("0"), Decimal(str(res.issued_qty)) - Decimal(str(res.returned_qty)))
            if planned_qty < net_issued:
                raise WarehouseOpsError(f"Required quantity ({planned_qty}) cannot be less than net issued ({net_issued}).")
            # If requirement decreased below reserved_qty, safely release unused reservation
            if planned_qty < Decimal(str(res.reserved_qty)) + net_issued:
                max_res = max(Decimal("0"), planned_qty - net_issued)
                excess = Decimal(str(res.reserved_qty)) - max_res
                if excess > 0:
                    bal = _get_or_create_balance_locked(cid, res.warehouse_id, res.company_product_id)
                    bal.reserved_qty = max(Decimal("0"), Decimal(str(bal.reserved_qty)) - excess)
                    res.reserved_qty = max_res
                    db.session.add(
                        InventoryMovement(
                            company_id=cid,
                            warehouse_id=res.warehouse_id,
                            company_product_id=res.company_product_id,
                            project_id=project.id,
                            movement_type="project_release",
                            qty_delta=Decimal("0"),
                            reference_type="project",
                            reference_id=project.id,
                            reason=f"Auto-released {excess} due to requirement change on {project.project_number}",
                            actor_user_id=actor.id,
                        )
                    )
            res.planned_qty = planned_qty
            if unit_of_measure.strip():
                res.unit_of_measure = uom
            if notes.strip():
                res.notes = notes.strip()[:400]
    return res


def reserve_project_material(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    planned_qty: Decimal | None = None,
) -> ProjectMaterialReservation:
    require_any_active_workspace_permission(ctx, ("inventory:reserve", "projects:manage", "inventory:manage_transfers"))
    if qty <= 0 or str(project.company_id) != ctx.company_id or str(warehouse.company_id) != ctx.company_id:
        raise WarehouseOpsError("Valid project, warehouse, and positive reservation quantity required.")
    if project.status == "cancelled":
        raise WarehouseOpsError("Cannot reserve material for a cancelled project.")
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.available_qty < qty:
            raise WarehouseOpsError(f"Insufficient available stock in {warehouse.code} ({bal.available_qty} available).")
        bal.reserved_qty = Decimal(str(bal.reserved_qty)) + qty

        res = db.session.execute(
            lock_select(
                db.select(ProjectMaterialReservation).filter_by(
                    company_id=cid, project_id=project.id, warehouse_id=warehouse.id, company_product_id=product.id
                )
            )
        ).scalar_one_or_none()
        if not res:
            res = ProjectMaterialReservation(
                company_id=cid,
                project_id=project.id,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                planned_qty=planned_qty if planned_qty is not None else qty,
                reserved_qty=qty,
                unit_of_measure=(product.unit_of_measure or "piece")[:24],
                status="reserved",
                created_by_id=actor.id,
            )
            db.session.add(res)
        else:
            res.reserved_qty = Decimal(str(res.reserved_qty)) + qty
            if planned_qty is not None and planned_qty > Decimal(str(res.planned_qty)):
                res.planned_qty = planned_qty
            res.status = "reserved"
        db.session.add(
            InventoryMovement(
                company_id=cid,
                warehouse_id=warehouse.id,
                company_product_id=product.id,
                project_id=project.id,
                movement_type="project_reserve",
                qty_delta=Decimal("0"),
                reference_type="project",
                reference_id=project.id,
                reason=f"Reserved {qty} {product.unit_of_measure} for {project.project_number}",
                actor_user_id=actor.id,
            )
        )
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Reserved for {project.project_number}", f"{qty} {product.name}")
    return res


def release_project_reservation(
    *,
    ctx: WorkspaceAuthorizationContext,
    reservation: ProjectMaterialReservation,
    qty: Decimal | None = None,
    actor: User | None = None,
) -> ProjectMaterialReservation:
    require_any_active_workspace_permission(ctx, ("inventory:reserve", "projects:manage", "inventory:manage_transfers"))
    if str(reservation.company_id) != ctx.company_id:
        raise WarehouseOpsError("Reservation not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        res = db.session.execute(lock_select(db.select(ProjectMaterialReservation).filter_by(id=reservation.id))).scalar_one()
        rel_qty = Decimal(str(res.reserved_qty)) if qty is None else qty
        if rel_qty <= 0 or rel_qty > Decimal(str(res.reserved_qty)):
            raise WarehouseOpsError("Invalid release quantity.")
        bal = _get_or_create_balance_locked(cid, res.warehouse_id, res.company_product_id)
        bal.reserved_qty = max(Decimal("0"), Decimal(str(bal.reserved_qty)) - rel_qty)
        res.reserved_qty = Decimal(str(res.reserved_qty)) - rel_qty
        if res.reserved_qty == 0 and res.issued_qty == 0:
            res.status = "planned"
        proj = db.session.get(Project, res.project_id)
        db.session.add(
            InventoryMovement(
                company_id=cid,
                warehouse_id=res.warehouse_id,
                company_product_id=res.company_product_id,
                project_id=res.project_id,
                movement_type="project_release",
                qty_delta=Decimal("0"),
                reference_type="project",
                reference_id=res.project_id,
                reason=f"Released {rel_qty} reservation for {proj.project_number if proj else 'project'}",
                actor_user_id=actor.id if actor else None,
            )
        )
    return res


def release_all_project_reservations(*, ctx: WorkspaceAuthorizationContext, project: Project, actor: User | None = None) -> int:
    require_any_active_workspace_permission(ctx, ("inventory:reserve", "projects:manage"))
    cid = uuid.UUID(ctx.company_id)
    if str(project.company_id) != ctx.company_id:
        return 0
    released_count = 0
    with portable_atomic():
        rows = db.session.execute(
            lock_select(db.select(ProjectMaterialReservation).filter_by(company_id=cid, project_id=project.id))
        ).scalars().all()
        for res in rows:
            rq = Decimal(str(res.reserved_qty or 0))
            if rq > 0:
                bal = _get_or_create_balance_locked(cid, res.warehouse_id, res.company_product_id)
                bal.reserved_qty = max(Decimal("0"), Decimal(str(bal.reserved_qty)) - rq)
                res.reserved_qty = Decimal("0")
                db.session.add(
                    InventoryMovement(
                        company_id=cid,
                        warehouse_id=res.warehouse_id,
                        company_product_id=res.company_product_id,
                        project_id=project.id,
                        movement_type="project_release",
                        qty_delta=Decimal("0"),
                        reference_type="project",
                        reference_id=project.id,
                        reason=f"Released {rq} on cancellation of {project.project_number}",
                        actor_user_id=actor.id if actor else None,
                    )
                )
                released_count += 1
            if res.issued_qty == 0:
                res.status = "cancelled"
    return released_count


def issue_reserved_project_material(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    reservation: ProjectMaterialReservation,
    qty: Decimal,
    serial_ids: list[str] | None = None,
) -> InventoryMovement:
    require_any_active_workspace_permission(ctx, ("inventory:reserve", "inventory:manage_transfers", "inventory:manage_financial_stock"))
    if str(reservation.company_id) != ctx.company_id or qty <= 0:
        raise WarehouseOpsError("Valid reservation and positive issue quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        res = db.session.execute(lock_select(db.select(ProjectMaterialReservation).filter_by(id=reservation.id))).scalar_one()
        proj = db.session.get(Project, res.project_id)
        wh = db.session.get(Warehouse, res.warehouse_id)
        prod = db.session.get(CompanyProduct, res.company_product_id)
        if not proj or not wh or not prod:
            raise WarehouseOpsError("Project, warehouse, or product missing.")
        if proj.status == "cancelled":
            raise WarehouseOpsError("Cannot issue material to a cancelled project.")

        bal = _get_or_create_balance_locked(cid, wh.id, prod.id)
        from_reserved = min(Decimal(str(res.reserved_qty)), qty)
        extra_needed = qty - from_reserved
        if bal.available_qty < extra_needed or Decimal(str(bal.on_hand_qty)) < qty:
            raise WarehouseOpsError(f"Insufficient stock to issue {qty} {prod.name}.")

        serials = _pick_serials_locked(cid, wh.id, prod, qty, serial_ids, "available")
        bal.reserved_qty = max(Decimal("0"), Decimal(str(bal.reserved_qty)) - from_reserved)
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
        res.reserved_qty = max(Decimal("0"), Decimal(str(res.reserved_qty)) - from_reserved)
        res.issued_qty = Decimal(str(res.issued_qty)) + qty
        res.status = "issued" if res.issued_qty >= res.planned_qty else "partially_issued"

        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=wh.id,
            company_product_id=prod.id,
            project_id=proj.id,
            movement_type="project_issue",
            qty_delta=-qty,
            reference_type="project",
            reference_id=proj.id,
            reason=f"Issued to {proj.project_number}",
            actor_user_id=actor.id,
        )
        db.session.add(mv)
        db.session.flush()
        unit_cost = _consume_weighted_avg(cid, wh.id, prod.id, qty, mv)
        cogs_total = _r2(unit_cost * qty)
        res.material_cost_inr = _r2(Decimal(str(res.material_cost_inr or 0)) + cogs_total)
        if cogs_total > 0:
            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=None,
                reference_type="project_issue",
                reference_id=proj.id,
                narration=f"Project BOM issue: {qty} x {prod.name} -> {proj.project_number}",
                lines=[
                    {"account_code": "5000", "debit_inr": cogs_total, "project_id": proj.id, "description": f"{proj.project_number} material COGS"},
                    {"account_code": "1200", "credit_inr": cogs_total, "project_id": proj.id, "description": f"Issued from {wh.code}"},
                ],
            )
        for s_obj in serials:
            s_obj.status = "issued_to_project"
            s_obj.project_id = proj.id
            s_obj.customer_id = proj.customer_id
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Issued to {proj.project_number}", f"-{qty} {prod.name}")
    return mv


def mark_project_material_installed(
    *,
    ctx: WorkspaceAuthorizationContext,
    reservation: ProjectMaterialReservation,
    qty: Decimal,
    actor: User | None = None,
    serial_ids: list[str] | None = None,
    installation_date: date | None = None,
) -> ProjectMaterialReservation:
    require_any_active_workspace_permission(ctx, ("projects:manage", "inventory:reserve"))
    if str(reservation.company_id) != ctx.company_id or qty <= 0:
        raise WarehouseOpsError("Positive installed quantity required.")
    cid = uuid.UUID(ctx.company_id)
    eff_date = installation_date or date.today()
    with portable_atomic():
        res = db.session.execute(lock_select(db.select(ProjectMaterialReservation).filter_by(id=reservation.id))).scalar_one()
        max_installable = Decimal(str(res.issued_qty)) - Decimal(str(res.returned_qty)) - Decimal(str(res.damaged_qty or 0))
        if Decimal(str(res.installed_qty)) + qty > max_installable:
            raise WarehouseOpsError(f"Consumed/installed qty cannot exceed net usable issued qty ({max_installable}).")
        res.installed_qty = Decimal(str(res.installed_qty)) + qty
        if res.installed_qty >= max_installable and max_installable > 0:
            res.status = "installed"

        proj = db.session.get(Project, res.project_id)
        prod = db.session.get(CompanyProduct, res.company_product_id)
        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=res.warehouse_id,
            company_product_id=res.company_product_id,
            project_id=res.project_id,
            movement_type="project_consumption",
            qty_delta=Decimal("0"),
            reference_type="project",
            reference_id=res.project_id,
            reason=f"Consumed/installed {qty} on {proj.project_number if proj else 'project'}",
            actor_user_id=actor.id if actor else None,
        )
        db.session.add(mv)
        db.session.flush()

        if prod and prod.is_serial_tracked and proj:
            clean_ids = [uuid.UUID(s.strip()) for s in (serial_ids or []) if s.strip()]
            sn_q = db.select(InventorySerialNumber).filter(
                InventorySerialNumber.company_id == cid,
                InventorySerialNumber.company_product_id == prod.id,
                InventorySerialNumber.project_id == proj.id,
                InventorySerialNumber.status == "issued_to_project",
            )
            if clean_ids:
                sn_q = sn_q.filter(InventorySerialNumber.id.in_(clean_ids))
            sn_rows = list(db.session.execute(lock_select(sn_q)).scalars().all())[: int(qty)]
            w_months = int(prod.default_warranty_months or 60)
            w_exp = _add_months(eff_date, w_months) if w_months > 0 else None
            for s_obj in sn_rows:
                s_obj.status = "installed"
                s_obj.installed_on = eff_date
                s_obj.warranty_starts_on = eff_date
                if w_exp:
                    s_obj.warranty_expires_on = w_exp
                db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                if proj.customer_id and w_exp:
                    existing_w = db.session.query(WarrantyRecord).filter_by(
                        company_id=cid, customer_id=proj.customer_id, serial_number=s_obj.serial_number
                    ).first()
                    if not existing_w:
                        db.session.add(
                            WarrantyRecord(
                                company_id=cid,
                                customer_id=proj.customer_id,
                                project_id=proj.id,
                                product_name=prod.name,
                                serial_number=s_obj.serial_number,
                                warranty_months=w_months,
                                starts_on=eff_date,
                                expires_on=w_exp,
                                status="active",
                                notes=f"Auto-registered on installation ({proj.project_number})",
                                created_by_id=actor.id if actor else None,
                            )
                        )
    return res


def record_project_material_damage(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    reservation: ProjectMaterialReservation,
    qty: Decimal,
    serial_ids: list[str] | None = None,
    reason: str = "Damaged at project site",
) -> InventoryMovement:
    require_any_active_workspace_permission(ctx, ("projects:manage", "inventory:manage_damage", "inventory:manage_transfers"))
    if str(reservation.company_id) != ctx.company_id or qty <= 0:
        raise WarehouseOpsError("Valid reservation and positive damaged quantity required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        res = db.session.execute(lock_select(db.select(ProjectMaterialReservation).filter_by(id=reservation.id))).scalar_one()
        proj = db.session.get(Project, res.project_id)
        prod = db.session.get(CompanyProduct, res.company_product_id)
        if not proj or not prod:
            raise WarehouseOpsError("Project or product missing.")
        remaining_unaccounted = Decimal(str(res.issued_qty)) - Decimal(str(res.returned_qty)) - Decimal(str(res.installed_qty)) - Decimal(str(res.damaged_qty or 0))
        if qty > remaining_unaccounted:
            raise WarehouseOpsError(f"Damaged qty ({qty}) exceeds unconsumed issued qty ({remaining_unaccounted}).")

        bal = _get_or_create_balance_locked(cid, res.warehouse_id, res.company_product_id)
        bal.damaged_qty = Decimal(str(bal.damaged_qty)) + qty
        res.damaged_qty = Decimal(str(res.damaged_qty or 0)) + qty

        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=res.warehouse_id,
            company_product_id=res.company_product_id,
            project_id=proj.id,
            movement_type="project_damage",
            qty_delta=Decimal("0"),
            damaged_qty_delta=qty,
            reference_type="project",
            reference_id=proj.id,
            reason=reason.strip()[:500] or f"Site damage on {proj.project_number}",
            actor_user_id=actor.id,
        )
        db.session.add(mv)
        db.session.flush()

        if prod.is_serial_tracked:
            clean_ids = [uuid.UUID(s.strip()) for s in (serial_ids or []) if s.strip()]
            sn_q = db.select(InventorySerialNumber).filter(
                InventorySerialNumber.company_id == cid,
                InventorySerialNumber.company_product_id == prod.id,
                InventorySerialNumber.project_id == proj.id,
                InventorySerialNumber.status == "issued_to_project",
            )
            if clean_ids:
                sn_q = sn_q.filter(InventorySerialNumber.id.in_(clean_ids))
            sn_rows = list(db.session.execute(lock_select(sn_q)).scalars().all())[: int(qty)]
            for s_obj in sn_rows:
                s_obj.status = "damaged"
                db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
    return mv


# ---------------------------------------------------------------------------
# Physical Stock Audits & Reconciliation
# ---------------------------------------------------------------------------
def create_stock_audit(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    audit_date: date | None = None,
    notes: str = "",
) -> StockAudit:
    require_any_active_workspace_permission(ctx, ("inventory:audit", "inventory:manage_warehouses"))
    if str(warehouse.company_id) != ctx.company_id:
        raise WarehouseOpsError("Warehouse not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        audit = StockAudit(
            company_id=cid,
            audit_number=_next_inv_doc_number(cid, "audit"),
            warehouse_id=warehouse.id,
            audit_date=audit_date or datetime.now(timezone.utc).date(),
            status="in_progress",
            notes=notes.strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(audit)
        db.session.flush()
        balances = db.session.query(InventoryBalance).filter_by(company_id=cid, warehouse_id=warehouse.id).all()
        for b in balances:
            db.session.add(
                StockAuditLine(
                    company_id=cid,
                    audit_id=audit.id,
                    company_product_id=b.company_product_id,
                    system_qty=b.on_hand_qty,
                    counted_qty=b.on_hand_qty,
                    variance_qty=Decimal("0"),
                )
            )
    return audit


def reconcile_stock_audit(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    audit: StockAudit,
    counts_by_line_id: dict[str, Decimal],
) -> StockAudit:
    require_any_active_workspace_permission(ctx, ("inventory:audit", "inventory:manage_financial_stock"))
    if str(audit.company_id) != ctx.company_id:
        raise WarehouseOpsError("Stock audit not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(StockAudit).filter_by(id=audit.id))).scalar_one()
        if locked.status != "in_progress":
            raise WarehouseOpsError("Only in-progress audits can be reconciled.")
        adj_gl_lines: list[dict[str, Any]] = []
        for line in locked.lines:
            counted = counts_by_line_id.get(str(line.id))
            if counted is None:
                continue
            counted = max(Decimal("0"), counted)
            bal = _get_or_create_balance_locked(cid, locked.warehouse_id, line.company_product_id)
            if counted < Decimal(str(bal.reserved_qty or 0)):
                prod_obj = db.session.get(CompanyProduct, line.company_product_id)
                raise WarehouseOpsError(
                    f"Counted qty {counted} for {prod_obj.name if prod_obj else line.company_product_id} cannot be less than reserved qty ({bal.reserved_qty})."
                )
            line.system_qty = Decimal(str(bal.on_hand_qty))
            line.counted_qty = counted
            variance = counted - line.system_qty
            line.variance_qty = variance
            if variance > 0:
                bal.on_hand_qty = counted
                mv = InventoryMovement(
                    company_id=cid, warehouse_id=locked.warehouse_id, company_product_id=line.company_product_id,
                    movement_type="stock_adjustment_in", qty_delta=variance,
                    reference_type="stock_audit", reference_id=locked.id,
                    reason=f"Audit {locked.audit_number} reconciliation (+{variance})", actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                unit_c = _current_unit_cost(cid, locked.warehouse_id, line.company_product_id, [])
                if unit_c is not None and unit_c > 0:
                    _update_weighted_avg(cid, locked.warehouse_id, line.company_product_id, variance, unit_c, mv)
                    adj_val = _r2(variance * unit_c)
                    if adj_val > 0:
                        adj_gl_lines.append({"account_code": "1200", "debit_inr": adj_val, "description": f"Audit {locked.audit_number} gain"})
                        adj_gl_lines.append({"account_code": "5110", "credit_inr": adj_val, "description": f"Audit {locked.audit_number} gain"})
            elif variance < 0:
                delta_abs = abs(variance)
                bal.on_hand_qty = counted
                mv = InventoryMovement(
                    company_id=cid, warehouse_id=locked.warehouse_id, company_product_id=line.company_product_id,
                    movement_type="stock_adjustment_out", qty_delta=variance,
                    reference_type="stock_audit", reference_id=locked.id,
                    reason=f"Audit {locked.audit_number} reconciliation ({variance})", actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                unit_c = _consume_weighted_avg(cid, locked.warehouse_id, line.company_product_id, delta_abs, mv)
                adj_val = _r2(delta_abs * unit_c)
                if adj_val > 0:
                    adj_gl_lines.append({"account_code": "5110", "debit_inr": adj_val, "description": f"Audit {locked.audit_number} shrinkage"})
                    adj_gl_lines.append({"account_code": "1200", "credit_inr": adj_val, "description": f"Audit {locked.audit_number} shrinkage"})
        if adj_gl_lines:
            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=locked.audit_date,
                reference_type="stock_audit",
                reference_id=locked.id,
                narration=f"Stock Audit {locked.audit_number} reconciliation adjustment",
                lines=adj_gl_lines,
            )
        locked.status = "reconciled"
        locked.reconciled_by_id = actor.id
        locked.reconciled_at = datetime.now(timezone.utc)
    emit_workspace_event(ctx.company_id, "inventory_updated", f"Audit {locked.audit_number}", "Reconciled")
    return locked


# ---------------------------------------------------------------------------
# Delivery Challans & Transfer Approvals
# ---------------------------------------------------------------------------
def create_delivery_challan(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warehouse: Warehouse,
    challan_type: str,
    items: list[dict[str, Any]],
    project: Project | None = None,
    transfer: InventoryTransfer | None = None,
    recipient_name: str = "",
    delivery_address: str = "",
    vehicle_number: str = "",
    transporter_name: str = "",
    driver_phone: str = "",
    dispatch_date: date | None = None,
    deduct_stock: bool = False,
    notes: str = "",
) -> DeliveryChallan:
    require_any_active_workspace_permission(ctx, ("inventory:manage_transfers", "inventory:manage_warehouses"))
    if challan_type not in dict(CHALLAN_TYPES):
        challan_type = "project_dispatch"
    if str(warehouse.company_id) != ctx.company_id or not items:
        raise WarehouseOpsError("Valid warehouse and at least one challan line item required.")
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        dc = DeliveryChallan(
            company_id=cid,
            challan_number=_next_inv_doc_number(cid, "challan"),
            challan_type=challan_type,
            warehouse_id=warehouse.id,
            project_id=project.id if project and project.company_id == cid else None,
            transfer_id=transfer.id if transfer and transfer.company_id == cid else None,
            recipient_name=(recipient_name or (project.customer_name if project else "")).strip()[:160],
            delivery_address=(delivery_address or (project.site_address if project else "")).strip()[:400],
            vehicle_number=vehicle_number.strip()[:40],
            transporter_name=transporter_name.strip()[:120],
            driver_phone=driver_phone.strip()[:20],
            dispatch_date=dispatch_date or datetime.now(timezone.utc).date(),
            delivery_status="dispatched",
            notes=notes.strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(dc)
        db.session.flush()
        added = 0
        for row in items:
            prod = db.session.query(CompanyProduct).filter_by(id=row["company_product_id"], company_id=cid).first()
            qty = Decimal(str(row.get("qty") or 0))
            if not prod or qty <= 0:
                continue
            sn_ids = list(row.get("serial_ids") or [])
            sn_strs = list(row.get("serials") or [])
            if not sn_ids and sn_strs:
                matched_sns = db.session.query(InventorySerialNumber).filter(
                    InventorySerialNumber.company_id == cid,
                    InventorySerialNumber.company_product_id == prod.id,
                    InventorySerialNumber.serial_number.in_(sn_strs),
                ).all()
                sn_ids = [str(s.id) for s in matched_sns]

            picked_serials: list[InventorySerialNumber] = []
            if deduct_stock and not transfer:
                bal = _get_or_create_balance_locked(cid, warehouse.id, prod.id)
                if bal.available_qty < qty:
                    raise WarehouseOpsError(f"Insufficient available stock for {prod.name} ({bal.available_qty}).")
                picked_serials = _pick_serials_locked(cid, warehouse.id, prod, qty, sn_ids, "available")
                bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
                bal.in_transit_qty = Decimal(str(bal.in_transit_qty)) + qty
                mv = InventoryMovement(
                    company_id=cid,
                    warehouse_id=warehouse.id,
                    company_product_id=prod.id,
                    movement_type="challan_dispatch",
                    qty_delta=-qty,
                    reference_type="delivery_challan",
                    reference_id=dc.id,
                    reason=f"Challan {dc.challan_number} dispatch",
                    actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                _consume_weighted_avg(cid, warehouse.id, prod.id, qty, mv)
                for s_obj in picked_serials:
                    s_obj.status = "in_transit"
                    db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                if not sn_strs and picked_serials:
                    sn_strs = [s.serial_number for s in picked_serials]
            elif transfer:
                t_line = db.session.query(InventoryTransferLine).filter_by(transfer_id=transfer.id, company_product_id=prod.id).first()
                if t_line:
                    for ts in db.session.query(InventoryTransferSerial).filter_by(transfer_line_id=t_line.id).all():
                        s_obj = db.session.get(InventorySerialNumber, ts.serial_id)
                        if s_obj:
                            picked_serials.append(s_obj)

            dc_line = DeliveryChallanLine(
                company_id=cid,
                challan_id=dc.id,
                company_product_id=prod.id,
                qty=qty,
                serial_numbers_json=sn_strs,
            )
            db.session.add(dc_line)
            db.session.flush()
            for s_obj in picked_serials:
                db.session.add(DeliveryChallanSerial(company_id=cid, challan_line_id=dc_line.id, serial_id=s_obj.id))
            added += 1
        if added == 0:
            raise WarehouseOpsError("At least one valid item with positive quantity required.")
    return dc


def mark_challan_delivered(*, ctx: WorkspaceAuthorizationContext, challan: DeliveryChallan, received_by_name: str = "") -> DeliveryChallan:
    require_any_active_workspace_permission(ctx, ("inventory:manage_transfers", "inventory:manage_warehouses", "projects:manage"))
    if str(challan.company_id) != ctx.company_id:
        raise WarehouseOpsError("Delivery challan not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        dc = db.session.execute(lock_select(db.select(DeliveryChallan).filter_by(id=challan.id))).scalar_one()
        if dc.delivery_status == "delivered":
            return dc
        dc.delivery_status = "delivered"
        dc.received_by_name = received_by_name.strip()[:120] or dc.recipient_name
        dc.delivered_at = datetime.now(timezone.utc)
        mvs = db.session.query(InventoryMovement).filter_by(company_id=cid, reference_type="delivery_challan", reference_id=dc.id).all()
        if mvs:
            for ln in dc.lines:
                bal = _get_or_create_balance_locked(cid, dc.warehouse_id, ln.company_product_id)
                bal.in_transit_qty = max(Decimal("0"), Decimal(str(bal.in_transit_qty)) - Decimal(str(ln.qty)))
                target_status = "issued_to_project" if dc.project_id else "delivered"
                for sl in ln.serial_links:
                    sn = db.session.get(InventorySerialNumber, sl.serial_id)
                    if sn and sn.status == "in_transit":
                        sn.status = target_status
    return dc


def render_challan_pdf_bytes(dc: DeliveryChallan) -> bytes:
    lh = get_letterhead_config(dc.company_id)
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    c.setFillColor(colors.HexColor("#1e293b"))
    c.rect(0, h - 66, w, 66, fill=1, stroke=0)
    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(36, h - 32, str(lh.get("legal_name") or lh.get("brand_name") or "Swaffy Solar OS"))
    c.setFont("Helvetica-Bold", 13)
    c.drawRightString(w - 36, h - 32, "DELIVERY CHALLAN")
    c.setFont("Helvetica", 9)
    c.drawRightString(w - 36, h - 48, f"{dc.challan_number}  |  {dc.dispatch_date.isoformat()}")

    y = h - 96
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 10)
    c.drawString(36, y, f"From Warehouse: {dc.warehouse.name if dc.warehouse else '-'}")
    c.drawRightString(w - 36, y, f"Recipient: {dc.recipient_name or '-'}")
    y -= 16
    c.setFont("Helvetica", 9)
    c.drawString(36, y, f"Vehicle: {dc.vehicle_number or '-'}  |  Transporter: {dc.transporter_name or '-'}")
    c.drawRightString(w - 36, y, f"Status: {dc.delivery_status.upper()}")
    y -= 26
    c.setFillColor(colors.HexColor("#f1f5f9"))
    c.rect(36, y - 4, w - 72, 18, fill=1, stroke=0)
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 9)
    c.drawString(42, y + 2, "Item Description")
    c.drawRightString(w - 42, y + 2, "Qty")
    y -= 18
    c.setFont("Helvetica", 9)
    for ln in dc.lines:
        c.drawString(42, y, (ln.product.name if ln.product else "Item")[:60])
        c.drawRightString(w - 42, y, f"{ln.qty}")
        y -= 16
    c.save()
    return buf.getvalue()


def review_inventory_transfer_approval(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    transfer: InventoryTransfer,
    decision: str,
) -> InventoryTransfer:
    require_any_active_workspace_permission(ctx, ("inventory:manage_financial_stock", "inventory:manage_warehouses"))
    if str(transfer.company_id) != ctx.company_id:
        raise WarehouseOpsError("Transfer not found.")
    if decision not in ("approved", "rejected"):
        raise WarehouseOpsError("Invalid approval decision.")
    with portable_atomic():
        tr = db.session.execute(lock_select(db.select(InventoryTransfer).filter_by(id=transfer.id))).scalar_one()
        tr.approval_status = decision
        tr.approved_by_id = actor.id
        tr.approved_at = datetime.now(timezone.utc)
        if decision == "approved" and tr.status == "requested":
            tr.status = "approved"
        elif decision == "rejected" and tr.status == "requested":
            tr.status = "cancelled"
    return tr
