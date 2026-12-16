"""Sales Extensions: Sales Orders, Sales Returns, Lead Follow-Up Queue (#15) & WhatsApp/Email Communication Logs."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

from ..constants import COMMUNICATION_CHANNELS, SALES_ORDER_STATUSES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    CommunicationLog,
    CompanyProduct,
    CompanySalesCounter,
    Customer,
    InventoryMovement,
    InventoryMovementSerial,
    InventorySerialNumber,
    Invoice,
    Lead,
    LeadActivity,
    Project,
    Quotation,
    QuotationLineItem,
    SalesOrder,
    SalesOrderLine,
    SalesReturn,
    SalesReturnSerial,
    User,
    Warehouse,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission, require_any_active_workspace_permission
from ..sockets import emit_workspace_event
from .accounting_svc import post_journal_in_tx
from .inventory_svc import _current_unit_cost, _get_or_create_balance_locked, _update_weighted_avg


class SalesExtError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def _next_sales_number(cid: uuid.UUID, kind: str) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanySalesCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanySalesCounter(company_id=cid, so_last_number=0, sr_last_number=0)
        db.session.add(counter)
        db.session.flush()
    if kind == "so":
        counter.so_last_number += 1
        return f"SO-{counter.so_last_number:04d}"
    counter.sr_last_number += 1
    return f"SR-{counter.sr_last_number:04d}"


def create_sales_order(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer | None = None,
    quotation: Quotation | None = None,
    project: Project | None = None,
    warehouse: Warehouse | None = None,
    order_date: date | None = None,
    expected_delivery_date: date | None = None,
    total_amount_inr: Decimal | None = None,
    items: list[dict[str, object]] | None = None,
    notes: str = "",
) -> SalesOrder:
    require_any_active_workspace_permission(ctx, ("quotations:draft", "quotations:approve", "finance:manage_invoices"))
    cid = uuid.UUID(ctx.company_id)
    amt = _r2(total_amount_inr) if total_amount_inr is not None else _r2(quotation.grand_total_inr if quotation else 0)
    if amt <= 0 and not items:
        raise SalesExtError("Sales Order total amount must be positive.")

    with portable_atomic():
        so = SalesOrder(
            company_id=cid,
            so_number=_next_sales_number(cid, "so"),
            quotation_id=quotation.id if quotation and quotation.company_id == cid else None,
            customer_id=customer.id if customer and customer.company_id == cid else (project.customer_id if project else None),
            project_id=project.id if project and project.company_id == cid else None,
            warehouse_id=warehouse.id if warehouse and warehouse.company_id == cid else None,
            order_date=order_date or datetime.now(timezone.utc).date(),
            expected_delivery_date=expected_delivery_date,
            status="confirmed",
            tax_mode=quotation.tax_mode if quotation else "intra_state_cgst_sgst",
            total_amount_inr=max(Decimal("0.00"), amt),
            notes=notes.strip()[:1000],
            created_by_id=actor.id,
        )
        db.session.add(so)
        db.session.flush()

        sub = Decimal("0.00")
        gst_tot = Decimal("0.00")
        added_lines = 0
        src_items = list(items or [])
        if not src_items and quotation and quotation.company_id == cid:
            q_lines = db.session.query(QuotationLineItem).filter_by(quotation_id=quotation.id, company_id=cid).all()
            src_items = [
                {
                    "company_product_id": li.company_product_id,
                    "item_name": li.item_name,
                    "hsn_code": li.hsn_code,
                    "unit_of_measure": li.unit_of_measure,
                    "qty": li.quantity,
                    "unit_price_inr": li.unit_price_inr,
                    "gst_rate_pct": li.gst_rate_pct,
                }
                for li in q_lines
            ]
        for row in src_items:
            nm = str(row.get("item_name") or "").strip()[:160]
            q_v = Decimal(str(row.get("qty") or 0))
            p_v = _r2(row.get("unit_price_inr") or 0)
            g_pct = _r2(row.get("gst_rate_pct") or 12)
            if not nm or q_v <= 0:
                continue
            line_sub = _r2(q_v * p_v)
            line_gst = _r2(line_sub * g_pct / Decimal("100"))
            line_tot = _r2(line_sub + line_gst)
            sub += line_sub
            gst_tot += line_gst
            db.session.add(
                SalesOrderLine(
                    company_id=cid,
                    sales_order_id=so.id,
                    company_product_id=row.get("company_product_id"),
                    item_name=nm,
                    hsn_code=str(row.get("hsn_code") or "")[:16],
                    unit_of_measure=str(row.get("unit_of_measure") or "piece")[:24],
                    qty=q_v,
                    unit_price_inr=p_v,
                    gst_rate_pct=g_pct,
                    tax_amount_inr=line_gst,
                    line_total_inr=line_tot,
                )
            )
            added_lines += 1
        if added_lines > 0 and (total_amount_inr is None or total_amount_inr <= 0):
            so.subtotal_inr = _r2(sub)
            so.gst_amount_inr = _r2(gst_tot)
            if quotation and _r2(quotation.grand_total_inr or 0) > 0:
                so.total_amount_inr = _r2(quotation.grand_total_inr)
            else:
                so.total_amount_inr = _r2(sub + gst_tot)
        elif so.subtotal_inr == 0:
            so.subtotal_inr = so.total_amount_inr
        if Decimal(str(so.total_amount_inr or 0)) <= 0:
            raise SalesExtError("Sales Order total amount must be positive.")

        # Cross-module sync: Approved Sales Order -> Project Material Requirements when project & warehouse exist
        if so.project_id:
            target_wh = (
                (warehouse if warehouse and warehouse.company_id == cid else None)
                or db.session.query(Warehouse).filter_by(company_id=cid, is_default=True, is_active=True).first()
                or db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).first()
            )
            if target_wh:
                from ..models import ProjectMaterialReservation

                db.session.flush()
                for s_ln in db.session.query(SalesOrderLine).filter_by(sales_order_id=so.id, company_id=cid).all():
                    if not s_ln.company_product_id:
                        continue
                    exists_bom = db.session.query(ProjectMaterialReservation).filter_by(
                        company_id=cid, project_id=so.project_id, warehouse_id=target_wh.id, company_product_id=s_ln.company_product_id
                    ).first()
                    if not exists_bom:
                        db.session.add(
                            ProjectMaterialReservation(
                                company_id=cid,
                                project_id=so.project_id,
                                warehouse_id=target_wh.id,
                                company_product_id=s_ln.company_product_id,
                                planned_qty=s_ln.qty,
                                unit_of_measure=(s_ln.unit_of_measure or "piece")[:24],
                                notes=f"From {so.so_number}",
                                status="planned",
                                created_by_id=actor.id,
                            )
                        )
    emit_workspace_event(ctx.company_id, "sales_updated", f"Sales Order {so.so_number}", f"₹{so.total_amount_inr}")
    return so


def update_sales_order_status(*, ctx: WorkspaceAuthorizationContext, so: SalesOrder, status: str) -> SalesOrder:
    require_any_active_workspace_permission(ctx, ("quotations:approve", "finance:manage_invoices", "projects:manage"))
    if str(so.company_id) != ctx.company_id or status not in dict(SALES_ORDER_STATUSES):
        raise SalesExtError("Invalid sales order or status.")
    with portable_atomic():
        so.status = status
    return so


def create_sales_return(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer | None = None,
    invoice: Invoice | None = None,
    warehouse: Warehouse | None = None,
    product: CompanyProduct | None = None,
    qty: Decimal = Decimal("1"),
    refund_amount_inr: Decimal = Decimal("0.00"),
    restock_to_damaged: bool = False,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> SalesReturn:
    require_any_active_workspace_permission(ctx, ("finance:manage_invoices", "inventory:manage_financial_stock"))
    if qty <= 0 or not reason.strip():
        raise SalesExtError("Positive quantity and return reason required.")
    cid = uuid.UUID(ctx.company_id)
    amt = _r2(max(Decimal("0.00"), refund_amount_inr))
    eff_customer = customer if customer and customer.company_id == cid else (
        db.session.get(Customer, invoice.customer_id) if invoice and invoice.customer_id else None
    )

    with portable_atomic():
        sr = SalesReturn(
            company_id=cid,
            sr_number=_next_sales_number(cid, "sr"),
            invoice_id=invoice.id if invoice and invoice.company_id == cid else None,
            customer_id=eff_customer.id if eff_customer else None,
            warehouse_id=warehouse.id if warehouse and warehouse.company_id == cid else None,
            company_product_id=product.id if product and product.company_id == cid else None,
            qty=qty,
            refund_amount_inr=amt,
            restock_to_damaged=restock_to_damaged,
            reason=reason.strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(sr)
        db.session.flush()
        if warehouse and product and warehouse.company_id == cid and product.company_id == cid:
            bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
            clean_sn_ids = [uuid.UUID(s.strip()) for s in (serial_ids or []) if s.strip()]
            serial_objs: list[InventorySerialNumber] = []
            if clean_sn_ids:
                serial_objs = list(
                    db.session.execute(
                        lock_select(
                            db.select(InventorySerialNumber).filter(
                                InventorySerialNumber.company_id == cid,
                                InventorySerialNumber.company_product_id == product.id,
                                InventorySerialNumber.id.in_(clean_sn_ids),
                            )
                        )
                    ).scalars().all()
                )
            if restock_to_damaged:
                bal.damaged_qty = Decimal(str(bal.damaged_qty)) + qty
                mv = InventoryMovement(
                    company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id,
                    movement_type="sales_return_damaged", qty_delta=Decimal("0"), damaged_qty_delta=qty,
                    reference_type="sales_return", reference_id=sr.id,
                    reason=f"Sales Return (Damaged) {sr.sr_number}: {reason.strip()[:200]}", actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
            else:
                bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty
                mv = InventoryMovement(
                    company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id,
                    movement_type="sales_return_in", qty_delta=qty, reference_type="sales_return", reference_id=sr.id,
                    reason=f"Sales Return {sr.sr_number}: {reason.strip()[:200]}", actor_user_id=actor.id,
                )
                db.session.add(mv)
                db.session.flush()
                ret_c = _current_unit_cost(cid, warehouse.id, product.id, serial_objs)
                _update_weighted_avg(cid, warehouse.id, product.id, qty, ret_c, mv)
            sr.movement_id = mv.id
            for s_obj in serial_objs:
                s_obj.warehouse_id = warehouse.id
                s_obj.status = "damaged" if restock_to_damaged else "available"
                db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                db.session.add(SalesReturnSerial(company_id=cid, sales_return_id=sr.id, serial_id=s_obj.id))

        if amt > 0 and not (invoice and invoice.company_id == cid):
            je = post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=sr.return_date,
                reference_type="sales_return",
                reference_id=sr.id,
                narration=f"Sales Return {sr.sr_number}",
                lines=[
                    {"account_code": "4000", "debit_inr": amt, "customer_id": sr.customer_id, "description": f"{sr.sr_number} sales return"},
                    {"account_code": "1100", "credit_inr": amt, "customer_id": sr.customer_id, "description": f"{sr.sr_number} customer credit"},
                ],
            )
            sr.journal_entry_id = je.id

    if amt > 0 and invoice and invoice.company_id == cid:
        from .finance_svc import create_studio_invoice

        cn = create_studio_invoice(
            ctx=ctx,
            actor=actor,
            data={
                "doc_type": "credit_note",
                "status": "issued",
                "customer_id": str(sr.customer_id) if sr.customer_id else None,
                "original_invoice_id": str(invoice.id),
                "place_of_supply": invoice.place_of_supply or "27-MH",
                "gst_rate_pct": float(invoice.gst_rate_pct or 0),
                "line_items": [
                    {
                        "company_product_id": str(product.id) if product else None,
                        "description": f"Sales Return {sr.sr_number}: {reason.strip()[:120]}",
                        "hsn_code": product.hsn_code if product and product.hsn_code else "854143",
                        "qty": float(qty),
                        "rate": float(_r2(amt / (Decimal("1") + (Decimal(str(invoice.gst_rate_pct or 0)) / Decimal("100"))) / qty)),
                    }
                ],
            },
        )
        with portable_atomic():
            sr_locked = db.session.get(SalesReturn, sr.id)
            if sr_locked:
                sr_locked.credit_note_invoice_id = cn.id
                sr_locked.journal_entry_id = cn.journal_entry_id
                sr = sr_locked
    return sr


def schedule_lead_followup(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    lead: Lead,
    next_follow_up_at: datetime,
    follow_up_note: str = "",
) -> Lead:
    require_any_active_workspace_permission(ctx, ("leads:update_all", "leads:update_assigned"))
    if str(lead.company_id) != ctx.company_id:
        raise SalesExtError("Lead not found.")
    with portable_atomic():
        lead.next_follow_up_at = next_follow_up_at
        lead.follow_up_note = follow_up_note.strip()[:300]
        db.session.add(
            LeadActivity(
                company_id=lead.company_id,
                lead_id=lead.id,
                activity_type="followup_scheduled",
                summary=f"Follow-up scheduled for {next_follow_up_at.strftime('%Y-%m-%d %H:%M')} — {lead.follow_up_note}".strip(" —"),
                actor_user_id=actor.id,
            )
        )
    return lead


def log_communication(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    channel: str,
    recipient: str,
    message_body: str,
    subject: str = "",
    direction: str = "outbound",
    lead: Lead | None = None,
    customer: Customer | None = None,
) -> CommunicationLog:
    require_any_active_workspace_permission(ctx, ("leads:update_all", "leads:update_assigned", "customers:manage", "quotations:send"))
    if channel not in dict(COMMUNICATION_CHANNELS):
        channel = "whatsapp"
    if not recipient.strip() or not message_body.strip():
        raise SalesExtError("Recipient and message body are required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        log = CommunicationLog(
            company_id=cid,
            lead_id=lead.id if lead and lead.company_id == cid else None,
            customer_id=customer.id if customer and customer.company_id == cid else None,
            channel=channel,
            direction="inbound" if direction == "inbound" else "outbound",
            recipient=recipient.strip()[:254],
            subject=subject.strip()[:200],
            message_body=message_body.strip(),
            status="logged",
            actor_user_id=actor.id,
        )
        db.session.add(log)
        if lead and lead.company_id == cid:
            db.session.add(
                LeadActivity(
                    company_id=cid,
                    lead_id=lead.id,
                    activity_type=f"comm_{channel}",
                    summary=f"{channel.title()} to {log.recipient}: {log.message_body[:120]}",
                    actor_user_id=actor.id,
                )
            )
    return log
