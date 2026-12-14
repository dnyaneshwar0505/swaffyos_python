"""After-Sales Service blueprint: Tickets, Ticket 360, Warranties, Claims & RMA, AMC Schedules, and Visit Reports."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timedelta, timezone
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
from ..security import AuthorizationError, any_permission_required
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


def _execute_service_post(ctx, cid: uuid.UUID, redirect_to: str, *, redirect_new_ticket: bool = False):
    """Shared action dispatcher for all Support Desk workflows."""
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
            if redirect_new_ticket:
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
        return redirect(redirect_to)
    except (AuthorizationError, ServiceModuleError, InventoryServiceError, ValueError) as exc:
        flash(str(exc), "danger")
        return None


@service_bp.route("/service", methods=["GET", "POST"])
@any_permission_required(("support:tickets:read", "service:read"))
def service_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("support:tickets:write", "service:manage_tickets"))

    if request.method == "POST":
        if not can_manage:
            flash("Missing service:manage_tickets permission.", "danger")
            return redirect("/service")
        res = _execute_service_post(ctx, cid, "/service", redirect_new_ticket=True)
        if res is not None:
            return res

    status_filter = (request.args.get("status") or "all").strip()
    priority_filter = (request.args.get("priority") or "all").strip()
    assignee_filter = parse_uuid(request.args.get("assigned_to_id"))
    search_q = (request.args.get("q") or "").strip().lower()

    all_tickets = db.session.query(ServiceTicket).filter_by(company_id=cid).order_by(ServiceTicket.created_at.desc()).limit(150).all()
    tickets = all_tickets
    if status_filter != "all":
        tickets = [t for t in tickets if t.status == status_filter]
    if priority_filter != "all":
        tickets = [t for t in tickets if t.priority == priority_filter]
    if assignee_filter:
        tickets = [t for t in tickets if t.assigned_to_id == assignee_filter]
    if search_q:
        tickets = [
            t for t in tickets
            if search_q in (t.ticket_number or "").lower()
            or search_q in (t.subject or "").lower()
            or search_q in ((t.customer.customer_name if t.customer else "") or "").lower()
        ]

    now_dt = datetime.now(timezone.utc)
    open_cnt = sum(1 for t in all_tickets if t.status in ("open", "in_progress", "assigned"))
    sla_breached = sum(1 for t in all_tickets if t.sla_due_at and t.sla_due_at.replace(tzinfo=timezone.utc) < now_dt and t.status not in ("resolved", "closed"))
    rated = [t.csat_rating for t in all_tickets if t.csat_rating]
    avg_csat = round(sum(rated) / len(rated), 1) if rated else 0
    active_warranties = db.session.query(WarrantyRecord).filter_by(company_id=cid, status="active").count()
    pending_claims = db.session.query(WarrantyClaim).filter_by(company_id=cid, status="submitted").count()
    due_amcs = db.session.query(AmcSchedule).filter(
        AmcSchedule.company_id == cid, AmcSchedule.status == "active", AmcSchedule.next_service_date <= date.today() + timedelta(days=14)
    ).count()

    return render_template(
        "service/overview.html",
        active_nav="service",
        page_title="Service Tickets & SLA Desk",
        tickets=tickets,
        open_cnt=open_cnt,
        sla_breached=sla_breached,
        avg_csat=avg_csat,
        rated_count=len(rated),
        active_warranties=active_warranties,
        pending_claims=pending_claims,
        due_amcs=due_amcs,
        warranties=db.session.query(WarrantyRecord).filter_by(company_id=cid).order_by(WarrantyRecord.expires_on.asc()).limit(50).all(),
        customers=db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        company_users=_company_users(ctx.company_id),
        priorities=TICKET_PRIORITIES,
        ticket_statuses=TICKET_STATUSES,
        status_filter=status_filter,
        priority_filter=priority_filter,
        assignee_filter=str(assignee_filter) if assignee_filter else "",
        search_q=request.args.get("q") or "",
        now_dt=now_dt,
        can_manage=can_manage,
    )


@service_bp.route("/service/warranties", methods=["GET", "POST"])
@any_permission_required(("support:warranties:read", "service:read"))
def service_warranties():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("support:warranties:write", "service:manage_tickets"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/service/warranties")
        res = _execute_service_post(ctx, cid, "/service/warranties")
        if res is not None:
            return res

    status_filter = (request.args.get("status") or "all").strip()
    search_q = (request.args.get("q") or "").strip().lower()
    today_dt = date.today()
    soon_dt = today_dt + timedelta(days=90)

    all_w = db.session.query(WarrantyRecord).filter_by(company_id=cid).order_by(WarrantyRecord.expires_on.asc()).all()
    warranties = all_w
    if status_filter == "expiring":
        warranties = [w for w in warranties if w.expires_on and today_dt <= w.expires_on <= soon_dt]
    elif status_filter == "expired":
        warranties = [w for w in warranties if w.expires_on and w.expires_on < today_dt]
    elif status_filter != "all":
        warranties = [w for w in warranties if w.status == status_filter]
    if search_q:
        warranties = [
            w for w in warranties
            if search_q in (w.product_name or "").lower()
            or search_q in (w.serial_number or "").lower()
            or search_q in ((w.customer.customer_name if w.customer else "") or "").lower()
        ]

    active_cnt = sum(1 for w in all_w if w.status == "active" and w.expires_on >= today_dt)
    expiring_cnt = sum(1 for w in all_w if w.expires_on and today_dt <= w.expires_on <= soon_dt)
    expired_cnt = sum(1 for w in all_w if w.expires_on and w.expires_on < today_dt)

    return render_template(
        "service/warranties.html",
        active_nav="support_warranties",
        page_title="Equipment Warranties",
        warranties=warranties,
        total_cnt=len(all_w),
        active_cnt=active_cnt,
        expiring_cnt=expiring_cnt,
        expired_cnt=expired_cnt,
        customers=db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        claim_types=WARRANTY_CLAIM_TYPES,
        status_filter=status_filter,
        search_q=request.args.get("q") or "",
        today_dt=today_dt,
        soon_dt=soon_dt,
        today_iso=today_dt.isoformat(),
        can_manage=can_manage,
    )


@service_bp.route("/service/claims", methods=["GET", "POST"])
@any_permission_required(("support:claims:read", "service:read"))
def service_claims():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("support:claims:write", "service:manage_tickets"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/service/claims")
        res = _execute_service_post(ctx, cid, "/service/claims")
        if res is not None:
            return res

    status_filter = (request.args.get("status") or "all").strip()
    search_q = (request.args.get("q") or "").strip().lower()

    all_claims = db.session.query(WarrantyClaim).filter_by(company_id=cid).order_by(WarrantyClaim.created_at.desc()).all()
    claims = all_claims
    if status_filter != "all":
        claims = [c for c in claims if c.status == status_filter]
    if search_q:
        claims = [
            c for c in claims
            if search_q in (c.claim_number or "").lower()
            or search_q in (c.fault_description or "").lower()
            or search_q in ((c.customer.customer_name if c.customer else "") or "").lower()
        ]

    return render_template(
        "service/claims.html",
        active_nav="support_claims",
        page_title="Warranty Claims & RMA Replacements",
        claims=claims,
        total_cnt=len(all_claims),
        submitted_cnt=sum(1 for c in all_claims if c.status == "submitted"),
        approved_cnt=sum(1 for c in all_claims if c.status == "approved"),
        replaced_cnt=sum(1 for c in all_claims if c.status == "replaced"),
        warranties=db.session.query(WarrantyRecord).filter_by(company_id=cid).order_by(WarrantyRecord.expires_on.desc()).all(),
        tickets=db.session.query(ServiceTicket).filter_by(company_id=cid).order_by(ServiceTicket.created_at.desc()).limit(50).all(),
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
        claim_types=WARRANTY_CLAIM_TYPES,
        status_filter=status_filter,
        search_q=request.args.get("q") or "",
        can_manage=can_manage,
    )


@service_bp.route("/service/amc", methods=["GET", "POST"])
@any_permission_required(("support:amc:read", "service:read"))
def service_amc():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("support:amc:write", "service:manage_tickets"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/service/amc")
        res = _execute_service_post(ctx, cid, "/service/amc")
        if res is not None:
            return res

    freq_filter = (request.args.get("frequency") or "all").strip()
    due_filter = (request.args.get("due") or "all").strip()
    today_dt = date.today()
    soon_dt = today_dt + timedelta(days=14)

    all_amcs = db.session.query(AmcSchedule).filter_by(company_id=cid).order_by(AmcSchedule.next_service_date.asc()).all()
    amc_schedules = all_amcs
    if freq_filter != "all":
        amc_schedules = [a for a in amc_schedules if a.frequency == freq_filter]
    if due_filter == "overdue":
        amc_schedules = [a for a in amc_schedules if a.next_service_date < today_dt]
    elif due_filter == "due_14d":
        amc_schedules = [a for a in amc_schedules if today_dt <= a.next_service_date <= soon_dt]

    active_cnt = sum(1 for a in all_amcs if a.status == "active")
    overdue_cnt = sum(1 for a in all_amcs if a.status == "active" and a.next_service_date < today_dt)
    due_soon_cnt = sum(1 for a in all_amcs if a.status == "active" and today_dt <= a.next_service_date <= soon_dt)
    total_contract_val = sum((Decimal(str(a.contract_value_inr or 0)) for a in all_amcs if a.status == "active"), Decimal("0.00"))

    return render_template(
        "service/amc.html",
        active_nav="support_amc",
        page_title="AMC Contracts & Preventive Schedules",
        amc_schedules=amc_schedules,
        active_cnt=active_cnt,
        overdue_cnt=overdue_cnt,
        due_soon_cnt=due_soon_cnt,
        total_contract_val=total_contract_val,
        customers=db.session.query(Customer).filter_by(company_id=cid, is_active=True).order_by(Customer.customer_name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        amc_frequencies=AMC_FREQUENCIES,
        freq_filter=freq_filter,
        due_filter=due_filter,
        today_dt=today_dt,
        soon_dt=soon_dt,
        today_iso=today_dt.isoformat(),
        can_manage=can_manage,
    )


@service_bp.route("/service/visits", methods=["GET", "POST"])
@any_permission_required(("support:visits:read", "service:read"))
def service_visits():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("support:visits:write", "service:manage_tickets"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/service/visits")
        res = _execute_service_post(ctx, cid, "/service/visits")
        if res is not None:
            return res

    search_q = (request.args.get("q") or "").strip().lower()
    reports = db.session.query(ServiceVisitReport).filter_by(company_id=cid).order_by(ServiceVisitReport.visit_date.desc(), ServiceVisitReport.created_at.desc()).limit(100).all()
    if search_q:
        reports = [
            r for r in reports
            if search_q in (r.work_done or "").lower()
            or search_q in (r.findings or "").lower()
            or search_q in (r.customer_signoff_name or "").lower()
        ]

    signed_cnt = sum(1 for r in reports if (r.customer_signoff_name or "").strip())

    return render_template(
        "service/visits.html",
        active_nav="support_visits",
        page_title="Technician Visit Reports",
        visit_reports=reports,
        total_cnt=len(reports),
        signed_cnt=signed_cnt,
        tickets=db.session.query(ServiceTicket).filter_by(company_id=cid).order_by(ServiceTicket.created_at.desc()).limit(50).all(),
        amc_schedules=db.session.query(AmcSchedule).filter_by(company_id=cid).order_by(AmcSchedule.next_service_date.asc()).limit(50).all(),
        search_q=request.args.get("q") or "",
        today_iso=date.today().isoformat(),
        can_manage=can_manage,
    )


@service_bp.route("/service/tickets/<ticket_id>", methods=["GET", "POST"])
@any_permission_required(("support:tickets:read", "service:read"))
def service_ticket_detail(ticket_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    tid = parse_uuid(ticket_id)
    tkt = db.session.query(ServiceTicket).filter_by(id=tid, company_id=cid).first() if tid else None
    if not tkt:
        flash("Ticket not found.", "danger")
        return redirect("/service")

    can_manage = ctx.has_any(("support:tickets:write", "service:manage_tickets"))
    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect(f"/service/tickets/{tkt.id}")
        action = request.form.get("action", "update_ticket")
        try:
            if action == "log_visit_report":
                log_service_visit_report(
                    ctx=ctx,
                    actor=g.current_user,
                    ticket=tkt,
                    visit_date=date.fromisoformat(request.form["visit_date"]) if request.form.get("visit_date") else None,
                    findings=request.form.get("findings") or "",
                    work_done=request.form.get("work_done") or "",
                    customer_signoff_name=request.form.get("customer_signoff_name") or "",
                )
                flash("Service visit report logged.", "success")
            else:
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
        except (AuthorizationError, ServiceModuleError, ValueError) as exc:
            flash(str(exc), "danger")

    return render_template(
        "service/ticket_detail.html",
        active_nav="service",
        page_title=tkt.ticket_number,
        ticket=tkt,
        statuses=TICKET_STATUSES,
        company_users=_company_users(ctx.company_id),
        visit_reports=db.session.query(ServiceVisitReport).filter_by(company_id=cid, ticket_id=tkt.id).order_by(ServiceVisitReport.visit_date.desc()).all(),
        today_iso=date.today().isoformat(),
        can_manage=can_manage,
    )
