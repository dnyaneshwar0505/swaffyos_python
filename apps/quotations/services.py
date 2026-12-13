"""Transactional quotation, PDF storage, and public proposal sharing services."""
from __future__ import annotations

import hashlib
import hmac
import re
import secrets
import uuid
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

from django.conf import settings
from django.utils import timezone

from apps.catalog.models import CompanyProduct
from apps.core.db import lock_queryset, portable_atomic
from apps.core.models import Company, User
from apps.core.permissions import (
    WorkspaceAuthorizationContext,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)
from apps.crm.models import Lead, LeadActivity

from .engine import (
    build_official_pdf_snapshot,
    compute_canonical_snapshot_hash,
    compute_custom_charge_totals,
    compute_line_item_totals,
    compute_sha256_hex,
    recalculate_quotation_totals,
    sanitize_json_snapshot,
)
from .models import (
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    CompanyQuotationCounter,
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
)
from .pdf import render_official_quotation_pdf_bytes


class QuotationServiceError(Exception):
    pass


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


def _next_quotation_number(company: Company) -> str:
    profile = CompanyBusinessProfile.objects.filter(company=company).first()
    prefix = (profile.quotation_prefix if profile and profile.quotation_prefix else "QT").upper()
    with portable_atomic():
        counter, _ = CompanyQuotationCounter.objects.get_or_create(company=company)
        counter = lock_queryset(CompanyQuotationCounter.objects.filter(company=company)).get()
        counter.last_number += 1
        counter.save(update_fields=["last_number", "updated_at"])
        return f"{prefix}-{counter.last_number:04d}"


def build_company_public_snapshot(company: Company) -> dict[str, Any]:
    bp = CompanyBusinessProfile.objects.filter(company=company).first()
    return sanitize_json_snapshot(
        {
            "legalName": bp.legal_name if bp else company.name,
            "gstin": bp.gstin if bp else None,
            "registeredAddress": bp.registered_address if bp else None,
            "city": bp.city if bp else company.city,
            "state": bp.state if bp else company.state,
            "pinCode": bp.pin_code if bp else None,
            "contactEmail": bp.contact_email if bp else company.contact_email,
            "contactPhone": bp.contact_phone if bp else company.contact_phone,
            "signatoryName": bp.signatory_name if bp else None,
            "signatoryDesignation": bp.signatory_designation if bp else None,
            "logoUrl": bp.logo_url if bp else company.logo_url,
            "primaryColor": bp.primary_color if bp else "#0f766e",
        }
    )


def create_draft_quotation(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict[str, Any],
) -> Quotation:
    require_active_workspace_permission(ctx, "quotations:draft")
    company = Company.objects.get(id=ctx.company_id)
    bp = CompanyBusinessProfile.objects.filter(company=company).first()

    with portable_atomic():
        q_number = _next_quotation_number(company)
        segment = data.get("segment") or "residential"
        default_terms = ""
        if bp:
            default_terms = (
                bp.commercial_terms_and_conditions
                if segment == "commercial"
                else bp.residential_terms_and_conditions
            )
        quotation = Quotation.objects.create(
            company=company,
            lead=data.get("lead"),
            survey=data.get("survey"),
            calculation=data.get("calculation"),
            quotation_number=q_number,
            revision_number=1,
            segment=segment,
            status="draft",
            tax_mode=data.get("tax_mode") or "intra_state_cgst_sgst",
            title=data["title"].strip(),
            valid_until=data.get("valid_until"),
            system_capacity_kw=data.get("system_capacity_kw") or Decimal("0"),
            discount_inr=data.get("discount_inr") or Decimal("0"),
            subsidy_inr=(
                Decimal("0")
                if segment == "commercial"
                else (data.get("subsidy_inr") or Decimal("0"))
            ),
            customer_name=data["customer_name"].strip(),
            customer_phone=(data.get("customer_phone") or "").strip(),
            customer_email=(data.get("customer_email") or "").strip(),
            customer_address=(data.get("customer_address") or "").strip(),
            customer_gstin=(data.get("customer_gstin") or "").strip().upper(),
            customer_notes=(data.get("customer_notes") or (bp.default_customer_notes if bp else "")).strip(),
            terms_and_conditions=(data.get("terms_and_conditions") or default_terms).strip(),
            internal_review_notes=(data.get("internal_review_notes") or "").strip(),
            company_snapshot=build_company_public_snapshot(company),
            created_by=actor,
        )
        recalculate_quotation_totals(quotation)

        if quotation.lead:
            LeadActivity.objects.create(
                company=company,
                lead=quotation.lead,
                activity_type="quotation_created",
                summary=f"Quotation {quotation.quotation_number} R{quotation.revision_number} drafted.",
                actor_user=actor,
            )
    return quotation


def add_line_item(
    *,
    ctx: WorkspaceAuthorizationContext,
    quotation: Quotation,
    company_product: CompanyProduct | None,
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
        raise QuotationServiceError("Quotation not found in active workspace.")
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

        taxable, tax, total = compute_line_item_totals(
            quantity=quantity, unit_price_inr=unit_price_inr, gst_rate_pct=gst_rate_pct
        )
        next_order = quotation.line_items.count() + 1
        item = QuotationLineItem.objects.create(
            company_id=ctx.company_id,
            quotation=quotation,
            source="product" if company_product else "custom",
            company_product=company_product,
            display_order=next_order,
            item_name=item_name.strip()[:160],
            description=description.strip()[:400],
            hsn_code=hsn_code.strip()[:16],
            unit_of_measure=unit_of_measure.strip()[:24] or "piece",
            quantity=quantity,
            unit_price_inr=unit_price_inr,
            gst_rate_pct=gst_rate_pct,
            taxable_amount_inr=taxable,
            tax_amount_inr=tax,
            line_total_inr=total,
        )
        recalculate_quotation_totals(quotation)
    return item


def add_custom_charge(
    *,
    ctx: WorkspaceAuthorizationContext,
    quotation: Quotation,
    category: str,
    label: str,
    amount_inr: Decimal,
    gst_rate_pct: Decimal,
) -> QuotationCustomCharge:
    require_active_workspace_permission(ctx, "quotations:draft")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found in active workspace.")
    if quotation.status not in ("draft", "in_review"):
        raise QuotationServiceError("Charges can only be modified on draft or in-review quotations.")

    with portable_atomic():
        tax, total = compute_custom_charge_totals(amount_inr=amount_inr, gst_rate_pct=gst_rate_pct)
        charge = QuotationCustomCharge.objects.create(
            company_id=ctx.company_id,
            quotation=quotation,
            display_order=quotation.custom_charges.count() + 1,
            category=category,
            label=label.strip()[:160],
            amount_inr=amount_inr,
            gst_rate_pct=gst_rate_pct,
            tax_amount_inr=tax,
            total_amount_inr=total,
        )
        recalculate_quotation_totals(quotation)
    return charge


def transition_quotation_status(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    quotation: Quotation,
    target_status: str,
) -> Quotation:
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found in active workspace.")

    if target_status == "approved":
        require_active_workspace_permission(ctx, "quotations:approve")
    elif target_status == "sent":
        require_active_workspace_permission(ctx, "quotations:send")
    else:
        require_any_active_workspace_permission(ctx, ("quotations:draft", "quotations:approve"))

    with portable_atomic():
        q = lock_queryset(Quotation.objects.filter(id=quotation.id, company_id=ctx.company_id)).get()
        if target_status not in ALLOWED_TRANSITIONS.get(q.status, set()):
            raise QuotationServiceError(
                f"Invalid quotation status transition from '{q.status}' to '{target_status}'."
            )
        if target_status in ("approved", "sent") and not q.line_items.exists():
            raise QuotationServiceError(
                "Add at least one line item before approving or sending a quotation."
            )

        q.status = target_status
        if target_status == "approved":
            q.approved_by = actor
            q.approved_at = timezone.now()
            QuotationRevision.objects.get_or_create(
                company_id=ctx.company_id,
                quotation=q,
                revision_number=q.revision_number,
                defaults={
                    "snapshot_payload": build_official_pdf_snapshot(q),
                    "created_by": actor,
                },
            )
        elif target_status == "sent":
            q.sent_at = timezone.now()
            if q.lead and q.lead.status not in ("won", "lost"):
                q.lead.status = "quoted"
                q.lead.save(update_fields=["status", "updated_at"])

        q.save()
        if q.lead:
            LeadActivity.objects.create(
                company_id=ctx.company_id,
                lead=q.lead,
                activity_type=f"quotation_{target_status}" if target_status in ("approved", "sent", "accepted", "rejected") else "quotation_updated",
                summary=f"Quotation {q.quotation_number} R{q.revision_number} moved to {target_status}.",
                actor_user=actor,
            )
        return q


def _resolve_pdf_file_path(storage_path: str) -> Path:
    root = Path(settings.SWAFFY_PDF_STORAGE_DIR).resolve()
    target = (root / storage_path).resolve()
    if root not in target.parents:
        raise QuotationServiceError("PDF storage path failed tenant/directory validation.")
    return target


def generate_and_store_official_pdf(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    quotation: Quotation,
) -> tuple[QuotationPdfDocument, bool]:
    require_active_workspace_permission(ctx, "quotations:send")
    if str(quotation.company_id) != ctx.company_id:
        raise QuotationServiceError("Quotation not found in active workspace.")
    if quotation.status not in ("approved", "sent", "accepted", "converted"):
        raise QuotationServiceError(
            "Official PDFs can only be generated after quotation approval."
        )

    snapshot = build_official_pdf_snapshot(quotation)
    snapshot_hash = compute_canonical_snapshot_hash(snapshot)

    existing = QuotationPdfDocument.objects.filter(
        company_id=ctx.company_id, quotation=quotation, snapshot_hash=snapshot_hash
    ).first()
    if existing:
        return existing, True

    pdf_bytes = render_official_quotation_pdf_bytes(snapshot)
    if len(pdf_bytes) == 0 or len(pdf_bytes) > MAX_QUOTATION_PDF_BYTES:
        raise QuotationServiceError("Generated PDF exceeded valid size bounds.")

    pdf_sha256 = compute_sha256_hex(pdf_bytes)
    doc_id = uuid.uuid4()
    rel_path = f"{ctx.company_id}/{doc_id}.pdf"
    disk_path = _resolve_pdf_file_path(rel_path)
    disk_path.parent.mkdir(parents=True, exist_ok=True)
    disk_path.write_bytes(pdf_bytes)

    try:
        with portable_atomic():
            QuotationPdfDocument.objects.filter(
                company_id=ctx.company_id, quotation=quotation, is_current=True
            ).update(is_current=False)
            doc = QuotationPdfDocument.objects.create(
                id=doc_id,
                company_id=ctx.company_id,
                quotation=quotation,
                revision_number=quotation.revision_number,
                snapshot_hash=snapshot_hash,
                pdf_sha256=pdf_sha256,
                template_version=snapshot["templateVersion"],
                storage_bucket="local-quotation-pdfs",
                storage_path=rel_path,
                file_size_bytes=len(pdf_bytes),
                is_current=True,
                created_by=actor,
            )
    except Exception:
        disk_path.unlink(missing_ok=True)
        raise

    return doc, False


def read_verified_pdf_bytes(doc: QuotationPdfDocument, expected_company_id: str) -> bytes:
    if not doc.storage_path.startswith(f"{expected_company_id}/"):
        raise QuotationServiceError("PDF storage path failed tenant validation.")
    disk_path = _resolve_pdf_file_path(doc.storage_path)
    if not disk_path.is_file():
        raise QuotationServiceError("Official PDF file is missing on storage disk.")
    data = disk_path.read_bytes()
    if compute_sha256_hex(data) != doc.pdf_sha256:
        raise QuotationServiceError("PDF integrity check failed (SHA-256 mismatch).")
    return data


def build_safe_pdf_filename(quotation_number: str, revision_number: int) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "-", quotation_number.strip()).strip("-") or "Quotation"
    suffix = "" if revision_number <= 1 or cleaned.upper().endswith(f"-R{revision_number}") else f"-R{revision_number}"
    return f"{cleaned}{suffix}.pdf"


def hash_share_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.strip().encode("utf-8")).hexdigest()


def hash_client_ip(raw_ip: str) -> str:
    secret = settings.PUBLIC_IP_HASH_SECRET.encode("utf-8")
    return hmac.new(secret, raw_ip.strip().encode("utf-8"), hashlib.sha256).hexdigest()


def create_share_link(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    quotation: Quotation,
    expires_in_days: int = 15,
) -> tuple[QuotationShareLink, str]:
    require_active_workspace_permission(ctx, "quotations:send")
    if quotation.status not in ("approved", "sent", "accepted", "converted"):
        raise QuotationServiceError("Share links require an approved or sent quotation.")

    raw_token = secrets.token_urlsafe(32)
    token_hash = hash_share_token(raw_token)
    link = QuotationShareLink.objects.create(
        company_id=ctx.company_id,
        quotation=quotation,
        token_hash=token_hash,
        token_hint=raw_token[:8],
        expires_at=timezone.now() + timedelta(days=max(1, min(90, expires_in_days))),
        created_by=actor,
    )
    return link, raw_token


def check_public_rate_limit(*, scope_key: str, max_requests: int = 30, window_seconds: int = 60) -> bool:
    now = timezone.now()
    with portable_atomic():
        rl, created = PublicRateLimit.objects.get_or_create(
            scope_key=scope_key[:160],
            defaults={"window_started_at": now, "request_count": 1},
        )
        if created:
            return True
        rl = lock_queryset(PublicRateLimit.objects.filter(scope_key=rl.scope_key)).get()
        if (now - rl.window_started_at).total_seconds() >= window_seconds:
            rl.window_started_at = now
            rl.request_count = 1
            rl.save(update_fields=["window_started_at", "request_count"])
            return True
        if rl.request_count >= max_requests:
            return False
        rl.request_count += 1
        rl.save(update_fields=["request_count"])
        return True


def resolve_active_share_link(raw_token: str) -> QuotationShareLink | None:
    if not raw_token or len(raw_token) < 16:
        return None
    link = (
        QuotationShareLink.objects.select_related("quotation", "company")
        .filter(token_hash=hash_share_token(raw_token), revoked_at__isnull=True)
        .first()
    )
    if not link or link.expires_at <= timezone.now():
        return None
    if link.quotation.status not in ("approved", "sent", "accepted", "converted"):
        return None
    return link


def record_public_customer_response(
    *,
    link: QuotationShareLink,
    response_type: str,
    responder_name: str,
    responder_comment: str,
    ip_hash: str,
    user_agent: str,
) -> QuotationCustomerResponse:
    if response_type not in ("accepted", "rejected", "change_requested"):
        raise QuotationServiceError("Invalid response type.")
    if not responder_name.strip():
        raise QuotationServiceError("Your name is required.")

    with portable_atomic():
        q = lock_queryset(Quotation.objects.filter(id=link.quotation_id)).get()
        if q.status in ("rejected", "expired", "converted"):
            raise QuotationServiceError(f"This quotation is already {q.status}.")
        resp = QuotationCustomerResponse.objects.create(
            company_id=link.company_id,
            quotation=q,
            share_link=link,
            response_type=response_type,
            responder_name=responder_name.strip()[:120],
            responder_comment=responder_comment.strip()[:2000],
            ip_hash=ip_hash,
            user_agent=user_agent[:300],
        )
        if response_type in ("accepted", "rejected"):
            q.status = response_type
            q.save(update_fields=["status", "updated_at"])
            if q.lead and response_type == "accepted":
                q.lead.status = "won"
                q.lead.save(update_fields=["status", "updated_at"])
        return resp
