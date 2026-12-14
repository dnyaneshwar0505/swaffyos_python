"""Purchase & Procurement blueprint: PR, PO, Approvals, GRN + Bulk Serials, Bills, Payments, Aging & Returns."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, redirect, render_template, request

from ..constants import PAYMENT_MODES, PO_STATUSES, PR_STATUSES
from ..extensions import db
from ..models import (
    BankCashAccount,
    CompanyProduct,
    GoodsReceiptNote,
    Project,
    PurchaseOrder,
    PurchaseRequisition,
    PurchaseReturn,
    Supplier,
    SupplierBill,
    SupplierPayment,
    SupplierPriceHistory,
    User,
    Warehouse,
)
from ..security import AuthorizationError, any_permission_required
from ..services.procurement_svc import (
    ProcurementServiceError,
    approve_purchase_order,
    compute_supplier_payables_aging,
    create_purchase_order,
    create_purchase_requisition,
    create_purchase_return,
    create_supplier_bill,
    receive_grn_against_po,
    record_supplier_payment,
    render_po_pdf_bytes,
    review_purchase_requisition,
    void_supplier_bill,
)
from ..validators import parse_uuid

procurement_bp = Blueprint("procurement", __name__)


def _dec(raw: str | None, fallback: str = "0") -> Decimal:
    try:
        return Decimal((raw or fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _opt_date(raw: str | None) -> date | None:
    if not raw or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


def _handle_procurement_post(ctx, cid: uuid.UUID, can_manage: bool, can_approve: bool) -> None:
    action = request.form.get("action", "")
    if action == "create_pr":
        prod_ids = request.form.getlist("company_product_id")
        qtys = request.form.getlist("qty")
        est_costs = request.form.getlist("estimated_unit_cost_inr")
        pr_items = []
        for idx, pid_raw in enumerate(prod_ids):
            pid = parse_uuid(pid_raw)
            if not pid:
                continue
            pr_items.append(
                {
                    "company_product_id": pid,
                    "qty": _dec(qtys[idx] if idx < len(qtys) else "0"),
                    "estimated_unit_cost_inr": _dec(est_costs[idx] if idx < len(est_costs) else "0"),
                }
            )
        proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
        wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
        create_purchase_requisition(
            ctx=ctx,
            actor=g.current_user,
            items=pr_items,
            project=proj,
            warehouse=wh,
            needed_by_date=_opt_date(request.form.get("needed_by_date")),
            notes=request.form.get("notes") or "",
        )
        flash("Purchase requisition submitted.", "success")
    elif action == "convert_pr_to_po":
        pr = db.session.query(PurchaseRequisition).filter_by(id=parse_uuid(request.form.get("pr_id")), company_id=cid).first()
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        wh = (
            db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
            or (db.session.get(Warehouse, pr.warehouse_id) if pr and pr.warehouse_id else None)
            or db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).first()
        )
        if not pr or pr.status != "approved" or not sup or not wh:
            raise ProcurementServiceError("Select an approved PR, supplier, and warehouse.")
        pr_po_items = []
        for ln in pr.lines:
            prod = db.session.get(CompanyProduct, ln.company_product_id)
            pr_po_items.append(
                {
                    "company_product_id": ln.company_product_id,
                    "qty": ln.qty,
                    "unit_price_inr": ln.estimated_unit_cost_inr,
                    "gst_rate_pct": prod.gst_rate_pct if prod else Decimal("12"),
                }
            )
        po = create_purchase_order(
            ctx=ctx,
            actor=g.current_user,
            supplier=sup,
            warehouse=wh,
            items=pr_po_items,
            project=db.session.get(Project, pr.project_id) if pr.project_id else None,
            pr=pr,
            auto_approve=can_approve,
            notes=f"Converted from {pr.pr_number}",
        )
        flash(f"Converted {pr.pr_number} -> PO {po.po_number}.", "success")
    elif action == "review_pr":
        pr = db.session.query(PurchaseRequisition).filter_by(id=parse_uuid(request.form.get("pr_id")), company_id=cid).first()
        if not pr:
            raise ProcurementServiceError("Purchase requisition not found.")
        review_purchase_requisition(ctx=ctx, actor=g.current_user, pr=pr, decision=request.form.get("decision") or "")
        flash(f"PR {pr.pr_number} {pr.status}.", "success")
    elif action == "create_po":
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
        if not sup or not wh:
            raise ProcurementServiceError("Select valid supplier and delivery warehouse.")
        proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
        pr = db.session.query(PurchaseRequisition).filter_by(id=parse_uuid(request.form.get("pr_id")), company_id=cid).first()
        prod_ids = request.form.getlist("company_product_id")
        qtys = request.form.getlist("qty")
        prices = request.form.getlist("unit_price_inr")
        gsts = request.form.getlist("gst_rate_pct")
        items = []
        for idx, pid_raw in enumerate(prod_ids):
            pid = parse_uuid(pid_raw)
            if not pid:
                continue
            items.append(
                {
                    "company_product_id": pid,
                    "qty": _dec(qtys[idx] if idx < len(qtys) else "0"),
                    "unit_price_inr": _dec(prices[idx] if idx < len(prices) else "0"),
                    "gst_rate_pct": _dec(gsts[idx] if idx < len(gsts) else "12", "12"),
                }
            )
        po = create_purchase_order(
            ctx=ctx,
            actor=g.current_user,
            supplier=sup,
            warehouse=wh,
            items=items,
            project=proj,
            pr=pr,
            order_date=_opt_date(request.form.get("order_date")),
            expected_date=_opt_date(request.form.get("expected_date")),
            auto_approve=(request.form.get("auto_approve") == "on" and can_approve),
            notes=request.form.get("notes") or "",
        )
        flash(f"Purchase Order {po.po_number} created ({po.status}).", "success")
    elif action == "approve_po":
        po = db.session.query(PurchaseOrder).filter_by(id=parse_uuid(request.form.get("po_id")), company_id=cid).first()
        if not po:
            raise ProcurementServiceError("Purchase Order not found.")
        approve_purchase_order(ctx=ctx, actor=g.current_user, po=po, decision=request.form.get("decision") or "approved")
        flash(f"PO {po.po_number} {po.status}.", "success")
    elif action == "receive_grn":
        po = db.session.query(PurchaseOrder).filter_by(id=parse_uuid(request.form.get("po_id")), company_id=cid).first()
        if not po:
            raise ProcurementServiceError("Purchase Order not found.")
        line_ids = request.form.getlist("po_line_id")
        rec_qtys = request.form.getlist("received_qty")
        serial_blocks = request.form.getlist("serial_numbers")
        receipts = []
        for idx, lid_raw in enumerate(line_ids):
            lid = parse_uuid(lid_raw)
            if not lid:
                continue
            q_val = _dec(rec_qtys[idx] if idx < len(rec_qtys) else "0")
            if q_val <= 0:
                continue
            raw_sn = serial_blocks[idx] if idx < len(serial_blocks) else ""
            sn_list = [s.strip() for s in raw_sn.replace(",", "\n").splitlines() if s.strip()]
            receipts.append({"po_line_id": lid, "qty": q_val, "serials": sn_list})
        grn = receive_grn_against_po(
            ctx=ctx,
            actor=g.current_user,
            po=po,
            line_receipts=receipts,
            receipt_date=_opt_date(request.form.get("receipt_date")),
            challan_number=request.form.get("challan_number") or "",
            vehicle_number=request.form.get("vehicle_number") or "",
            notes=request.form.get("notes") or "",
        )
        flash(f"GRN {grn.grn_number} received into stock.", "success")
    elif action == "create_supplier_bill":
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        if not sup:
            raise ProcurementServiceError("Select a valid supplier.")
        po = db.session.query(PurchaseOrder).filter_by(id=parse_uuid(request.form.get("po_id")), company_id=cid).first()
        grn = db.session.query(GoodsReceiptNote).filter_by(id=parse_uuid(request.form.get("grn_id")), company_id=cid).first()
        bill = create_supplier_bill(
            ctx=ctx,
            actor=g.current_user,
            supplier=sup,
            subtotal_inr=_dec(request.form.get("subtotal_inr")),
            gst_amount_inr=_dec(request.form.get("gst_amount_inr")),
            supplier_bill_no=request.form.get("supplier_bill_no") or "",
            po=po,
            grn=grn,
            bill_date=_opt_date(request.form.get("bill_date")),
            due_date=_opt_date(request.form.get("due_date")),
            notes=request.form.get("notes") or "",
        )
        flash(f"Supplier Bill {bill.bill_number} posted to AP.", "success")
    elif action == "record_supplier_payment":
        bill = db.session.query(SupplierBill).filter_by(id=parse_uuid(request.form.get("bill_id")), company_id=cid).first()
        if not bill:
            raise ProcurementServiceError("Supplier bill not found.")
        ba = db.session.query(BankCashAccount).filter_by(id=parse_uuid(request.form.get("bank_account_id")), company_id=cid).first()
        pay = record_supplier_payment(
            ctx=ctx,
            actor=g.current_user,
            bill=bill,
            amount_inr=_dec(request.form.get("amount_inr")),
            payment_mode=request.form.get("payment_mode") or "bank_transfer",
            bank_account=ba,
            reference_no=request.form.get("reference_no") or "",
            payment_date=_opt_date(request.form.get("payment_date")),
            notes=request.form.get("notes") or "",
        )
        flash(f"Supplier payment {pay.payment_number} recorded.", "success")
    elif action == "void_supplier_bill":
        bill = db.session.query(SupplierBill).filter_by(id=parse_uuid(request.form.get("bill_id")), company_id=cid).first()
        if not bill:
            raise ProcurementServiceError("Supplier bill not found.")
        void_supplier_bill(ctx=ctx, actor=g.current_user, bill=bill, reason=request.form.get("reason") or "")
        flash(f"Supplier bill {bill.bill_number} voided.", "info")
    elif action == "create_purchase_return":
        sup = db.session.query(Supplier).filter_by(id=parse_uuid(request.form.get("supplier_id")), company_id=cid).first()
        wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
        prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
        bill_ref = db.session.query(SupplierBill).filter_by(id=parse_uuid(request.form.get("bill_id")), company_id=cid).first()
        if not sup or not wh or not prod:
            raise ProcurementServiceError("Select valid supplier, warehouse, and product.")
        ret = create_purchase_return(
            ctx=ctx,
            actor=g.current_user,
            supplier=sup,
            warehouse=wh,
            product=prod,
            qty=_dec(request.form.get("qty")),
            unit_cost_inr=_dec(request.form.get("unit_cost_inr")),
            gst_rate_pct=_dec(request.form.get("gst_rate_pct")),
            bill=bill_ref,
            from_damaged=(request.form.get("from_damaged") == "on"),
            serial_ids=request.form.getlist("serial_ids"),
            reason=request.form.get("reason") or "",
        )
        flash(f"Purchase return {ret.return_number} completed.", "success")


def _build_procurement_context(cid: uuid.UUID, can_manage: bool, can_approve: bool) -> dict:
    return {
        "can_manage": can_manage,
        "can_approve": can_approve,
        "prs": db.session.query(PurchaseRequisition).filter_by(company_id=cid).order_by(PurchaseRequisition.created_at.desc()).limit(30).all(),
        "pos": db.session.query(PurchaseOrder).filter_by(company_id=cid).order_by(PurchaseOrder.created_at.desc()).limit(40).all(),
        "grns": db.session.query(GoodsReceiptNote).filter_by(company_id=cid).order_by(GoodsReceiptNote.created_at.desc()).limit(30).all(),
        "bills": db.session.query(SupplierBill).filter_by(company_id=cid).order_by(SupplierBill.created_at.desc()).limit(40).all(),
        "payments": db.session.query(SupplierPayment).filter_by(company_id=cid).order_by(SupplierPayment.created_at.desc()).limit(30).all(),
        "returns": db.session.query(PurchaseReturn).filter_by(company_id=cid).order_by(PurchaseReturn.created_at.desc()).limit(25).all(),
        "price_history": db.session.query(SupplierPriceHistory).filter_by(company_id=cid).order_by(SupplierPriceHistory.recorded_at.desc()).limit(40).all(),
        "aging_rows": compute_supplier_payables_aging(cid),
        "suppliers": db.session.query(Supplier).filter_by(company_id=cid, is_active=True).order_by(Supplier.name).all(),
        "warehouses": db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.name).all(),
        "products": db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        "projects": db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(40).all(),
        "bank_accounts": db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).all(),
        "payment_modes": PAYMENT_MODES,
        "po_statuses": PO_STATUSES,
        "pr_statuses": PR_STATUSES,
        "today_date": date.today(),
    }


def _render_procurement_page(template: str, active_nav: str, page_title: str, redirect_url: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("procurement:manage", "operations:manage_procurement"))
    can_approve = ctx.has("procurement:approve")

    if request.method == "POST":
        try:
            _handle_procurement_post(ctx, cid, can_manage, can_approve)
            return redirect(redirect_url)
        except (AuthorizationError, ProcurementServiceError) as exc:
            flash(str(exc), "danger")

    return render_template(
        template,
        active_nav=active_nav,
        page_title=page_title,
        **_build_procurement_context(cid, can_manage, can_approve),
    )


@procurement_bp.route("/procurement", methods=["GET", "POST"])
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def procurement_workspace():
    return _render_procurement_page("procurement/overview.html", "procurement", "Purchase Orders", "/procurement")


@procurement_bp.route("/procurement/grns", methods=["GET", "POST"])
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def procurement_grns():
    return _render_procurement_page("procurement/grns.html", "proc_grns", "Goods Receipt Notes (GRN)", "/procurement/grns")


@procurement_bp.route("/procurement/bills", methods=["GET", "POST"])
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def procurement_bills():
    return _render_procurement_page("procurement/bills.html", "proc_bills", "Supplier Bills & Payables", "/procurement/bills")


@procurement_bp.route("/procurement/requisitions", methods=["GET", "POST"])
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def procurement_requisitions():
    return _render_procurement_page("procurement/requisitions.html", "proc_requisitions", "Purchase Requisitions", "/procurement/requisitions")


@procurement_bp.route("/procurement/returns", methods=["GET", "POST"])
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def procurement_returns():
    return _render_procurement_page("procurement/returns.html", "proc_returns", "Purchase Returns & Price History", "/procurement/returns")


@procurement_bp.get("/api/procurement/po/<po_id>/pdf")
@any_permission_required(("procurement:read", "operations:manage_procurement"))
def download_po_pdf(po_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    pid = parse_uuid(po_id)
    po = db.session.query(PurchaseOrder).filter_by(id=pid, company_id=cid).first() if pid else None
    if not po:
        return Response("Purchase Order not found.", status=404)
    pdf_bytes = render_po_pdf_bytes(po)
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="{po.po_number}.pdf"'
    return resp
