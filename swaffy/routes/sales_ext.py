"""Sales Extensions blueprint: Sales Orders, Sales Returns, Lead Follow-Up Queue & Communication Logs."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation

from flask import Blueprint, flash, g, redirect, render_template, request

from ..constants import COMMUNICATION_CHANNELS, SALES_ORDER_STATUSES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    CommunicationLog,
    CompanyProduct,
    Customer,
    Invoice,
    Lead,
    Project,
    Quotation,
    SalesOrder,
    SalesReturn,
    Warehouse,
)
from ..security import AuthorizationError, any_permission_required
from ..services.crm_svc import visible_leads_query
from ..services.sales_ext_svc import (
    SalesExtError,
    create_sales_order,
    create_sales_return,
    log_communication,
    schedule_lead_followup,
    update_sales_order_status,
)
from ..validators import parse_uuid

sales_ext_bp = Blueprint("sales_ext", __name__)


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


@sales_ext_bp.route("/sales/orders", methods=["GET", "POST"])
@any_permission_required(("quotations:read_all", "quotations:read_assigned", "finance:read"))
def sales_orders_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("quotations:draft", "quotations:approve", "finance:manage_invoices"))

    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "create_so":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                q = db.session.query(Quotation).filter_by(id=parse_uuid(request.form.get("quotation_id")), company_id=cid).first()
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                so = create_sales_order(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    quotation=q,
                    project=proj,
                    order_date=_opt_date(request.form.get("order_date")),
                    expected_delivery_date=_opt_date(request.form.get("expected_delivery_date")),
                    total_amount_inr=_dec(request.form.get("total_amount_inr")) if request.form.get("total_amount_inr") else None,
                    notes=request.form.get("notes") or "",
                )
                flash(f"Sales Order {so.so_number} created.", "success")
            elif action == "update_so_status":
                so = db.session.query(SalesOrder).filter_by(id=parse_uuid(request.form.get("so_id")), company_id=cid).first()
                if not so:
                    raise SalesExtError("Sales Order not found.")
                update_sales_order_status(ctx=ctx, so=so, status=request.form.get("status") or "confirmed")
                flash(f"Sales Order {so.so_number} updated.", "success")
            elif action == "create_sr":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                inv = db.session.query(Invoice).filter_by(id=parse_uuid(request.form.get("invoice_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                sr = create_sales_return(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    invoice=inv,
                    warehouse=wh,
                    product=prod,
                    qty=_dec(request.form.get("qty"), "1"),
                    refund_amount_inr=_dec(request.form.get("refund_amount_inr")),
                    restock_to_damaged=(request.form.get("restock_to_damaged") == "on"),
                    serial_ids=request.form.getlist("serial_ids"),
                    reason=request.form.get("reason") or "",
                )
                flash(f"Sales Return {sr.sr_number} processed.", "success")
            elif action == "invoice_so":
                from ..services.finance_svc import create_studio_invoice

                so = db.session.query(SalesOrder).filter_by(id=parse_uuid(request.form.get("so_id")), company_id=cid).first()
                if not so:
                    raise SalesExtError("Sales Order not found.")
                so_lines = [
                    {
                        "company_product_id": str(ln.company_product_id) if ln.company_product_id else None,
                        "description": ln.item_name,
                        "hsn_code": ln.hsn_code or "854143",
                        "uom": ln.unit_of_measure or "unit",
                        "qty": float(ln.qty),
                        "rate": float(ln.unit_price_inr),
                    }
                    for ln in so.lines
                ] or [{"description": f"Sales Order {so.so_number}", "qty": 1, "rate": float(so.total_amount_inr or 0)}]
                cust = so.customer
                inv = create_studio_invoice(
                    ctx=ctx,
                    actor=g.current_user,
                    data={
                        "doc_type": "invoice",
                        "status": "draft",
                        "sales_order_id": str(so.id),
                        "quotation_id": str(so.quotation_id) if so.quotation_id else None,
                        "project_id": str(so.project_id) if so.project_id else None,
                        "customer_id": str(so.customer_id) if so.customer_id else None,
                        "gst_rate_pct": float(so.lines[0].gst_rate_pct) if so.lines else 12,
                        "line_items": so_lines,
                        "client_snapshot": {
                            "name": cust.customer_name if cust else f"SO {so.so_number}",
                            "phone": (cust.phone if cust else "") or "9999999999",
                            "email": cust.email if cust else "",
                            "gstin": cust.gstin if cust else "",
                            "address": cust.address if cust else "",
                        },
                    },
                )
                with portable_atomic():
                    so.status = "invoiced"
                flash(f"Draft Invoice {inv.invoice_number} created from {so.so_number}.", "success")
                return redirect(f"/finance/invoices?edit={inv.id}")
            elif action == "log_comm":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                lead = db.session.query(Lead).filter_by(id=parse_uuid(request.form.get("lead_id")), company_id=cid).first()
                log_communication(
                    ctx=ctx,
                    actor=g.current_user,
                    channel=request.form.get("channel") or "whatsapp",
                    recipient=request.form.get("recipient") or "",
                    subject=request.form.get("subject") or "",
                    message_body=request.form.get("message_body") or "",
                    lead=lead,
                    customer=cust,
                )
                flash("Communication logged.", "success")
            return redirect("/sales/orders")
        except (AuthorizationError, SalesExtError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "sales/orders.html",
        active_nav="sales_orders",
        page_title="Sales Orders, Returns & Comms",
        can_manage=can_manage,
        orders=db.session.query(SalesOrder).filter_by(company_id=cid).order_by(SalesOrder.created_at.desc()).limit(40).all(),
        returns=db.session.query(SalesReturn).filter_by(company_id=cid).order_by(SalesReturn.created_at.desc()).limit(30).all(),
        comms=db.session.query(CommunicationLog).filter_by(company_id=cid).order_by(CommunicationLog.created_at.desc()).limit(40).all(),
        customers=db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all(),
        quotations=db.session.query(Quotation).filter_by(company_id=cid).order_by(Quotation.created_at.desc()).limit(40).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(40).all(),
        invoices=db.session.query(Invoice).filter_by(company_id=cid, is_deleted=False).order_by(Invoice.created_at.desc()).limit(40).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).all(),
        so_statuses=SALES_ORDER_STATUSES,
        comm_channels=COMMUNICATION_CHANNELS,
    )


@sales_ext_bp.route("/leads/follow-ups", methods=["GET", "POST"])
@any_permission_required(("leads:read_all", "leads:read_assigned"))
def lead_followups_queue():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)

    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            lead = visible_leads_query(ctx, g.current_user).filter(Lead.id == parse_uuid(request.form.get("lead_id"))).first()
            if not lead:
                raise SalesExtError("Lead not found or access denied.")
            if action == "schedule_followup":
                dt_raw = (request.form.get("next_follow_up_at") or "").strip()
                dt_val = datetime.fromisoformat(dt_raw.replace("Z", "+00:00"))
                if dt_val.tzinfo is None:
                    dt_val = dt_val.replace(tzinfo=timezone.utc)
                schedule_lead_followup(
                    ctx=ctx,
                    actor=g.current_user,
                    lead=lead,
                    next_follow_up_at=dt_val,
                    follow_up_note=request.form.get("follow_up_note") or "",
                )
                flash(f"Follow-up scheduled for {lead.customer_name}.", "success")
            elif action == "log_call_comm":
                log_communication(
                    ctx=ctx,
                    actor=g.current_user,
                    channel=request.form.get("channel") or "call",
                    recipient=lead.phone,
                    subject=request.form.get("subject") or "Follow-up call",
                    message_body=request.form.get("message_body") or "",
                    lead=lead,
                )
                flash(f"Logged interaction with {lead.customer_name}.", "success")
            return redirect("/leads/follow-ups")
        except (AuthorizationError, SalesExtError, ValueError) as exc:
            flash(str(exc), "danger")

    now = datetime.now(timezone.utc)
    today = now.date()
    all_leads = visible_leads_query(ctx, g.current_user).filter(Lead.status.notin_(["won", "lost"])).all()
    overdue, due_today, upcoming, unscheduled = [], [], [], []
    for l in all_leads:
        if not l.next_follow_up_at:
            unscheduled.append(l)
            continue
        fdt = l.next_follow_up_at
        if fdt.tzinfo is None:
            fdt = fdt.replace(tzinfo=timezone.utc)
        if fdt.date() < today or (fdt.date() == today and fdt < now):
            overdue.append(l)
        elif fdt.date() == today:
            due_today.append(l)
        else:
            upcoming.append(l)

    return render_template(
        "sales/followups.html",
        active_nav="followups",
        page_title="Lead Follow-Up Queue",
        overdue=overdue,
        due_today=due_today,
        upcoming=upcoming,
        unscheduled=unscheduled[:25],
        comm_channels=COMMUNICATION_CHANNELS,
    )
