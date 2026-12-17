"""Quotation pricing, GST calculation, ReportLab PDF generation, and public proposal services."""
from __future__ import annotations

import hashlib
import hmac
import io
import ipaddress
import json
import re
import secrets
import socket
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from pathlib import Path
from typing import Any

from flask import current_app
import httpx
from sqlalchemy import func, or_
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    Company,
    CompanyBusinessProfile,
    CompanyQuotationCounter,
    Lead,
    LeadActivity,
    PublicRateLimit,
    Quotation,
    QuotationActionIdempotency,
    QuotationCustomCharge,
    QuotationCustomerResponse,
    QuotationLineItem,
    QuotationPaymentInstruction,
    QuotationPdfDocument,
    QuotationRevision,
    QuotationShareEvent,
    QuotationShareLink,
    SolarCalculation,
    User,
)
from ..security import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from ..sockets import emit_workspace_event
from ..validators import parse_uuid


class QuotationServiceError(Exception):
    pass


TWO_DP = Decimal("0.01")
MAX_QUOTATION_PDF_BYTES = 10 * 1024 * 1024
ALLOWED_TRANSITIONS: dict[str, set[str]] = {
    "draft": {"in_review"},
    "in_review": {"draft", "approved"},
    "approved": {"sent", "rejected"},
    "sent": {"accepted", "rejected", "expired"},
    "accepted": {"converted"},
    "rejected": set(),
    "expired": set(),
    "converted": set(),
}

FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS = frozenset(
    {
        "purchasecost", "purchasecostinr", "purchaseprice", "costprice", "unitcost", "unitcostinr",
        "costperunit", "buyingprice", "suppliercost", "suppliercostinr", "supplierprice", "vendorcost",
        "profit", "profitpct", "profitinr", "margin", "marginpct", "netmargin", "netmarginpct",
        "grossmargin", "grossmarginpct", "grossmargininr", "markup", "markuppct",
        "grossprofit", "grossprofitinr", "grossprofitpct",
        "pan", "pannumber", "companypan", "companypannumber",
        "bankaccount", "bankaccountnumber", "accountnumber", "bankifsc", "bankifsccode",
        "companyifsc", "ifsc", "ifscode", "ifsccode", "bankaccountholdername", "bankname", "bankbranch",
        "internalnotes", "internalreviewnotes", "internalpricingnotes",
    }
)

_FONTS_REGISTERED = False


def round_inr(val: Decimal) -> Decimal:
    return val.quantize(TWO_DP, rounding=ROUND_HALF_UP)


def normalize_snapshot_key(key: str) -> str:
    return re.sub(r"[\s_-]+", "", key.lower())


def has_forbidden_snapshot_key(payload: Any) -> bool:
    if isinstance(payload, list):
        return any(has_forbidden_snapshot_key(item) for item in payload)
    if isinstance(payload, dict):
        for k, v in payload.items():
            if normalize_snapshot_key(str(k)) in FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS or has_forbidden_snapshot_key(v):
                return True
    return False


def sanitize_json_snapshot(payload: Any) -> Any:
    if payload is None or isinstance(payload, (str, bool, int, float)):
        return payload
    if isinstance(payload, Decimal):
        return str(payload)
    if isinstance(payload, list):
        return [sanitize_json_snapshot(i) for i in payload]
    if isinstance(payload, dict):
        out: dict[str, Any] = {}
        for k, v in payload.items():
            if v is None or normalize_snapshot_key(str(k)) in FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS:
                continue
            out[str(k)] = sanitize_json_snapshot(v)
        return out
    return str(payload)


def recalculate_quotation_totals(q: Quotation) -> None:
    items = db.session.query(QuotationLineItem).filter_by(quotation_id=q.id).all()
    charges = db.session.query(QuotationCustomCharge).filter_by(quotation_id=q.id).all()

    raw_taxable = sum((i.taxable_amount_inr for i in items), Decimal("0.00")) + sum((c.amount_inr for c in charges), Decimal("0.00"))
    raw_tax = sum((i.tax_amount_inr for i in items), Decimal("0.00")) + sum((c.tax_amount_inr for c in charges), Decimal("0.00"))

    discount = min(raw_taxable, max(Decimal("0.00"), Decimal(str(q.discount_inr or 0))))
    taxable = max(Decimal("0.00"), raw_taxable - discount)
    total_tax = round_inr(raw_tax * (taxable / raw_taxable)) if raw_taxable > 0 and discount > 0 else round_inr(raw_tax)

    if q.tax_mode == "inter_state_igst":
        cgst, sgst, igst = Decimal("0.00"), Decimal("0.00"), total_tax
    else:
        cgst = round_inr(total_tax / Decimal("2"))
        sgst = total_tax - cgst
        igst = Decimal("0.00")

    grand = taxable + total_tax
    subsidy = min(grand, max(Decimal("0.00"), Decimal(str(q.subsidy_inr or 0))))
    net_payable = max(Decimal("0.00"), grand - subsidy)

    q.subtotal_inr = round_inr(raw_taxable)
    q.discount_inr = round_inr(discount)
    q.taxable_amount_inr = round_inr(taxable)
    q.cgst_inr = cgst
    q.sgst_inr = sgst
    q.igst_inr = igst
    q.total_tax_inr = total_tax
    q.grand_total_inr = round_inr(grand)
    q.net_customer_payable_inr = round_inr(net_payable)

    milestones = db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=q.id).all()
    for m in milestones:
        pct = max(Decimal("0.00"), Decimal(str(m.percentage or 0)))
        m.amount_inr = round_inr(net_payable * pct / Decimal("100"))


def visible_quotations_query(ctx: WorkspaceAuthorizationContext, actor: User):
    require_any_active_workspace_permission(ctx, ("quotations:read_all", "quotations:read_assigned"))
    cid = uuid.UUID(ctx.company_id)
    q = db.session.query(Quotation).filter(Quotation.company_id == cid)
    if not ctx.has("quotations:read_all"):
        q = q.outerjoin(Lead).filter(
            or_(Quotation.created_by_id == actor.id, Lead.assigned_to_id == actor.id)
        )
    return q.order_by(Quotation.created_at.desc())


def get_visible_quotation_or_raise(
    ctx: WorkspaceAuthorizationContext, actor: User, quotation_id: str
) -> Quotation:
    qid = parse_uuid(quotation_id)
    if not qid:
        raise QuotationServiceError("Invalid quotation ID.")
    q = visible_quotations_query(ctx, actor).filter(Quotation.id == qid).first()
    if not q:
        raise QuotationServiceError("Quotation not found in your active workspace or access denied.")
    return q


def build_company_public_snapshot(company: Company) -> dict[str, Any]:
    from ..models import SystemSetting

    bp = db.session.get(CompanyBusinessProfile, company.id)
    lh_row = db.session.query(SystemSetting).filter_by(company_id=company.id, setting_key="letterhead_config").first()
    lh = lh_row.setting_value if (lh_row and isinstance(lh_row.setting_value, dict)) else {}
    return sanitize_json_snapshot(
        {
            "legalName": lh.get("legal_name") or (bp.legal_name if bp else company.name),
            "brandName": lh.get("brand_name") or company.name,
            "tagline": lh.get("tagline") or "ENGINEERED ENERGY SYSTEMS",
            "cin": lh.get("cin") or None,
            "gstin": lh.get("gstin") or (bp.gstin if bp else None),
            "registeredAddress": lh.get("address") or (bp.registered_address if bp else None),
            "city": bp.city if bp else company.city,
            "state": bp.state if bp else company.state,
            "pinCode": bp.pin_code if bp else None,
            "contactEmail": lh.get("email") or (bp.contact_email if bp else company.contact_email),
            "contactPhone": lh.get("phone") or (bp.contact_phone if bp else company.contact_phone),
            "signatoryName": lh.get("signatory_name") or (bp.signatory_name if bp else None),
            "signatoryDesignation": lh.get("signatory_designation") or (bp.signatory_designation if bp else None),
            "logoUrl": lh.get("logo_url") or (bp.logo_url if bp else company.logo_url),
            "primaryColor": lh.get("accent_color") or (bp.primary_color if bp else "#0085fe"),
            "secondaryColor": lh.get("secondary_color") or "#1b2432",
            "footerTagline": lh.get("footer_tagline") or "PEOPLE | NETWORKS | POSSIBILITIES",
            "watermarkUrl": lh.get("watermark_url") or lh.get("logo_url") or (bp.logo_url if bp else company.logo_url),
            "watermarkEnabled": lh.get("watermark_enabled", True),
            "watermarkOpacity": lh.get("watermark_opacity", 0.08),
            "watermarkDiameter": lh.get("watermark_diameter", 320),
        }
    )


def _lookup_idempotency(company_id: uuid.UUID, submission_token: str | None) -> tuple[uuid.UUID | None, QuotationActionIdempotency | None]:
    token_uuid = parse_uuid(submission_token)
    if not token_uuid:
        return None, None
    existing = db.session.query(QuotationActionIdempotency).filter_by(company_id=company_id, submission_token=token_uuid).first()
    return token_uuid, existing


def create_draft_quotation(*, ctx: WorkspaceAuthorizationContext, actor: User, data: dict[str, Any], submission_token: str | None = None) -> Quotation:
    require_active_workspace_permission(ctx, "quotations:draft")
    cid = uuid.UUID(ctx.company_id)
    token_uuid, existing_idemp = _lookup_idempotency(cid, submission_token)
    if existing_idemp and existing_idemp.resource_id:
        existing_q = db.session.query(Quotation).filter_by(id=existing_idemp.resource_id, company_id=cid).first()
        if existing_q:
            return existing_q

    company = db.session.get(Company, cid)
    bp = db.session.get(CompanyBusinessProfile, cid)
    prefix = (bp.quotation_prefix if bp and bp.quotation_prefix else "QT").upper()

    with portable_atomic():
        if token_uuid:
            race_idemp = db.session.query(QuotationActionIdempotency).filter_by(company_id=cid, submission_token=token_uuid).first()
            if race_idemp and race_idemp.resource_id:
                existing_q = db.session.query(Quotation).filter_by(id=race_idemp.resource_id, company_id=cid).first()
                if existing_q:
                    return existing_q

        counter = db.session.execute(lock_select(db.select(CompanyQuotationCounter).filter_by(company_id=cid))).scalar_one_or_none()
        if not counter:
            counter = CompanyQuotationCounter(company_id=cid, last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        q_number = f"{prefix}-{counter.last_number:04d}"

        segment = data.get("segment") or "residential"
        default_terms = ""
        if bp:
            default_terms = bp.commercial_terms_and_conditions if segment == "commercial" else bp.residential_terms_and_conditions

        q = Quotation(
            company_id=cid,
            lead_id=parse_uuid(data.get("lead_id")),
            survey_id=parse_uuid(data.get("survey_id")),
            calculation_id=parse_uuid(data.get("calculation_id")),
            quotation_number=q_number,
            revision_number=1,
            segment=segment,
            status="draft",
            tax_mode=data.get("tax_mode") or "intra_state_cgst_sgst",
            title=(data.get("title") or "Solar Proposal").strip()[:160],
            valid_until=data.get("valid_until"),
            system_capacity_kw=Decimal(str(data.get("system_capacity_kw") or "0")),
            discount_inr=Decimal(str(data.get("discount_inr") or "0")),
            subsidy_inr=Decimal("0") if segment in ("commercial", "industrial") else Decimal(str(data.get("subsidy_inr") or "0")),
            customer_name=(data.get("customer_name") or "").strip()[:120],
            customer_phone=(data.get("customer_phone") or "").strip()[:20],
            customer_email=(data.get("customer_email") or "").strip()[:254],
            customer_address=(data.get("customer_address") or "").strip()[:400],
            customer_gstin=(data.get("customer_gstin") or "").strip().upper()[:15],
            customer_notes=(data.get("customer_notes") or (bp.default_customer_notes if bp else "")).strip(),
            terms_and_conditions=(data.get("terms_and_conditions") or default_terms).strip(),
            company_snapshot=build_company_public_snapshot(company),
            created_by_id=actor.id,
        )
        db.session.add(q)
        db.session.flush()
        recalculate_quotation_totals(q)

        if q.lead_id:
            db.session.add(
                LeadActivity(
                    company_id=cid,
                    lead_id=q.lead_id,
                    activity_type="quotation_created",
                    summary=f"Quotation {q.quotation_number} R{q.revision_number} drafted.",
                    actor_user_id=actor.id,
                )
            )
        if token_uuid:
            db.session.add(
                QuotationActionIdempotency(
                    company_id=cid,
                    quotation_id=q.id,
                    actor_user_id=actor.id,
                    action_name="create_draft",
                    submission_token=token_uuid,
                    resource_id=q.id,
                    response_message=f"Draft quotation {q.quotation_number} created.",
                )
            )
    emit_workspace_event(ctx.company_id, "quotation_created", f"New quotation {q.quotation_number}", q.customer_name)
    return q


def add_line_item(
    *,
    ctx: WorkspaceAuthorizationContext,
    quotation: Quotation,
    company_product,
    item_name: str,
    description: str,
    hsn_code: str,
    unit_of_measure: str,
    quantity: Decimal,
    unit_price_inr: Decimal,
    gst_rate_pct: Decimal,
) -> QuotationLineItem:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Line items can only be modified on draft or in-review quotations.")

    with portable_atomic():
        if company_product:
            item_name = item_name.strip() or company_product.name
            hsn_code = hsn_code.strip() or company_product.hsn_code
            unit_of_measure = unit_of_measure.strip() or company_product.unit_of_measure
            if unit_price_inr <= 0:
                unit_price_inr = company_product.base_selling_price_inr
            if gst_rate_pct <= 0:
                gst_rate_pct = company_product.gst_rate_pct

        taxable = round_inr(max(Decimal("0"), quantity) * max(Decimal("0"), unit_price_inr))
        tax = round_inr(taxable * max(Decimal("0"), gst_rate_pct) / Decimal("100"))
        order = db.session.query(QuotationLineItem).filter_by(quotation_id=quotation.id).count() + 1

        item = QuotationLineItem(
            company_id=quotation.company_id,
            quotation_id=quotation.id,
            source="product" if company_product else "custom",
            company_product_id=company_product.id if company_product else None,
            display_order=order,
            item_name=item_name.strip()[:160],
            description=description.strip()[:400],
            hsn_code=hsn_code.strip()[:16],
            unit_of_measure=unit_of_measure.strip()[:24] or "piece",
            quantity=quantity,
            unit_price_inr=unit_price_inr,
            gst_rate_pct=gst_rate_pct,
            taxable_amount_inr=taxable,
            tax_amount_inr=tax,
            line_total_inr=taxable + tax,
        )
        db.session.add(item)
        db.session.flush()
        recalculate_quotation_totals(quotation)
    return item


def add_custom_charge(
    *, ctx: WorkspaceAuthorizationContext, quotation: Quotation, category: str, label: str, amount_inr: Decimal, gst_rate_pct: Decimal
) -> QuotationCustomCharge:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Charges can only be modified on draft or in-review quotations.")

    with portable_atomic():
        amt = round_inr(max(Decimal("0"), amount_inr))
        tax = round_inr(amt * max(Decimal("0"), gst_rate_pct) / Decimal("100"))
        order = db.session.query(QuotationCustomCharge).filter_by(quotation_id=quotation.id).count() + 1
        ch = QuotationCustomCharge(
            company_id=quotation.company_id,
            quotation_id=quotation.id,
            display_order=order,
            category=category,
            label=label.strip()[:160],
            amount_inr=amt,
            gst_rate_pct=gst_rate_pct,
            tax_amount_inr=tax,
            total_amount_inr=amt + tax,
        )
        db.session.add(ch)
        db.session.flush()
        recalculate_quotation_totals(quotation)
    return ch


def update_draft_quotation_header(*, ctx: WorkspaceAuthorizationContext, quotation: Quotation, data: dict[str, Any]) -> Quotation:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Quotation header can only be edited while draft or in review.")

    tax_mode = data.get("tax_mode") or quotation.tax_mode
    if tax_mode not in ("intra_state_cgst_sgst", "inter_state_igst"):
        raise QuotationServiceError("Invalid tax mode.")

    with portable_atomic():
        quotation.title = (data.get("title") or quotation.title or "Solar Proposal").strip()[:160]
        quotation.tax_mode = tax_mode
        if "valid_until" in data:
            quotation.valid_until = data.get("valid_until")
        quotation.system_capacity_kw = max(Decimal("0"), Decimal(str(data.get("system_capacity_kw") or quotation.system_capacity_kw or "0")))
        quotation.discount_inr = max(Decimal("0"), Decimal(str(data.get("discount_inr") or "0")))
        quotation.subsidy_inr = Decimal("0") if quotation.segment in ("commercial", "industrial") else max(Decimal("0"), Decimal(str(data.get("subsidy_inr") or "0")))
        quotation.customer_name = (data.get("customer_name") or "").strip()[:120] or quotation.customer_name
        quotation.customer_phone = (data.get("customer_phone") or "").strip()[:20]
        quotation.customer_email = (data.get("customer_email") or "").strip()[:254]
        quotation.customer_address = (data.get("customer_address") or "").strip()[:400]
        quotation.customer_gstin = (data.get("customer_gstin") or "").strip().upper()[:15]
        quotation.customer_notes = (data.get("customer_notes") or "").strip()
        quotation.terms_and_conditions = (data.get("terms_and_conditions") or "").strip()
        recalculate_quotation_totals(quotation)
    return quotation


def add_payment_milestone(*, ctx: WorkspaceAuthorizationContext, quotation: Quotation, label: str, percentage: Decimal) -> QuotationPaymentInstruction:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Payment milestones can only be modified on draft or in-review quotations.")
    clean_label = (label or "").strip()[:120]
    if not clean_label:
        raise QuotationServiceError("Milestone label is required.")
    if percentage <= 0 or percentage > Decimal("100"):
        raise QuotationServiceError("Milestone percentage must be between 0.01 and 100.")

    with portable_atomic():
        existing = db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=quotation.id).all()
        total_pct = sum((Decimal(str(m.percentage or 0)) for m in existing), Decimal("0.00"))
        if total_pct + percentage > Decimal("100.00"):
            raise QuotationServiceError(f"Total milestone percentages cannot exceed 100% (currently {total_pct}%).")
        amt = round_inr(Decimal(str(quotation.net_customer_payable_inr or 0)) * percentage / Decimal("100"))
        m = QuotationPaymentInstruction(
            company_id=quotation.company_id,
            quotation_id=quotation.id,
            display_order=len(existing) + 1,
            label=clean_label,
            percentage=percentage.quantize(TWO_DP, rounding=ROUND_HALF_UP),
            amount_inr=amt,
        )
        db.session.add(m)
    return m


def remove_payment_milestone(*, ctx: WorkspaceAuthorizationContext, quotation: Quotation, milestone_id: str) -> None:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Payment milestones can only be modified on draft or in-review quotations.")
    mid = parse_uuid(milestone_id)
    if not mid:
        raise QuotationServiceError("Invalid milestone ID.")
    with portable_atomic():
        m = db.session.query(QuotationPaymentInstruction).filter_by(id=mid, quotation_id=quotation.id, company_id=quotation.company_id).first()
        if not m:
            raise QuotationServiceError("Payment milestone not found.")
        db.session.delete(m)


def save_uploaded_company_logo(*, company_id: str, file_storage) -> str:
    if not file_storage or not getattr(file_storage, "filename", ""):
        raise QuotationServiceError("Select a PNG or JPG logo image.")
    raw = file_storage.read(512 * 1024 + 1)
    if not raw or len(raw) > 512 * 1024:
        raise QuotationServiceError("Logo file must be 512 KB or smaller.")
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        ext = "png"
    elif raw.startswith(b"\xff\xd8\xff"):
        ext = "jpg"
    else:
        raise QuotationServiceError("Logo must be a valid PNG or JPG image.")

    root = (Path(current_app.root_path).parent / "static" / "uploads" / "logos").resolve()
    dest_dir = (root / str(uuid.UUID(company_id))).resolve()
    if root not in dest_dir.parents:
        raise QuotationServiceError("Invalid logo directory.")
    dest_dir.mkdir(parents=True, exist_ok=True)
    fname = f"{uuid.uuid4()}.{ext}"
    (dest_dir / fname).write_bytes(raw)
    return f"/static/uploads/logos/{uuid.UUID(company_id)}/{fname}"


def update_quotation_company_branding(
    *,
    ctx: WorkspaceAuthorizationContext,
    quotation: Quotation,
    data: dict[str, Any],
    logo_file=None,
    save_as_company_default: bool = False,
) -> Quotation:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Company branding can only be edited while quotation is draft or in review.")

    from ..validators import GSTIN_PATTERN, PIN_CODE_PATTERN

    gstin = (data.get("gstin") or "").strip().upper()
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise QuotationServiceError("Enter a valid 15-character GSTIN.")
    pin = (data.get("pin_code") or "").strip()
    if pin and not PIN_CODE_PATTERN.match(pin):
        raise QuotationServiceError("Enter a valid 6-digit PIN code.")

    cur_snap = dict(quotation.company_snapshot or {})
    logo_url = cur_snap.get("logoUrl")
    if logo_file and getattr(logo_file, "filename", ""):
        logo_url = save_uploaded_company_logo(company_id=ctx.company_id, file_storage=logo_file)
    elif data.get("clear_logo"):
        logo_url = None
    elif (data.get("logo_url") or "").strip():
        raw_logo = (data.get("logo_url") or "").strip()
        if not (
            raw_logo.startswith("https://")
            or raw_logo.startswith(f"/static/uploads/logos/{ctx.company_id}/")
            or raw_logo.startswith(f"/static/uploads/stationery/{ctx.company_id}/")
        ):
            raise QuotationServiceError("Logo URL must be a valid HTTPS URL or uploaded image.")
        logo_url = raw_logo[:500]

    raw_color = (data.get("primary_color") or cur_snap.get("primaryColor") or "#0f766e").strip()
    primary_color = raw_color if re.match(r"^#[0-9a-fA-F]{6}$", raw_color) else "#0f766e"

    legal_name = (data.get("legal_name") or cur_snap.get("legalName") or "Solar EPC").strip()[:160]
    new_snap = sanitize_json_snapshot(
        {
            "legalName": legal_name,
            "gstin": gstin or None,
            "registeredAddress": (data.get("registered_address") or "").strip()[:400] or None,
            "city": (data.get("city") or "").strip()[:80] or None,
            "state": (data.get("state") or "").strip()[:80] or None,
            "pinCode": pin or None,
            "contactEmail": (data.get("contact_email") or "").strip()[:254] or None,
            "contactPhone": (data.get("contact_phone") or "").strip()[:20] or None,
            "signatoryName": (data.get("signatory_name") or "").strip()[:120] or None,
            "signatoryDesignation": (data.get("signatory_designation") or "").strip()[:120] or None,
            "logoUrl": logo_url,
            "primaryColor": primary_color,
        }
    )

    with portable_atomic():
        quotation.company_snapshot = new_snap
        if save_as_company_default and ctx.has("company:manage_settings"):
            cid = uuid.UUID(ctx.company_id)
            comp = db.session.get(Company, cid)
            bp = db.session.get(CompanyBusinessProfile, cid)
            if not bp and comp:
                bp = CompanyBusinessProfile(
                    company_id=cid,
                    legal_name=legal_name,
                    contact_email=comp.contact_email,
                    contact_phone=comp.contact_phone,
                )
                db.session.add(bp)
            if bp:
                bp.legal_name = legal_name
                bp.gstin = gstin or None
                bp.registered_address = new_snap.get("registeredAddress")
                bp.city = new_snap.get("city")
                bp.state = new_snap.get("state")
                bp.pin_code = pin or None
                bp.contact_email = new_snap.get("contactEmail")
                bp.contact_phone = new_snap.get("contactPhone")
                bp.signatory_name = new_snap.get("signatoryName")
                bp.signatory_designation = new_snap.get("signatoryDesignation")
                bp.logo_url = logo_url
                bp.primary_color = primary_color
            if comp and logo_url and (
                logo_url.startswith("https://")
                or logo_url.startswith(f"/static/uploads/logos/{ctx.company_id}/")
            ):
                comp.logo_url = logo_url
    return quotation


def create_quotation_revision(*, ctx: WorkspaceAuthorizationContext, actor: User, quotation: Quotation) -> Quotation:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status in ("draft", "converted"):
        raise QuotationServiceError("Revisions can only be created from submitted, approved, sent, accepted, rejected, or expired quotations.")

    cid = uuid.UUID(ctx.company_id)
    company = db.session.get(Company, cid)
    with portable_atomic():
        max_rev = (
            db.session.query(func.max(Quotation.revision_number))
            .filter_by(company_id=cid, quotation_number=quotation.quotation_number)
            .scalar()
        ) or quotation.revision_number
        next_rev = int(max_rev) + 1

        rev_q = Quotation(
            company_id=cid,
            lead_id=quotation.lead_id,
            survey_id=quotation.survey_id,
            calculation_id=quotation.calculation_id,
            quotation_number=quotation.quotation_number,
            revision_number=next_rev,
            parent_quotation_id=quotation.id,
            segment=quotation.segment,
            status="draft",
            tax_mode=quotation.tax_mode,
            title=quotation.title,
            valid_until=quotation.valid_until,
            system_capacity_kw=quotation.system_capacity_kw,
            discount_inr=quotation.discount_inr,
            subsidy_inr=quotation.subsidy_inr,
            customer_name=quotation.customer_name,
            customer_phone=quotation.customer_phone,
            customer_email=quotation.customer_email,
            customer_address=quotation.customer_address,
            customer_gstin=quotation.customer_gstin,
            customer_notes=quotation.customer_notes,
            terms_and_conditions=quotation.terms_and_conditions,
            company_snapshot=build_company_public_snapshot(company) if company else quotation.company_snapshot,
            created_by_id=actor.id,
        )
        db.session.add(rev_q)
        db.session.flush()

        for li in db.session.query(QuotationLineItem).filter_by(quotation_id=quotation.id).order_by(QuotationLineItem.display_order).all():
            db.session.add(
                QuotationLineItem(
                    company_id=cid,
                    quotation_id=rev_q.id,
                    source=li.source,
                    company_product_id=li.company_product_id,
                    display_order=li.display_order,
                    item_name=li.item_name,
                    description=li.description,
                    hsn_code=li.hsn_code,
                    unit_of_measure=li.unit_of_measure,
                    quantity=li.quantity,
                    unit_price_inr=li.unit_price_inr,
                    gst_rate_pct=li.gst_rate_pct,
                    taxable_amount_inr=li.taxable_amount_inr,
                    tax_amount_inr=li.tax_amount_inr,
                    line_total_inr=li.line_total_inr,
                )
            )
        for ch in db.session.query(QuotationCustomCharge).filter_by(quotation_id=quotation.id).order_by(QuotationCustomCharge.display_order).all():
            db.session.add(
                QuotationCustomCharge(
                    company_id=cid,
                    quotation_id=rev_q.id,
                    display_order=ch.display_order,
                    category=ch.category,
                    label=ch.label,
                    amount_inr=ch.amount_inr,
                    gst_rate_pct=ch.gst_rate_pct,
                    tax_amount_inr=ch.tax_amount_inr,
                    total_amount_inr=ch.total_amount_inr,
                )
            )
        for ms in db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=quotation.id).order_by(QuotationPaymentInstruction.display_order).all():
            db.session.add(
                QuotationPaymentInstruction(
                    company_id=cid,
                    quotation_id=rev_q.id,
                    display_order=ms.display_order,
                    label=ms.label,
                    percentage=ms.percentage,
                    amount_inr=ms.amount_inr,
                )
            )
        db.session.flush()
        recalculate_quotation_totals(rev_q)

        if rev_q.lead_id:
            db.session.add(
                LeadActivity(
                    company_id=cid,
                    lead_id=rev_q.lead_id,
                    activity_type="quotation_created",
                    summary=f"Revision {rev_q.quotation_number} R{rev_q.revision_number} created from R{quotation.revision_number}.",
                    actor_user_id=actor.id,
                )
            )
    emit_workspace_event(ctx.company_id, "quotation_revision_created", f"New revision {rev_q.quotation_number} R{rev_q.revision_number}", rev_q.customer_name)
    return rev_q


def build_official_pdf_snapshot(q: Quotation) -> dict[str, Any]:
    items = [
        {
            "id": str(i.id),
            "item_name": i.item_name,
            "description": i.description,
            "hsn_code": i.hsn_code,
            "unit_of_measure": i.unit_of_measure,
            "quantity": str(i.quantity),
            "unit_price_inr": str(i.unit_price_inr),
            "gst_rate_pct": str(i.gst_rate_pct),
            "taxable_amount_inr": str(i.taxable_amount_inr),
            "tax_amount_inr": str(i.tax_amount_inr),
            "line_total_inr": str(i.line_total_inr),
        }
        for i in db.session.query(QuotationLineItem).filter_by(quotation_id=q.id).order_by(QuotationLineItem.display_order).all()
    ]
    charges = [
        {
            "id": str(c.id),
            "category": c.category,
            "label": c.label,
            "amount_inr": str(c.amount_inr),
            "gst_rate_pct": str(c.gst_rate_pct),
            "tax_amount_inr": str(c.tax_amount_inr),
            "total_amount_inr": str(c.total_amount_inr),
        }
        for c in db.session.query(QuotationCustomCharge).filter_by(quotation_id=q.id).order_by(QuotationCustomCharge.display_order).all()
    ]
    milestones = [
        {
            "id": str(m.id),
            "label": m.label,
            "percentage": str(m.percentage),
            "amount_inr": str(m.amount_inr),
        }
        for m in db.session.query(QuotationPaymentInstruction).filter_by(quotation_id=q.id).order_by(QuotationPaymentInstruction.display_order).all()
    ]
    from ..models import SystemSetting

    lh_row = db.session.query(SystemSetting).filter_by(company_id=q.company_id, setting_key="letterhead_config").first()
    lh = lh_row.setting_value if (lh_row and isinstance(lh_row.setting_value, dict)) else {}
    comp_merged = dict(q.company_snapshot or {})
    if lh:
        comp_merged.setdefault("brandName", lh.get("brand_name") or comp_merged.get("legalName"))
        comp_merged.setdefault("tagline", lh.get("tagline") or "ENGINEERED ENERGY SYSTEMS")
        comp_merged.setdefault("cin", lh.get("cin") or None)
        comp_merged.setdefault("secondaryColor", lh.get("secondary_color") or "#1b2432")
        comp_merged.setdefault("footerTagline", lh.get("footer_tagline") or "PEOPLE | NETWORKS | POSSIBILITIES")
        comp_merged.setdefault("watermarkEnabled", lh.get("watermark_enabled", True))
        comp_merged.setdefault("watermarkOpacity", lh.get("watermark_opacity", 0.08))
        comp_merged.setdefault("watermarkDiameter", lh.get("watermark_diameter", 320))
        if not comp_merged.get("logoUrl") and lh.get("logo_url"):
            comp_merged["logoUrl"] = lh.get("logo_url")
        if not comp_merged.get("watermarkUrl") and (lh.get("watermark_url") or lh.get("logo_url")):
            comp_merged["watermarkUrl"] = lh.get("watermark_url") or lh.get("logo_url")
        if q.status in ("draft", "in_review") and lh.get("accent_color"):
            comp_merged["primaryColor"] = lh["accent_color"]
            if lh.get("secondary_color"):
                comp_merged["secondaryColor"] = lh["secondary_color"]
            if lh.get("logo_url"):
                comp_merged["logoUrl"] = lh["logo_url"]
        if lh.get("website"):
            comp_merged.setdefault("website", lh.get("website"))
        if lh.get("bank_name"):
            comp_merged.setdefault("bankName", lh.get("bank_name"))
            comp_merged.setdefault("accountNumber", lh.get("account_number"))
            comp_merged.setdefault("ifsc", lh.get("ifsc"))

    solar_assessment = None
    if q.calculation_id:
        calc_rec = db.session.get(SolarCalculation, q.calculation_id)
        if calc_rec and isinstance(calc_rec.outputs_snapshot, dict):
            out = calc_rec.outputs_snapshot
            sz = out.get("sizing") or {}
            gn = out.get("generation") or {}
            cs = out.get("consumption") or {}
            fn = out.get("financials") or {}
            asm = out.get("assumptions") or {}
            solar_assessment = sanitize_json_snapshot(
                {
                    "calculationId": str(calc_rec.id),
                    "actualDcCapacityKwp": sz.get("actualDcCapacityKwp", sz.get("recommendedSystemKw")),
                    "estimatedPanelCount": sz.get("estimatedPanelCount", 0),
                    "panelWattageW": sz.get("panelWattageW", asm.get("panelWattageW", 550)),
                    "estimatedInverterKw": sz.get("estimatedInverterKw", 0),
                    "dcToAcRatio": sz.get("dcToAcRatio", 0),
                    "locationLabel": asm.get("locationLabel", ""),
                    "stateName": asm.get("stateName", ""),
                    "discomName": asm.get("discomName", ""),
                    "sercName": asm.get("sercName", ""),
                    "netMeteringNote": asm.get("netMeteringNote", ""),
                    "tariffLabel": asm.get("tariffLabel", ""),
                    "tariffSourceNote": asm.get("tariffSourceNote", ""),
                    "tariffVerified": asm.get("tariffVerified", False),
                    "settlementLabel": asm.get("settlementLabel", ""),
                    "dailyGenerationYear1Kwh": gn.get("dailyGenerationYear1Kwh", 0),
                    "monthlyGenerationYear1Kwh": gn.get("monthlyGenerationYear1Kwh", 0),
                    "annualGenerationYear1Kwh": gn.get("annualGenerationYear1Kwh", 0),
                    "monthlyBillBeforeInr": cs.get("monthlyBillInr", 0),
                    "monthlyBillAfterInr": cs.get("postSolarBillMonthlyInr", 0),
                    "monthlySavingsInr": fn.get("monthlyBillSavingsInr", 0),
                    "annualNetSavingsInr": fn.get("year1AnnualSavingsInr", 0),
                    "paybackYears": fn.get("paybackYears"),
                    "annualizedRoi25YrPct": fn.get("annualizedRoi25YrPct"),
                    "assumptionsDisclosure": asm.get("assumptionsDisclosure", ""),
                    "subsidyDisclaimer": asm.get("subsidyDisclaimer", ""),
                }
            )

    payload = {
        "templateVersion": "py-v1",
        "quotationId": str(q.id),
        "quotationNumber": q.quotation_number,
        "revisionNumber": q.revision_number,
        "status": q.status,
        "segment": q.segment,
        "taxMode": q.tax_mode,
        "title": q.title,
        "validUntil": q.valid_until.isoformat() if q.valid_until else None,
        "systemCapacityKw": str(q.system_capacity_kw),
        "customer": {
            "name": q.customer_name,
            "phone": q.customer_phone,
            "email": q.customer_email,
            "address": q.customer_address,
            "gstin": q.customer_gstin,
        },
        "company": sanitize_json_snapshot(comp_merged),
        "financials": {
            "subtotalInr": str(q.subtotal_inr),
            "discountInr": str(q.discount_inr),
            "taxableAmountInr": str(q.taxable_amount_inr),
            "cgstInr": str(q.cgst_inr),
            "sgstInr": str(q.sgst_inr),
            "igstInr": str(q.igst_inr),
            "totalTaxInr": str(q.total_tax_inr),
            "grandTotalInr": str(q.grand_total_inr),
            "subsidyInr": str(q.subsidy_inr),
            "netCustomerPayableInr": str(q.net_customer_payable_inr),
        },
        "lineItems": items,
        "customCharges": charges,
        "paymentMilestones": milestones,
        "solarAssessment": solar_assessment,
        "customerNotes": q.customer_notes,
        "termsAndConditions": q.terms_and_conditions,
    }
    if has_forbidden_snapshot_key(payload):
        raise ValueError("Forbidden confidential field detected in quotation PDF snapshot.")
    return payload


def transition_quotation_status(*, ctx: WorkspaceAuthorizationContext, actor: User, quotation: Quotation, target_status: str, submission_token: str | None = None) -> Quotation:
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if target_status == "approved":
        require_active_workspace_permission(ctx, "quotations:approve")
    elif target_status == "sent":
        require_active_workspace_permission(ctx, "quotations:send")
    else:
        require_any_active_workspace_permission(ctx, ("quotations:draft", "quotations:approve"))

    token_uuid, existing_idemp = _lookup_idempotency(quotation.company_id, submission_token)
    if existing_idemp and existing_idemp.action_name == f"transition:{target_status}" and existing_idemp.quotation_id == quotation.id:
        return quotation

    with portable_atomic():
        if token_uuid:
            race_idemp = db.session.query(QuotationActionIdempotency).filter_by(company_id=quotation.company_id, submission_token=token_uuid).first()
            if race_idemp and race_idemp.action_name == f"transition:{target_status}" and race_idemp.quotation_id == quotation.id:
                return quotation

        q = db.session.execute(lock_select(db.select(Quotation).filter_by(id=quotation.id, company_id=quotation.company_id))).scalar_one()
        if target_status not in ALLOWED_TRANSITIONS.get(q.status, set()):
            raise QuotationServiceError(f"Invalid transition from '{q.status}' to '{target_status}'.")
        if target_status in ("approved", "sent") and db.session.query(QuotationLineItem).filter_by(quotation_id=q.id).count() == 0:
            raise QuotationServiceError("Add at least one line item before approving or sending.")

        q.status = target_status
        if target_status == "approved":
            q.approved_by_id = actor.id
            q.approved_at = datetime.now(timezone.utc)
            if not db.session.query(QuotationRevision).filter_by(quotation_id=q.id, revision_number=q.revision_number).first():
                db.session.add(
                    QuotationRevision(
                        company_id=q.company_id,
                        quotation_id=q.id,
                        revision_number=q.revision_number,
                        snapshot_payload=build_official_pdf_snapshot(q),
                        created_by_id=actor.id,
                    )
                )
        elif target_status == "sent":
            q.sent_at = datetime.now(timezone.utc)
            if q.lead_id:
                lead = db.session.get(Lead, q.lead_id)
                if lead and lead.status not in ("won", "lost"):
                    lead.status = "quoted"

        if q.lead_id:
            db.session.add(
                LeadActivity(
                    company_id=q.company_id,
                    lead_id=q.lead_id,
                    activity_type=f"quotation_{target_status}" if target_status in ("approved", "sent", "accepted", "rejected") else "quotation_updated",
                    summary=f"Quotation {q.quotation_number} R{q.revision_number} moved to {target_status}.",
                    actor_user_id=actor.id,
                )
            )
        if token_uuid:
            db.session.add(
                QuotationActionIdempotency(
                    company_id=q.company_id,
                    quotation_id=q.id,
                    actor_user_id=actor.id,
                    action_name=f"transition:{target_status}",
                    submission_token=token_uuid,
                    resource_id=q.id,
                    response_message=f"Moved to {target_status}.",
                )
            )
    emit_workspace_event(ctx.company_id, "quotation_updated", f"{q.quotation_number} → {target_status}", q.customer_name)
    return q


def _ensure_pdf_fonts() -> tuple[str, str]:
    global _FONTS_REGISTERED
    fonts_dir = Path(current_app.config["SWAFFY_PDF_FONTS_DIR"])
    reg, bold = fonts_dir / "NotoSans-Regular.ttf", fonts_dir / "NotoSans-Bold.ttf"
    if not _FONTS_REGISTERED and reg.is_file() and bold.is_file():
        pdfmetrics.registerFont(TTFont("NotoSans", str(reg)))
        pdfmetrics.registerFont(TTFont("NotoSans-Bold", str(bold)))
        _FONTS_REGISTERED = True
    return ("NotoSans", "NotoSans-Bold") if _FONTS_REGISTERED else ("Helvetica", "Helvetica-Bold")


def is_safe_public_https_url(raw_url: str | None) -> bool:
    if not raw_url or not raw_url.startswith("https://"):
        return False
    from urllib.parse import urlparse
    host = urlparse(raw_url).hostname
    if not host:
        return False
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        return False
    for info in infos:
        try:
            if not ipaddress.ip_address(info[4][0]).is_global:
                return False
        except ValueError:
            return False
    return bool(infos)


def _normalize_image_for_pdf(raw: bytes) -> bytes | None:
    if raw.startswith(b"\x89PNG\r\n\x1a\n") or raw.startswith(b"\xff\xd8\xff"):
        return raw
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        try:
            from PIL import Image as PILImage

            pil = PILImage.open(io.BytesIO(raw)).convert("RGBA")
            out = io.BytesIO()
            pil.save(out, format="PNG")
            return out.getvalue()
        except Exception:
            return None
    return None


def fetch_safe_logo_bytes(logo_url: str | None) -> bytes | None:
    if not logo_url:
        return None
    raw_url = str(logo_url).strip()
    for prefix, folder in (
        ("/static/uploads/logos/", "logos"),
        ("/static/uploads/stationery/", "stationery"),
    ):
        if raw_url.startswith(prefix):
            rel = raw_url[len(prefix):].lstrip("/")
            root = (Path(current_app.root_path).parent / "static" / "uploads" / folder).resolve()
            target = (root / rel).resolve()
            if root in target.parents and target.is_file() and target.stat().st_size <= 1024 * 1024:
                return _normalize_image_for_pdf(target.read_bytes())
            return None
    if not is_safe_public_https_url(raw_url):
        return None
    try:
        resp = httpx.get(raw_url, timeout=3.0, follow_redirects=False)
        if resp.status_code != 200:
            return None
        ctype = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
        if ctype not in ("image/png", "image/jpeg", "image/jpg", "image/webp"):
            return None
        if 0 < len(resp.content) <= 1024 * 1024:
            return _normalize_image_for_pdf(resp.content)
    except Exception:
        return None
    return None


def render_official_quotation_pdf_bytes(snapshot: dict[str, Any]) -> bytes:
    font_reg, font_bold = _ensure_pdf_fonts()
    comp = snapshot.get("company") or {}
    cust = snapshot.get("customer") or {}
    fin = snapshot.get("financials") or {}

    accent_hex = comp.get("primaryColor") or "#0085fe"
    navy_hex = comp.get("secondaryColor") or "#1b2432"
    footer_tagline = (comp.get("footerTagline") or "PEOPLE | NETWORKS | POSSIBILITIES").upper()
    accent_c = colors.HexColor(accent_hex)
    navy_c = colors.HexColor(navy_hex)
    border_c = colors.HexColor("#cbd5e1")
    light_bg = colors.HexColor("#f8fafc")

    wm_bytes = fetch_safe_logo_bytes(comp.get("watermarkUrl") or comp.get("logoUrl")) if comp.get("watermarkEnabled", True) else None
    wm_opacity = float(comp.get("watermarkOpacity") or 0.08)
    wm_diam_px = int(comp.get("watermarkDiameter") or 320)

    def _draw_stationery(c, _doc):
        w, h = A4
        c.saveState()
        # Centered translucent watermark
        if wm_bytes:
            try:
                from PIL import Image as PILImage
                from reportlab.lib.utils import ImageReader

                pil = PILImage.open(io.BytesIO(wm_bytes)).convert("RGBA")
                alpha = pil.split()[3].point(lambda p: int(p * max(0.02, min(0.30, wm_opacity))))
                pil.putalpha(alpha)
                wm_buf = io.BytesIO()
                pil.save(wm_buf, format="PNG")
                wm_buf.seek(0)
                sz = max(90.0, min(360.0, wm_diam_px * 0.72))
                c.drawImage(ImageReader(wm_buf), (w - sz) / 2, (h - sz) / 2, width=sz, height=sz, preserveAspectRatio=True, mask="auto")
            except Exception:
                pass
        # Top-right angular ribbon above content margin
        p_navy = c.beginPath()
        p_navy.moveTo(w - 68 * mm, h)
        p_navy.lineTo(w, h)
        p_navy.lineTo(w, h - 10 * mm)
        p_navy.lineTo(w - 52 * mm, h - 10 * mm)
        p_navy.close()
        c.setFillColor(navy_c)
        c.drawPath(p_navy, stroke=0, fill=1)

        p_red = c.beginPath()
        p_red.moveTo(w - 78 * mm, h)
        p_red.lineTo(w - 64 * mm, h)
        p_red.lineTo(w - 48 * mm, h - 10 * mm)
        p_red.lineTo(w - 60 * mm, h - 10 * mm)
        p_red.close()
        c.setFillColor(accent_c)
        c.drawPath(p_red, stroke=0, fill=1)

        # Bottom angled footer manifesto
        fh = 11 * mm
        c.setFillColor(navy_c)
        c.rect(0, 0, w, fh, stroke=0, fill=1)
        fp = c.beginPath()
        fp.moveTo(w - 58 * mm, 0)
        fp.lineTo(w, 0)
        fp.lineTo(w, fh)
        fp.lineTo(w - 44 * mm, fh)
        fp.close()
        c.setFillColor(accent_c)
        c.drawPath(fp, stroke=0, fill=1)
        c.setFont(font_bold, 7.2)
        c.setFillColor(colors.white)
        c.drawCentredString(w / 2, 3.8 * mm, footer_tagline[:90])
        c.restoreState()

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=14 * mm, rightMargin=14 * mm, topMargin=15 * mm, bottomMargin=16 * mm)
    styles = getSampleStyleSheet()
    title_st = ParagraphStyle("STitle", parent=styles["Heading1"], fontName=font_bold, fontSize=14, leading=18, textColor=navy_c)
    h2_st = ParagraphStyle("SH2", parent=styles["Heading2"], fontName=font_bold, fontSize=10, leading=13, spaceBefore=8, spaceAfter=4, textColor=navy_c)
    body_st = ParagraphStyle("SBody", parent=styles["Normal"], fontName=font_reg, fontSize=8.8, leading=12, textColor=colors.HexColor("#1e293b"))
    small_st = ParagraphStyle("SSmall", parent=styles["Normal"], fontName=font_reg, fontSize=7.8, leading=11, textColor=colors.HexColor("#475569"))

    elems: list[Any] = []
    logo_bytes = fetch_safe_logo_bytes(comp.get("logoUrl"))

    # 2-Column Brand Header matching Live Preview (Logo + 2-Tone Brand Title | Divider | Legal Entity + Contact Strip + Accent Bar)
    raw_brand = str(comp.get("brandName") or comp.get("legalName") or "SOLAR EPC").strip()
    brand_words = raw_brand.split()
    w1 = brand_words[0].upper() if brand_words else "SOLAR"
    w2 = " ".join(brand_words[1:]).upper() if len(brand_words) > 1 else ""
    brand_markup = f"<font color='{navy_hex}'><b>{w1}</b></font>" + (f" <font color='{accent_hex}'><b>{w2}</b></font>" if w2 else "")
    tagline_str = str(comp.get("tagline") or "ENGINEERED ENERGY SYSTEMS").upper()
    brand_txt = Paragraph(f"<font size='13'>{brand_markup}</font><br/><font size='6.2' color='#64748b'>{tagline_str}</font>", body_st)

    if logo_bytes:
        try:
            logo_img = Image(io.BytesIO(logo_bytes), width=14 * mm, height=14 * mm, kind="proportional")
            left_hdr = Table([[logo_img, brand_txt]], colWidths=[16 * mm, 66 * mm])
            left_hdr.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 2)]))
        except Exception:
            left_hdr = brand_txt
    else:
        left_hdr = brand_txt

    addr_parts = [p for p in [comp.get("registeredAddress"), comp.get("city"), comp.get("state"), comp.get("pinCode")] if p]
    tax_ids = " | ".join(p for p in [f"CIN: {comp['cin']}" if comp.get("cin") else "", f"GSTIN: <b>{comp['gstin']}</b>" if comp.get("gstin") else ""] if p)
    right_lines = f"<b><font size='9.5' color='{navy_hex}'>{str(comp.get('legalName') or raw_brand).upper()}</font></b>"
    if tax_ids:
        right_lines += f"<br/><font size='7.2' color='#475569'>{tax_ids}</font>"
    if addr_parts:
        right_lines += f"<br/><font size='7.4' color='#475569'>{', '.join(str(x) for x in addr_parts)}</font>"
    right_hdr = Paragraph(right_lines, body_st)

    hdr_top = Table([[left_hdr, right_hdr]], colWidths=[84 * mm, 98 * mm])
    hdr_top.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LINEAFTER", (0, 0), (0, 0), 0.75, border_c), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("LEFTPADDING", (1, 0), (1, 0), 8), ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
    elems.append(hdr_top)

    contact_parts = [p for p in [f"Ph: {comp['contactPhone']}" if comp.get("contactPhone") else "", f"Web: {comp['website']}" if comp.get("website") else "", f"Email: {comp['contactEmail']}" if comp.get("contactEmail") else ""] if p]
    strip_para = Paragraph(f"<font size='7.4' color='{navy_hex}'><b>{'   |   '.join(contact_parts)}</b></font>", body_st)
    strip_tbl = Table([[strip_para]], colWidths=[182 * mm])
    strip_tbl.setStyle(TableStyle([("LINEBELOW", (0, 0), (-1, -1), 2.2, accent_c), ("TOPPADDING", (0, 0), (-1, -1), 4), ("BOTTOMPADDING", (0, 0), (-1, -1), 5), ("LEFTPADDING", (0, 0), (-1, -1), 0)]))
    elems.append(strip_tbl)
    elems.append(Spacer(1, 7))

    # Heading Row: SOLAR PROPOSAL / QUOTATION | # QT-XXXX RX
    head_left = Paragraph(f"<font size='13.5' color='{navy_hex}'><b>SOLAR PROPOSAL / QUOTATION</b></font>", title_st)
    head_right = Paragraph(f"<font size='10.5' color='{accent_hex}'><b># {snapshot['quotationNumber']} R{snapshot['revisionNumber']}</b></font>", ParagraphStyle("HR", parent=body_st, alignment=2))
    head_tbl = Table([[head_left, head_right]], colWidths=[122 * mm, 60 * mm])
    head_tbl.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "MIDDLE"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
    elems.append(head_tbl)
    elems.append(Spacer(1, 5))

    cap_kw = float(snapshot.get("systemCapacityKw") or 0)
    sa = snapshot.get("solarAssessment") or {}
    est_yield = int(round(float(sa.get("annualGenerationYear1Kwh") or (cap_kw * 1450))))
    kpi_rows = [
        [
            Paragraph(f"<font size='6.5' color='#64748b'><b>SYSTEM SIZE</b></font><br/><font size='9.5' color='{navy_hex}'><b>{cap_kw:.2f} kW</b></font>", body_st),
            Paragraph(f"<font size='6.5' color='#64748b'><b>EST. ANNUAL YIELD</b></font><br/><font size='9.5' color='{navy_hex}'><b>~{est_yield:,} kWh/yr</b></font>", body_st),
            Paragraph(f"<font size='6.5' color='#64748b'><b>SEGMENT</b></font><br/><font size='9' color='{navy_hex}'><b>{str(snapshot['segment']).title()} Solar</b></font>", body_st),
            Paragraph(f"<font size='6.5' color='#64748b'><b>VALID UNTIL</b></font><br/><font size='9' color='{navy_hex}'><b>{snapshot.get('validUntil') or '15 Days'}</b></font>", body_st),
        ]
    ]
    ktbl = Table(kpi_rows, colWidths=[45.5 * mm] * 4)
    ktbl.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, border_c), ("INNERGRID", (0, 0), (-1, -1), 0.5, border_c), ("LINEABOVE", (0, 0), (0, 0), 2.2, accent_c), ("LINEABOVE", (1, 0), (2, 0), 2.2, navy_c), ("LINEABOVE", (3, 0), (3, 0), 2.2, accent_c), ("BACKGROUND", (0, 0), (-1, -1), colors.white), ("TOPPADDING", (0, 0), (-1, -1), 5), ("BOTTOMPADDING", (0, 0), (-1, -1), 5)]))
    elems.append(ktbl)
    elems.append(Spacer(1, 6))

    cust_extra = "<br/>".join(str(x) for x in [cust.get("address"), cust.get("phone"), cust.get("email")] if x)
    if cust.get("gstin"):
        cust_extra += f"<br/>GSTIN: <b>{cust['gstin']}</b>"
    prep_box = Paragraph(f"<font color='{accent_hex}' size='7.2'><b>PREPARED FOR</b></font><br/><b>{cust.get('name', '')}</b><br/>{cust_extra or '-'}", body_st)
    prop_box = Paragraph(
        f"<font color='{accent_hex}' size='7.2'><b>PROPOSAL DETAILS</b></font><br/>"
        f"Title: <b>{snapshot.get('title') or 'Solar Proposal'}</b> &nbsp;[{str(snapshot.get('status') or 'draft').upper()}]<br/>"
        f"Document: <b>{snapshot['quotationNumber']} R{snapshot['revisionNumber']}</b> | Tax: {'IGST' if snapshot.get('taxMode') == 'inter_state_igst' else 'CGST + SGST'}<br/>"
        f"Offer Validity: <b>{snapshot.get('validUntil') or '15 days from issue'}</b>",
        body_st,
    )
    mtbl_top = Table([[prep_box, prop_box]], colWidths=[90 * mm, 92 * mm])
    mtbl_top.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, border_c), ("INNERGRID", (0, 0), (-1, -1), 0.5, border_c), ("BACKGROUND", (0, 0), (-1, -1), light_bg), ("VALIGN", (0, 0), (-1, -1), "TOP"), ("PADDING", (0, 0), (-1, -1), 6)]))
    elems.append(mtbl_top)
    elems.append(Spacer(1, 7))

    # Unified 5-Column BOQ & Charges Table matching Live Preview
    rows = [["Equipment & Installation Scope", "Qty", "Unit Rate", "GST", "Total (INR)"]]
    for it in snapshot.get("lineItems", []):
        desc = it["item_name"] + (f" (HSN {it['hsn_code']})" if it.get("hsn_code") else "")
        rows.append([Paragraph(desc, body_st), str(it["quantity"]), str(it["unit_price_inr"]), f"{it['gst_rate_pct']}%", str(it["line_total_inr"])])
    for ch in snapshot.get("customCharges") or []:
        desc = f"{ch.get('label', '')} ({str(ch.get('category', '')).replace('_', ' ').title()})"
        rows.append([Paragraph(desc, body_st), "1", str(ch.get("amount_inr", "0.00")), f"{ch.get('gst_rate_pct', '0')}%", str(ch.get("total_amount_inr", "0.00"))])
    if len(rows) == 1:
        rows.append(["Solar PV Equipment & Installation Scope", "1", "0.00", "12%", "0.00"])

    tbl = Table(rows, colWidths=[92 * mm, 16 * mm, 28 * mm, 16 * mm, 30 * mm])
    tbl.setStyle(TableStyle([("FONTNAME", (0, 0), (-1, 0), font_bold), ("BACKGROUND", (0, 0), (-1, 0), navy_c), ("TEXTCOLOR", (0, 0), (-1, 0), colors.white), ("FONTNAME", (0, 1), (-1, -1), font_reg), ("FONTSIZE", (0, 0), (-1, -1), 8.0), ("GRID", (0, 0), (-1, -1), 0.5, border_c), ("ALIGN", (1, 0), (-1, -1), "RIGHT"), ("VALIGN", (0, 0), (-1, -1), "TOP"), ("PADDING", (0, 0), (-1, -1), 5)]))
    elems.append(tbl)
    elems.append(Spacer(1, 7))

    # 2-Column Split: Payment Schedule & Milestones (Left) | Commercial Summary (Right)
    milestones = snapshot.get("paymentMilestones") or []
    ms_html = f"<font color='{accent_hex}' size='7.2'><b>PAYMENT SCHEDULE &amp; MILESTONES</b></font><br/>"
    if milestones:
        ms_html += "<br/>".join(f"{ms.get('label', '')} ({ms.get('percentage', '0')}%): <b>INR {ms.get('amount_inr', '0.00')}</b>" for ms in milestones)
    else:
        ms_html += "1. 30% Booking &amp; Design Approval<br/>2. 60% Against Material Dispatch<br/>3. 10% Commissioning &amp; Net Metering"
    if comp.get("bankName"):
        ms_html += f"<br/><br/><font size='7' color='#475569'><b>Bank:</b> {comp['bankName']} | A/C: {comp.get('accountNumber') or '-'} | IFSC: {comp.get('ifsc') or '-'}</font>"
    ms_box = Paragraph(ms_html, body_st)

    s_rows = [
        ["Subtotal (Excl. GST)", f"INR {fin.get('subtotalInr', '0.00')}"],
    ]
    if float(fin.get("discountInr") or 0) > 0:
        s_rows.append(["Special Discount", f"- INR {fin['discountInr']}"])
    if snapshot.get("taxMode") == "inter_state_igst":
        s_rows.append(["IGST", f"INR {fin.get('igstInr', '0.00')}"])
    else:
        s_rows.append(["CGST", f"INR {fin.get('cgstInr', '0.00')}"])
        s_rows.append(["SGST", f"INR {fin.get('sgstInr', '0.00')}"])
    s_rows.append(["Grand Total (Incl. GST)", f"INR {fin.get('grandTotalInr', '0.00')}"])
    suby_val = float(fin.get("subsidyInr") or 0)
    if suby_val > 0:
        s_rows.append(["Indicative Subsidy (-)", f"- INR {fin['subsidyInr']}"])
    s_rows.append(["Net Customer Payable", f"INR {fin.get('netCustomerPayableInr', '0.00')}"])

    stbl = Table(s_rows, colWidths=[46 * mm, 36 * mm])
    st_styles = [
        ("FONTNAME", (0, 0), (-1, -2), font_reg),
        ("FONTNAME", (0, -1), (-1, -1), font_bold),
        ("FONTSIZE", (0, 0), (-1, -1), 7.9),
        ("BACKGROUND", (0, -1), (-1, -1), light_bg),
        ("TEXTCOLOR", (0, -1), (-1, -1), accent_c),
        ("LINEBEFORE", (0, -1), (0, -1), 2.5, accent_c),
        ("GRID", (0, 0), (-1, -1), 0.5, border_c),
        ("ALIGN", (1, 0), (1, -1), "RIGHT"),
        ("PADDING", (0, 0), (-1, -1), 4),
    ]
    if suby_val > 0:
        st_styles.append(("BACKGROUND", (0, -2), (-1, -2), colors.HexColor("#ECFDF5")))
        st_styles.append(("TEXTCOLOR", (0, -2), (-1, -2), colors.HexColor("#065F46")))
    stbl.setStyle(TableStyle(st_styles))

    split_tbl = Table([[ms_box, stbl]], colWidths=[96 * mm, 86 * mm])
    split_tbl.setStyle(TableStyle([("BOX", (0, 0), (0, 0), 0.5, border_c), ("BACKGROUND", (0, 0), (0, 0), light_bg), ("VALIGN", (0, 0), (-1, -1), "TOP"), ("PADDING", (0, 0), (0, 0), 6), ("LEFTPADDING", (1, 0), (1, 0), 4), ("RIGHTPADDING", (1, 0), (1, 0), 0), ("TOPPADDING", (1, 0), (1, 0), 0), ("BOTTOMPADDING", (1, 0), (1, 0), 0)]))
    elems.append(split_tbl)
    elems.append(Spacer(1, 6))

    from .letterhead_svc import amount_in_words_inr
    words_str = amount_in_words_inr(fin.get("netCustomerPayableInr") or "0")
    words_tbl = Table([[Paragraph(f"<b>Net Investment in Words:</b> {words_str}", body_st)]], colWidths=[182 * mm])
    words_tbl.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, border_c), ("BACKGROUND", (0, 0), (-1, -1), light_bg), ("PADDING", (0, 0), (-1, -1), 5)]))
    elems.append(words_tbl)

    if sa:
        elems.append(Spacer(1, 6))
        sa_rows = [
            [Paragraph(f"<font color='{accent_hex}' size='7.2'><b>SOLAR TECHNICAL &amp; SAVINGS ASSESSMENT</b></font>", body_st), "", "", ""],
            [
                f"DC Array: {sa.get('actualDcCapacityKwp', cap_kw)} kWp ({sa.get('estimatedPanelCount', 0)} × {int(float(sa.get('panelWattageW') or 550))}W)",
                f"Inverter: {sa.get('estimatedInverterKw', 0)} kW AC",
                f"Daily Gen: {sa.get('dailyGenerationYear1Kwh', 0)} kWh",
                f"Monthly Gen: {sa.get('monthlyGenerationYear1Kwh', 0)} kWh",
            ],
            [
                f"Location: {sa.get('locationLabel') or sa.get('stateName') or '-'}",
                f"DISCOM / Tariff: {sa.get('discomName') or '-'} ({sa.get('tariffLabel') or '-'})",
                f"Curr. Bill: INR {sa.get('monthlyBillBeforeInr', 0)}/mo",
                f"Est. Post-Solar Bill: INR {sa.get('monthlyBillAfterInr', 0)}/mo",
            ],
            [
                f"Mo. Savings: INR {sa.get('monthlySavingsInr', 0)}",
                f"Yr-1 Net Savings: INR {sa.get('annualNetSavingsInr', 0)}",
                f"Payback: {sa['paybackYears']} yrs" if sa.get("paybackYears") is not None else "Payback: N/A",
                f"25-Yr ROI: {sa['annualizedRoi25YrPct']}%/yr" if sa.get("annualizedRoi25YrPct") is not None else "ROI: -",
            ],
        ]
        satbl = Table(sa_rows, colWidths=[52 * mm, 44 * mm, 43 * mm, 43 * mm])
        satbl.setStyle(TableStyle([("SPAN", (0, 0), (-1, 0)), ("BOX", (0, 0), (-1, -1), 0.5, border_c), ("INNERGRID", (0, 1), (-1, -1), 0.4, border_c), ("BACKGROUND", (0, 0), (-1, 0), light_bg), ("FONTNAME", (0, 1), (-1, -1), font_reg), ("FONTSIZE", (0, 1), (-1, -1), 7.2), ("PADDING", (0, 0), (-1, -1), 3.5)]))
        elems.append(satbl)
        disc_parts = [p for p in [sa.get("netMeteringNote"), sa.get("assumptionsDisclosure"), sa.get("subsidyDisclaimer")] if p]
        if disc_parts:
            elems.append(Spacer(1, 3))
            elems.append(Paragraph(f"<font size='6.6' color='#64748b'><b>Assumptions &amp; Disclaimers:</b> {' '.join(disc_parts)}</font>", small_st))

    if snapshot.get("customerNotes") or snapshot.get("termsAndConditions"):
        elems.append(Spacer(1, 6))
        n_html = f"<b><font color='{navy_hex}'>Scope Notes</font></b><br/>{str(snapshot.get('customerNotes') or '-').replace(chr(10), '<br/>')}"
        t_html = f"<b><font color='{navy_hex}'>Terms &amp; Warranty</font></b><br/>{str(snapshot.get('termsAndConditions') or '-').replace(chr(10), '<br/>')}"
        nt_tbl = Table([[Paragraph(n_html, small_st), Paragraph(t_html, small_st)]], colWidths=[90 * mm, 92 * mm])
        nt_tbl.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.5, border_c), ("INNERGRID", (0, 0), (-1, -1), 0.5, border_c), ("VALIGN", (0, 0), (-1, -1), "TOP"), ("PADDING", (0, 0), (-1, -1), 5)]))
        elems.append(nt_tbl)

    elems.append(Spacer(1, 14))
    sig_right = f"For <b>{comp.get('legalName') or ''}</b><br/><br/><b>{comp.get('signatoryName') or 'Authorized Signatory'}</b>"
    if comp.get("signatoryDesignation"):
        sig_right += f"<br/><font size='7.5' color='#64748b'>{comp['signatoryDesignation']}</font>"
    sig_left = "<b>Customer Acceptance</b><br/><br/>____________________________<br/><font size='7.5' color='#64748b'>Signature &amp; Date</font>"
    sig_tbl = Table([[Paragraph(sig_left, body_st), Paragraph(sig_right, ParagraphStyle("SR", parent=body_st, alignment=2))]], colWidths=[90 * mm, 92 * mm])
    sig_tbl.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "BOTTOM"), ("LEFTPADDING", (0, 0), (-1, -1), 0), ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
    elems.append(sig_tbl)

    doc.build(elems, onFirstPage=_draw_stationery, onLaterPages=_draw_stationery)
    return buf.getvalue()


def _resolve_pdf_disk_path(storage_path: str) -> Path:
    root = Path(current_app.config["SWAFFY_PDF_STORAGE_DIR"]).resolve()
    target = (root / storage_path).resolve()
    if root not in target.parents:
        raise QuotationServiceError("PDF storage path failed tenant/directory validation.")
    return target


def generate_and_store_official_pdf(*, ctx: WorkspaceAuthorizationContext, actor: User, quotation: Quotation, submission_token: str | None = None) -> tuple[QuotationPdfDocument, bool]:
    require_active_workspace_permission(ctx, "quotations:send")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found.")
    if quotation.status not in ("approved", "sent", "accepted", "converted"):
        raise QuotationServiceError("Official PDFs can only be generated after approval.")

    token_uuid, existing_idemp = _lookup_idempotency(quotation.company_id, submission_token)
    if existing_idemp and existing_idemp.action_name == "generate_pdf" and existing_idemp.resource_id:
        doc_hit = db.session.query(QuotationPdfDocument).filter_by(id=existing_idemp.resource_id, company_id=quotation.company_id).first()
        if doc_hit:
            return doc_hit, True

    snapshot = build_official_pdf_snapshot(quotation)
    snap_hash = hashlib.sha256(json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()

    existing = db.session.query(QuotationPdfDocument).filter_by(company_id=quotation.company_id, quotation_id=quotation.id, snapshot_hash=snap_hash).first()
    if existing:
        if token_uuid:
            with portable_atomic():
                if not db.session.query(QuotationActionIdempotency).filter_by(company_id=quotation.company_id, submission_token=token_uuid).first():
                    db.session.add(
                        QuotationActionIdempotency(
                            company_id=quotation.company_id,
                            quotation_id=quotation.id,
                            actor_user_id=actor.id,
                            action_name="generate_pdf",
                            submission_token=token_uuid,
                            resource_id=existing.id,
                            response_message="Reused PDF for identical snapshot.",
                        )
                    )
        return existing, True

    pdf_bytes = render_official_quotation_pdf_bytes(snapshot)
    if not (0 < len(pdf_bytes) <= MAX_QUOTATION_PDF_BYTES):
        raise QuotationServiceError("PDF size invalid.")
    pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
    doc_id = uuid.uuid4()
    rel_path = f"{ctx.company_id}/{doc_id}.pdf"
    disk_path = _resolve_pdf_disk_path(rel_path)
    disk_path.parent.mkdir(parents=True, exist_ok=True)
    disk_path.write_bytes(pdf_bytes)

    try:
        with portable_atomic():
            db.session.query(QuotationPdfDocument).filter_by(company_id=quotation.company_id, quotation_id=quotation.id, is_current=True).update({"is_current": False})
            doc = QuotationPdfDocument(
                id=doc_id,
                company_id=quotation.company_id,
                quotation_id=quotation.id,
                revision_number=quotation.revision_number,
                snapshot_hash=snap_hash,
                pdf_sha256=pdf_sha,
                template_version="py-v1",
                storage_bucket="local-quotation-pdfs",
                storage_path=rel_path,
                file_size_bytes=len(pdf_bytes),
                is_current=True,
                created_by_id=actor.id,
            )
            db.session.add(doc)
            if token_uuid and not db.session.query(QuotationActionIdempotency).filter_by(company_id=quotation.company_id, submission_token=token_uuid).first():
                db.session.add(
                    QuotationActionIdempotency(
                        company_id=quotation.company_id,
                        quotation_id=quotation.id,
                        actor_user_id=actor.id,
                        action_name="generate_pdf",
                        submission_token=token_uuid,
                        resource_id=doc.id,
                        response_message="Official PDF generated.",
                    )
                )
    except Exception:
        disk_path.unlink(missing_ok=True)
        raise

    return doc, False


def read_verified_pdf_bytes(doc: QuotationPdfDocument, expected_company_id: str) -> bytes:
    if not doc.storage_path.startswith(f"{expected_company_id}/"):
        raise QuotationServiceError("PDF storage path failed tenant validation.")
    disk_path = _resolve_pdf_disk_path(doc.storage_path)
    if not disk_path.is_file():
        raise QuotationServiceError("Official PDF file missing.")
    data = disk_path.read_bytes()
    if hashlib.sha256(data).hexdigest() != doc.pdf_sha256:
        raise QuotationServiceError("PDF integrity check failed (SHA-256 mismatch).")
    return data


def build_safe_pdf_filename(quotation_number: str, revision_number: int) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", quotation_number.strip()).strip("-") or "Quotation"
    suffix = "" if revision_number <= 1 or cleaned.upper().endswith(f"-R{revision_number}") else f"-R{revision_number}"
    return f"{cleaned}{suffix}.pdf"


def hash_share_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.strip().encode("utf-8")).hexdigest()


def hash_client_ip(raw_ip: str) -> str:
    secret = current_app.config["PUBLIC_IP_HASH_SECRET"].encode("utf-8")
    return hmac.new(secret, raw_ip.strip().encode("utf-8"), hashlib.sha256).hexdigest()


def create_share_link(*, ctx: WorkspaceAuthorizationContext, actor: User, quotation: Quotation, expires_in_days: int = 15) -> tuple[QuotationShareLink, str]:
    require_active_workspace_permission(ctx, "quotations:send")
    if quotation.status not in ("approved", "sent", "accepted", "converted"):
        raise QuotationServiceError("Share links require an approved or sent quotation.")
    raw_token = secrets.token_urlsafe(32)
    with portable_atomic():
        link = QuotationShareLink(
            company_id=quotation.company_id,
            quotation_id=quotation.id,
            token_hash=hash_share_token(raw_token),
            token_hint=raw_token[:8],
            expires_at=datetime.now(timezone.utc) + timedelta(days=max(1, min(90, expires_in_days))),
            created_by_id=actor.id,
        )
        db.session.add(link)
    return link, raw_token


def check_public_rate_limit(*, scope_key: str, max_requests: int = 30, window_seconds: int = 60) -> bool:
    now = datetime.now(timezone.utc)
    key = scope_key[:160]
    with portable_atomic():
        rl = db.session.execute(lock_select(db.select(PublicRateLimit).filter_by(scope_key=key))).scalar_one_or_none()
        if not rl:
            db.session.add(PublicRateLimit(scope_key=key, window_started_at=now, request_count=1))
            return True
        ws = rl.window_started_at if rl.window_started_at.tzinfo else rl.window_started_at.replace(tzinfo=timezone.utc)
        if (now - ws).total_seconds() >= window_seconds:
            rl.window_started_at = now
            rl.request_count = 1
            return True
        if rl.request_count >= max_requests:
            return False
        rl.request_count += 1
        return True


def resolve_active_share_link(raw_token: str) -> QuotationShareLink | None:
    if not raw_token or len(raw_token) < 16:
        return None
    link = db.session.query(QuotationShareLink).filter(
        QuotationShareLink.token_hash == hash_share_token(raw_token),
        QuotationShareLink.revoked_at.is_(None),
    ).first()
    if not link:
        return None
    exp = link.expires_at if link.expires_at.tzinfo else link.expires_at.replace(tzinfo=timezone.utc)
    if exp <= datetime.now(timezone.utc):
        return None
    if link.quotation.status not in ("approved", "sent", "accepted", "converted"):
        return None
    return link


def record_public_customer_response(
    *, link: QuotationShareLink, response_type: str, responder_name: str, responder_comment: str, ip_hash: str, user_agent: str
) -> QuotationCustomerResponse:
    if response_type not in ("accepted", "rejected", "change_requested"):
        raise QuotationServiceError("Invalid response type.")
    if not responder_name.strip():
        raise QuotationServiceError("Your name is required.")

    with portable_atomic():
        q = db.session.execute(lock_select(db.select(Quotation).filter_by(id=link.quotation_id))).scalar_one()
        if q.status in ("rejected", "expired", "converted"):
            raise QuotationServiceError(f"This quotation is already {q.status}.")
        resp = QuotationCustomerResponse(
            company_id=link.company_id,
            quotation_id=q.id,
            share_link_id=link.id,
            response_type=response_type,
            responder_name=responder_name.strip()[:120],
            responder_comment=responder_comment.strip()[:2000],
            ip_hash=ip_hash,
            user_agent=user_agent[:300],
        )
        db.session.add(resp)
        if response_type in ("accepted", "rejected"):
            q.status = response_type
            if response_type == "accepted" and q.lead_id:
                lead = db.session.get(Lead, q.lead_id)
                if lead:
                    lead.status = "won"
    emit_workspace_event(str(link.company_id), "customer_response", f"Proposal {response_type}", responder_name)
    return resp
