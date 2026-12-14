"""Employee & HR Management blueprint: Directory, Employee 360, Daily Attendance, Leaves, Payroll, Org & KYC Vault."""
from __future__ import annotations

import uuid
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, redirect, render_template, request

from ..constants import ATTENDANCE_STATUSES, EMPLOYMENT_TYPES, LEAVE_TYPES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    AttendanceRecord,
    BankCashAccount,
    CompanyHoliday,
    CompanyMembership,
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
    User,
)
from ..security import AuthorizationError, any_permission_required, require_any_active_workspace_permission
from ..services.hr_svc import (
    HrServiceError,
    add_candidate,
    add_employee_document,
    build_attendance_muster_csv,
    build_payroll_bank_csv,
    build_statutory_compliance_csv,
    bulk_mark_attendance,
    compute_employee_productivity,
    compute_hr_reports_data,
    convert_candidate_to_employee,
    create_company_holiday,
    create_department,
    create_designation,
    create_employee_profile,
    create_job_opening,
    delete_company_holiday,
    delete_employee_document,
    mark_attendance,
    mark_payroll_paid,
    render_payslip_pdf_bytes,
    review_leave_request,
    run_monthly_payroll,
    submit_leave_request,
    update_candidate_stage,
    update_employee_profile,
    update_job_opening_status,
)
from ..validators import parse_uuid

hr_bp = Blueprint("hr", __name__)


def _dec(raw: str | None, fallback: str = "0") -> Decimal:
    try:
        return Decimal((raw or fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _opt_dec(raw: str | None) -> Decimal | None:
    if raw is None or not raw.strip():
        return None
    try:
        return Decimal(raw.strip())
    except (InvalidOperation, ValueError):
        return None


def _opt_date(raw: str | None) -> date | None:
    if not raw or not raw.strip():
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


def _employee_payload_from_form() -> dict:
    return {
        "full_name": request.form.get("full_name") or "",
        "phone": request.form.get("phone") or "",
        "email": request.form.get("email") or "",
        "user_id": parse_uuid(request.form.get("user_id")),
        "reporting_manager_id": parse_uuid(request.form.get("reporting_manager_id")),
        "department_id": parse_uuid(request.form.get("department_id")),
        "designation_id": parse_uuid(request.form.get("designation_id")),
        "joining_date": _opt_date(request.form.get("joining_date")),
        "exit_date": _opt_date(request.form.get("exit_date")),
        "employment_type": request.form.get("employment_type") or "full_time",
        "status": request.form.get("status") or "active",
        "base_salary_inr": _dec(request.form.get("base_salary_inr")),
        "hra_inr": _dec(request.form.get("hra_inr")),
        "allowances_inr": _dec(request.form.get("allowances_inr")),
        "pf_deduction_inr": _dec(request.form.get("pf_deduction_inr")),
        "pan": request.form.get("pan") or "",
        "uan_number": request.form.get("uan_number") or "",
        "esi_number": request.form.get("esi_number") or "",
        "aadhaar_last4": request.form.get("aadhaar_last4") or "",
        "bank_account": request.form.get("bank_account") or "",
        "ifsc": request.form.get("ifsc") or "",
        "emergency_contact": request.form.get("emergency_contact") or "",
    }


def _execute_hr_post(ctx, cid: uuid.UUID, redirect_to: str):
    """Shared action dispatcher across HR workspace and sub-pages."""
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
            emp = create_employee_profile(ctx=ctx, data=_employee_payload_from_form())
            flash(f"Employee {emp.employee_code} added.", "success")
        elif action == "update_employee":
            emp = db.session.query(EmployeeProfile).filter_by(
                id=parse_uuid(request.form.get("employee_id")), company_id=cid
            ).first()
            if not emp:
                raise HrServiceError("Employee not found.")
            update_employee_profile(ctx=ctx, employee=emp, data=_employee_payload_from_form())
            flash(f"Employee {emp.employee_code} updated.", "success")
        elif action == "toggle_employee_status":
            require_any_active_workspace_permission(ctx, ("hr:manage", "hr:employees:write"))
            emp = db.session.query(EmployeeProfile).filter_by(
                id=parse_uuid(request.form.get("employee_id")), company_id=cid
            ).first()
            if not emp:
                raise HrServiceError("Employee not found.")
            with portable_atomic():
                emp.status = "inactive" if emp.status == "active" else "active"
            flash(f"Employee {emp.employee_code} marked {emp.status}.", "success")
        elif action == "mark_attendance":
            emp = db.session.query(EmployeeProfile).filter_by(
                id=parse_uuid(request.form.get("employee_id")), company_id=cid
            ).first()
            if not emp:
                raise HrServiceError("Select a valid employee.")
            proj = db.session.query(Project).filter_by(
                id=parse_uuid(request.form.get("project_id")), company_id=cid
            ).first()
            mark_attendance(
                ctx=ctx,
                actor=g.current_user,
                employee=emp,
                work_date=_opt_date(request.form.get("work_date")) or date.today(),
                status=request.form.get("status") or "present",
                project=proj,
                hours_worked=_opt_dec(request.form.get("hours_worked")),
                overtime_hours=_opt_dec(request.form.get("overtime_hours")),
                notes=request.form.get("notes") or "",
            )
            flash(f"Attendance marked for {emp.full_name}.", "success")
        elif action == "bulk_attendance":
            wdate = _opt_date(request.form.get("work_date")) or date.today()
            emp_ids = request.form.getlist("row_employee_id")
            statuses = request.form.getlist("row_status")
            proj_ids = request.form.getlist("row_project_id")
            hrs_list = request.form.getlist("row_hours_worked")
            ot_list = request.form.getlist("row_overtime_hours")
            notes_list = request.form.getlist("row_notes")
            rows = []
            for idx, eid_raw in enumerate(emp_ids):
                eid = parse_uuid(eid_raw)
                if not eid:
                    continue
                rows.append(
                    {
                        "employee_id": eid,
                        "status": statuses[idx] if idx < len(statuses) else "present",
                        "project_id": parse_uuid(proj_ids[idx]) if idx < len(proj_ids) else None,
                        "hours_worked": _opt_dec(hrs_list[idx]) if idx < len(hrs_list) else None,
                        "overtime_hours": _opt_dec(ot_list[idx]) if idx < len(ot_list) else None,
                        "notes": notes_list[idx] if idx < len(notes_list) else "",
                    }
                )
            cnt = bulk_mark_attendance(ctx=ctx, actor=g.current_user, work_date=wdate, rows=rows)
            flash(f"Saved attendance for {cnt} employees ({wdate.isoformat()}).", "success")
        elif action == "submit_leave":
            emp = db.session.query(EmployeeProfile).filter_by(
                id=parse_uuid(request.form.get("employee_id")), company_id=cid
            ).first()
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
            lr = db.session.query(LeaveRequest).filter_by(
                id=parse_uuid(request.form.get("leave_id")), company_id=cid
            ).first()
            if not lr:
                raise HrServiceError("Leave request not found.")
            review_leave_request(ctx=ctx, actor=g.current_user, leave_req=lr, decision=request.form.get("decision") or "approved")
            flash(f"Leave {lr.status}.", "success")
        elif action == "run_payroll":
            run = run_monthly_payroll(ctx=ctx, actor=g.current_user, pay_month=request.form.get("pay_month") or date.today().strftime("%Y-%m"))
            flash(f"Payroll {run.pay_month} processed (Net INR {run.total_net_inr}).", "success")
        elif action == "pay_payroll":
            run = db.session.query(PayrollRun).filter_by(
                id=parse_uuid(request.form.get("payroll_run_id")), company_id=cid
            ).first()
            if not run:
                raise HrServiceError("Payroll run not found.")
            ba = db.session.query(BankCashAccount).filter_by(
                id=parse_uuid(request.form.get("bank_account_id")), company_id=cid
            ).first()
            mark_payroll_paid(ctx=ctx, actor=g.current_user, run=run, bank_account=ba)
            flash(f"Payroll {run.pay_month} marked paid and posted to GL.", "success")
        elif action == "upload_document":
            emp = db.session.query(EmployeeProfile).filter_by(
                id=parse_uuid(request.form.get("employee_id")), company_id=cid
            ).first()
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
                expires_on=_opt_date(request.form.get("expires_on")),
            )
            flash("Employee document uploaded.", "success")
        elif action == "delete_document":
            delete_employee_document(ctx=ctx, doc_id=parse_uuid(request.form.get("document_id")))
            flash("Employee document removed.", "info")
        return redirect(redirect_to)
    except (AuthorizationError, HrServiceError) as exc:
        flash(str(exc), "danger")
        return None


def _company_users(cid: uuid.UUID) -> list[User]:
    return (
        db.session.query(User)
        .join(CompanyMembership, CompanyMembership.user_id == User.id)
        .filter(CompanyMembership.company_id == cid, CompanyMembership.status == "active")
        .all()
    )


@hr_bp.route("/hr", methods=["GET", "POST"])
@any_permission_required(("hr:employees:read", "hr:read", "hr:manage", "hr:payroll"))
def hr_workspace():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:employees:write", "hr:manage"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr")
        if res is not None:
            return res

    dept_filter = parse_uuid(request.args.get("dept_id"))
    status_filter = (request.args.get("status") or "all").strip()
    type_filter = (request.args.get("emp_type") or "all").strip()
    search_q = (request.args.get("q") or "").strip().lower()

    all_employees = db.session.query(EmployeeProfile).filter_by(company_id=cid).order_by(EmployeeProfile.employee_code).all()
    employees = all_employees
    if dept_filter:
        employees = [e for e in employees if e.department_id == dept_filter]
    if status_filter != "all":
        employees = [e for e in employees if e.status == status_filter]
    if type_filter != "all":
        employees = [e for e in employees if e.employment_type == type_filter]
    if search_q:
        employees = [
            e for e in employees
            if search_q in (e.employee_code or "").lower()
            or search_q in (e.full_name or "").lower()
            or search_q in (e.phone or "").lower()
            or search_q in (e.email or "").lower()
        ]

    active_emps = [e for e in all_employees if e.status == "active"]
    monthly_gross_total = sum(
        (Decimal(str(e.base_salary_inr or 0)) + Decimal(str(e.hra_inr or 0)) + Decimal(str(e.allowances_inr or 0)) for e in active_emps),
        Decimal("0.00"),
    )
    today_dt = date.today()
    today_present = db.session.query(AttendanceRecord).filter(
        AttendanceRecord.company_id == cid,
        AttendanceRecord.work_date == today_dt,
        AttendanceRecord.status.in_(("present", "wfh", "half_day")),
    ).count()
    pending_leaves_count = db.session.query(LeaveRequest).filter_by(company_id=cid, status="pending").count()
    expiring_docs_count = db.session.query(EmployeeDocument).filter(
        EmployeeDocument.company_id == cid,
        EmployeeDocument.expires_on.is_not(None),
        EmployeeDocument.expires_on <= today_dt + timedelta(days=30),
    ).count()

    return render_template(
        "hr/overview.html",
        active_nav="hr",
        page_title="Employee Directory & Onboarding",
        can_manage=can_manage,
        employees=employees,
        all_employees=all_employees,
        active_emp_count=len(active_emps),
        monthly_gross_total=monthly_gross_total,
        today_present=today_present,
        pending_leaves_count=pending_leaves_count,
        expiring_docs_count=expiring_docs_count,
        departments=db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all(),
        designations=db.session.query(Designation).filter_by(company_id=cid).order_by(Designation.name).all(),
        company_users=_company_users(cid),
        employment_types=EMPLOYMENT_TYPES,
        dept_filter=str(dept_filter) if dept_filter else "",
        status_filter=status_filter,
        type_filter=type_filter,
        search_q=request.args.get("q") or "",
        today_str=today_dt.isoformat(),
    )


@hr_bp.route("/hr/employees/<emp_id>", methods=["GET", "POST"])
@any_permission_required(("hr:employees:read", "hr:read", "hr:manage"))
def hr_employee_detail(emp_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    eid = parse_uuid(emp_id)
    emp = db.session.query(EmployeeProfile).filter_by(id=eid, company_id=cid).first() if eid else None
    if not emp:
        flash("Employee profile not found.", "danger")
        return redirect("/hr")

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, f"/hr/employees/{emp.id}")
        if res is not None:
            return res

    can_manage = ctx.has_any(("hr:employees:write", "hr:manage"))
    attendance = (
        db.session.query(AttendanceRecord)
        .filter_by(company_id=cid, employee_id=emp.id)
        .order_by(AttendanceRecord.work_date.desc())
        .limit(30)
        .all()
    )
    leaves = (
        db.session.query(LeaveRequest)
        .filter_by(company_id=cid, employee_id=emp.id)
        .order_by(LeaveRequest.created_at.desc())
        .limit(20)
        .all()
    )
    slips = (
        db.session.query(PayrollSlip)
        .filter_by(company_id=cid, employee_id=emp.id)
        .order_by(PayrollSlip.id.desc())
        .limit(12)
        .all()
    )
    documents = (
        db.session.query(EmployeeDocument)
        .filter_by(company_id=cid, employee_id=emp.id)
        .order_by(EmployeeDocument.created_at.desc())
        .all()
    )
    return render_template(
        "hr/employee_detail.html",
        active_nav="hr",
        page_title=f"{emp.full_name} ({emp.employee_code})",
        emp=emp,
        can_manage=can_manage,
        attendance=attendance,
        leaves=leaves,
        slips=slips,
        documents=documents,
        departments=db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all(),
        designations=db.session.query(Designation).filter_by(company_id=cid).order_by(Designation.name).all(),
        all_employees=db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").order_by(EmployeeProfile.full_name).all(),
        company_users=_company_users(cid),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(40).all(),
        employment_types=EMPLOYMENT_TYPES,
        attendance_statuses=ATTENDANCE_STATUSES,
        leave_types=LEAVE_TYPES,
        today_str=date.today().isoformat(),
    )


@hr_bp.route("/hr/attendance", methods=["GET", "POST"])
@any_permission_required(("hr:attendance:read", "hr:read", "hr:manage"))
def hr_attendance():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:attendance:write", "hr:manage", "projects:manage"))

    if request.method == "POST":
        sel_d = request.form.get("work_date") or date.today().isoformat()
        res = _execute_hr_post(ctx, cid, f"/hr/attendance?date={sel_d}")
        if res is not None:
            return res

    selected_date = _opt_date(request.args.get("date")) or date.today()
    dept_filter = parse_uuid(request.args.get("dept_id"))
    status_filter = (request.args.get("status") or "all").strip()

    emps_q = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active")
    if dept_filter:
        emps_q = emps_q.filter(EmployeeProfile.department_id == dept_filter)
    active_employees = emps_q.order_by(EmployeeProfile.employee_code).all()

    day_records = (
        db.session.query(AttendanceRecord)
        .filter_by(company_id=cid, work_date=selected_date)
        .all()
    )
    day_map = {str(r.employee_id): r for r in day_records}

    log_q = db.session.query(AttendanceRecord).filter_by(company_id=cid)
    if status_filter != "all":
        log_q = log_q.filter(AttendanceRecord.status == status_filter)
    recent_logs = log_q.order_by(AttendanceRecord.work_date.desc(), AttendanceRecord.created_at.desc()).limit(100).all()
    if dept_filter:
        recent_logs = [r for r in recent_logs if r.employee and r.employee.department_id == dept_filter]

    present_cnt = sum(1 for r in day_records if r.status in ("present", "wfh"))
    half_cnt = sum(1 for r in day_records if r.status == "half_day")
    absent_cnt = sum(1 for r in day_records if r.status == "absent")
    leave_cnt = sum(1 for r in day_records if r.status == "on_leave")
    ot_total = sum((Decimal(str(r.overtime_hours or 0)) for r in day_records), Decimal("0.00"))

    return render_template(
        "hr/attendance.html",
        active_nav="hr_attendance",
        page_title="Daily Attendance & Shifts",
        can_manage=can_manage,
        selected_date=selected_date.isoformat(),
        active_employees=active_employees,
        day_map=day_map,
        recent_logs=recent_logs,
        present_cnt=present_cnt,
        half_cnt=half_cnt,
        absent_cnt=absent_cnt,
        leave_cnt=leave_cnt,
        ot_total=ot_total,
        departments=db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all(),
        projects=db.session.query(Project).filter_by(company_id=cid).order_by(Project.created_at.desc()).limit(50).all(),
        attendance_statuses=ATTENDANCE_STATUSES,
        dept_filter=str(dept_filter) if dept_filter else "",
        status_filter=status_filter,
    )


@hr_bp.route("/hr/leaves", methods=["GET", "POST"])
@any_permission_required(("hr:leaves:read", "hr:read", "hr:manage"))
def hr_leaves():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:leaves:write", "hr:manage"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr/leaves")
        if res is not None:
            return res

    status_filter = (request.args.get("status") or "all").strip()
    type_filter = (request.args.get("leave_type") or "all").strip()

    lq = db.session.query(LeaveRequest).filter_by(company_id=cid)
    if status_filter != "all":
        lq = lq.filter(LeaveRequest.status == status_filter)
    if type_filter != "all":
        lq = lq.filter(LeaveRequest.leave_type == type_filter)
    leaves = lq.order_by(LeaveRequest.created_at.desc()).limit(100).all()

    all_leaves = db.session.query(LeaveRequest).filter_by(company_id=cid).all()
    pending_cnt = sum(1 for l in all_leaves if l.status == "pending")
    approved_cnt = sum(1 for l in all_leaves if l.status == "approved")
    approved_days = sum((Decimal(str(l.days_count or 0)) for l in all_leaves if l.status == "approved"), Decimal("0"))
    lop_days = sum((Decimal(str(l.days_count or 0)) for l in all_leaves if l.status == "approved" and l.leave_type in ("unpaid", "lop")), Decimal("0"))

    active_employees = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").order_by(EmployeeProfile.full_name).all()
    emp_leave_summary = []
    for emp in active_employees:
        emp_app = [l for l in all_leaves if l.employee_id == emp.id and l.status == "approved"]
        emp_leave_summary.append(
            {
                "employee": emp,
                "casual": sum((Decimal(str(l.days_count or 0)) for l in emp_app if l.leave_type == "casual"), Decimal("0")),
                "sick": sum((Decimal(str(l.days_count or 0)) for l in emp_app if l.leave_type == "sick"), Decimal("0")),
                "earned": sum((Decimal(str(l.days_count or 0)) for l in emp_app if l.leave_type in ("earned", "privilege")), Decimal("0")),
                "unpaid": sum((Decimal(str(l.days_count or 0)) for l in emp_app if l.leave_type in ("unpaid", "lop")), Decimal("0")),
                "total": sum((Decimal(str(l.days_count or 0)) for l in emp_app), Decimal("0")),
            }
        )

    return render_template(
        "hr/leaves.html",
        active_nav="hr_leaves",
        page_title="Leave Requests & Balances",
        can_manage=can_manage,
        leaves=leaves,
        active_employees=active_employees,
        emp_leave_summary=emp_leave_summary,
        leave_types=LEAVE_TYPES,
        pending_cnt=pending_cnt,
        approved_cnt=approved_cnt,
        approved_days=approved_days,
        lop_days=lop_days,
        status_filter=status_filter,
        type_filter=type_filter,
        today_str=date.today().isoformat(),
    )


@hr_bp.route("/hr/payroll", methods=["GET", "POST"])
@any_permission_required(("hr:payroll:read", "hr:read", "hr:payroll"))
def hr_payroll():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_payroll = ctx.has_any(("hr:payroll:write", "hr:payroll"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr/payroll")
        if res is not None:
            return res

    runs = db.session.query(PayrollRun).filter_by(company_id=cid).order_by(PayrollRun.pay_month.desc()).limit(24).all()
    sel_run_id = parse_uuid(request.args.get("run_id"))
    selected_run = next((r for r in runs if r.id == sel_run_id), None) if sel_run_id else (runs[0] if runs else None)
    active_emp_count = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").count()
    total_disbursed = sum((Decimal(str(r.total_net_inr or 0)) for r in runs if r.status == "paid"), Decimal("0.00"))
    bank_accounts = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True).order_by(BankCashAccount.account_name).all()

    return render_template(
        "hr/payroll.html",
        active_nav="hr_payroll",
        page_title="Payroll Runs & Payslips",
        can_payroll=can_payroll,
        payroll_runs=runs,
        selected_run=selected_run,
        active_emp_count=active_emp_count,
        total_disbursed=total_disbursed,
        bank_accounts=bank_accounts,
        current_month=date.today().strftime("%Y-%m"),
    )


@hr_bp.get("/api/hr/payroll/<run_id>/csv")
@any_permission_required(("hr:payroll:read", "hr:read", "hr:payroll"))
def download_payroll_bank_csv(run_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    rid = parse_uuid(run_id)
    run = db.session.query(PayrollRun).filter_by(id=rid, company_id=cid).first() if rid else None
    if not run:
        return Response("Payroll run not found.", status=404)
    csv_text = build_payroll_bank_csv(run)
    resp = Response(csv_text, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = f'attachment; filename="salary_advice_{run.pay_month}.csv"'
    return resp


@hr_bp.route("/hr/organization", methods=["GET", "POST"])
@any_permission_required(("hr:organization:read", "hr:read", "hr:manage"))
def hr_organization():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:organization:write", "hr:manage"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr/organization")
        if res is not None:
            return res

    departments = db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all()
    designations = db.session.query(Designation).filter_by(company_id=cid).order_by(Designation.name).all()
    employees = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").all()
    dept_stats = []
    for d in departments:
        d_emps = [e for e in employees if e.department_id == d.id]
        dept_gross = sum(
            (Decimal(str(e.base_salary_inr or 0)) + Decimal(str(e.hra_inr or 0)) + Decimal(str(e.allowances_inr or 0)) for e in d_emps),
            Decimal("0.00"),
        )
        dept_stats.append({"dept": d, "headcount": len(d_emps), "monthly_gross": dept_gross})

    return render_template(
        "hr/organization.html",
        active_nav="hr_organization",
        page_title="Departments, Roles & Productivity",
        can_manage=can_manage,
        dept_stats=dept_stats,
        departments=departments,
        designations=designations,
        productivity_rows=compute_employee_productivity(cid),
        company_users=_company_users(cid),
    )


@hr_bp.route("/hr/documents", methods=["GET", "POST"])
@any_permission_required(("hr:documents:read", "hr:read", "hr:manage"))
def hr_documents():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:documents:write", "hr:manage"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr/documents")
        if res is not None:
            return res

    emp_filter = parse_uuid(request.args.get("employee_id"))
    type_filter = (request.args.get("doc_type") or "all").strip()
    expiry_filter = (request.args.get("expiry") or "all").strip()
    today_dt = date.today()

    dq = db.session.query(EmployeeDocument).filter_by(company_id=cid)
    if emp_filter:
        dq = dq.filter(EmployeeDocument.employee_id == emp_filter)
    if type_filter != "all":
        dq = dq.filter(EmployeeDocument.doc_type == type_filter)
    docs = dq.order_by(EmployeeDocument.created_at.desc()).limit(100).all()

    if expiry_filter == "expired":
        docs = [d for d in docs if d.expires_on and d.expires_on < today_dt]
    elif expiry_filter == "expiring_soon":
        docs = [d for d in docs if d.expires_on and today_dt <= d.expires_on <= today_dt + timedelta(days=30)]

    all_docs = db.session.query(EmployeeDocument).filter_by(company_id=cid).all()
    expiring_soon = sum(1 for d in all_docs if d.expires_on and today_dt <= d.expires_on <= today_dt + timedelta(days=30))
    expired_cnt = sum(1 for d in all_docs if d.expires_on and d.expires_on < today_dt)
    employees = db.session.query(EmployeeProfile).filter_by(company_id=cid).order_by(EmployeeProfile.full_name).all()

    return render_template(
        "hr/documents.html",
        active_nav="hr_documents",
        page_title="KYC & Employee Documents",
        can_manage=can_manage,
        documents=docs,
        total_docs=len(all_docs),
        expiring_soon=expiring_soon,
        expired_cnt=expired_cnt,
        employees=employees,
        emp_filter=str(emp_filter) if emp_filter else "",
        type_filter=type_filter,
        expiry_filter=expiry_filter,
        today_dt=today_dt,
        soon_dt=today_dt + timedelta(days=30),
    )


@hr_bp.get("/api/hr/payslip/<slip_id>/pdf")
@any_permission_required(("hr:payroll:read", "hr:read", "hr:payroll"))
def download_payslip_pdf(slip_id: str):
    cid = uuid.UUID(g.workspace_ctx.company_id)
    sid = parse_uuid(slip_id)
    slip = db.session.query(PayrollSlip).filter_by(id=sid, company_id=cid).first() if sid else None
    if not slip:
        return Response("Payslip not found.", status=404)
    resp = Response(render_payslip_pdf_bytes(slip), mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="payslip_{slip.employee.employee_code if slip.employee else sid}.pdf"'
    return resp


@hr_bp.route("/hr/overview", methods=["GET", "POST"])
@any_permission_required(("hr:overview:read", "hr:read", "hr:manage"))
def hr_overview():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:overview:write", "hr:manage", "hr:leaves:write"))

    if request.method == "POST":
        res = _execute_hr_post(ctx, cid, "/hr/overview")
        if res is not None:
            return res

    today_dt = date.today()
    active_emps = db.session.query(EmployeeProfile).filter_by(company_id=cid, status="active").order_by(EmployeeProfile.joining_date.desc()).all()
    monthly_payroll = sum(
        (Decimal(str(e.base_salary_inr or 0)) + Decimal(str(e.hra_inr or 0)) + Decimal(str(e.allowances_inr or 0)) for e in active_emps),
        Decimal("0.00"),
    )
    today_att = db.session.query(AttendanceRecord).filter_by(company_id=cid, work_date=today_dt).all()
    present_today = sum(1 for a in today_att if a.status in ("present", "wfh", "half_day"))
    pending_leaves = db.session.query(LeaveRequest).filter_by(company_id=cid, status="pending").order_by(LeaveRequest.created_at.desc()).limit(8).all()
    upcoming_holidays = db.session.query(CompanyHoliday).filter(
        CompanyHoliday.company_id == cid, CompanyHoliday.holiday_date >= today_dt
    ).order_by(CompanyHoliday.holiday_date.asc()).limit(6).all()
    open_jobs = db.session.query(HrJobOpening).filter_by(company_id=cid, status="open").order_by(HrJobOpening.created_at.desc()).limit(6).all()
    expiring_docs = db.session.query(EmployeeDocument).filter(
        EmployeeDocument.company_id == cid,
        EmployeeDocument.expires_on.is_not(None),
        EmployeeDocument.expires_on <= today_dt + timedelta(days=30),
    ).order_by(EmployeeDocument.expires_on.asc()).limit(8).all()
    recent_runs = db.session.query(PayrollRun).filter_by(company_id=cid).order_by(PayrollRun.pay_month.desc()).limit(4).all()

    dept_map: dict[str, dict] = {}
    for emp in active_emps:
        dname = emp.department.name if emp.department else "Unassigned"
        slot = dept_map.setdefault(dname, {"name": dname, "count": 0, "cost": Decimal("0.00")})
        slot["count"] += 1
        slot["cost"] += Decimal(str(emp.base_salary_inr or 0)) + Decimal(str(emp.hra_inr or 0)) + Decimal(str(emp.allowances_inr or 0))
    dept_breakdown = sorted(dept_map.values(), key=lambda x: x["count"], reverse=True)

    return render_template(
        "hr/command.html",
        active_nav="hr_overview",
        page_title="HR Command Dashboard",
        can_manage=can_manage,
        active_emp_count=len(active_emps),
        monthly_payroll=monthly_payroll,
        present_today=present_today,
        pending_leaves=pending_leaves,
        upcoming_holidays=upcoming_holidays,
        open_jobs=open_jobs,
        expiring_docs=expiring_docs,
        recent_runs=recent_runs,
        recent_hires=active_emps[:6],
        dept_breakdown=dept_breakdown,
        today_dt=today_dt,
    )


@hr_bp.route("/hr/recruitment", methods=["GET", "POST"])
@any_permission_required(("hr:recruitment:read", "hr:read", "hr:manage"))
def hr_recruitment():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:recruitment:write", "hr:manage"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/hr/recruitment")
        action = request.form.get("action", "")
        try:
            if action == "create_job":
                job = create_job_opening(
                    ctx=ctx,
                    actor=g.current_user,
                    data={
                        "title": request.form.get("title") or "",
                        "job_code": request.form.get("job_code") or "",
                        "department_id": parse_uuid(request.form.get("department_id")),
                        "employment_type": request.form.get("employment_type") or "full_time",
                        "location": request.form.get("location") or "",
                        "openings_count": request.form.get("openings_count") or "1",
                        "min_salary_inr": _dec(request.form.get("min_salary_inr")),
                        "max_salary_inr": _dec(request.form.get("max_salary_inr")),
                        "notes": request.form.get("notes") or "",
                    },
                )
                flash(f"Job requisition {job.job_code} opened.", "success")
            elif action == "update_job_status":
                job = update_job_opening_status(
                    ctx=ctx,
                    job_id=parse_uuid(request.form.get("job_id")),
                    status=request.form.get("status") or "open",
                )
                flash(f"Job {job.job_code} marked {job.status}.", "success")
            elif action == "add_candidate":
                job = db.session.query(HrJobOpening).filter_by(id=parse_uuid(request.form.get("job_opening_id")), company_id=cid).first()
                if not job:
                    raise HrServiceError("Select a valid job opening.")
                cand = add_candidate(
                    ctx=ctx,
                    actor=g.current_user,
                    job_opening=job,
                    data={
                        "full_name": request.form.get("full_name") or "",
                        "email": request.form.get("email") or "",
                        "phone": request.form.get("phone") or "",
                        "experience_years": _dec(request.form.get("experience_years")),
                        "expected_ctc_inr": _dec(request.form.get("expected_ctc_inr")),
                        "source": request.form.get("source") or "direct",
                        "interview_date": _opt_date(request.form.get("interview_date")),
                        "notes": request.form.get("notes") or "",
                    },
                )
                flash(f"Candidate {cand.full_name} added to {job.title}.", "success")
            elif action == "update_candidate_stage":
                cand = db.session.query(HrCandidate).filter_by(id=parse_uuid(request.form.get("candidate_id")), company_id=cid).first()
                if not cand:
                    raise HrServiceError("Candidate not found.")
                update_candidate_stage(
                    ctx=ctx,
                    candidate=cand,
                    stage=request.form.get("stage") or cand.stage,
                    interview_date=_opt_date(request.form.get("interview_date")),
                    notes=request.form.get("notes"),
                )
                flash(f"{cand.full_name} moved to {cand.stage}.", "success")
            elif action == "hire_candidate":
                cand = db.session.query(HrCandidate).filter_by(id=parse_uuid(request.form.get("candidate_id")), company_id=cid).first()
                if not cand:
                    raise HrServiceError("Candidate not found.")
                emp = convert_candidate_to_employee(
                    ctx=ctx,
                    candidate=cand,
                    base_salary_inr=_dec(request.form.get("base_salary_inr")),
                )
                flash(f"Candidate converted to Employee {emp.employee_code} ({emp.full_name}).", "success")
            return redirect("/hr/recruitment")
        except (AuthorizationError, HrServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    stage_filter = (request.args.get("stage") or "all").strip()
    job_filter = parse_uuid(request.args.get("job_id"))
    jobs = db.session.query(HrJobOpening).filter_by(company_id=cid).order_by(HrJobOpening.created_at.desc()).all()
    cq = db.session.query(HrCandidate).filter_by(company_id=cid)
    if stage_filter != "all":
        cq = cq.filter(HrCandidate.stage == stage_filter)
    if job_filter:
        cq = cq.filter(HrCandidate.job_opening_id == job_filter)
    candidates = cq.order_by(HrCandidate.created_at.desc()).limit(100).all()
    all_cands = db.session.query(HrCandidate).filter_by(company_id=cid).all()

    return render_template(
        "hr/recruitment.html",
        active_nav="hr_recruitment",
        page_title="Recruitment & Applicant Tracking",
        can_manage=can_manage,
        jobs=jobs,
        candidates=candidates,
        open_jobs_cnt=sum(1 for j in jobs if j.status == "open"),
        total_positions=sum(j.openings_count for j in jobs if j.status == "open"),
        active_cands_cnt=sum(1 for c in all_cands if c.stage not in ("hired", "rejected")),
        hired_cnt=sum(1 for c in all_cands if c.stage == "hired"),
        departments=db.session.query(Department).filter_by(company_id=cid, is_active=True).order_by(Department.name).all(),
        employment_types=EMPLOYMENT_TYPES,
        stage_filter=stage_filter,
        job_filter=str(job_filter) if job_filter else "",
    )


@hr_bp.route("/hr/holidays", methods=["GET", "POST"])
@any_permission_required(("hr:holidays:read", "hr:read", "hr:manage"))
def hr_holidays():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_manage = ctx.has_any(("hr:holidays:write", "hr:manage"))

    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect("/hr/holidays")
        action = request.form.get("action", "")
        try:
            if action == "create_holiday":
                hdate = _opt_date(request.form.get("holiday_date"))
                if not hdate:
                    raise HrServiceError("Valid holiday date is required.")
                create_company_holiday(
                    ctx=ctx,
                    actor=g.current_user,
                    holiday_date=hdate,
                    name=request.form.get("name") or "",
                    holiday_type=request.form.get("holiday_type") or "public",
                    notes=request.form.get("notes") or "",
                )
                flash("Company holiday added.", "success")
            elif action == "delete_holiday":
                delete_company_holiday(ctx=ctx, holiday_id=parse_uuid(request.form.get("holiday_id")))
                flash("Holiday removed.", "info")
            return redirect("/hr/holidays")
        except (AuthorizationError, HrServiceError) as exc:
            flash(str(exc), "danger")

    today_dt = date.today()
    type_filter = (request.args.get("type") or "all").strip()
    hq = db.session.query(CompanyHoliday).filter_by(company_id=cid)
    if type_filter != "all":
        hq = hq.filter(CompanyHoliday.holiday_type == type_filter)
    holidays = hq.order_by(CompanyHoliday.holiday_date.asc()).all()
    upcoming_cnt = sum(1 for h in holidays if h.holiday_date >= today_dt)
    public_cnt = sum(1 for h in holidays if h.holiday_type == "public")
    company_cnt = sum(1 for h in holidays if h.holiday_type == "company")

    return render_template(
        "hr/holidays.html",
        active_nav="hr_holidays",
        page_title="Holiday Calendar",
        can_manage=can_manage,
        holidays=holidays,
        total_cnt=len(holidays),
        upcoming_cnt=upcoming_cnt,
        public_cnt=public_cnt,
        company_cnt=company_cnt,
        type_filter=type_filter,
        today_dt=today_dt,
        today_str=today_dt.isoformat(),
    )


@hr_bp.get("/hr/reports")
@any_permission_required(("hr:reports:read", "hr:read", "hr:payroll", "hr:manage"))
def hr_reports():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    pay_month = (request.args.get("month") or date.today().strftime("%Y-%m")).strip()[:7]
    if len(pay_month) != 7 or pay_month[4] != "-":
        pay_month = date.today().strftime("%Y-%m")
    report = compute_hr_reports_data(cid, pay_month)
    total_gross = sum((r["gross"] for r in report["dept_rollup"]), Decimal("0.00"))
    return render_template(
        "hr/reports.html",
        active_nav="hr_reports",
        page_title="HR & Statutory Compliance Reports",
        report=report,
        total_gross=total_gross,
    )


@hr_bp.get("/api/hr/reports/attendance.csv")
@any_permission_required(("hr:reports:read", "hr:read", "hr:manage"))
def export_hr_attendance_csv():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    pay_month = (request.args.get("month") or date.today().strftime("%Y-%m")).strip()[:7]
    csv_text = build_attendance_muster_csv(cid, pay_month)
    resp = Response(csv_text, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = f'attachment; filename="attendance_muster_{pay_month}.csv"'
    return resp


@hr_bp.get("/api/hr/reports/statutory.csv")
@any_permission_required(("hr:reports:read", "hr:read", "hr:payroll", "hr:manage"))
def export_hr_statutory_csv():
    cid = uuid.UUID(g.workspace_ctx.company_id)
    csv_text = build_statutory_compliance_csv(cid)
    resp = Response(csv_text, mimetype="text/csv; charset=utf-8")
    resp.headers["Content-Disposition"] = 'attachment; filename="hr_statutory_kyc_audit.csv"'
    return resp
