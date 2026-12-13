"""Purchase & Procurement Services: PR, PO, Approvals, GRN + Bulk Serials, Supplier Bills, Payments, Aging, Returns & Price History."""
from __future__ import annotations

import io
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal
from typing import Any

from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdf_canvas

from ..constants import PAYMENT_MODES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    BankCashAccount,
    CompanyProcurementCounter,
    CompanyProduct,
    GoodsReceiptLine,
    GoodsReceiptNote,
    GoodsReceiptSerial,
    InventoryBalance,
    InventoryMovement,
    InventoryMovementSerial,
    InventorySerialNumber,
    JournalEntry,
    Project,
    PurchaseOrder,
    PurchaseOrderLine,
    PurchaseRequisition,
    PurchaseRequisitionLine,
    PurchaseReturn,
    PurchaseReturnSerial,
    Supplier,
    SupplierBill,
    SupplierBillLine,
    SupplierPayment,
    SupplierPriceHistory,
    User,
    Warehouse,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission, require_any_active_workspace_permission
from ..sockets import emit_workspace_event
from .accounting_svc import post_journal_in_tx, reverse_journal_in_tx
from .inventory_svc import (
    _consume_weighted_avg,
    _current_unit_cost,
    _get_or_create_balance_locked,
    _pick_serials_locked,
    _update_weighted_avg,
    _validate_serials_in,
)
from .letterhead_svc import get_letterhead_config


class ProcurementServiceError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def _next_proc_number(cid: uuid.UUID, kind: str) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanyProcurementCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanyProcurementCounter(company_id=cid)
        db.session.add(counter)
        db.session.flush()
    mapping = {
        "pr": ("pr_last_number", "PR"),
        "po": ("po_last_number", "PO"),
        "grn": ("grn_last_number", "GRN"),
        "bill": ("bill_last_number", "BILL"),
        "pay": ("pay_last_number", "SPAY"),
        "ret": ("ret_last_number", "PRET"),
    }
    field, prefix = mapping[kind]
    nxt = int(getattr(counter, field) or 0) + 1
    setattr(counter, field, nxt)
    return f"{prefix}-{nxt:04d}"


def create_purchase_requisition(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    items: list[dict[str, Any]],
    project: Project | None = None,
    warehouse: Warehouse | None = None,
    needed_by_date: date | None = None,
    notes: str = "",
) -> PurchaseRequisition:
    require_any_active_workspace_permission(ctx, ("procurement:manage", "operations:manage_procurement"))
    if not items:
        raise ProcurementServiceError("Add at least one item to the purchase requisition.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        pr = PurchaseRequisition(
            company_id=cid,
            pr_number=_next_proc_number(cid, "pr"),
            project_id=project.id if project and project.company_id == cid else None,
            warehouse_id=warehouse.id if warehouse and warehouse.company_id == cid else None,
            needed_by_date=needed_by_date,
            status="submitted",
            notes=notes.strip()[:500],
            requested_by_id=actor.id,
        )
        db.session.add(pr)
        db.session.flush()
        added = 0
        for row in items:
            prod = db.session.query(CompanyProduct).filter_by(id=row["company_product_id"], company_id=cid).first()
            qty = Decimal(str(row.get("qty") or 0))
            if not prod or qty <= 0:
                continue
            db.session.add(
                PurchaseRequisitionLine(
                    company_id=cid,
                    requisition_id=pr.id,
                    company_product_id=prod.id,
                    qty=qty,
                    estimated_unit_cost_inr=_r2(row.get("estimated_unit_cost_inr") or 0),
                )
            )
            added += 1
        if added == 0:
            raise ProcurementServiceError("At least one valid product and positive quantity is required.")
    emit_workspace_event(ctx.company_id, "procurement_updated", f"PR {pr.pr_number}", "Submitted")
    return pr


def review_purchase_requisition(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    pr: PurchaseRequisition,
    decision: str,
) -> PurchaseRequisition:
    require_active_workspace_permission(ctx, "procurement:approve")
    if str(pr.company_id) != ctx.company_id:
        raise ProcurementServiceError("Requisition not found.")
    if decision not in ("approved", "rejected"):
        raise ProcurementServiceError("Invalid PR decision.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(PurchaseRequisition).filter_by(id=pr.id))).scalar_one()
        if locked.status != "submitted":
            raise ProcurementServiceError("Only submitted PRs can be reviewed.")
        locked.status = decision
        locked.approved_by_id = actor.id
        locked.approved_at = datetime.now(timezone.utc)
    return locked


def create_purchase_order(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    supplier: Supplier,
    warehouse: Warehouse,
    items: list[dict[str, Any]],
    project: Project | None = None,
    pr: PurchaseRequisition | None = None,
    order_date: date | None = None,
    expected_date: date | None = None,
    auto_approve: bool = False,
    notes: str = "",
) -> PurchaseOrder:
    require_any_active_workspace_permission(ctx, ("procurement:manage", "operations:manage_procurement"))
    cid = uuid.UUID(ctx.company_id)
    if str(supplier.company_id) != ctx.company_id or str(warehouse.company_id) != ctx.company_id:
        raise ProcurementServiceError("Invalid supplier or warehouse.")
    if not items:
        raise ProcurementServiceError("Add at least one PO line item.")
    if auto_approve:
        require_active_workspace_permission(ctx, "procurement:approve")

    with portable_atomic():
        po = PurchaseOrder(
            company_id=cid,
            po_number=_next_proc_number(cid, "po"),
            supplier_id=supplier.id,
            warehouse_id=warehouse.id,
            project_id=project.id if project and project.company_id == cid else None,
            pr_id=pr.id if pr and pr.company_id == cid else None,
            order_date=order_date or datetime.now(timezone.utc).date(),
            expected_date=expected_date,
            status="approved" if auto_approve else "pending_approval",
            approved_by_id=actor.id if auto_approve else None,
            approved_at=datetime.now(timezone.utc) if auto_approve else None,
            notes=notes.strip()[:1000],
            created_by_id=actor.id,
        )
        db.session.add(po)
        db.session.flush()

        sub = Decimal("0.00")
        gst_total = Decimal("0.00")
        added = 0
        for row in items:
            prod = db.session.query(CompanyProduct).filter_by(id=row["company_product_id"], company_id=cid).first()
            qty = Decimal(str(row.get("qty") or 0))
            price = _r2(row.get("unit_price_inr") or 0)
            gst_pct = _r2(row.get("gst_rate_pct") if row.get("gst_rate_pct") is not None else (prod.gst_rate_pct if prod else 12))
            if not prod or qty <= 0 or price < 0:
                continue
            line_sub = _r2(qty * price)
            line_gst = _r2(line_sub * gst_pct / Decimal("100"))
            line_tot = _r2(line_sub + line_gst)
            sub += line_sub
            gst_total += line_gst
            db.session.add(
                PurchaseOrderLine(
                    company_id=cid,
                    po_id=po.id,
                    company_product_id=prod.id,
                    ordered_qty=qty,
                    received_qty=Decimal("0"),
                    unit_price_inr=price,
                    gst_rate_pct=gst_pct,
                    line_total_inr=line_tot,
                )
            )
            db.session.add(
                SupplierPriceHistory(
                    company_id=cid,
                    supplier_id=supplier.id,
                    company_product_id=prod.id,
                    po_id=po.id,
                    unit_price_inr=price,
                    gst_rate_pct=gst_pct,
                )
            )
            added += 1
        if added == 0:
            raise ProcurementServiceError("At least one valid PO line item is required.")
        po.subtotal_inr = _r2(sub)
        po.gst_amount_inr = _r2(gst_total)
        po.total_amount_inr = _r2(sub + gst_total)
        if pr and pr.company_id == cid:
            pr.status = "converted"
    emit_workspace_event(ctx.company_id, "procurement_updated", f"PO {po.po_number}", f"₹{po.total_amount_inr}")
    return po


def approve_purchase_order(*, ctx: WorkspaceAuthorizationContext, actor: User, po: PurchaseOrder, decision: str = "approved") -> PurchaseOrder:
    if decision in ("cancelled", "closed"):
        require_any_active_workspace_permission(ctx, ("procurement:approve", "procurement:manage", "operations:manage_procurement"))
    else:
        require_active_workspace_permission(ctx, "procurement:approve")
    if str(po.company_id) != ctx.company_id:
        raise ProcurementServiceError("Purchase Order not found.")
    if decision not in ("approved", "cancelled", "closed"):
        raise ProcurementServiceError("Invalid PO decision.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(PurchaseOrder).filter_by(id=po.id))).scalar_one()
        if decision == "approved":
            if locked.status not in ("draft", "pending_approval"):
                raise ProcurementServiceError("Only draft or pending POs can be approved.")
            locked.status = "approved"
            locked.approved_by_id = actor.id
            locked.approved_at = datetime.now(timezone.utc)
        elif decision == "cancelled":
            any_rec = any(Decimal(str(ln.received_qty or 0)) > 0 for ln in locked.lines)
            if any_rec or locked.status not in ("draft", "pending_approval", "approved"):
                raise ProcurementServiceError("Cannot cancel a PO that already has receipts; use Short-Close instead.")
            locked.status = "cancelled"
        elif decision == "closed":
            if locked.status not in ("partially_received", "approved"):
                raise ProcurementServiceError("Only approved or partially received POs can be short-closed.")
            locked.status = "closed"
    return locked


def receive_grn_against_po(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    po: PurchaseOrder,
    line_receipts: list[dict[str, Any]],
    receipt_date: date | None = None,
    challan_number: str = "",
    vehicle_number: str = "",
    notes: str = "",
) -> GoodsReceiptNote:
    require_any_active_workspace_permission(ctx, ("procurement:manage", "inventory:manage_financial_stock", "operations:manage_procurement"))
    cid = uuid.UUID(ctx.company_id)
    if str(po.company_id) != ctx.company_id:
        raise ProcurementServiceError("Purchase Order not found.")

    with portable_atomic():
        locked_po = db.session.execute(lock_select(db.select(PurchaseOrder).filter_by(id=po.id))).scalar_one()
        if locked_po.status not in ("approved", "partially_received"):
            raise ProcurementServiceError("Only approved or partially received POs can receive GRN.")

        grn = GoodsReceiptNote(
            company_id=cid,
            grn_number=_next_proc_number(cid, "grn"),
            po_id=locked_po.id,
            supplier_id=locked_po.supplier_id,
            warehouse_id=locked_po.warehouse_id,
            receipt_date=receipt_date or datetime.now(timezone.utc).date(),
            challan_number=challan_number.strip()[:80],
            vehicle_number=vehicle_number.strip()[:40],
            notes=notes.strip()[:500],
            received_by_id=actor.id,
        )
        db.session.add(grn)
        db.session.flush()

        total_val = Decimal("0.00")
        lines_received = 0
        for rec in line_receipts:
            po_line = db.session.execute(
                lock_select(db.select(PurchaseOrderLine).filter_by(id=rec["po_line_id"], po_id=locked_po.id))
            ).scalar_one_or_none()
            if not po_line:
                continue
            qty = Decimal(str(rec.get("qty") or 0))
            if qty <= 0:
                continue
            remaining = Decimal(str(po_line.ordered_qty)) - Decimal(str(po_line.received_qty))
            if qty > remaining:
                raise ProcurementServiceError(f"GRN qty {qty} exceeds remaining PO qty {remaining}.")

            prod = db.session.get(CompanyProduct, po_line.company_product_id)
            if not prod:
                continue
            serial_list = [s.strip() for s in (rec.get("serials") or []) if s.strip()]
            if prod.is_serial_tracked:
                serial_list = _validate_serials_in(cid, prod, qty, serial_list)

            unit_cost = _r2(po_line.unit_price_inr)
            bal = _get_or_create_balance_locked(cid, locked_po.warehouse_id, prod.id)
            bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) + qty

            mv = InventoryMovement(
                company_id=cid,
                warehouse_id=locked_po.warehouse_id,
                company_product_id=prod.id,
                movement_type="grn_receipt",
                qty_delta=qty,
                reference_type="grn",
                reference_id=grn.id,
                reason=f"GRN {grn.grn_number} against {locked_po.po_number}",
                actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            _update_weighted_avg(cid, locked_po.warehouse_id, prod.id, qty, unit_cost, mv)

            created_serials: list[InventorySerialNumber] = []
            for sn in serial_list:
                s_obj = InventorySerialNumber(
                    company_id=cid,
                    company_product_id=prod.id,
                    warehouse_id=locked_po.warehouse_id,
                    serial_number=sn,
                    status="available",
                    unit_cost_inr=unit_cost,
                )
                db.session.add(s_obj)
                db.session.flush()
                db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))
                created_serials.append(s_obj)

            grn_line = GoodsReceiptLine(
                company_id=cid,
                grn_id=grn.id,
                po_line_id=po_line.id,
                company_product_id=prod.id,
                received_qty=qty,
                unit_cost_inr=unit_cost,
                serials_json=serial_list,
            )
            db.session.add(grn_line)
            db.session.flush()
            for s_obj in created_serials:
                db.session.add(GoodsReceiptSerial(company_id=cid, grn_line_id=grn_line.id, serial_id=s_obj.id))

            po_line.received_qty = Decimal(str(po_line.received_qty)) + qty
            total_val += _r2(qty * unit_cost)
            lines_received += 1

        if lines_received == 0:
            raise ProcurementServiceError("Enter at least one positive received quantity.")

        grn.total_value_inr = _r2(total_val)
        if grn.total_value_inr > 0:
            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=grn.receipt_date,
                reference_type="grn",
                reference_id=grn.id,
                narration=f"GRN {grn.grn_number} against {locked_po.po_number}",
                lines=[
                    {"account_code": "1200", "debit_inr": grn.total_value_inr, "project_id": locked_po.project_id, "supplier_id": locked_po.supplier_id, "description": f"{grn.grn_number} inventory inward"},
                    {"account_code": "2050", "credit_inr": grn.total_value_inr, "project_id": locked_po.project_id, "supplier_id": locked_po.supplier_id, "description": f"{grn.grn_number} unbilled GRN clearing"},
                ],
            )
        all_lines = db.session.query(PurchaseOrderLine).filter_by(po_id=locked_po.id).all()
        if all(Decimal(str(l.received_qty)) >= Decimal(str(l.ordered_qty)) for l in all_lines):
            locked_po.status = "received"
        else:
            locked_po.status = "partially_received"

    emit_workspace_event(ctx.company_id, "inventory_updated", f"GRN {grn.grn_number}", f"PO {locked_po.po_number} • ₹{grn.total_value_inr}")
    return grn


def create_supplier_bill(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    supplier: Supplier,
    subtotal_inr: Decimal,
    gst_amount_inr: Decimal = Decimal("0.00"),
    supplier_bill_no: str = "",
    po: PurchaseOrder | None = None,
    grn: GoodsReceiptNote | None = None,
    bill_date: date | None = None,
    due_date: date | None = None,
    lines: list[dict[str, Any]] | None = None,
    notes: str = "",
) -> SupplierBill:
    require_any_active_workspace_permission(ctx, ("procurement:manage", "finance:manage_accounting", "finance:manage_invoices"))
    sub = _r2(subtotal_inr)
    gst = _r2(max(Decimal("0.00"), gst_amount_inr))
    if sub <= 0 or str(supplier.company_id) != ctx.company_id:
        raise ProcurementServiceError("Valid supplier and positive bill subtotal required.")
    if grn and (grn.company_id != supplier.company_id or grn.supplier_id != supplier.id):
        raise ProcurementServiceError("Selected GRN does not belong to this supplier.")
    total = _r2(sub + gst)
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        if grn:
            existing_grn_bill = db.session.query(SupplierBill).filter(
                SupplierBill.company_id == cid, SupplierBill.grn_id == grn.id, SupplierBill.status != "void"
            ).first()
            if existing_grn_bill:
                raise ProcurementServiceError(f"GRN {grn.grn_number} is already billed under {existing_grn_bill.bill_number}.")
        proj_id = po.project_id if (po and po.company_id == cid) else None
        bill = SupplierBill(
            company_id=cid,
            bill_number=_next_proc_number(cid, "bill"),
            supplier_bill_no=supplier_bill_no.strip()[:80],
            supplier_id=supplier.id,
            po_id=po.id if po and po.company_id == cid else None,
            grn_id=grn.id if grn and grn.company_id == cid else None,
            project_id=proj_id,
            bill_date=bill_date or datetime.now(timezone.utc).date(),
            due_date=due_date,
            subtotal_inr=sub,
            gst_amount_inr=gst,
            total_amount_inr=total,
            paid_amount_inr=Decimal("0.00"),
            balance_due_inr=total,
            status="unpaid",
            notes=notes.strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(bill)
        db.session.flush()
        for ln in (lines or []):
            desc = str(ln.get("description") or "").strip()[:300]
            q_v = Decimal(str(ln.get("qty") or 1))
            p_v = _r2(ln.get("unit_price_inr") or 0)
            g_pct = _r2(ln.get("gst_rate_pct") or 12)
            if not desc or q_v <= 0:
                continue
            db.session.add(
                SupplierBillLine(
                    company_id=cid,
                    bill_id=bill.id,
                    company_product_id=ln.get("company_product_id"),
                    description=desc,
                    hsn_code=str(ln.get("hsn_code") or "")[:16],
                    qty=q_v,
                    unit_price_inr=p_v,
                    gst_rate_pct=g_pct,
                    line_total_inr=_r2(q_v * p_v * (Decimal("1") + g_pct / Decimal("100"))),
                )
            )
        debit_code = "2050" if grn else "1200"
        debit_desc = f"{bill.bill_number} clear GRN {grn.grn_number}" if grn else f"{bill.bill_number} inventory / purchase"
        gl_lines: list[dict[str, Any]] = [
            {"account_code": debit_code, "debit_inr": sub, "project_id": proj_id, "supplier_id": supplier.id, "description": debit_desc},
        ]
        if gst > 0:
            gl_lines.append({"account_code": "1300", "debit_inr": gst, "project_id": proj_id, "supplier_id": supplier.id, "description": f"{bill.bill_number} GST ITC"})
        gl_lines.append({"account_code": "2000", "credit_inr": total, "project_id": proj_id, "supplier_id": supplier.id, "description": f"{bill.bill_number} payable to {supplier.name}"})
        je = post_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id,
            entry_date=bill.bill_date,
            reference_type="supplier_bill",
            reference_id=bill.id,
            narration=f"Supplier Bill {bill.bill_number} ({supplier.name})",
            lines=gl_lines,
        )
        bill.journal_entry_id = je.id
    emit_workspace_event(ctx.company_id, "finance_updated", f"Bill {bill.bill_number}", f"₹{bill.total_amount_inr}")
    return bill


def void_supplier_bill(*, ctx: WorkspaceAuthorizationContext, actor: User, bill: SupplierBill, reason: str = "") -> SupplierBill:
    require_any_active_workspace_permission(ctx, ("finance:manage_accounting", "procurement:approve"))
    cid = uuid.UUID(ctx.company_id)
    if bill.company_id != cid:
        raise ProcurementServiceError("Supplier bill not found.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(SupplierBill).filter_by(id=bill.id, company_id=cid))).scalar_one()
        if locked.status == "void":
            raise ProcurementServiceError("Bill is already void.")
        if Decimal(str(locked.paid_amount_inr or 0)) > 0:
            raise ProcurementServiceError("Cannot void a supplier bill that has recorded payments.")
        locked.status = "void"
        locked.balance_due_inr = Decimal("0.00")
        je = db.session.get(JournalEntry, locked.journal_entry_id) if locked.journal_entry_id else (
            db.session.query(JournalEntry).filter_by(company_id=cid, reference_type="supplier_bill", reference_id=locked.id, status="posted").first()
        )
        if je and je.status == "posted":
            reverse_journal_in_tx(cid=cid, actor_user_id=actor.id, original_entry=je, reason=reason or f"Void bill {locked.bill_number}")
    return locked


def record_supplier_payment(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    bill: SupplierBill,
    amount_inr: Decimal,
    payment_mode: str = "bank_transfer",
    bank_account: BankCashAccount | None = None,
    reference_no: str = "",
    payment_date: date | None = None,
    notes: str = "",
) -> SupplierPayment:
    require_any_active_workspace_permission(ctx, ("finance:record_payments", "finance:manage_accounting", "procurement:approve"))
    if str(bill.company_id) != ctx.company_id:
        raise ProcurementServiceError("Supplier bill not found.")
    if payment_mode not in dict(PAYMENT_MODES):
        payment_mode = "bank_transfer"
    amt = _r2(amount_inr)
    if amt <= 0:
        raise ProcurementServiceError("Payment amount must be positive.")
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        locked_bill = db.session.execute(lock_select(db.select(SupplierBill).filter_by(id=bill.id))).scalar_one()
        if locked_bill.status == "void":
            raise ProcurementServiceError("Cannot pay a void bill.")
        if amt > Decimal(str(locked_bill.balance_due_inr)):
            raise ProcurementServiceError(f"Payment ₹{amt} exceeds balance due ₹{locked_bill.balance_due_inr}.")

        pay = SupplierPayment(
            company_id=cid,
            payment_number=_next_proc_number(cid, "pay"),
            supplier_id=locked_bill.supplier_id,
            bill_id=locked_bill.id,
            bank_account_id=bank_account.id if bank_account and bank_account.company_id == cid else None,
            amount_inr=amt,
            payment_mode=payment_mode,
            reference_no=reference_no.strip()[:80],
            payment_date=payment_date or datetime.now(timezone.utc).date(),
            notes=notes.strip()[:400],
            recorded_by_id=actor.id,
        )
        db.session.add(pay)
        locked_bill.paid_amount_inr = _r2(Decimal(str(locked_bill.paid_amount_inr)) + amt)
        locked_bill.balance_due_inr = max(Decimal("0.00"), _r2(Decimal(str(locked_bill.total_amount_inr)) - locked_bill.paid_amount_inr))
        locked_bill.status = "paid" if locked_bill.balance_due_inr == 0 else "partially_paid"

        if bank_account and bank_account.company_id == cid:
            locked_ba = db.session.execute(lock_select(db.select(BankCashAccount).filter_by(id=bank_account.id))).scalar_one()
            locked_ba.current_balance_inr = _r2(Decimal(str(locked_ba.current_balance_inr)) - amt)

        cash_code = "1000" if (payment_mode == "cash" or (bank_account and bank_account.account_kind == "cash")) else "1010"
        post_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id,
            entry_date=pay.payment_date,
            reference_type="supplier_payment",
            reference_id=pay.id,
            narration=f"Supplier Payment {pay.payment_number} for {locked_bill.bill_number}",
            lines=[
                {"account_code": "2000", "debit_inr": amt, "supplier_id": locked_bill.supplier_id, "description": f"{locked_bill.bill_number} settlement"},
                {"account_code": cash_code, "credit_inr": amt, "supplier_id": locked_bill.supplier_id, "description": f"{pay.payment_number} {payment_mode}"},
            ],
        )
    emit_workspace_event(ctx.company_id, "finance_updated", f"Paid {pay.payment_number}", f"₹{pay.amount_inr}")
    return pay


def create_purchase_return(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    supplier: Supplier,
    warehouse: Warehouse,
    product: CompanyProduct,
    qty: Decimal,
    unit_cost_inr: Decimal = Decimal("0.00"),
    gst_rate_pct: Decimal = Decimal("0.00"),
    bill: SupplierBill | None = None,
    from_damaged: bool = False,
    serial_ids: list[str] | None = None,
    reason: str = "",
) -> PurchaseReturn:
    require_any_active_workspace_permission(ctx, ("procurement:manage", "inventory:manage_financial_stock"))
    if qty <= 0 or not reason.strip():
        raise ProcurementServiceError("Positive quantity and return reason required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if from_damaged:
            if bal.damaged_qty < qty:
                raise ProcurementServiceError(f"Only {bal.damaged_qty} damaged units available.")
            serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "damaged")
            bal.damaged_qty = Decimal(str(bal.damaged_qty)) - qty
            mv = InventoryMovement(
                company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id,
                movement_type="supplier_return", qty_delta=Decimal("0"), damaged_qty_delta=-qty,
                reference_type="supplier", reference_id=supplier.id, reason=reason.strip()[:500], actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            resolved = _current_unit_cost(cid, warehouse.id, product.id, serials) or Decimal("0.00")
            eff_cost = _r2(unit_cost_inr) if unit_cost_inr > 0 else _r2(resolved)
        else:
            if bal.available_qty < qty:
                raise ProcurementServiceError(f"Insufficient available stock ({bal.available_qty}).")
            serials = _pick_serials_locked(cid, warehouse.id, product, qty, serial_ids, "available")
            bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - qty
            mv = InventoryMovement(
                company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id,
                movement_type="supplier_return", qty_delta=-qty,
                reference_type="supplier", reference_id=supplier.id, reason=reason.strip()[:500], actor_user_id=actor.id,
            )
            db.session.add(mv)
            db.session.flush()
            consumed = _consume_weighted_avg(cid, warehouse.id, product.id, qty, mv)
            eff_cost = _r2(unit_cost_inr) if unit_cost_inr > 0 else _r2(consumed)

        for s_obj in serials:
            s_obj.status = "returned_to_supplier"
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))

        sub_val = _r2(qty * eff_cost)
        gst_pct = max(Decimal("0.00"), _r2(gst_rate_pct))
        gst_val = _r2(sub_val * gst_pct / Decimal("100"))
        total = _r2(sub_val + gst_val)
        ret = PurchaseReturn(
            company_id=cid,
            return_number=_next_proc_number(cid, "ret"),
            supplier_id=supplier.id,
            warehouse_id=warehouse.id,
            company_product_id=product.id,
            bill_id=bill.id if bill and bill.company_id == cid else None,
            movement_id=mv.id,
            qty=qty,
            unit_cost_inr=eff_cost,
            gst_amount_inr=gst_val,
            total_amount_inr=total,
            from_damaged=from_damaged,
            reason=reason.strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(ret)
        db.session.flush()
        for s_obj in serials:
            db.session.add(PurchaseReturnSerial(company_id=cid, purchase_return_id=ret.id, serial_id=s_obj.id))
        if bill and bill.company_id == cid and total > 0:
            locked_bill = db.session.execute(lock_select(db.select(SupplierBill).filter_by(id=bill.id))).scalar_one_or_none()
            if locked_bill and locked_bill.status != "void":
                new_due = max(Decimal("0.00"), _r2(Decimal(str(locked_bill.balance_due_inr or 0)) - total))
                locked_bill.balance_due_inr = new_due
                if new_due == 0 and Decimal(str(locked_bill.total_amount_inr or 0)) > 0:
                    locked_bill.status = "paid"
        if total > 0:
            gl_lines = [
                {"account_code": "2000", "debit_inr": total, "supplier_id": supplier.id, "description": f"{ret.return_number} supplier debit"},
                {"account_code": "1200", "credit_inr": sub_val, "supplier_id": supplier.id, "description": f"{ret.return_number} stock returned"},
            ]
            if gst_val > 0:
                gl_lines.append({"account_code": "1300", "credit_inr": gst_val, "supplier_id": supplier.id, "description": f"{ret.return_number} GST ITC reversal"})
            je = post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=ret.return_date,
                reference_type="purchase_return",
                reference_id=ret.id,
                narration=f"Purchase Return {ret.return_number} to {supplier.name}",
                lines=gl_lines,
            )
            ret.journal_entry_id = je.id
    return ret


def compute_supplier_payables_aging(cid: uuid.UUID) -> list[dict[str, Any]]:
    today = datetime.now(timezone.utc).date()
    bills = db.session.query(SupplierBill).filter(
        SupplierBill.company_id == cid,
        SupplierBill.status.in_(["unpaid", "partially_paid", "overdue"]),
        SupplierBill.balance_due_inr > 0,
    ).all()
    buckets: dict[uuid.UUID, dict[str, Any]] = {}
    for b in bills:
        row = buckets.setdefault(
            b.supplier_id,
            {
                "supplier": b.supplier,
                "current_inr": Decimal("0.00"),
                "d1_30_inr": Decimal("0.00"),
                "d31_60_inr": Decimal("0.00"),
                "d61_plus_inr": Decimal("0.00"),
                "total_due_inr": Decimal("0.00"),
            },
        )
        due = Decimal(str(b.balance_due_inr or 0))
        overdue_days = (today - b.due_date).days if b.due_date else 0
        if overdue_days <= 0:
            row["current_inr"] += due
        elif overdue_days <= 30:
            row["d1_30_inr"] += due
        elif overdue_days <= 60:
            row["d31_60_inr"] += due
        else:
            row["d61_plus_inr"] += due
        row["total_due_inr"] += due
    return sorted(buckets.values(), key=lambda r: r["total_due_inr"], reverse=True)


def render_po_pdf_bytes(po: PurchaseOrder) -> bytes:
    lh = get_letterhead_config(po.company_id)
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    c.setFillColor(colors.HexColor("#0f766e"))
    c.rect(0, h - 70, w, 70, fill=1, stroke=0)
    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 16)
    c.drawString(36, h - 34, str(lh.get("legal_name") or lh.get("brand_name") or "Swaffy Solar OS"))
    c.setFont("Helvetica", 9)
    c.drawString(36, h - 52, f"GSTIN: {lh.get('gstin') or 'N/A'}  |  {lh.get('phone') or ''}")
    c.setFont("Helvetica-Bold", 14)
    c.drawRightString(w - 36, h - 34, "PURCHASE ORDER")
    c.setFont("Helvetica", 10)
    c.drawRightString(w - 36, h - 50, f"{po.po_number}  |  {po.order_date.isoformat()}")

    y = h - 100
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 10)
    c.drawString(36, y, f"Supplier: {po.supplier.name if po.supplier else '-'}")
    c.drawRightString(w - 36, y, f"Deliver To: {po.warehouse.name if po.warehouse else '-'}")
    y -= 15
    c.setFont("Helvetica", 9)
    c.drawString(36, y, f"GSTIN: {po.supplier.gstin if po.supplier else '-'}  |  Phone: {po.supplier.phone if po.supplier else '-'}")
    c.drawRightString(w - 36, y, f"Status: {po.status.upper()}")
    y -= 28

    c.setFillColor(colors.HexColor("#f1f5f9"))
    c.rect(36, y - 4, w - 72, 20, fill=1, stroke=0)
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 9)
    c.drawString(42, y + 2, "Product")
    c.drawRightString(340, y + 2, "Qty")
    c.drawRightString(415, y + 2, "Rate (INR)")
    c.drawRightString(475, y + 2, "GST%")
    c.drawRightString(w - 42, y + 2, "Total (INR)")
    y -= 20

    c.setFont("Helvetica", 9)
    for ln in po.lines:
        c.drawString(42, y, (ln.product.name if ln.product else "Item")[:48])
        c.drawRightString(340, y, f"{ln.ordered_qty}")
        c.drawRightString(415, y, f"{ln.unit_price_inr:,.2f}")
        c.drawRightString(475, y, f"{ln.gst_rate_pct}%")
        c.drawRightString(w - 42, y, f"{ln.line_total_inr:,.2f}")
        y -= 16
        if y < 90:
            c.showPage()
            y = h - 60

    y -= 10
    c.line(340, y + 8, w - 36, y + 8)
    c.setFont("Helvetica-Bold", 10)
    c.drawRightString(475, y - 6, "Subtotal:")
    c.drawRightString(w - 42, y - 6, f"INR {po.subtotal_inr:,.2f}")
    c.drawRightString(475, y - 22, "GST:")
    c.drawRightString(w - 42, y - 22, f"INR {po.gst_amount_inr:,.2f}")
    c.drawRightString(475, y - 38, "Grand Total:")
    c.drawRightString(w - 42, y - 38, f"INR {po.total_amount_inr:,.2f}")
    c.save()
    return buf.getvalue()
