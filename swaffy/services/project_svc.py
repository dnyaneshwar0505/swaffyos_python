"""Projects conversion, stage execution, and team assignment services."""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone
from decimal import Decimal

from sqlalchemy import or_

from ..constants import PROJECT_ASSIGNMENT_ROLES, PROJECT_STAGE_STATUSES, PROJECT_STATUSES
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    CompanyMembership,
    CompanyProjectCounter,
    CompanyProjectStageTemplate,
    LeadActivity,
    Project,
    ProjectStage,
    ProjectStageHistory,
    ProjectTeamMember,
    Quotation,
    User,
)
from ..security import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from ..sockets import emit_workspace_event
from ..validators import parse_uuid


class ProjectServiceError(Exception):
    pass


DEFAULT_STAGE_TEMPLATES = {
    "residential": [
        (1, "handover", "Site Handover & Engineering Review"),
        (2, "discom_feasibility", "DISCOM Feasibility & Portal Application"),
        (3, "material_dispatch", "Material Dispatch to Site"),
        (4, "installation", "Structure, Module & Inverter Installation"),
        (5, "net_metering", "Net Metering & Safety Inspection"),
        (6, "commissioning", "Commissioning & Customer Handover"),
        (7, "subsidy_claim", "PM Surya Ghar Subsidy Claim"),
    ],
    "commercial": [
        (1, "engineering_kickoff", "Engineering Kickoff & BoM Freeze"),
        (2, "discom_ceig", "DISCOM & CEIG / Electrical Inspector Approval"),
        (3, "procurement_dispatch", "Procurement & Site Material Dispatch"),
        (4, "installation", "Mechanical Mounting & Electrical Installation"),
        (5, "testing_commissioning", "Testing, Synchronization & Commissioning"),
        (6, "handover", "As-Built Documentation & Handover"),
    ],
}


def visible_projects_query(ctx: WorkspaceAuthorizationContext, actor: User):
    require_any_active_workspace_permission(ctx, ("projects:read_all", "projects:read_assigned"))
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(Project).filter(Project.company_id == cid)
    if not ctx.has("projects:read_all"):
        q = q.outerjoin(ProjectTeamMember).filter(
            or_(Project.assigned_pm_id == actor.id, ProjectTeamMember.user_id == actor.id)
        ).distinct()
    return q.order_by(Project.created_at.desc())


def convert_quotation_to_project(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    quotation: Quotation,
    project_name: str = "",
    assigned_pm_id: uuid.UUID | None = None,
    target_start_date: date | None = None,
    expected_completion_date: date | None = None,
    notes: str = "",
) -> tuple[Project, bool]:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(quotation.company_id) != ctx.company_id:
        raise ProjectServiceError("Quotation not found.")
    if target_start_date and expected_completion_date and expected_completion_date < target_start_date:
        raise ProjectServiceError("Expected completion date cannot precede target start date.")

    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        q = db.session.execute(lock_select(db.select(Quotation).filter_by(id=quotation.id, company_id=cid))).scalar_one()
        existing = db.session.query(Project).filter_by(company_id=cid, quotation_id=q.id).first()
        if existing:
            return existing, True
        if q.status != "accepted":
            raise ProjectServiceError("Only accepted quotations can be converted into a project.")

        counter = db.session.execute(lock_select(db.select(CompanyProjectCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyProjectCounter(company_id=cid, last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        proj_num = f"PRJ-{counter.last_number:04d}"
        pm_uid = assigned_pm_id or actor.id
        from .growth_svc import ensure_customer_for_quotation

        cust = ensure_customer_for_quotation(cid=cid, actor=actor, quotation=q)

        project = Project(
            company_id=cid,
            quotation_id=q.id,
            lead_id=q.lead_id,
            customer_id=cust.id,
            project_number=proj_num,
            project_name=(project_name.strip() or f"{q.customer_name} ({q.system_capacity_kw} kW)")[:160],
            segment=q.segment,
            status="active",
            system_capacity_kw=q.system_capacity_kw,
            contract_value_inr=q.grand_total_inr,
            customer_name=q.customer_name,
            customer_phone=q.customer_phone,
            site_address=q.customer_address,
            assigned_pm_id=pm_uid,
            target_start_date=target_start_date,
            expected_completion_date=expected_completion_date,
            notes=notes.strip(),
            created_by_id=actor.id,
        )
        db.session.add(project)
        db.session.flush()

        templates = db.session.query(CompanyProjectStageTemplate).filter_by(
            company_id=cid, segment=q.segment, is_active=True
        ).order_by(CompanyProjectStageTemplate.stage_order).all()
        if not templates:
            for order, key, title in DEFAULT_STAGE_TEMPLATES.get(q.segment, DEFAULT_STAGE_TEMPLATES["residential"]):
                tmpl = CompanyProjectStageTemplate(company_id=cid, segment=q.segment, stage_order=order, stage_key=key, title=title)
                db.session.add(tmpl)
                templates.append(tmpl)
            db.session.flush()

        for tmpl in templates:
            db.session.add(ProjectStage(company_id=cid, project_id=project.id, stage_order=tmpl.stage_order, stage_key=tmpl.stage_key, title=tmpl.title, status="pending"))

        db.session.add(ProjectTeamMember(company_id=cid, project_id=project.id, user_id=pm_uid, assignment_role="project_manager", assigned_by_id=actor.id))
        q.status = "converted"
        if q.lead_id:
            db.session.add(LeadActivity(company_id=cid, lead_id=q.lead_id, activity_type="project_created", summary=f"Converted {q.quotation_number} into {proj_num}.", actor_user_id=actor.id))

    emit_workspace_event(ctx.company_id, "project_created", f"Project {project.project_number}", project.customer_name)
    return project, False


def transition_project_stage(
    *, ctx: WorkspaceAuthorizationContext, actor: User, project: Project, stage: ProjectStage, target_status: str, blocker_reason: str = "", notes: str = ""
) -> ProjectStage:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id or stage.project_id != project.id:
        raise ProjectServiceError("Project stage not found.")
    if target_status not in dict(PROJECT_STAGE_STATUSES):
        raise ProjectServiceError("Invalid stage status.")
    if target_status in ("blocked", "delayed") and len(blocker_reason.strip()) < 5:
        raise ProjectServiceError(f"Provide a reason (at least 5 characters) when marking a stage {target_status}.")

    with portable_atomic():
        st = db.session.execute(lock_select(db.select(ProjectStage).filter_by(id=stage.id, project_id=project.id))).scalar_one()
        prev = st.status
        st.status = target_status
        if blocker_reason.strip():
            st.blocker_reason = blocker_reason.strip()[:1000]
        elif target_status in ("in_progress", "completed", "skipped"):
            st.blocker_reason = ""
        if notes.strip():
            st.notes = notes.strip()[:1500]
        if target_status == "in_progress" and st.started_at is None:
            st.started_at = datetime.now(timezone.utc)
        if target_status == "completed":
            st.completed_at = datetime.now(timezone.utc)

        db.session.add(
            ProjectStageHistory(
                company_id=project.company_id,
                project_id=project.id,
                stage_id=st.id,
                from_status=prev,
                to_status=target_status,
                reason=blocker_reason.strip()[:1000],
                actor_user_id=actor.id,
            )
        )
        db.session.flush()
        remaining = db.session.query(ProjectStage).filter(
            ProjectStage.project_id == project.id, ~ProjectStage.status.in_(["completed", "skipped"])
        ).count()
        if remaining == 0 and project.status == "active":
            project.status = "completed"
            project.completed_at = datetime.now(timezone.utc)
            _finalize_project_closure_in_tx(project, actor)

    emit_workspace_event(ctx.company_id, "project_stage_updated", f"{project.project_number}: {st.title}", target_status)
    return st


def _finalize_project_closure_in_tx(project: Project, actor: User | None) -> None:
    """Release leftover BOM reservations and register warranties for completed projects."""
    from datetime import timedelta
    from ..models import (
        CompanyProduct,
        InventoryBalance,
        InventoryMovement,
        InventoryMovementSerial,
        InventorySerialNumber,
        ProjectMaterialReservation,
        WarrantyRecord,
    )

    cid = project.company_id
    for res in db.session.query(ProjectMaterialReservation).filter_by(company_id=cid, project_id=project.id).all():
        left_res = Decimal(str(res.reserved_qty or 0))
        if left_res > 0:
            bal = db.session.execute(
                lock_select(
                    db.select(InventoryBalance).filter_by(
                        company_id=cid, warehouse_id=res.warehouse_id, company_product_id=res.company_product_id
                    )
                )
            ).scalar_one_or_none()
            if bal:
                bal.reserved_qty = max(Decimal("0"), Decimal(str(bal.reserved_qty or 0)) - left_res)
            res.reserved_qty = Decimal("0")
            db.session.add(
                InventoryMovement(
                    company_id=cid,
                    warehouse_id=res.warehouse_id,
                    company_product_id=res.company_product_id,
                    project_id=project.id,
                    movement_type="project_release",
                    qty_delta=Decimal("0"),
                    reference_type="project",
                    reference_id=project.id,
                    reason=f"Auto-released {left_res} on project {project.status}",
                    actor_user_id=actor.id if actor else None,
                )
            )
        if project.status == "cancelled" and Decimal(str(res.issued_qty or 0)) == 0:
            res.status = "cancelled"

    if project.status == "completed" and project.customer_id:
        issued_sns = (
            db.session.query(InventorySerialNumber, CompanyProduct)
            .join(InventoryMovementSerial, InventoryMovementSerial.serial_id == InventorySerialNumber.id)
            .join(InventoryMovement, InventoryMovement.id == InventoryMovementSerial.movement_id)
            .join(CompanyProduct, CompanyProduct.id == InventorySerialNumber.company_product_id)
            .filter(
                InventoryMovement.company_id == cid,
                InventoryMovement.reference_type == "project",
                InventoryMovement.reference_id == project.id,
                InventoryMovement.movement_type == "project_issue",
                InventorySerialNumber.status == "issued_to_project",
            )
            .all()
        )
        start_d = project.completed_at.date() if project.completed_at else datetime.now(timezone.utc).date()
        for sn, prod in issued_sns:
            months = max(12, int(prod.default_warranty_months or (int((prod.specs or {}).get("warrantyYears") or 5) * 12)))
            end_d = start_d + timedelta(days=months * 30)
            sn.status = "installed"
            sn.installed_on = start_d
            sn.warranty_starts_on = start_d
            sn.warranty_expires_on = end_d
            sn.project_id = project.id
            sn.customer_id = project.customer_id
            if db.session.query(WarrantyRecord).filter_by(company_id=cid, serial_number=sn.serial_number).first():
                continue
            db.session.add(
                WarrantyRecord(
                    company_id=cid,
                    customer_id=project.customer_id,
                    project_id=project.id,
                    company_product_id=prod.id,
                    serial_id=sn.id,
                    product_name=prod.name[:160],
                    serial_number=sn.serial_number[:120],
                    warranty_months=months,
                    starts_on=start_d,
                    expires_on=end_d,
                    status="active",
                )
            )


def assign_project_member(*, ctx: WorkspaceAuthorizationContext, actor: User, project: Project, user_id: uuid.UUID, assignment_role: str) -> ProjectTeamMember:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id:
        raise ProjectServiceError("Project not found.")
    if assignment_role not in dict(PROJECT_ASSIGNMENT_ROLES):
        raise ProjectServiceError("Invalid assignment role.")
    if not db.session.query(CompanyMembership).filter_by(company_id=project.company_id, user_id=user_id, status="active").first():
        raise ProjectServiceError("User must be an active member of this workspace.")
    with portable_atomic():
        member = db.session.query(ProjectTeamMember).filter_by(project_id=project.id, user_id=user_id).first()
        if member:
            member.assignment_role = assignment_role
        else:
            member = ProjectTeamMember(company_id=project.company_id, project_id=project.id, user_id=user_id, assignment_role=assignment_role, assigned_by_id=actor.id)
            db.session.add(member)
    return member


def update_project(
    *,
    ctx: WorkspaceAuthorizationContext,
    project: Project,
    project_name: str,
    status: str,
    assigned_pm_id: uuid.UUID | None,
    target_start_date: date | None,
    expected_completion_date: date | None,
    site_address: str,
    notes: str,
) -> Project:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id:
        raise ProjectServiceError("Project not found.")
    if status not in dict(PROJECT_STATUSES):
        raise ProjectServiceError("Invalid project status.")
    if target_start_date and expected_completion_date and expected_completion_date < target_start_date:
        raise ProjectServiceError("Expected completion date cannot precede target start date.")

    with portable_atomic():
        if assigned_pm_id and not db.session.query(CompanyMembership).filter_by(
            company_id=project.company_id, user_id=assigned_pm_id, status="active"
        ).first():
            raise ProjectServiceError("Assigned PM must be an active member of this workspace.")
        if project_name.strip():
            project.project_name = project_name.strip()[:160]
        project.status = status
        if status == "completed" and project.completed_at is None:
            project.completed_at = datetime.now(timezone.utc)
            _finalize_project_closure_in_tx(project, None)
        elif status == "cancelled":
            project.completed_at = None
            _finalize_project_closure_in_tx(project, None)
        elif status != "completed":
            project.completed_at = None
        project.assigned_pm_id = assigned_pm_id
        project.target_start_date = target_start_date
        project.expected_completion_date = expected_completion_date
        project.site_address = site_address.strip()[:500]
        project.notes = notes.strip()
    emit_workspace_event(ctx.company_id, "project_updated", f"Project {project.project_number}", project.status)
    return project


def update_project_stage_details(
    *,
    ctx: WorkspaceAuthorizationContext,
    project: Project,
    stage: ProjectStage,
    responsible_user_id: uuid.UUID | None,
    target_due_date: date | None,
    notes: str,
) -> ProjectStage:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id or stage.project_id != project.id:
        raise ProjectServiceError("Project stage not found.")
    with portable_atomic():
        if responsible_user_id:
            active_m = db.session.query(CompanyMembership).filter_by(
                company_id=project.company_id, user_id=responsible_user_id, status="active"
            ).first()
            if not active_m:
                raise ProjectServiceError("Assigned user must be an active member of this workspace.")
        stage.responsible_user_id = responsible_user_id
        stage.target_due_date = target_due_date
        stage.notes = notes.strip()[:1500]
    return stage


def ensure_default_stage_templates(company_id: uuid.UUID, segment: str) -> list[CompanyProjectStageTemplate]:
    seg = segment if segment in ("residential", "commercial") else "residential"
    rows = (
        db.session.query(CompanyProjectStageTemplate)
        .filter_by(company_id=company_id, segment=seg)
        .order_by(CompanyProjectStageTemplate.stage_order)
        .all()
    )
    if not rows:
        with portable_atomic():
            for order, key, title in DEFAULT_STAGE_TEMPLATES[seg]:
                t = CompanyProjectStageTemplate(company_id=company_id, segment=seg, stage_order=order, stage_key=key, title=title)
                db.session.add(t)
        rows = (
            db.session.query(CompanyProjectStageTemplate)
            .filter_by(company_id=company_id, segment=seg)
            .order_by(CompanyProjectStageTemplate.stage_order)
            .all()
        )
    return rows


def save_stage_template(
    *,
    ctx: WorkspaceAuthorizationContext,
    segment: str,
    stage_order: int,
    stage_key: str,
    title: str,
    description: str = "",
) -> CompanyProjectStageTemplate:
    require_active_workspace_permission(ctx, "company:manage_settings")
    seg = segment if segment in ("residential", "commercial") else "residential"
    clean_key = stage_key.strip().lower().replace(" ", "_")[:64]
    clean_title = title.strip()[:120]
    if not clean_key or not clean_title:
        raise ProjectServiceError("Stage key and title are required.")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        existing = db.session.query(CompanyProjectStageTemplate).filter_by(
            company_id=cid, segment=seg, stage_key=clean_key
        ).first()
        if existing:
            existing.stage_order = max(1, stage_order)
            existing.title = clean_title
            existing.description = description.strip()[:300]
            existing.is_active = True
            return existing
        tmpl = CompanyProjectStageTemplate(
            company_id=cid,
            segment=seg,
            stage_order=max(1, stage_order),
            stage_key=clean_key,
            title=clean_title,
            description=description.strip()[:300],
            is_active=True,
        )
        db.session.add(tmpl)
        return tmpl
