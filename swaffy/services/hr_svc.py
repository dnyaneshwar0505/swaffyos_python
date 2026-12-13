"""Employee & HR Management Services: Departments, Designations, Employees, Attendance, Leaves, Payroll & Productivity."""
from __future__ import annotations

import calendar
import io
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from typing import Any

from flask import current_app
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdf_canvas
from sqlalchemy import func
from werkzeug.utils import secure_filename

from ..constants import ATTENDANCE_STATUSES, EMPLOYMENT_TYPES, LEAVE_TYPES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    AttendanceRecord,
    BankCashAccount,
    CompanyHrCounter,
    Department,
    Designation,
    EmployeeDocument,
    EmployeeProfile,
    LeaveRequest,
    PayrollRun,
    PayrollSlip,
    Project,
    ProjectStage,
    Quotation,
    ServiceTicket,
    SiteSurvey,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission, require_any_active_workspace_permission
from ..sockets import emit_workspace_event
from .accounting_svc import post_journal_in_tx
from .letterhead_svc import get_letterhead_config


class HrServiceError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def _next_emp_code(cid: uuid.UUID) -> str:
    counter = db.session.execute(
        lock_select(db.select(CompanyHrCounter).filter_by(company_id=cid))
    ).scalar_one_or_none()
    if not counter:
        counter = CompanyHrCounter(company_id=cid, emp_last_number=0)
        db.session.add(counter)
        db.session.flush()
    counter.emp_last_number += 1
    return f"EMP-{counter.emp_last_number:04d}"


def create_department(*, ctx: WorkspaceAuthorizationContext, name: str, code: str = "", head_user_id: uuid.UUID | None = None) -> Department:
    require_active_workspace_permission(ctx, "hr:manage")
    clean = name.strip()[:120]
    if not clean:
        raise HrServiceError("Department name is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        if db.session.query(Department).filter_by(company_id=cid, name=clean).first():
            raise HrServiceError(f"Department '{clean}' already exists.")
        dept = Department(company_id=cid, name=clean, code=code.strip().upper()[:24], head_user_id=head_user_id)
        db.session.add(dept)
    return dept


def create_designation(*, ctx: WorkspaceAuthorizationContext, name: str, department_id: uuid.UUID | None = None, level: str = "Executive") -> Designation:
    require_active_workspace_permission(ctx, "hr:manage")
    clean = name.strip()[:120]
    if not clean:
        raise HrServiceError("Designation name is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        if db.session.query(Designation).filter_by(company_id=cid, name=clean).first():
            raise HrServiceError(f"Designation '{clean}' already exists.")
        desig = Designation(company_id=cid, name=clean, department_id=department_id, level=level.strip()[:40] or "Executive")
        db.session.add(desig)
    return desig


def create_employee_profile(*, ctx: WorkspaceAuthorizationContext, data: dict[str, Any]) -> EmployeeProfile:
    require_active_workspace_permission(ctx, "hr:manage")
    full_name = str(data.get("full_name") or "").strip()[:120]
    if len(full_name) < 2:
        raise HrServiceError("Employee full name is required.")
    emp_type = str(data.get("employment_type") or "full_time")
    if emp_type not in dict(EMPLOYMENT_TYPES):
        emp_type = "full_time"
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        emp = EmployeeProfile(
            company_id=cid,
            user_id=data.get("user_id"),
            employee_code=_next_emp_code(cid),
            full_name=full_name,
            phone=str(data.get("phone") or "").strip()[:20],
            email=str(data.get("email") or "").strip().lower()[:254],
            department_id=data.get("department_id"),
            designation_id=data.get("designation_id"),
            joining_date=data.get("joining_date") or datetime.now(timezone.utc).date(),
            employment_type=emp_type,
            base_salary_inr=max(Decimal("0.00"), _r2(data.get("base_salary_inr") or 0)),
            hra_inr=max(Decimal("0.00"), _r2(data.get("hra_inr") or 0)),
            allowances_inr=max(Decimal("0.00"), _r2(data.get("allowances_inr") or 0)),
            pf_deduction_inr=max(Decimal("0.00"), _r2(data.get("pf_deduction_inr") or 0)),
            pan=str(data.get("pan") or "").strip().upper()[:16],
            bank_account=str(data.get("bank_account") or "").strip()[:32],
            ifsc=str(data.get("ifsc") or "").strip().upper()[:16],
            emergency_contact=str(data.get("emergency_contact") or "").strip()[:80],
            status="active",
        )
        db.session.add(emp)
    return emp


def mark_attendance(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    employee: EmployeeProfile,
    work_date: date,
    status: str = "present",
    project: Project | None = None,
    notes: str = "",
) -> AttendanceRecord:
    require_any_active_workspace_permission(ctx, ("hr:manage", "projects:manage"))
    if str(employee.company_id) != ctx.company_id:
        raise HrServiceError("Employee not found.")
    if status not in dict(ATTENDANCE_STATUSES):
        status = "present"
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        rec = db.session.query(AttendanceRecord).filter_by(company_id=cid, employee_id=employee.id, work_date=work_date).first()
        if not rec:
            rec = AttendanceRecord(company_id=cid, employee_id=employee.id, work_date=work_date)
            db.session.add(rec)
        rec.status = status
        rec.project_id = project.id if project and project.company_id == cid else None
        rec.notes = notes.strip()[:300]
        rec.marked_by_id = actor.id
    return rec


def submit_leave_request(
    *,
    ctx: WorkspaceAuthorizationContext,
    employee: EmployeeProfile,
    leave_type: str,
    start_date: date,
    end_date: date,
    reason: str = "",
) -> LeaveRequest:
    require_any_active_workspace_permission(ctx, ("hr:read", "hr:manage"))
    if str(employee.company_id) != ctx.company_id:
        raise HrServiceError("Employee not found.")
    if end_date < start_date:
        raise HrServiceError("Leave end date cannot precede start date.")
    if leave_type not in dict(LEAVE_TYPES):
        leave_type = "casual"
    days = Decimal(str((end_date - start_date).days + 1))
    with portable_atomic():
        lr = LeaveRequest(
            company_id=employee.company_id,
            employee_id=employee.id,
            leave_type=leave_type,
            start_date=start_date,
            end_date=end_date,
            days_count=days,
            reason=reason.strip()[:400],
            status="pending",
        )
        db.session.add(lr)
    return lr


def review_leave_request(*, ctx: WorkspaceAuthorizationContext, actor: User, leave_req: LeaveRequest, decision: str) -> LeaveRequest:
    if decision == "cancelled":
        require_any_active_workspace_permission(ctx, ("hr:read", "hr:manage"))
    else:
        require_active_workspace_permission(ctx, "hr:manage")
    if str(leave_req.company_id) != ctx.company_id or decision not in ("approved", "rejected", "cancelled"):
        raise HrServiceError("Invalid leave request or decision.")
    with portable_atomic():
        leave_req.status = decision
        leave_req.reviewed_by_id = actor.id
        leave_req.reviewed_at = datetime.now(timezone.utc)
        if decision == "approved":
            cur_d = leave_req.start_date
            while cur_d <= leave_req.end_date:
                att = db.session.query(AttendanceRecord).filter_by(
                    company_id=leave_req.company_id, employee_id=leave_req.employee_id, work_date=cur_d
                ).first()
                if not att:
                    att = AttendanceRecord(
                        company_id=leave_req.company_id,
                        employee_id=leave_req.employee_id,
                        work_date=cur_d,
                    )
                    db.session.add(att)
                att.status = "on_leave"
                att.notes = f"Approved {leave_req.leave_type} leave"[:300]
                att.marked_by_id = actor.id
                cur_d += timedelta(days=1)
    return leave_req


def run_monthly_payroll(*, ctx: WorkspaceAuthorizationContext, actor: User, pay_month: str) -> PayrollRun:
    require_active_workspace_permission(ctx, "hr:payroll")
    clean_month = pay_month.strip()[:7]
    if len(clean_month) != 7 or clean_month[4] != "-":
        raise HrServiceError("Enter pay month in YYYY-MM format.")
    cid = uuid.UUID(ctx.company_id)
    year_num, mon_num = int(clean_month[:4]), int(clean_month[5:7])
    month_days = calendar.monthrange(year_num, mon_num)[1]
    month_start = date(year_num, mon_num, 1)
    month_end = date(year_num + (1 if mon_num == 12 else 0), 1 if mon_num == 12 else mon_num + 1, 1)

    with portable_atomic():
        if db.session.query(PayrollRun).filter_by(company_id=cid, pay_month=clean_month).first():
            raise HrServiceError(f"Payroll for {clean_month} already exists.")
        emps = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").all()
        if not emps:
            raise HrServiceError("Add at least one active employee before running payroll.")

        run = PayrollRun(company_id=cid, pay_month=clean_month, status="processed", processed_by_id=actor.id)
        db.session.add(run)
        db.session.flush()

        tot_gross = Decimal("0.00")
        tot_ded = Decimal("0.00")
        tot_net = Decimal("0.00")
        for emp in emps:
            att_rows = db.session.query(AttendanceRecord).filter(
                AttendanceRecord.company_id == cid,
                AttendanceRecord.employee_id == emp.id,
                AttendanceRecord.work_date >= month_start,
                AttendanceRecord.work_date < month_end,
            ).all()
            unpaid_leave_dates: set[date] = set()
            approved_unpaid = db.session.query(LeaveRequest).filter(
                LeaveRequest.company_id == cid,
                LeaveRequest.employee_id == emp.id,
                LeaveRequest.status == "approved",
                LeaveRequest.leave_type.in_(("unpaid", "lop")),
                LeaveRequest.start_date < month_end,
                LeaveRequest.end_date >= month_start,
            ).all()
            for lr in approved_unpaid:
                d_cur = max(month_start, lr.start_date)
                d_end = min(month_end - timedelta(days=1), lr.end_date)
                while d_cur <= d_end:
                    unpaid_leave_dates.add(d_cur)
                    d_cur += timedelta(days=1)

            absent_days = sum(
                Decimal("1") for a in att_rows if a.status == "absent" or (a.status == "on_leave" and a.work_date in unpaid_leave_dates)
            ) + sum(Decimal("0.5") for a in att_rows if a.status == "half_day")
            absent_days = max(absent_days, Decimal(str(len(unpaid_leave_dates))))
            payable_days = max(Decimal("0"), Decimal(str(month_days)) - absent_days)
            factor = payable_days / Decimal(str(month_days))
            monthly_gross = _r2(Decimal(str(emp.base_salary_inr)) + Decimal(str(emp.hra_inr)) + Decimal(str(emp.allowances_inr)))
            gross = _r2(monthly_gross * factor)
            ded = _r2(Decimal(str(emp.pf_deduction_inr))) if gross > 0 else Decimal("0.00")
            net = max(Decimal("0.00"), _r2(gross - ded))
            tot_gross += gross
            tot_ded += ded
            tot_net += net
            db.session.add(
                PayrollSlip(
                    company_id=cid,
                    payroll_run_id=run.id,
                    employee_id=emp.id,
                    working_days=month_days,
                    payable_days=payable_days,
                    gross_inr=gross,
                    deductions_inr=ded,
                    net_pay_inr=net,
                )
            )
        run.total_gross_inr = _r2(tot_gross)
        run.total_deductions_inr = _r2(tot_ded)
        run.total_net_inr = _r2(tot_net)
    emit_workspace_event(ctx.company_id, "hr_updated", f"Payroll {clean_month}", f"₹{run.total_net_inr}")
    return run


def mark_payroll_paid(*, ctx: WorkspaceAuthorizationContext, actor: User, run: PayrollRun, bank_account: BankCashAccount | None = None) -> PayrollRun:
    require_active_workspace_permission(ctx, "hr:payroll")
    if str(run.company_id) != ctx.company_id:
        raise HrServiceError("Payroll run not found.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        locked = db.session.execute(lock_select(db.select(PayrollRun).filter_by(id=run.id))).scalar_one()
        if locked.status == "paid":
            return locked
        locked.status = "paid"
        locked.paid_at = datetime.now(timezone.utc)
        locked_ba: BankCashAccount | None = None
        if bank_account and bank_account.company_id == cid:
            locked_ba = db.session.execute(lock_select(db.select(BankCashAccount).filter_by(id=bank_account.id, company_id=cid))).scalar_one_or_none()
        elif not bank_account:
            cands = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True, account_kind="bank").all()
            chosen = next((b for b in cands if b.is_default), None) or (cands[0] if len(cands) == 1 else None)
            if chosen:
                locked_ba = db.session.execute(lock_select(db.select(BankCashAccount).filter_by(id=chosen.id, company_id=cid))).scalar_one_or_none()

        cash_code = "1000" if (locked_ba and locked_ba.account_kind == "cash") else "1010"
        if locked.total_net_inr > 0:
            if locked_ba:
                locked_ba.current_balance_inr = _r2(Decimal(str(locked_ba.current_balance_inr or 0)) - Decimal(str(locked.total_net_inr)))
            j = post_journal_in_tx(
                cid=cid,
                actor_user_id=actor.id,
                entry_date=datetime.now(timezone.utc).date(),
                reference_type="payroll",
                reference_id=locked.id,
                narration=f"Payroll disbursement for {locked.pay_month}",
                lines=[
                    {"account_code": "5400", "debit_inr": locked.total_net_inr, "description": f"Salaries {locked.pay_month}"},
                    {"account_code": cash_code, "credit_inr": locked.total_net_inr, "description": f"Bank payout {locked.pay_month}"},
                ],
            )
            locked.journal_entry_id = j.id
    return locked


def add_employee_document(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    employee: EmployeeProfile,
    doc_type: str,
    title: str,
    file_url: str = "",
    file_storage=None,
) -> EmployeeDocument:
    require_active_workspace_permission(ctx, "hr:manage")
    if str(employee.company_id) != ctx.company_id or not title.strip():
        raise HrServiceError("Employee and document title required.")
    saved_url = file_url.strip()[:500]
    if file_storage and getattr(file_storage, "filename", ""):
        raw = file_storage.read(5 * 1024 * 1024)
        if raw:
            fname = f"{uuid.uuid4().hex[:12]}_{secure_filename(file_storage.filename)}"
            base_dir = Path(current_app.root_path).parent / "static" / "uploads" / "hr" / ctx.company_id
            base_dir.mkdir(parents=True, exist_ok=True)
            (base_dir / fname).write_bytes(raw)
            saved_url = f"/static/uploads/hr/{ctx.company_id}/{fname}"
    if not saved_url:
        raise HrServiceError("Upload a file or provide a document URL.")
    with portable_atomic():
        doc = EmployeeDocument(
            company_id=employee.company_id,
            employee_id=employee.id,
            doc_type=doc_type.strip()[:40] or "id_proof",
            title=title.strip()[:160],
            file_url=saved_url,
            uploaded_by_id=actor.id,
        )
        db.session.add(doc)
    return doc


def compute_employee_productivity(cid: uuid.UUID) -> list[dict[str, Any]]:
    emps = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").all()
    rows: list[dict[str, Any]] = []
    for emp in emps:
        surveys = db.session.query(SiteSurvey).filter_by(company_id=cid, surveyor_id=emp.user_id, status="completed").count() if emp.user_id else 0
        quotes_won = db.session.query(Quotation).filter(
            Quotation.company_id == cid, Quotation.created_by_id == emp.user_id, Quotation.status.in_(["accepted", "converted"])
        ).count() if emp.user_id else 0
        stages_done = db.session.query(ProjectStage).filter_by(
            company_id=cid, responsible_user_id=emp.user_id, status="completed"
        ).count() if emp.user_id else 0
        tickets_resolved = db.session.query(ServiceTicket).filter(
            ServiceTicket.company_id == cid, ServiceTicket.assigned_to_id == emp.user_id, ServiceTicket.status.in_(["resolved", "closed"])
        ).count() if emp.user_id else 0
        rows.append(
            {
                "employee": emp,
                "surveys_completed": surveys,
                "quotes_won": quotes_won,
                "stages_completed": stages_done,
                "tickets_resolved": tickets_resolved,
            }
        )
    return rows


def render_payslip_pdf_bytes(slip: PayrollSlip) -> bytes:
    lh = get_letterhead_config(slip.company_id)
    emp = slip.employee
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    c.setFillColor(colors.HexColor("#0f766e"))
    c.rect(0, h - 64, w, 64, fill=1, stroke=0)
    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 15)
    c.drawString(36, h - 32, str(lh.get("legal_name") or lh.get("brand_name") or "Swaffy Solar OS"))
    c.setFont("Helvetica-Bold", 12)
    c.drawRightString(w - 36, h - 32, f"PAYSLIP — {slip.payroll_run.pay_month if slip.payroll_run else ''}")

    y = h - 98
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 11)
    c.drawString(36, y, f"{emp.full_name} ({emp.employee_code})")
    y -= 16
    c.setFont("Helvetica", 9)
    c.drawString(36, y, f"Department: {emp.department.name if emp.department else '-'}  |  Designation: {emp.designation.name if emp.designation else '-'}")
    y -= 14
    c.drawString(36, y, f"Payable Days: {slip.payable_days} / {slip.working_days}  |  PAN: {emp.pan or '-'}")
    y -= 28
    c.setFont("Helvetica-Bold", 10)
    c.drawString(36, y, f"Gross Pay: INR {slip.gross_inr:,.2f}")
    y -= 16
    c.drawString(36, y, f"Deductions (PF/Other): INR {slip.deductions_inr:,.2f}")
    y -= 18
    c.setFont("Helvetica-Bold", 12)
    c.drawString(36, y, f"Net Pay: INR {slip.net_pay_inr:,.2f}")
    c.save()
    return buf.getvalue()
