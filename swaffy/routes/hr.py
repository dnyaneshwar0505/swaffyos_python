"""Employee & HR Management blueprint: Departments, Designations, Employees, Attendance, Leaves, Payroll & Documents."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, redirect, render_template, request

from ..constants import ATTENDANCE_STATUSES, EMPLOYMENT_TYPES, LEAVE_TYPES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    AttendanceRecord,
    BankCashAccount,
    CompanyMembership,
    Department,
    Designation,
    EmployeeDocument,
    EmployeeProfile,
    LeaveRequest,
    PayrollRun,
    PayrollSlip,
    Project,
    User,
)
from ..security import AuthorizationError, any_permission_required, require_active_workspace_permission
from ..services.hr_svc import (
    HrServiceError,
    add_employee_document,
    compute_employee_productivity,
    create_department,
    create_designation,
    create_employee_profile,
    mark_attendance,
    mark_payroll_paid,
    render_payslip_pdf_bytes,
    review_leave_request,
    run_monthly_payroll,
    submit_leave_request,
)
from ..validators import parse_uuid

hr_bp = Blueprint("hr", __name__)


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


@hr_bp.route("/hr", methods=["GET", "POST"])
@any_permission_required(("hr:read", "hr:manage", "hr:payroll"))
def hr_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has("hr:manage")
    can_payroll = ctx.has("hr:payroll")

    if request.method == "POST":
        action = request.form.get("action", "")
        try:
            if action == "create_department":
                create_department(
                    ctx=ctx,
                    name=request.form.get("name") or "",
                    code=request.form.get("code") or "",
                    head_user_id=parse_uuid(request.form.get("head_user_id")),
                )
                flash("Department created.", "success")
            elif action == "create_designation":
                create_designation(
                    ctx=ctx,
                    name=request.form.get("name") or "",
                    department_id=parse_uuid(request.form.get("department_id")),
                    level=request.form.get("level") or "Executive",
                )
                flash("Designation created.", "success")
            elif action == "create_employee":
                emp = create_employee_profile(
                    ctx=ctx,
                    data={
                        "full_name": request.form.get("full_name") or "",
                        "phone": request.form.get("phone") or "",
                        "email": request.form.get("email") or "",
                        "user_id": parse_uuid(request.form.get("user_id")),
                        "department_id": parse_uuid(request.form.get("department_id")),
                        "designation_id": parse_uuid(request.form.get("designation_id")),
                        "joining_date": _opt_date(request.form.get("joining_date")),
                        "employment_type": request.form.get("employment_type") or "full_time",
                        "base_salary_inr": _dec(request.form.get("base_salary_inr")),
                        "hra_inr": _dec(request.form.get("hra_inr")),
                        "allowances_inr": _dec(request.form.get("allowances_inr")),
                        "pf_deduction_inr": _dec(request.form.get("pf_deduction_inr")),
                        "pan": request.form.get("pan") or "",
                        "bank_account": request.form.get("bank_account") or "",
                        "ifsc": request.form.get("ifsc") or "",
                        "emergency_contact": request.form.get("emergency_contact") or "",
                    },
                )
                flash(f"Employee {emp.employee_code} added.", "success")
            elif action == "toggle_employee_status":
                require_active_workspace_permission(ctx, "hr:manage")
                emp = db.session.query(EmployeeProfile).filter_by(id=parse_uuid(request.form.get("employee_id")), company_id=cid).first()
                if not emp:
                    raise HrServiceError("Employee not found.")
                with portable_atomic():
                    emp.status = "inactive" if emp.status == "active" else "active"
                flash(f"Employee {emp.employee_code} marked {emp.status}.", "success")
            elif action == "mark_attendance":
                emp = db.session.query(EmployeeProfile).filter_by(id=parse_uuid(request.form.get("employee_id")), company_id=cid).first()
                if not emp:
                    raise HrServiceError("Select a valid employee.")
                proj = db.session.query(Project).filter_by(id=parse_uuid(request.form.get("project_id")), company_id=cid).first()
                mark_attendance(
                    ctx=ctx,
                    actor=g.current_user,
                    employee=emp,
                    work_date=_opt_date(request.form.get("work_date")) or date.today(),
                    status=request.form.get("status") or "present",
                    project=proj,
                    notes=request.form.get("notes") or "",
                )
                flash(f"Attendance marked for {emp.full_name}.", "success")
            elif action == "submit_leave":
                emp = db.session.query(EmployeeProfile).filter_by(id=parse_uuid(request.form.get("employee_id")), company_id=cid).first()
                if not emp:
                    raise HrServiceError("Select a valid employee.")
                submit_leave_request(
                    ctx=ctx,
                    employee=emp,
                    leave_type=request.form.get("leave_type") or "casual",
                    start_date=_opt_date(request.form.get("start_date")) or date.today(),
                    end_date=_opt_date(request.form.get("end_date")) or date.today(),
                    reason=request.form.get("reason") or "",
                )
                flash("Leave request submitted.", "success")
            elif action == "review_leave":
                lr = db.session.query(LeaveRequest).filter_by(id=parse_uuid(request.form.get("leave_id")), company_id=cid).first()
                if not lr:
                    raise HrServiceError("Leave request not found.")
                review_leave_request(ctx=ctx, actor=g.current_user, leave_req=lr, decision=request.form.get("decision") or "approved")
                flash(f"Leave {lr.status}.", "success")
            elif action == "run_payroll":
                run = run_monthly_payroll(ctx=ctx, actor=g.current_user, pay_month=request.form.get("pay_month") or date.today().strftime("%Y-%m"))
                flash(f"Payroll {run.pay_month} processed (Net ₹{run.total_net_inr}).", "success")
            elif action == "pay_payroll":
                run = db.session.query(PayrollRun).filter_by(id=parse_uuid(request.form.get("payroll_run_id")), company_id=cid).first()
                if not run:
                    raise HrServiceError("Payroll run not found.")
                ba = db.session.query(BankCashAccount).filter_by(id=parse_uuid(request.form.get("bank_account_id")), company_id=cid).first()
                mark_payroll_paid(ctx=ctx, actor=g.current_user, run=run, bank_account=ba)
                flash(f"Payroll {run.pay_month} marked paid and posted to GL.", "success")
            elif action == "upload_document":
                emp = db.session.query(EmployeeProfile).filter_by(id=parse_uuid(request.form.get("employee_id")), company_id=cid).first()
                if not emp:
                    raise HrServiceError("Select a valid employee.")
                add_employee_document(
                    ctx=ctx,
                    actor=g.current_user,
                    employee=emp,
                    doc_type=request.form.get("doc_type") or "id_proof",
                    title=request.form.get("title") or "",
                    file_url=request.form.get("file_url") or "",
                    file_storage=request.files.get("doc_file"),
                )
                flash("Employee document uploaded.", "success")
            return redirect("/hr")
        except (AuthorizationError, HrServiceError) as exc:
            flash(str(exc), "danger")

    company_users = db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()
    return render_template(
        "hr/overview.html",
        active_nav="hr",
        page_title="HR & Payroll",
        can_manage=can_manage,
        can_payroll=can_payroll,
        departments=db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all(),
        designations=db.session.query(Designation).filter_by(company_id=cid).order_by(Designation.name).all(),
        employees=db.session.query(EmployeeProfile).filter_by(company_id=cid).order_by(EmployeeProfile.employee_code).all(),
        attendance=db.session.query(AttendanceRecord).filter_by(company_id=cid).order_by(AttendanceRecord.work_date.desc()).limit(40).all(),
        leaves=db.session.query(LeaveRequest).filter_by(company_id=cid).order_by(LeaveRequest.created_at.desc()).limit(30).all(),
        payroll_runs=db.session.query(PayrollRun).filter_by(company_id=cid).order_by(PayrollRun.pay_month.desc()).limit(12).all(),
        documents=db.session.query(EmployeeDocument).filter_by(company_id=cid).order_by(EmployeeDocument.created_at.desc()).limit(30).all(),
        productivity_rows=compute_employee_productivity(cid),
        company_users=company_users,
        bank_accounts=db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(40).all(),
        employment_types=EMPLOYMENT_TYPES,
        attendance_statuses=ATTENDANCE_STATUSES,
        leave_types=LEAVE_TYPES,
        today_str=date.today().isoformat(),
        current_month=date.today().strftime("%Y-%m"),
    )


@hr_bp.get("/api/hr/payslip/<slip_id>/pdf")
@any_permission_required(("hr:read", "hr:payroll"))
def download_payslip_pdf(slip_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    sid = parse_uuid(slip_id)
    slip = db.session.query(PayrollSlip).filter_by(id=sid, company_id=cid).first() if sid else None
    if not slip:
        return Response("Payslip not found.", status=404)
    resp = Response(render_payslip_pdf_bytes(slip), mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="payslip_{slip.employee.employee_code if slip.employee else sid}.pdf"'
    return resp
