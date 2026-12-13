"""After-Sales Service: Warranties, AMC Schedules, and Support Tickets services."""
from __future__ import annotations

import calendar
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal

from ..constants import AMC_FREQUENCIES, TICKET_PRIORITIES, TICKET_STATUSES, WARRANTY_CLAIM_STATUSES, WARRANTY_CLAIM_TYPES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    AmcSchedule,
    CompanyProduct,
    CompanyServiceCounter,
    Customer,
    InventoryMovement,
    InventoryMovementSerial,
    InventorySerialNumber,
    Project,
    ServiceTicket,
    ServiceVisitReport,
    User,
    Warehouse,
    WarrantyClaim,
    WarrantyRecord,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..sockets import emit_workspace_event
from ..validators import parse_uuid
from .accounting_svc import post_journal_in_tx
from .inventory_svc import _consume_weighted_avg, _get_or_create_balance_locked, _pick_serials_locked


class ServiceModuleError(Exception):
    pass


def _add_months(start_d: date, months: int) -> date:
    total_m = start_d.month - 1 + months
    year = start_d.year + total_m // 12
    month = total_m % 12 + 1
    day = min(start_d.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def create_warranty(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer,
    project: Project | None,
    product_name: str,
    serial_number: str,
    warranty_months: int,
    starts_on: date,
    notes: str = "",
) -> WarrantyRecord:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(customer.company_id) != ctx.company_id:
        raise ServiceModuleError("Customer not found.")
    clean_prod = product_name.strip()[:160]
    if not clean_prod or warranty_months < 1:
        raise ServiceModuleError("Product name and positive warranty months are required.")
    expires_on = _add_months(starts_on, warranty_months)
    with portable_atomic():
        w = WarrantyRecord(
            company_id=customer.company_id,
            customer_id=customer.id,
            project_id=project.id if project else None,
            product_name=clean_prod,
            serial_number=serial_number.strip()[:120],
            warranty_months=warranty_months,
            starts_on=starts_on,
            expires_on=expires_on,
            status="active",
            notes=notes.strip()[:400],
            created_by_id=actor.id,
        )
        db.session.add(w)
    return w


def create_amc_schedule(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer,
    project: Project | None,
    title: str,
    frequency: str,
    next_service_date: date,
    contract_value_inr: Decimal = Decimal("0"),
    notes: str = "",
) -> AmcSchedule:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(customer.company_id) != ctx.company_id:
        raise ServiceModuleError("Customer not found.")
    if frequency not in dict(AMC_FREQUENCIES):
        raise ServiceModuleError("Invalid AMC frequency.")
    clean_title = title.strip()[:160]
    if not clean_title:
        raise ServiceModuleError("AMC title is required.")
    with portable_atomic():
        amc = AmcSchedule(
            company_id=customer.company_id,
            customer_id=customer.id,
            project_id=project.id if project else None,
            title=clean_title,
            frequency=frequency,
            next_service_date=next_service_date,
            contract_value_inr=max(Decimal("0"), contract_value_inr),
            status="active",
            notes=notes.strip()[:400],
            created_by_id=actor.id,
        )
        db.session.add(amc)
    return amc


def complete_amc_visit(*, ctx: WorkspaceAuthorizationContext, schedule: AmcSchedule, visit_date: date | None = None) -> AmcSchedule:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(schedule.company_id) != ctx.company_id:
        raise ServiceModuleError("AMC schedule not found.")
    done_d = visit_date or date.today()
    months = {"quarterly": 3, "half_yearly": 6, "annual": 12}.get(schedule.frequency, 3)
    with portable_atomic():
        schedule.last_service_date = done_d
        schedule.next_service_date = _add_months(done_d, months)
    return schedule


def create_service_ticket(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer,
    project: Project | None = None,
    warranty_id: str | None = None,
    priority: str = "medium",
    subject: str = "",
    description: str = "",
    assigned_to_id: str | None = None,
) -> ServiceTicket:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(customer.company_id) != ctx.company_id:
        raise ServiceModuleError("Customer not found.")
    if priority not in dict(TICKET_PRIORITIES):
        raise ServiceModuleError("Invalid ticket priority.")
    clean_subj = subject.strip()[:160]
    if len(clean_subj) < 3:
        raise ServiceModuleError("Ticket subject must be at least 3 characters.")

    cid = uuid.UUID(ctx.company_id)
    assigned_uid = parse_uuid(assigned_to_id)
    with portable_atomic():
        counter = db.session.execute(lock_select(db.select(CompanyServiceCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyServiceCounter(company_id=cid, claim_last_number=0, ticket_last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.ticket_last_number = int(counter.ticket_last_number or 0) + 1
        tkt_num = f"TKT-{counter.ticket_last_number:04d}"
        while db.session.query(ServiceTicket).filter_by(company_id=cid, ticket_number=tkt_num).first():
            counter.ticket_last_number += 1
            tkt_num = f"TKT-{counter.ticket_last_number:04d}"
        sla_hours = {"urgent": 4, "high": 12, "medium": 24, "low": 48}.get(priority, 24)
        now_dt = datetime.now(timezone.utc)
        tkt = ServiceTicket(
            company_id=cid,
            ticket_number=tkt_num,
            customer_id=customer.id,
            project_id=project.id if project else None,
            warranty_id=parse_uuid(warranty_id),
            priority=priority,
            status="assigned" if assigned_uid else "open",
            subject=clean_subj,
            description=description.strip(),
            assigned_to_id=assigned_uid,
            sla_due_at=now_dt + timedelta(hours=sla_hours),
            created_by_id=actor.id,
        )
        db.session.add(tkt)
    emit_workspace_event(ctx.company_id, "ticket_created", f"Ticket {tkt.ticket_number}", tkt.subject)
    return tkt


def update_service_ticket(
    *,
    ctx: WorkspaceAuthorizationContext,
    ticket: ServiceTicket,
    status: str,
    assigned_to_id: str | None,
    resolution_notes: str = "",
    csat_rating: int | None = None,
    csat_feedback: str = "",
) -> ServiceTicket:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(ticket.company_id) != ctx.company_id:
        raise ServiceModuleError("Ticket not found.")
    if status not in dict(TICKET_STATUSES):
        raise ServiceModuleError("Invalid ticket status.")
    with portable_atomic():
        t = db.session.execute(lock_select(db.select(ServiceTicket).filter_by(id=ticket.id, company_id=ticket.company_id))).scalar_one()
        t.status = status
        t.assigned_to_id = parse_uuid(assigned_to_id)
        t.resolution_notes = resolution_notes.strip()
        if t.first_response_at is None and status in ("assigned", "in_progress", "resolved", "closed"):
            t.first_response_at = datetime.now(timezone.utc)
        if status in ("resolved", "closed") and t.resolved_at is None:
            t.resolved_at = datetime.now(timezone.utc)
        if csat_rating is not None and 1 <= csat_rating <= 5:
            t.csat_rating = csat_rating
        if csat_feedback.strip():
            t.csat_feedback = csat_feedback.strip()[:500]
    emit_workspace_event(ctx.company_id, "ticket_updated", f"{ticket.ticket_number} → {status}", ticket.subject)
    return ticket


def _next_claim_number(cid: uuid.UUID) -> str:
    counter = db.session.execute(lock_select(db.select(CompanyServiceCounter).filter_by(company_id=cid))).scalar_one_or_none()
    if not counter:
        counter = CompanyServiceCounter(company_id=cid, claim_last_number=0)
        db.session.add(counter)
        db.session.flush()
    counter.claim_last_number += 1
    return f"WCLM-{counter.claim_last_number:04d}"


def create_warranty_claim(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    warranty: WarrantyRecord,
    fault_description: str,
    claim_type: str = "oem_replacement",
    ticket: ServiceTicket | None = None,
) -> WarrantyClaim:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(warranty.company_id) != ctx.company_id or not fault_description.strip():
        raise ServiceModuleError("Valid warranty and fault description required.")
    if claim_type not in dict(WARRANTY_CLAIM_TYPES):
        claim_type = "oem_replacement"
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        claim = WarrantyClaim(
            company_id=cid,
            claim_number=_next_claim_number(cid),
            warranty_id=warranty.id,
            ticket_id=ticket.id if ticket and ticket.company_id == cid else None,
            customer_id=warranty.customer_id,
            claim_type=claim_type,
            fault_description=fault_description.strip()[:500],
            old_serial_number=warranty.serial_number,
            status="submitted",
            created_by_id=actor.id,
        )
        db.session.add(claim)
    return claim


def review_warranty_claim(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    claim: WarrantyClaim,
    decision: str,
    resolution_notes: str = "",
) -> WarrantyClaim:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(claim.company_id) != ctx.company_id:
        raise ServiceModuleError("Warranty claim not found.")
    if decision not in ("approved", "rejected", "resolved", "cancelled"):
        raise ServiceModuleError("Invalid claim status transition.")
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(WarrantyClaim).filter_by(id=claim.id))).scalar_one()
        locked.status = decision
        if resolution_notes.strip():
            locked.resolution_notes = resolution_notes.strip()[:500]
        if decision in ("rejected", "resolved", "cancelled"):
            locked.resolved_at = datetime.now(timezone.utc)
    return locked


def issue_warranty_replacement(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    claim: WarrantyClaim,
    warehouse: Warehouse,
    product: CompanyProduct,
    serial_ids: list[str] | None = None,
    resolution_notes: str = "",
) -> WarrantyClaim:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if str(claim.company_id) != ctx.company_id or str(warehouse.company_id) != ctx.company_id:
        raise ServiceModuleError("Claim or warehouse not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(WarrantyClaim).filter_by(id=claim.id))).scalar_one()
        bal = _get_or_create_balance_locked(cid, warehouse.id, product.id)
        if bal.available_qty < Decimal("1"):
            raise ServiceModuleError(f"No available stock for {product.name} in {warehouse.code}.")
        chosen_serial_ids = list(serial_ids) if serial_ids else None
        if product.is_serial_tracked and not chosen_serial_ids:
            from ..models import InventorySerialNumber

            auto_sn = (
                db.session.query(InventorySerialNumber)
                .filter_by(company_id=cid, warehouse_id=warehouse.id, company_product_id=product.id, status="available")
                .order_by(InventorySerialNumber.created_at.asc())
                .first()
            )
            if not auto_sn:
                raise ServiceModuleError(f"No available serial units for {product.name} in {warehouse.code}.")
            chosen_serial_ids = [str(auto_sn.id)]
        serials = _pick_serials_locked(cid, warehouse.id, product, Decimal("1"), chosen_serial_ids, "available")
        bal.on_hand_qty = Decimal(str(bal.on_hand_qty)) - Decimal("1")
        mv = InventoryMovement(
            company_id=cid,
            warehouse_id=warehouse.id,
            company_product_id=product.id,
            movement_type="warranty_replacement",
            qty_delta=Decimal("-1"),
            reference_type="warranty_claim",
            reference_id=locked.id,
            reason=f"Replacement issued for {locked.claim_number}",
            actor_user_id=actor.id,
        )
        db.session.add(mv)
        db.session.flush()
        unit_cost = _consume_weighted_avg(cid, warehouse.id, product.id, Decimal("1"), mv)
        if unit_cost > 0:
            post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=None,
                reference_type="warranty_claim",
                reference_id=locked.id,
                narration=f"Warranty replacement {locked.claim_number}: {product.name}",
                lines=[
                    {"account_code": "5200", "debit_inr": unit_cost, "description": f"Warranty repl. {locked.claim_number}"},
                    {"account_code": "1200", "credit_inr": unit_cost, "description": f"Issued from {warehouse.code}"},
                ],
            )
        sn_txt = ""
        for s_obj in serials:
            s_obj.status = "issued_to_project"
            sn_txt = s_obj.serial_number
            db.session.add(InventoryMovementSerial(company_id=cid, movement_id=mv.id, serial_id=s_obj.id))

        locked.replacement_warehouse_id = warehouse.id
        locked.replacement_product_id = product.id
        locked.replacement_serial_number = sn_txt
        locked.status = "replacement_issued"
        locked.resolution_notes = resolution_notes.strip()[:500] or "Replacement dispatched"
        locked.resolved_at = datetime.now(timezone.utc)
    return locked


def log_service_visit_report(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    ticket: ServiceTicket | None = None,
    amc_schedule: AmcSchedule | None = None,
    visit_date: date | None = None,
    findings: str = "",
    work_done: str = "",
    customer_signoff_name: str = "",
) -> ServiceVisitReport:
    require_active_workspace_permission(ctx, "service:manage_tickets")
    if not ticket and not amc_schedule:
        raise ServiceModuleError("Link the visit report to a ticket or AMC schedule.")
    if not work_done.strip():
        raise ServiceModuleError("Work done summary is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        rep = ServiceVisitReport(
            company_id=cid,
            ticket_id=ticket.id if ticket and ticket.company_id == cid else None,
            amc_schedule_id=amc_schedule.id if amc_schedule and amc_schedule.company_id == cid else None,
            technician_id=actor.id,
            visit_date=visit_date or datetime.now(timezone.utc).date(),
            findings=findings.strip()[:500],
            work_done=work_done.strip()[:500],
            customer_signoff_name=customer_signoff_name.strip()[:120],
        )
        db.session.add(rep)
    return rep
