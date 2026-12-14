"""Employee & HR Management Services: Departments, Designations, Employees, Attendance, Leaves, Payroll & Productivity."""
from __future__ import annotations

import calendar
import csv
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
    CompanyHoliday,
    CompanyHrCounter,
    Department,
    Designation,
    EmployeeDocument,
    EmployeeProfile,
    HrCandidate,
    HrJobOpening,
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
            reporting_manager_id=data.get("reporting_manager_id"),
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
            uan_number=str(data.get("uan_number") or "").strip()[:24],
            esi_number=str(data.get("esi_number") or "").strip()[:24],
            aadhaar_last4=str(data.get("aadhaar_last4") or "").strip()[:4],
            bank_account=str(data.get("bank_account") or "").strip()[:32],
            ifsc=str(data.get("ifsc") or "").strip().upper()[:16],
            emergency_contact=str(data.get("emergency_contact") or "").strip()[:80],
            status="active",
        )
        db.session.add(emp)
    return emp


def update_employee_profile(
    *,
    ctx: WorkspaceAuthorizationContext,
    employee: EmployeeProfile,
    data: dict[str, Any],
) -> EmployeeProfile:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:employees:write"))
    if str(employee.company_id) != ctx.company_id:
        raise HrServiceError("Employee not found.")
    full_name = str(data.get("full_name") or employee.full_name).strip()[:120]
    if len(full_name) < 2:
        raise HrServiceError("Employee full name is required.")
    emp_type = str(data.get("employment_type") or employee.employment_type or "full_time")
    if emp_type not in dict(EMPLOYMENT_TYPES):
        emp_type = "full_time"
    status_val = str(data.get("status") or employee.status or "active")
    if status_val not in ("active", "inactive", "on_notice", "exited"):
        status_val = "active"
    with portable_atomic():
        employee.full_name = full_name
        employee.phone = str(data.get("phone") or "").strip()[:20]
        employee.email = str(data.get("email") or "").strip().lower()[:254]
        employee.user_id = data.get("user_id")
        employee.reporting_manager_id = data.get("reporting_manager_id")
        employee.department_id = data.get("department_id")
        employee.designation_id = data.get("designation_id")
        if data.get("joining_date"):
            employee.joining_date = data["joining_date"]
        employee.exit_date = data.get("exit_date")
        employee.employment_type = emp_type
        employee.base_salary_inr = max(Decimal("0.00"), _r2(data.get("base_salary_inr") or 0))
        employee.hra_inr = max(Decimal("0.00"), _r2(data.get("hra_inr") or 0))
        employee.allowances_inr = max(Decimal("0.00"), _r2(data.get("allowances_inr") or 0))
        employee.pf_deduction_inr = max(Decimal("0.00"), _r2(data.get("pf_deduction_inr") or 0))
        employee.pan = str(data.get("pan") or "").strip().upper()[:16]
        employee.uan_number = str(data.get("uan_number") or "").strip()[:24]
        employee.esi_number = str(data.get("esi_number") or "").strip()[:24]
        employee.aadhaar_last4 = str(data.get("aadhaar_last4") or "").strip()[:4]
        employee.bank_account = str(data.get("bank_account") or "").strip()[:32]
        employee.ifsc = str(data.get("ifsc") or "").strip().upper()[:16]
        employee.emergency_contact = str(data.get("emergency_contact") or "").strip()[:80]
        employee.status = status_val
    return employee


def mark_attendance(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    employee: EmployeeProfile,
    work_date: date,
    status: str = "present",
    project: Project | None = None,
    hours_worked: Decimal | None = None,
    overtime_hours: Decimal | None = None,
    notes: str = "",
) -> AttendanceRecord:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:attendance:write", "projects:manage"))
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
        if hours_worked is not None:
            rec.hours_worked = max(Decimal("0.00"), _r2(hours_worked))
        if overtime_hours is not None:
            rec.overtime_hours = max(Decimal("0.00"), _r2(overtime_hours))
        rec.notes = notes.strip()[:300]
        rec.marked_by_id = actor.id
    return rec


def bulk_mark_attendance(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    work_date: date,
    rows: list[dict[str, Any]],
) -> int:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:attendance:write", "projects:manage"))
    cid = uuid.UUID(ctx.company_id)
    updated = 0
    with portable_atomic():
        for r in rows:
            emp = db.session.query(EmployeeProfile).filter_by(id=r.get("employee_id"), company_id=cid).first()
            if not emp:
                continue
            status_val = str(r.get("status") or "present")
            if status_val not in dict(ATTENDANCE_STATUSES):
                status_val = "present"
            rec = db.session.query(AttendanceRecord).filter_by(company_id=cid, employee_id=emp.id, work_date=work_date).first()
            if not rec:
                rec = AttendanceRecord(company_id=cid, employee_id=emp.id, work_date=work_date)
                db.session.add(rec)
            rec.status = status_val
            rec.project_id = r.get("project_id")
            if r.get("hours_worked") is not None:
                rec.hours_worked = max(Decimal("0.00"), _r2(r["hours_worked"]))
            if r.get("overtime_hours") is not None:
                rec.overtime_hours = max(Decimal("0.00"), _r2(r["overtime_hours"]))
            rec.notes = str(r.get("notes") or "").strip()[:300]
            rec.marked_by_id = actor.id
            updated += 1
    return updated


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
    expires_on: date | None = None,
) -> EmployeeDocument:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:documents:write"))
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
            expires_on=expires_on,
            uploaded_by_id=actor.id,
        )
        db.session.add(doc)
    return doc


def delete_employee_document(*, ctx: WorkspaceAuthorizationContext, doc_id: uuid.UUID | None) -> None:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:documents:write"))
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        doc = db.session.query(EmployeeDocument).filter_by(id=doc_id, company_id=cid).first() if doc_id else None
        if not doc:
            raise HrServiceError("Document not found.")
        db.session.delete(doc)


def build_payroll_bank_csv(run: PayrollRun) -> str:
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Pay Month", "Employee Code", "Employee Name", "Department", "Bank Account", "IFSC", "PAN", "Payable Days", "Gross (INR)", "Deductions (INR)", "Net Pay (INR)", "Status"])
    for slip in run.slips:
        emp = slip.employee
        w.writerow([
            run.pay_month,
            emp.employee_code if emp else "",
            emp.full_name if emp else "",
            emp.department.name if (emp and emp.department) else "",
            emp.bank_account if emp else "",
            emp.ifsc if emp else "",
            emp.pan if emp else "",
            str(slip.payable_days),
            f"{Decimal(str(slip.gross_inr or 0)):.2f}",
            f"{Decimal(str(slip.deductions_inr or 0)):.2f}",
            f"{Decimal(str(slip.net_pay_inr or 0)):.2f}",
            run.status,
        ])
    return buf.getvalue()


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


# ---------------------------------------------------------------------------
# Recruitment (Job Openings & Candidates), Holidays & Reports
# ---------------------------------------------------------------------------
def create_job_opening(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict[str, Any]) -> HrJobOpening:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:recruitment:write"))
    title = str(data.get("title") or "").strip()[:160]
    if len(title) < 2:
        raise HrServiceError("Job title is required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        cnt = db.session.query(HrJobOpening).filter_by(company_id=cid).count() + 1
        code = str(data.get("job_code") or f"JOB-{cnt:04d}").strip().upper()[:40]
        if db.session.query(HrJobOpening).filter_by(company_id=cid, job_code=code).first():
            code = f"JOB-{cnt:04d}-{uuid.uuid4().hex[:3].upper()}"
        job = HrJobOpening(
            company_id=cid,
            job_code=code,
            title=title,
            department_id=data.get("department_id"),
            employment_type=str(data.get("employment_type") or "full_time")[:24],
            location=str(data.get("location") or "").strip()[:120],
            openings_count=max(1, int(data.get("openings_count") or 1)),
            min_salary_inr=max(Decimal("0.00"), _r2(data.get("min_salary_inr") or 0)),
            max_salary_inr=max(Decimal("0.00"), _r2(data.get("max_salary_inr") or 0)),
            status="open",
            notes=str(data.get("notes") or "").strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(job)
    return job


def update_job_opening_status(*, ctx: WorkspaceAuthorizationContext, job_id: uuid.UUID | None, status: str) -> HrJobOpening:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:recruitment:write"))
    if status not in ("open", "paused", "closed"):
        raise HrServiceError("Invalid job status.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        job = db.session.query(HrJobOpening).filter_by(id=job_id, company_id=cid).first() if job_id else None
        if not job:
            raise HrServiceError("Job opening not found.")
        job.status = status
    return job


def add_candidate(*, ctx: WorkspaceAuthorizationContext, actor: User, job_opening: HrJobOpening, data: dict[str, Any]) -> HrCandidate:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:recruitment:write"))
    if str(job_opening.company_id) != ctx.company_id:
        raise HrServiceError("Job opening not found.")
    full_name = str(data.get("full_name") or "").strip()[:120]
    if len(full_name) < 2:
        raise HrServiceError("Candidate name is required.")
    with portable_atomic():
        cand = HrCandidate(
            company_id=job_opening.company_id,
            job_opening_id=job_opening.id,
            full_name=full_name,
            email=str(data.get("email") or "").strip().lower()[:254],
            phone=str(data.get("phone") or "").strip()[:20],
            stage="applied",
            experience_years=max(Decimal("0.0"), Decimal(str(data.get("experience_years") or 0)).quantize(Decimal("0.1"))),
            expected_ctc_inr=max(Decimal("0.00"), _r2(data.get("expected_ctc_inr") or 0)),
            source=str(data.get("source") or "direct").strip()[:60],
            interview_date=data.get("interview_date"),
            notes=str(data.get("notes") or "").strip()[:500],
            created_by_id=actor.id,
        )
        db.session.add(cand)
    return cand


def update_candidate_stage(
    *,
    ctx: WorkspaceAuthorizationContext,
    candidate: HrCandidate,
    stage: str,
    interview_date: date | None = None,
    notes: str | None = None,
) -> HrCandidate:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:recruitment:write"))
    if str(candidate.company_id) != ctx.company_id or stage not in ("applied", "screening", "interview", "offer", "hired", "rejected"):
        raise HrServiceError("Invalid candidate or stage.")
    with portable_atomic():
        candidate.stage = stage
        if interview_date is not None:
            candidate.interview_date = interview_date
        if notes is not None and notes.strip():
            candidate.notes = notes.strip()[:500]
    return candidate


def convert_candidate_to_employee(
    *,
    ctx: WorkspaceAuthorizationContext,
    candidate: HrCandidate,
    base_salary_inr: Decimal = Decimal("0.00"),
) -> EmployeeProfile:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:recruitment:write", "hr:employees:write"))
    if str(candidate.company_id) != ctx.company_id:
        raise HrServiceError("Candidate not found.")
    if candidate.hired_employee_id:
        existing = db.session.query(EmployeeProfile).filter_by(id=candidate.hired_employee_id, company_id=candidate.company_id).first()
        if existing:
            return existing
    cid = candidate.company_id
    job = candidate.job_opening
    with portable_atomic():
        emp = EmployeeProfile(
            company_id=cid,
            employee_code=_next_emp_code(cid),
            full_name=candidate.full_name,
            phone=candidate.phone,
            email=candidate.email,
            department_id=job.department_id if job else None,
            joining_date=datetime.now(timezone.utc).date(),
            employment_type=job.employment_type if job else "full_time",
            base_salary_inr=max(Decimal("0.00"), _r2(base_salary_inr or candidate.expected_ctc_inr or 0)),
            hra_inr=Decimal("0.00"),
            allowances_inr=Decimal("0.00"),
            pf_deduction_inr=Decimal("0.00"),
            status="active",
        )
        db.session.add(emp)
        db.session.flush()
        candidate.stage = "hired"
        candidate.hired_employee_id = emp.id
    return emp


def create_company_holiday(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    holiday_date: date,
    name: str,
    holiday_type: str = "public",
    notes: str = "",
) -> CompanyHoliday:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:holidays:write"))
    clean = name.strip()[:120]
    if not clean:
        raise HrServiceError("Holiday name is required.")
    if holiday_type not in ("public", "company", "optional"):
        holiday_type = "public"
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        if db.session.query(CompanyHoliday).filter_by(company_id=cid, holiday_date=holiday_date, name=clean).first():
            raise HrServiceError(f"Holiday '{clean}' on {holiday_date.isoformat()} already exists.")
        hol = CompanyHoliday(
            company_id=cid,
            holiday_date=holiday_date,
            name=clean,
            holiday_type=holiday_type,
            notes=notes.strip()[:300],
            created_by_id=actor.id,
        )
        db.session.add(hol)
    return hol


def delete_company_holiday(*, ctx: WorkspaceAuthorizationContext, holiday_id: uuid.UUID | None) -> None:
    require_any_active_workspace_permission(ctx, ("hr:manage", "hr:holidays:write"))
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        hol = db.session.query(CompanyHoliday).filter_by(id=holiday_id, company_id=cid).first() if holiday_id else None
        if not hol:
            raise HrServiceError("Holiday not found.")
        db.session.delete(hol)


def compute_hr_reports_data(cid: uuid.UUID, pay_month: str) -> dict[str, Any]:
    clean_month = (pay_month or date.today().strftime("%Y-%m")).strip()[:7]
    year_num, mon_num = int(clean_month[:4]), int(clean_month[5:7])
    month_start = date(year_num, mon_num, 1)
    month_end = date(year_num + (1 if mon_num == 12 else 0), 1 if mon_num == 12 else mon_num + 1, 1)

    employees = db.session.query(EmployeeProfile).filter_by(company_id=cid).order_by(EmployeeProfile.employee_code).all()
    att_rows = (
        db.session.query(AttendanceRecord)
        .filter(AttendanceRecord.company_id == cid, AttendanceRecord.work_date >= month_start, AttendanceRecord.work_date < month_end)
        .all()
    )
    att_by_emp: dict[uuid.UUID, list[AttendanceRecord]] = {}
    for a in att_rows:
        att_by_emp.setdefault(a.employee_id, []).append(a)

    muster_rows: list[dict[str, Any]] = []
    statutory_rows: list[dict[str, Any]] = []
    dept_rollup: dict[str, dict[str, Any]] = {}

    for emp in employees:
        recs = att_by_emp.get(emp.id, [])
        muster_rows.append(
            {
                "employee": emp,
                "present": sum(1 for r in recs if r.status == "present"),
                "wfh": sum(1 for r in recs if r.status == "wfh"),
                "half_day": sum(1 for r in recs if r.status == "half_day"),
                "absent": sum(1 for r in recs if r.status == "absent"),
                "on_leave": sum(1 for r in recs if r.status == "on_leave"),
                "hours": sum((Decimal(str(r.hours_worked or 0)) for r in recs), Decimal("0.00")),
                "overtime": sum((Decimal(str(r.overtime_hours or 0)) for r in recs), Decimal("0.00")),
            }
        )
        missing_fields = []
        if not (emp.pan or "").strip():
            missing_fields.append("PAN")
        if not (emp.uan_number or "").strip():
            missing_fields.append("UAN")
        if not (emp.bank_account or "").strip() or not (emp.ifsc or "").strip():
            missing_fields.append("Bank/IFSC")
        statutory_rows.append({"employee": emp, "missing": missing_fields, "compliant": len(missing_fields) == 0})

        if emp.status == "active":
            dname = emp.department.name if emp.department else "Unassigned"
            bucket = dept_rollup.setdefault(
                dname,
                {"department": dname, "headcount": 0, "base": Decimal("0.00"), "hra": Decimal("0.00"), "allowances": Decimal("0.00"), "pf": Decimal("0.00"), "gross": Decimal("0.00")},
            )
            b_val = Decimal(str(emp.base_salary_inr or 0))
            h_val = Decimal(str(emp.hra_inr or 0))
            a_val = Decimal(str(emp.allowances_inr or 0))
            p_val = Decimal(str(emp.pf_deduction_inr or 0))
            bucket["headcount"] += 1
            bucket["base"] += b_val
            bucket["hra"] += h_val
            bucket["allowances"] += a_val
            bucket["pf"] += p_val
            bucket["gross"] += b_val + h_val + a_val

    return {
        "pay_month": clean_month,
        "muster_rows": muster_rows,
        "statutory_rows": statutory_rows,
        "dept_rollup": list(dept_rollup.values()),
        "compliant_count": sum(1 for r in statutory_rows if r["compliant"]),
        "total_employees": len(employees),
    }


def build_attendance_muster_csv(cid: uuid.UUID, pay_month: str) -> str:
    rep = compute_hr_reports_data(cid, pay_month)
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Month", "Emp Code", "Employee Name", "Department", "Present", "WFH", "Half Day", "Absent", "On Leave", "Hours", "Overtime Hours"])
    for row in rep["muster_rows"]:
        e = row["employee"]
        w.writerow([
            rep["pay_month"],
            e.employee_code,
            e.full_name,
            e.department.name if e.department else "",
            row["present"],
            row["wfh"],
            row["half_day"],
            row["absent"],
            row["on_leave"],
            str(row["hours"]),
            str(row["overtime"]),
        ])
    return buf.getvalue()


def build_statutory_compliance_csv(cid: uuid.UUID) -> str:
    rep = compute_hr_reports_data(cid, date.today().strftime("%Y-%m"))
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["Emp Code", "Employee Name", "Department", "Status", "PAN", "UAN", "ESI", "Aadhaar Last 4", "Bank Account", "IFSC", "Missing Fields"])
    for row in rep["statutory_rows"]:
        e = row["employee"]
        w.writerow([
            e.employee_code,
            e.full_name,
            e.department.name if e.department else "",
            e.status,
            e.pan,
            e.uan_number,
            e.esi_number,
            e.aadhaar_last4,
            e.bank_account,
            e.ifsc,
            "; ".join(row["missing"]),
        ])
    return buf.getvalue()
