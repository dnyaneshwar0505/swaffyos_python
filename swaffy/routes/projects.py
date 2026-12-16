"""Projects blueprint."""
from __future__ import annotations

import uuid
from datetime import date
from decimal import Decimal, InvalidOperation

from flask import Blueprint, Response, flash, g, redirect, render_template, request
from sqlalchemy import or_

from ..constants import (
    PROJECT_ASSIGNMENT_ROLES,
    PROJECT_STAGE_STATUSES,
    PROJECT_STATUSES,
    QC_STATUSES,
    REGULATORY_MILESTONE_STATUSES,
    REGULATORY_MILESTONE_TYPES,
)
from ..db_utils import paginate_query, parse_page_arg, portable_atomic
from ..extensions import db
from ..models import (
    CompanyMembership,
    CompanyProduct,
    CompanyProjectStageTemplate,
    InventorySerialNumber,
    Project,
    ProjectMaterialReservation,
    ProjectQcChecklistItem,
    ProjectRegulatoryMilestone,
    ProjectSitePhoto,
    ProjectStage,
    ProjectTeamMember,
    Quotation,
    User,
    Warehouse,
)
from ..security import AuthorizationError, any_permission_required, permission_required
from ..services.inventory_svc import InventoryServiceError, record_project_material_return
from ..services.project_exec_svc import (
    ProjectExecError,
    add_or_update_qc_item,
    add_project_site_photo,
    compute_project_pnl,
    render_commissioning_certificate_pdf,
    seed_default_qc_items,
    upsert_regulatory_milestone,
)
from ..services.project_svc import (
    ProjectServiceError,
    assign_project_member,
    convert_quotation_to_project,
    ensure_default_stage_templates,
    save_stage_template,
    transition_project_stage,
    update_project,
    update_project_stage_details,
    visible_projects_query,
)
from ..services.warehouse_ops_svc import (
    WarehouseOpsError,
    issue_reserved_project_material,
    mark_project_material_installed,
    record_project_material_damage,
    release_project_reservation,
    reserve_project_material,
    sync_project_bom_from_quotation,
    upsert_project_material_requirement,
)
from ..validators import parse_uuid

projects_bp = Blueprint("projects", __name__)


def _dec(raw: str | None, fallback: str = "0") -> Decimal:
    try:
        return Decimal((raw or fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _opt_date(val: str | None) -> date | None:
    if not val:
        return None
    try:
        return date.fromisoformat(val.strip())
    except ValueError:
        return None


@projects_bp.get("/projects")
@any_permission_required(("projects:read_all", "projects:read_assigned"))
def projects_list():
    ctx = g.workspace_ctx
    all_visible = visible_projects_query(ctx, g.current_user).all()
    q = visible_projects_query(ctx, g.current_user)
    status_f = (request.args.get("status") or "").strip()
    search_f = (request.args.get("q") or "").strip()
    if status_f:
        q = q.filter(Project.status == status_f)
    if search_f:
        like = f"%{search_f}%"
        q = q.filter(
            or_(
                Project.project_number.ilike(like),
                Project.project_name.ilike(like),
                Project.customer_name.ilike(like),
                Project.site_city.ilike(like),
            )
        )
    pg = paginate_query(q, page=parse_page_arg(request.args.get("page")))

    kpis = {
        "total": len(all_visible),
        "active": sum(1 for p in all_visible if p.status == "active"),
        "completed": sum(1 for p in all_visible if p.status == "completed"),
        "delayed": sum(1 for p in all_visible if p.status in ("on_hold", "delayed")),
        "capacity_kw": sum((Decimal(str(p.system_capacity_kw or 0)) for p in all_visible if p.status != "cancelled"), Decimal("0")),
        "contract_total": sum((Decimal(str(p.contract_value_inr or 0)) for p in all_visible if p.status != "cancelled"), Decimal("0")),
    }

    return render_template(
        "projects/list.html",
        active_nav="projects",
        page_title="Solar Projects",
        projects=pg.items,
        pagination=pg,
        statuses=PROJECT_STATUSES,
        status_filter=status_f,
        query=search_f,
        kpis=kpis,
    )


@projects_bp.post("/projects/convert/<quotation_id>")
@permission_required("projects:manage")
def convert_quotation(quotation_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(Quotation).filter_by(id=parse_uuid(quotation_id), company_id=cid).first()
    if not q:
        flash("Quotation not found.", "danger")
        return redirect("/quotations")

    def _d(v: str | None) -> date | None:
        if not v:
            return None
        try:
            return date.fromisoformat(v)
        except ValueError:
            return None

    try:
        proj, already = convert_quotation_to_project(
            ctx=ctx,
            actor=g.current_user,
            quotation=q,
            project_name=request.form.get("project_name") or "",
            target_start_date=_d(request.form.get("target_start_date")),
            expected_completion_date=_d(request.form.get("expected_completion_date")),
            notes=request.form.get("notes") or "",
        )
        flash(f"Project {proj.project_number} ready." if already else f"Created project {proj.project_number}.", "success")
        return redirect(f"/projects/{proj.id}")
    except (AuthorizationError, ProjectServiceError) as exc:
        flash(str(exc), "danger")
        return redirect(f"/quotations/{q.id}")


@projects_bp.route("/projects/<project_id>", methods=["GET", "POST"])
@any_permission_required(("projects:read_all", "projects:read_assigned"))
def project_detail(project_id: str):
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    pid = parse_uuid(project_id)
    project = visible_projects_query(ctx, g.current_user).filter_by(id=pid).first() if pid else None
    if not project:
        flash("Project not found or access denied.", "danger")
        return redirect("/projects")

    can_manage = ctx.has("projects:manage")
    if request.method == "POST":
        if not can_manage:
            flash("Permission denied.", "danger")
            return redirect(f"/projects/{project.id}")
        action = request.form.get("action", "")
        try:
            if action == "update_project":
                update_project(
                    ctx=ctx,
                    project=project,
                    project_name=request.form.get("project_name") or "",
                    status=request.form.get("status") or project.status,
                    assigned_pm_id=parse_uuid(request.form.get("assigned_pm_id")),
                    target_start_date=_opt_date(request.form.get("target_start_date")),
                    expected_completion_date=_opt_date(request.form.get("expected_completion_date")),
                    site_address=request.form.get("site_address") or "",
                    notes=request.form.get("notes") or "",
                )
                flash("Project details updated.", "success")
            elif action == "update_stage_details":
                st = db.session.query(ProjectStage).filter_by(id=parse_uuid(request.form.get("stage_id")), project_id=project.id).first()
                if not st:
                    raise ProjectServiceError("Stage not found.")
                update_project_stage_details(
                    ctx=ctx,
                    project=project,
                    stage=st,
                    responsible_user_id=parse_uuid(request.form.get("responsible_user_id")),
                    target_due_date=_opt_date(request.form.get("target_due_date")),
                    notes=request.form.get("notes") or "",
                )
                flash(f"Stage '{st.title}' assignment updated.", "success")
            elif action == "transition_stage":
                st = db.session.query(ProjectStage).filter_by(id=parse_uuid(request.form.get("stage_id")), project_id=project.id).first()
                if not st:
                    raise ProjectServiceError("Stage not found.")
                transition_project_stage(
                    ctx=ctx,
                    actor=g.current_user,
                    project=project,
                    stage=st,
                    target_status=request.form.get("target_status") or "",
                    blocker_reason=request.form.get("blocker_reason") or "",
                    notes=request.form.get("notes") or "",
                )
                flash(f"Stage '{st.title}' updated.", "success")
            elif action == "assign_member":
                uid = parse_uuid(request.form.get("user_id"))
                if not uid:
                    raise ProjectServiceError("Select a valid team member.")
                assign_project_member(ctx=ctx, actor=g.current_user, project=project, user_id=uid, assignment_role=request.form.get("assignment_role") or "site_engineer")
                flash("Team member assigned.", "success")
            elif action == "remove_member":
                with portable_atomic():
                    db.session.query(ProjectTeamMember).filter_by(id=parse_uuid(request.form.get("member_id")), project_id=project.id, company_id=cid).delete()
                flash("Team member removed.", "info")
            elif action == "update_budgets":
                with portable_atomic():
                    project.budget_inr = max(Decimal("0.00"), _dec(request.form.get("budget_inr")))
                    project.labor_budget_inr = max(Decimal("0.00"), _dec(request.form.get("labor_budget_inr")))
                    project.other_budget_inr = max(Decimal("0.00"), _dec(request.form.get("other_budget_inr")))
                flash("Project budgets updated.", "success")
            elif action == "sync_bom":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                cnt = sync_project_bom_from_quotation(ctx=ctx, project=project, warehouse=wh)
                flash(f"Synced {cnt} BOM line(s) from quotation.", "success")
            elif action == "reserve_bom":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                if not wh or not prod:
                    raise WarehouseOpsError("Select valid warehouse and product.")
                reserve_project_material(
                    ctx=ctx,
                    actor=g.current_user,
                    project=project,
                    warehouse=wh,
                    product=prod,
                    qty=_dec(request.form.get("qty")),
                    planned_qty=_dec(request.form.get("planned_qty")) if request.form.get("planned_qty") else None,
                )
                flash("Material reserved for project.", "success")
            elif action == "upsert_bom":
                wh = db.session.query(Warehouse).filter_by(id=parse_uuid(request.form.get("warehouse_id")), company_id=cid).first()
                prod = db.session.query(CompanyProduct).filter_by(id=parse_uuid(request.form.get("company_product_id")), company_id=cid).first()
                if not wh or not prod:
                    raise WarehouseOpsError("Select valid warehouse and product.")
                upsert_project_material_requirement(
                    ctx=ctx,
                    actor=g.current_user,
                    project=project,
                    warehouse=wh,
                    product=prod,
                    planned_qty=_dec(request.form.get("planned_qty")),
                    unit_of_measure=request.form.get("unit_of_measure") or "",
                    notes=request.form.get("notes") or "",
                )
                flash("Project material requirement saved.", "success")
            elif action == "release_bom":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), project_id=project.id, company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Reservation not found.")
                release_project_reservation(ctx=ctx, reservation=res, actor=g.current_user)
                flash("Reserved stock released.", "info")
            elif action == "issue_bom":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), project_id=project.id, company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Reservation not found.")
                issue_reserved_project_material(
                    ctx=ctx,
                    actor=g.current_user,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    serial_ids=request.form.getlist("serial_ids"),
                )
                flash("Material issued to project & posted to COGS.", "success")
            elif action == "install_bom":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), project_id=project.id, company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Reservation not found.")
                mark_project_material_installed(
                    ctx=ctx,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    actor=g.current_user,
                    serial_ids=request.form.getlist("serial_ids"),
                )
                flash("Installed/consumed quantity updated.", "success")
            elif action == "damage_bom":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), project_id=project.id, company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Reservation not found.")
                record_project_material_damage(
                    ctx=ctx,
                    actor=g.current_user,
                    reservation=res,
                    qty=_dec(request.form.get("qty")),
                    serial_ids=request.form.getlist("serial_ids"),
                    reason=request.form.get("reason") or "Damaged at project site",
                )
                flash("Project material damage recorded.", "warning")
            elif action == "return_bom":
                res = db.session.query(ProjectMaterialReservation).filter_by(id=parse_uuid(request.form.get("reservation_id")), project_id=project.id, company_id=cid).first()
                if not res:
                    raise WarehouseOpsError("Reservation not found.")
                wh_r = db.session.get(Warehouse, res.warehouse_id)
                pr_r = db.session.get(CompanyProduct, res.company_product_id)
                if not wh_r or not pr_r:
                    raise WarehouseOpsError("Warehouse or product missing.")
                record_project_material_return(
                    ctx=ctx,
                    actor=g.current_user,
                    warehouse=wh_r,
                    product=pr_r,
                    project=project,
                    qty=_dec(request.form.get("qty")),
                    condition=request.form.get("condition") or "good",
                    serial_ids=request.form.getlist("serial_ids"),
                    reason=request.form.get("reason") or "Returned from site",
                )
                flash("Returned material to warehouse.", "success")
            elif action == "create_invoice":
                from ..services.finance_svc import FinanceServiceError, create_studio_invoice

                bom_lines = [
                    {
                        "company_product_id": str(b.company_product_id),
                        "description": b.company_product.name if b.company_product else "Solar Equipment",
                        "hsn_code": (b.company_product.hsn_code if b.company_product else "") or "854143",
                        "qty": float(b.issued_qty or b.planned_qty or 1),
                        "rate": float(b.company_product.base_selling_price_inr if b.company_product else 0),
                    }
                    for b in db.session.query(ProjectMaterialReservation).filter_by(company_id=cid, project_id=project.id).all()
                    if (b.issued_qty or b.planned_qty) > 0
                ]
                if not bom_lines or sum(r["qty"] * r["rate"] for r in bom_lines) <= 0:
                    bom_lines = [{"description": f"Solar EPC Project {project.project_number}: {project.project_name}", "qty": 1, "rate": float(project.contract_value_inr or 0)}]
                inv = create_studio_invoice(
                    ctx=ctx,
                    actor=g.current_user,
                    data={
                        "doc_type": "invoice",
                        "status": "draft",
                        "project_id": str(project.id),
                        "quotation_id": str(project.quotation_id) if project.quotation_id else None,
                        "customer_id": str(project.customer_id) if project.customer_id else None,
                        "line_items": bom_lines,
                        "client_snapshot": {
                            "name": project.customer_name,
                            "phone": project.customer_phone or "9999999999",
                            "address": project.site_address or "",
                        },
                    },
                )
                flash(f"Draft Invoice {inv.invoice_number} created for {project.project_number}.", "success")
                return redirect(f"/finance/invoices?edit={inv.id}")
            elif action == "seed_qc":
                cnt = seed_default_qc_items(ctx=ctx, project=project)
                flash(f"Added {cnt} standard QC checklist items.", "success")
            elif action == "save_qc_item":
                add_or_update_qc_item(
                    ctx=ctx,
                    actor=g.current_user,
                    project=project,
                    item_id=parse_uuid(request.form.get("item_id")),
                    category=request.form.get("category") or "electrical",
                    checklist_title=request.form.get("checklist_title") or "",
                    status=request.form.get("status") or "pending",
                    measured_value=request.form.get("measured_value") or "",
                    notes=request.form.get("notes") or "",
                )
                flash("QC checklist updated.", "success")
            elif action == "add_site_photo":
                add_project_site_photo(
                    ctx=ctx,
                    actor=g.current_user,
                    project=project,
                    caption=request.form.get("caption") or "",
                    file_url=request.form.get("file_url") or "",
                    file_storage=request.files.get("photo_file"),
                    latitude=request.form.get("latitude") or "",
                    longitude=request.form.get("longitude") or "",
                    stage_id=parse_uuid(request.form.get("stage_id")),
                )
                flash("Site photo uploaded.", "success")
            elif action == "save_regulatory":
                upsert_regulatory_milestone(
                    ctx=ctx,
                    project=project,
                    milestone_type=request.form.get("milestone_type") or "discom_application",
                    authority_name=request.form.get("authority_name") or "",
                    application_ref=request.form.get("application_ref") or "",
                    status=request.form.get("status") or "submitted",
                    submitted_on=_opt_date(request.form.get("submitted_on")),
                    approved_on=_opt_date(request.form.get("approved_on")),
                    subsidy_amount_inr=_dec(request.form.get("subsidy_amount_inr")),
                    notes=request.form.get("notes") or "",
                )
                flash("Regulatory / subsidy milestone saved.", "success")
            return redirect(f"/projects/{project.id}")
        except (AuthorizationError, ProjectServiceError, WarehouseOpsError, ProjectExecError, InventoryServiceError) as exc:
            flash(str(exc), "danger")

    company_users = db.session.query(User).join(CompanyMembership, CompanyMembership.user_id == User.id).filter(
        CompanyMembership.company_id == cid, CompanyMembership.status == "active"
    ).all()
    bom_rows = db.session.query(ProjectMaterialReservation).filter_by(company_id=cid, project_id=project.id).all()
    avail_serials_map: dict[tuple[uuid.UUID, uuid.UUID], list[InventorySerialNumber]] = {}
    for b in bom_rows:
        if b.company_product and b.company_product.is_serial_tracked:
            avail_serials_map[(b.warehouse_id, b.company_product_id)] = (
                db.session.query(InventorySerialNumber)
                .filter_by(company_id=cid, warehouse_id=b.warehouse_id, company_product_id=b.company_product_id, status="available")
                .order_by(InventorySerialNumber.serial_number)
                .limit(100)
                .all()
            )
    qc_items = db.session.query(ProjectQcChecklistItem).filter_by(company_id=cid, project_id=project.id).order_by(ProjectQcChecklistItem.created_at.asc()).all()
    site_photos = db.session.query(ProjectSitePhoto).filter_by(company_id=cid, project_id=project.id).order_by(ProjectSitePhoto.created_at.desc()).all()
    reg_milestones = db.session.query(ProjectRegulatoryMilestone).filter_by(company_id=cid, project_id=project.id).all()
    return render_template(
        "projects/detail.html",
        active_nav="projects",
        page_title=project.project_number,
        project=project,
        project_statuses=PROJECT_STATUSES,
        stage_statuses=PROJECT_STAGE_STATUSES,
        assignment_roles=PROJECT_ASSIGNMENT_ROLES,
        company_users=company_users,
        can_manage=can_manage,
        can_view_cost=ctx.has_any(("products:view_cost", "inventory:read_valuation", "inventory:manage_financial_stock")),
        pnl=compute_project_pnl(project),
        bom_rows=bom_rows,
        avail_serials_map=avail_serials_map,
        qc_items=qc_items,
        site_photos=site_photos,
        reg_milestones=reg_milestones,
        qc_statuses=QC_STATUSES,
        reg_types=REGULATORY_MILESTONE_TYPES,
        reg_statuses=REGULATORY_MILESTONE_STATUSES,
        warehouses=db.session.query(Warehouse).filter_by(company_id=cid, is_active=True).order_by(Warehouse.is_default.desc(), Warehouse.name).all(),
        products=db.session.query(CompanyProduct).filter_by(company_id=cid, is_active=True).order_by(CompanyProduct.name).all(),
    )


@projects_bp.get("/api/projects/<project_id>/commissioning-pdf")
@any_permission_required(("projects:read_all", "projects:read_assigned"))
def download_commissioning_pdf(project_id: str):
    ctx = g.workspace_ctx
    pid = parse_uuid(project_id)
    project = visible_projects_query(ctx, g.current_user).filter_by(id=pid).first() if pid else None
    if not project:
        return Response("Project not found.", status=404)
    pdf_bytes = render_commissioning_certificate_pdf(project)
    resp = Response(pdf_bytes, mimetype="application/pdf")
    resp.headers["Content-Disposition"] = f'inline; filename="{project.project_number}_commissioning.pdf"'
    return resp


@projects_bp.route("/settings/projects", methods=["GET", "POST"])
@any_permission_required(("company:manage_settings", "projects:read_all"))
def project_stage_templates():
    ctx = g.workspace_ctx
    cid = uuid.UUID(ctx.company_id)
    can_edit = ctx.has("company:manage_settings")
    seg = request.args.get("segment") or request.form.get("segment") or "residential"
    if seg not in ("residential", "commercial"):
        seg = "residential"

    if request.method == "POST":
        if not can_edit:
            flash("Permission denied.", "danger")
            return redirect(f"/settings/projects?segment={seg}")
        action = request.form.get("action", "save_template")
        try:
            if action == "toggle_template":
                tid = parse_uuid(request.form.get("template_id"))
                tmpl = db.session.query(CompanyProjectStageTemplate).filter_by(id=tid, company_id=cid).first() if tid else None
                if tmpl:
                    with portable_atomic():
                        tmpl.is_active = not tmpl.is_active
                    flash(f"Template '{tmpl.title}' {'enabled' if tmpl.is_active else 'disabled'}.", "info")
            else:
                save_stage_template(
                    ctx=ctx,
                    segment=seg,
                    stage_order=int(request.form.get("stage_order") or "1"),
                    stage_key=request.form.get("stage_key") or "",
                    title=request.form.get("title") or "",
                    description=request.form.get("description") or "",
                )
                flash("Stage template saved.", "success")
            return redirect(f"/settings/projects?segment={seg}")
        except (AuthorizationError, ProjectServiceError, ValueError) as exc:
            flash(str(exc), "danger")

    templates = ensure_default_stage_templates(cid, seg)
    return render_template(
        "projects/stage_templates.html",
        active_nav="settings_projects",
        page_title="Project Stage Templates",
        segment=seg,
        templates=templates,
        can_edit=can_edit,
    )
