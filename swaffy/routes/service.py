"""After-Sales Service blueprint: Warranties, AMC Schedules, and Support Tickets."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal, InvalidOperation

from flask import Blueprint, flash, g, redirect, render_template, request

from ..constants import AMC_FREQUENCIES, TICKET_PRIORITIES, TICKET_STATUSES, WARRANTY_CLAIM_TYPES
from ..extensions import db
from ..models import (
    AmcSchedule,
    CompanyMembership,
    CompanyProduct,
    Customer,
    Project,
    ServiceTicket,
    ServiceVisitReport,
    User,
    Warehouse,
    WarrantyClaim,
    WarrantyRecord,
)
from ..security import AuthorizationError, permission_required
from ..services.inventory_svc import InventoryServiceError
from ..services.service_svc import (
    ServiceModuleError,
    complete_amc_visit,
    create_amc_schedule,
    create_service_ticket,
    create_warranty,
    create_warranty_claim,
    issue_warranty_replacement,
    log_service_visit_report,
    review_warranty_claim,
    update_service_ticket,
)
from ..validators import parse_uuid

service_bp = Blueprint("service", __name__)


def _dec(raw: str | None, fallback: str = "0") -> Decimal:
    try:
        return Decimal((raw or fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _company_users(company_id: str) -> list[User]:
    cid = uuid.UUID(company_id)
    return (
        db.session.query(User)
        .join(CompanyMembership, CompanyMembership.user_id == User.id)
        .filter(CompanyMembership.company_id == cid, CompanyMembership.status == "active")
        .all()
    )


@service_bp.route("/service", methods=["GET", "POST"])
@permission_required("service:read")
def service_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("service:manage_tickets")

    if request.method == "POST":
        if not can_manage:
            flash("Missing service:manage_tickets permission.", "danger")
            return redirect("/service")
        action = request.form.get("action", "")
        try:
            if action == "create_warranty":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                if not cust:
                    raise ServiceModuleError("Select a valid customer.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                create_warranty(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    project=proj,
                    product_name=request.form.get("product_name") or "",
                    serial_number=request.form.get("serial_number") or "",
                    warranty_months=int(request.form.get("warranty_months") or "60"),
                    starts_on=date.fromisoformat(request.form.get("starts_on") or date.today().isoformat()),
                    notes=request.form.get("notes") or "",
                )
                flash("Warranty record added.", "success")
            elif action == "create_amc":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                if not cust:
                    raise ServiceModuleError("Select a valid customer.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                create_amc_schedule(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    project=proj,
                    title=request.form.get("title") or "",
                    frequency=request.form.get("frequency") or "quarterly",
                    next_service_date=date.fromisoformat(request.form.get("next_service_date") or date.today().isoformat()),
                    contract_value_inr=_dec(request.form.get("contract_value_inr")),
                    notes=request.form.get("notes") or "",
                )
                flash("AMC schedule created.", "success")
            elif action == "complete_amc":
                amc = db.session.query(AmcSchedule).filter_by(id=parse_uuid(request.form.get("schedule_id")), company_id=cid).first()
                if not amc:
                    raise ServiceModuleError("AMC schedule not found.")
                complete_amc_visit(ctx=ctx, schedule=amc)
                flash(f"AMC visit logged; next visit {amc.next_service_date}.", "success")
            elif action == "create_ticket":
                cust = db.session.query(Customer).filter_by(id=parse_uuid(request.form.get("customer_id")), company_id=cid).first()
                if not cust:
                    raise ServiceModuleError("Select a valid customer.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                tkt = create_service_ticket(
                    ctx=ctx,
                    actor=g.current_user,
                    customer=cust,
                    project=proj,
                    warranty_id=request.form.get("warranty_id"),
                    priority=request.form.get("priority") or "medium",
                    subject=request.form.get("subject") or "",
                    description=request.form.get("description") or "",
                    assigned_to_id=request.form.get("assigned_to_id"),
                )
                flash(f"Service ticket {tkt.ticket_number} created.", "success")
                return redirect(f"/service/tickets/{tkt.id}")
            elif action == "update_ticket":
                tkt = db.session.query(ServiceTicket).filter_by(id=parse_uuid(request.form.get("ticket_id")), company_id=cid).first()
                if not tkt:
                    raise ServiceModuleError("Ticket not found.")
                update_service_ticket(
                    ctx=ctx,
                    ticket=tkt,
                    status=request.form.get("status") or tkt.status,
                    assigned_to_id=request.form.get("assigned_to_id"),
                    resolution_notes=request.form.get("resolution_notes") or "",
                    csat_rating=int(request.form["csat_rating"]) if request.form.get("csat_rating") else None,
                    csat_feedback=request.form.get("csat_feedback") or "",
                )
                flash(f"Ticket {tkt.ticket_number} updated.", "success")
            elif action == "create_claim":
                w = db.session.query(WarrantyRecord).filter_by(id=parse_uuid(request.form.get("warranty_id")), company_id=cid).first()
                if not w:
                    raise ServiceModuleError("Select a valid warranty record.")
                tkt = db.session.query(ServiceTicket).filter_by(id=parse_uuid(request.form.get("ticket_id")), company_id=cid).first()
                clm = create_warranty_claim(
                    ctx=ctx,
                    actor=g.current_user,
                    warranty=w,
                    fault_description=request.form.get("fault_description") or "",
                    claim_type=request.form.get("claim_type") or "oem_replacement",
                    ticket=tkt,
                )
                flash(f"Warranty claim {clm.claim_number} submitted.", "success")
            elif action == "review_claim":
                clm = db.session.query(WarrantyClaim).filter_by(id=parse_uuid(request.form.get("claim_id")), company_id=cid).first()
                if not clm:
                    raise ServiceModuleError("Warranty claim not found.")
                review_warranty_claim(
                    ctx=ctx,
                    actor=g.current_user,
                    claim=clm,
                    decision=request.form.get("decision") or "approved",
                    resolution_notes=request.form.get("resolution_notes") or "",
                )
                flash(f"Claim {clm.claim_number} marked {clm.status}.", "success")
            elif action == "issue_claim_replacement":
                clm = db.session.query(WarrantyClaim).filter_by(id=parse_uuid(request.form.get("claim_id")), company_id=cid).first()
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                if not clm or not wh or not prod:
                    raise ServiceModuleError("Select valid claim, warehouse, and replacement product.")
                issue_warranty_replacement(
                    ctx=ctx,
                    actor=g.current_user,
                    claim=clm,
                    warehouse=wh,
                    product=prod,
                    serial_ids=request.form.getlist("serial_ids") or ([request.form["serial_id"]] if request.form.get("serial_id") else None),
                    resolution_notes=request.form.get("resolution_notes") or "",
                )
                flash(f"Replacement issued for claim {clm.claim_number}.", "success")
            elif action == "log_visit_report":
                tkt = db.session.query(ServiceTicket).filter_by(id=parse_uuid(request.form.get("ticket_id")), company_id=cid).first()
                amc = db.session.query(AmcSchedule).filter_by(id=parse_uuid(request.form.get("amc_schedule_id")), company_id=cid).first()
                log_service_visit_report(
                    ctx=ctx,
                    actor=g.current_user,
                    ticket=tkt,
                    amc_schedule=amc,
                    visit_date=date.fromisoformat(request.form["visit_date"]) if request.form.get("visit_date") else None,
                    findings=request.form.get("findings") or "",
                    work_done=request.form.get("work_done") or "",
                    customer_signoff_name=request.form.get("customer_signoff_name") or "",
                )
                flash("Service visit report logged.", "success")
            return redirect("/service")
        except (AuthorizationError, ServiceModuleError, InventoryServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "service/overview.html",
        active_nav="service",
        page_title="After-Sales Service, Warranties & AMC",
        tickets=db.session.query(ServiceTicket).filter_by(company_id=cid).order_by(ServiceTicket.created_at.desc()).limit(50).all(),
        warranties=db.session.query(WarrantyRecord).filter_by(company_id=cid).order_by(WarrantyRecord.expires_on.asc()).limit(50).all(),
        amc_schedules=db.session.query(AmcSchedule).filter_by(company_id=cid).order_by(AmcSchedule.next_service_date.asc()).limit(50).all(),
        claims=db.session.query(WarrantyClaim).filter_by(company_id=cid).order_by(WarrantyClaim.created_at.desc()).limit(30).all(),
        visit_reports=db.session.query(ServiceVisitReport).filter_by(company_id=cid).order_by(ServiceVisitReport.visit_date.desc()).limit(30).all(),
        customers=db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).all(),
        company_users=_company_users(ctx.company_id),
        priorities=TICKET_PRIORITIES,
        ticket_statuses=TICKET_STATUSES,
        amc_frequencies=AMC_FREQUENCIES,
        claim_types=WARRANTY_CLAIM_TYPES,
        can_manage=can_manage,
    )


@service_bp.route("/service/tickets/<ticket_id>", methods=["GET", "POST"])
@permission_required("service:read")
def service_ticket_detail(ticket_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    tid = parse_uuid(ticket_id)
    tkt = db.session.query(ServiceTicket).filter_by(id=tid, company_id=cid).first() if tid else None
    if not tkt:
        flash("Ticket not found.", "danger")
        return redirect("/service")

    can_manage = ctx.has("service:manage_tickets")
    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect(f"/service/tickets/{tkt.id}")
        try:
            update_service_ticket(
                ctx=ctx,
                ticket=tkt,
                status=request.form.get("status") or tkt.status,
                assigned_to_id=request.form.get("assigned_to_id"),
                resolution_notes=request.form.get("resolution_notes") or "",
                csat_rating=int(request.form["csat_rating"]) if request.form.get("csat_rating") else None,
                csat_feedback=request.form.get("csat_feedback") or "",
            )
            flash(f"Ticket {tkt.ticket_number} updated.", "success")
            return redirect(f"/service/tickets/{tkt.id}")
        except (AuthorizationError, ServiceModuleError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "service/ticket_detail.html",
        active_nav="service",
        page_title=tkt.ticket_number,
        ticket=tkt,
        statuses=TICKET_STATUSES,
        company_users=_company_users(ctx.company_id),
        visit_reports=db.session.query(ServiceVisitReport).filter_by(company_id=cid, ticket_id=tkt.id).order_by(ServiceVisitReport.visit_date.desc()).all(),
        can_manage=can_manage,
    )
