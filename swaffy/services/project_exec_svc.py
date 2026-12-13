"""Project Execution Extensions: Budgets & P&L, QC Checklists, Geo-Tagged Site Photos, Regulatory/Subsidy Tracker & Commissioning PDF."""
from __future__ import annotations

import io
import uuid
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from flask import current_app
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.pdfgen import canvas as pdf_canvas
from sqlalchemy import func
from werkzeug.utils import secure_filename

from ..constants import QC_STATUSES, REGULATORY_MILESTONE_STATUSES, REGULATORY_MILESTONE_TYPES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    CompanyProduct,
    Expense,
    InventoryMovement,
    InventoryMovementCost,
    InventoryMovementSerial,
    InventorySerialNumber,
    Invoice,
    Project,
    ProjectMaterialReservation,
    ProjectQcChecklistItem,
    ProjectRegulatoryMilestone,
    ProjectSitePhoto,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from .letterhead_svc import get_letterhead_config


class ProjectExecError(Exception):
    pass


def _r2(v: Decimal | float | int | str) -> Decimal:
    return Decimal(str(v)).quantize(Decimal("0.01"))


def compute_project_pnl(project: Project) -> dict[str, Any]:
    cid = project.company_id
    invs = db.session.query(Invoice).filter(
        Invoice.company_id == cid,
        Invoice.project_id == project.id,
        Invoice.status != "void",
        Invoice.is_deleted.is_(False),
    ).all()
    invoiced = _r2(sum((Decimal(str(i.total_amount_inr or 0)) for i in invs), Decimal("0.00")))
    collected = _r2(sum((Decimal(str(i.paid_amount_inr or 0)) for i in invs), Decimal("0.00")))

    mat_net = _r2(
        db.session.query(func.coalesce(func.sum(InventoryMovementCost.total_cost_inr), 0))
        .join(InventoryMovement, InventoryMovement.id == InventoryMovementCost.movement_id)
        .filter(
            InventoryMovement.company_id == cid,
            InventoryMovement.reference_type == "project",
            InventoryMovement.reference_id == project.id,
            InventoryMovement.movement_type.in_(("project_issue", "project_return_good")),
        )
        .scalar()
        or 0
    )
    mat_cost = max(Decimal("0.00"), _r2(-mat_net))
    direct_expenses = _r2(
        db.session.query(func.coalesce(func.sum(Expense.total_inr), 0))
        .filter(Expense.company_id == cid, Expense.project_id == project.id, Expense.status != "void")
        .scalar()
        or 0
    )

    revenue_basis = invoiced if invoiced > 0 else _r2(project.contract_value_inr or 0)
    total_cost = _r2(mat_cost + direct_expenses)
    net_profit = _r2(revenue_basis - total_cost)
    margin_pct = ((net_profit / revenue_basis) * Decimal("100")).quantize(Decimal("0.1")) if revenue_basis > 0 else Decimal("0.0")
    total_budget = _r2(Decimal(str(project.budget_inr or 0)) + Decimal(str(project.labor_budget_inr or 0)) + Decimal(str(project.other_budget_inr or 0)))
    budget_variance = _r2(total_budget - total_cost) if total_budget > 0 else Decimal("0.00")

    return {
        "contract_value_inr": _r2(project.contract_value_inr or 0),
        "invoiced_inr": invoiced,
        "collected_inr": collected,
        "material_cost_inr": mat_cost,
        "direct_expenses_inr": direct_expenses,
        "total_cost_inr": total_cost,
        "net_profit_inr": net_profit,
        "margin_pct": margin_pct,
        "total_budget_inr": total_budget,
        "budget_variance_inr": budget_variance,
        "over_budget": bool(total_budget > 0 and total_cost > total_budget),
    }


DEFAULT_QC_CHECKS: tuple[tuple[str, str], ...] = (
    ("mechanical", "Mounting structure torque & anchor bolt integrity check"),
    ("mechanical", "Module tilt, orientation & anti-theft fastener check"),
    ("electrical", "DC string open-circuit voltage (Voc) & polarity verification"),
    ("electrical", "Earthing pit resistance (< 2 Ohm) & LA continuity test"),
    ("electrical", "ACDB/DCDB SPD, MCB & inverter AC synchronization test"),
)


def seed_default_qc_items(*, ctx: WorkspaceAuthorizationContext, project: Project) -> int:
    require_active_workspace_permission(ctx, "projects:manage")
    cid = uuid.UUID(ctx.company_id)
    if db.session.query(ProjectQcChecklistItem).filter_by(company_id=cid, project_id=project.id).count() > 0:
        return 0
    with portable_atomic():
        for cat, title in DEFAULT_QC_CHECKS:
            db.session.add(
                ProjectQcChecklistItem(
                    company_id=cid,
                    project_id=project.id,
                    category=cat,
                    checklist_title=title,
                    status="pending",
                )
            )
    return len(DEFAULT_QC_CHECKS)


def add_or_update_qc_item(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    item_id: uuid.UUID | None = None,
    category: str = "electrical",
    checklist_title: str = "",
    status: str = "pending",
    measured_value: str = "",
    notes: str = "",
) -> ProjectQcChecklistItem:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id:
        raise ProjectExecError("Project not found.")
    if status not in dict(QC_STATUSES):
        status = "pending"
    cid = uuid.UUID(ctx.company_id)

    with portable_atomic():
        if item_id:
            item = db.session.query(ProjectQcChecklistItem).filter_by(id=item_id, project_id=project.id, company_id=cid).first()
            if not item:
                raise ProjectExecError("QC item not found.")
            item.status = status
            item.measured_value = measured_value.strip()[:120]
            item.notes = notes.strip()[:500]
            item.checked_by_id = actor.id
            item.checked_at = datetime.now(timezone.utc)
            return item
        if not checklist_title.strip():
            raise ProjectExecError("Checklist title is required.")
        item = ProjectQcChecklistItem(
            company_id=cid,
            project_id=project.id,
            category=category.strip()[:40] or "electrical",
            checklist_title=checklist_title.strip()[:200],
            status=status,
            measured_value=measured_value.strip()[:120],
            notes=notes.strip()[:500],
            checked_by_id=actor.id if status != "pending" else None,
            checked_at=datetime.now(timezone.utc) if status != "pending" else None,
        )
        db.session.add(item)
        return item


def _parse_coord(raw: str | Decimal | None) -> Decimal | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s:
        return None
    try:
        val = Decimal(s).quantize(Decimal("0.000001"))
        if abs(val) > Decimal("180"):
            return None
        return val
    except (InvalidOperation, ValueError):
        return None


def add_project_site_photo(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    project: Project,
    caption: str,
    file_url: str = "",
    file_storage=None,
    latitude: str = "",
    longitude: str = "",
    stage_id: uuid.UUID | None = None,
) -> ProjectSitePhoto:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id:
        raise ProjectExecError("Project not found.")
    saved_url = file_url.strip()[:500]
    if file_storage and getattr(file_storage, "filename", ""):
        raw = file_storage.read(5 * 1024 * 1024)
        if not raw:
            raise ProjectExecError("Uploaded photo is empty.")
        fname = f"{uuid.uuid4().hex[:12]}_{secure_filename(file_storage.filename)}"
        base_dir = Path(current_app.root_path).parent / "static" / "uploads" / "projects" / ctx.company_id
        base_dir.mkdir(parents=True, exist_ok=True)
        (base_dir / fname).write_bytes(raw)
        saved_url = f"/static/uploads/projects/{ctx.company_id}/{fname}"
    if not saved_url:
        raise ProjectExecError("Provide a photo upload or photo URL.")
    with portable_atomic():
        photo = ProjectSitePhoto(
            company_id=project.company_id,
            project_id=project.id,
            stage_id=stage_id,
            caption=(caption or "Site installation photo").strip()[:200],
            file_url=saved_url,
            latitude=_parse_coord(latitude),
            longitude=_parse_coord(longitude),
            uploaded_by_id=actor.id,
        )
        db.session.add(photo)
    return photo


def upsert_regulatory_milestone(
    *,
    ctx: WorkspaceAuthorizationContext,
    project: Project,
    milestone_type: str,
    authority_name: str = "",
    application_ref: str = "",
    status: str = "submitted",
    submitted_on: date | None = None,
    approved_on: date | None = None,
    subsidy_amount_inr: Decimal = Decimal("0.00"),
    notes: str = "",
) -> ProjectRegulatoryMilestone:
    require_active_workspace_permission(ctx, "projects:manage")
    if str(project.company_id) != ctx.company_id:
        raise ProjectExecError("Project not found.")
    if milestone_type not in dict(REGULATORY_MILESTONE_TYPES):
        raise ProjectExecError("Invalid regulatory milestone type.")
    if status not in dict(REGULATORY_MILESTONE_STATUSES):
        status = "submitted"
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        rec = db.session.query(ProjectRegulatoryMilestone).filter_by(
            company_id=cid, project_id=project.id, milestone_type=milestone_type
        ).first()
        if not rec:
            rec = ProjectRegulatoryMilestone(
                company_id=cid,
                project_id=project.id,
                milestone_type=milestone_type,
            )
            db.session.add(rec)
        rec.authority_name = authority_name.strip()[:120]
        rec.application_ref = application_ref.strip()[:80]
        rec.status = status
        rec.submitted_on = submitted_on
        rec.approved_on = approved_on
        rec.subsidy_amount_inr = _r2(max(Decimal("0.00"), subsidy_amount_inr))
        rec.notes = notes.strip()[:500]
    return rec


def render_commissioning_certificate_pdf(project: Project) -> bytes:
    lh = get_letterhead_config(project.company_id)
    cid = project.company_id
    serials = (
        db.session.query(InventorySerialNumber, CompanyProduct)
        .join(CompanyProduct, InventorySerialNumber.company_product_id == CompanyProduct.id)
        .join(InventoryMovementSerial, InventoryMovementSerial.serial_id == InventorySerialNumber.id)
        .join(InventoryMovement, InventoryMovement.id == InventoryMovementSerial.movement_id)
        .filter(
            InventoryMovement.company_id == cid,
            InventoryMovement.reference_type == "project",
            InventoryMovement.reference_id == project.id,
            InventoryMovement.movement_type == "project_issue",
        )
        .all()
    )
    qc_items = db.session.query(ProjectQcChecklistItem).filter_by(company_id=cid, project_id=project.id).all()

    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    c.setFillColor(colors.HexColor("#0f766e"))
    c.rect(0, h - 76, w, 76, fill=1, stroke=0)
    c.setFillColor(colors.white)
    c.setFont("Helvetica-Bold", 16)
    c.drawString(36, h - 34, str(lh.get("legal_name") or lh.get("brand_name") or "Swaffy Solar OS"))
    c.setFont("Helvetica-Bold", 13)
    c.drawRightString(w - 36, h - 34, "SOLAR COMMISSIONING CERTIFICATE")
    c.setFont("Helvetica", 9)
    c.drawRightString(w - 36, h - 52, f"Project: {project.project_number}  |  Capacity: {project.system_capacity_kw} kW")

    y = h - 110
    c.setFillColor(colors.black)
    c.setFont("Helvetica-Bold", 11)
    c.drawString(36, y, f"Customer: {project.customer_name} ({project.customer_phone})")
    y -= 16
    c.setFont("Helvetica", 9)
    c.drawString(36, y, f"Site Address: {project.site_address or '-'}")
    y -= 14
    c.drawString(36, y, f"Project Name: {project.project_name}  |  Segment: {project.segment.title()}  |  Status: {project.status.upper()}")
    y -= 26

    c.setFont("Helvetica-Bold", 10)
    c.drawString(36, y, "Installed Serialized Equipment")
    y -= 14
    c.setFont("Helvetica", 9)
    if serials:
        for sn, prod in serials[:18]:
            c.drawString(42, y, f"• {prod.name}: SN {sn.serial_number}")
            y -= 13
            if y < 120:
                c.showPage()
                y = h - 60
    else:
        c.drawString(42, y, "• No serialized items linked yet.")
        y -= 14

    y -= 12
    c.setFont("Helvetica-Bold", 10)
    c.drawString(36, y, "Quality Inspection Sign-Off Summary")
    y -= 14
    c.setFont("Helvetica", 9)
    if qc_items:
        for item in qc_items[:12]:
            val_txt = f" ({item.measured_value})" if item.measured_value else ""
            c.drawString(42, y, f"[{item.status.upper()}] {item.checklist_title[:68]}{val_txt}")
            y -= 13
    else:
        c.drawString(42, y, "Standard installation checks completed.")
        y -= 14

    c.line(36, 78, 210, 78)
    c.drawString(36, 64, "Site Engineer / PM Signature")
    c.line(w - 220, 78, w - 36, 78)
    c.drawRightString(w - 36, 64, str(lh.get("signatory_name") or "Authorized Signatory"))
    c.save()
    return buf.getvalue()
