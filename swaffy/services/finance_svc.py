"""Finance: Studio GST Invoices, Payment Receipts, Receivables, KPIs, and Vector Letterhead PDFs."""
from __future__ import annotations

import io
import uuid
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any
from urllib.parse import quote_plus

import qrcode
from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen import canvas as pdf_canvas
from reportlab.platypus import Paragraph, Table, TableStyle
from sqlalchemy import func

from ..constants import (
    INVOICE_CLIENT_CATEGORIES,
    INVOICE_DOC_PREFIXES,
    INVOICE_DOC_TYPES,
    INVOICE_TDS_SECTIONS,
    PAYMENT_MODES,
)
from ..db_utils import lock_select, portable_atomic
from ..extensions import db
from ..models import (
    BankCashAccount,
    BrandingPreset,
    CompanyInvoiceCounter,
    Customer,
    Invoice,
    InvoiceLineItem,
    JournalEntry,
    PaymentReceipt,
    Project,
    Quotation,
    SalesOrder,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..sockets import emit_workspace_event
from ..validators import GSTIN_PATTERN, parse_uuid
from .letterhead_svc import (
    amount_in_words_inr,
    get_letterhead_config,
    load_stationery_image_bytes,
    record_audit_log,
    sanitize_stationery_payload,
    serialize_branding_preset,
)
from .quote_svc import _ensure_pdf_fonts


class FinanceServiceError(Exception):
    pass


TWO_DP = Decimal("0.01")
IST_TZ = timezone(timedelta(hours=5, minutes=30))
DOC_TYPE_TITLES = {
    "invoice": "TAX INVOICE",
    "proforma": "PROFORMA INVOICE",
    "receipt": "PAYMENT RECEIPT",
    "credit_note": "CREDIT NOTE",
    "estimate": "ESTIMATE",
    "quote": "QUOTATION",
}
TDS_RATE_MAP: dict[str, Decimal] = {
    code: Decimal(pct) for code, _label, pct in INVOICE_TDS_SECTIONS
}


def _r2(v: Decimal | int | float | str | None) -> Decimal:
    dec = v if isinstance(v, Decimal) else _dec(v, "0")
    return dec.quantize(TWO_DP, rounding=ROUND_HALF_UP)


def _dec(v: Any, fallback: str = "0") -> Decimal:
    try:
        return Decimal(str(v if v not in (None, "") else fallback).strip())
    except (InvalidOperation, ValueError):
        return Decimal(fallback)


def _ist_today() -> date:
    return datetime.now(IST_TZ).date()


def _format_inr_plain(val: Decimal | float | int | str, symbol: str = "INR ") -> str:
    try:
        num = abs(Decimal(str(val or 0)).quantize(TWO_DP, rounding=ROUND_HALF_UP))
    except (InvalidOperation, ValueError):
        return f"{symbol}0.00"
    whole_str, dec_str = f"{num:.2f}".split(".")
    if len(whole_str) > 3:
        last3 = whole_str[-3:]
        rest = whole_str[:-3]
        groups = []
        while rest:
            groups.append(rest[-2:])
            rest = rest[:-2]
        whole_fmt = ",".join(reversed(groups)) + "," + last3
    else:
        whole_fmt = whole_str
    return f"{symbol}{whole_fmt}.{dec_str}"


def _derive_effective_status(inv: Invoice) -> str:
    if inv.is_deleted or inv.status == "void":
        return "void"
    if inv.status == "draft":
        return "draft"
    bal = Decimal(str(inv.balance_due_inr or 0))
    paid = Decimal(str(inv.paid_amount_inr or 0))
    if bal <= Decimal("0.00") and Decimal(str(inv.total_amount_inr or 0)) > 0:
        return "paid"
    if inv.due_date and inv.due_date < _ist_today() and bal > 0 and inv.status in ("issued", "partially_paid", "overdue"):
        return "overdue"
    if paid > 0 and bal > 0:
        return "partially_paid"
    return inv.status


def compute_studio_invoice_math(
    *,
    line_items: list[dict[str, Any]],
    discount_pct: Decimal,
    gst_rate_pct: Decimal,
    tds_section: str,
    lut_export: bool,
    issuer_state_code: str,
    place_of_supply: str,
    paid_amount_inr: Decimal = Decimal("0.00"),
) -> dict[str, Any]:
    cleaned_items: list[dict[str, Any]] = []
    subtotal = Decimal("0.00")
    for raw in line_items or []:
        desc = str(raw.get("description") or "").strip()[:240]
        qty = max(Decimal("0.00"), _dec(raw.get("qty"), "1"))
        rate = max(Decimal("0.00"), _dec(raw.get("rate"), "0"))
        if not desc and qty == 0 and rate == 0:
            continue
        amt = _r2(qty * rate)
        subtotal += amt
        hsn = str(raw.get("hsn_code") or raw.get("hsn") or "854143").strip()[:16] or "854143"
        uom = str(raw.get("uom") or raw.get("unit_of_measure") or "unit").strip()[:24] or "unit"
        prod_uuid = parse_uuid(raw.get("company_product_id"))
        cleaned_items.append(
            {
                "company_product_id": str(prod_uuid) if prod_uuid else None,
                "description": desc or "Solar / Service Scope",
                "hsn_code": hsn,
                "uom": uom,
                "qty": float(qty),
                "rate": float(rate),
                "amount": float(amt),
            }
        )

    if not cleaned_items or subtotal <= 0:
        raise FinanceServiceError("Add at least one line item with a positive quantity and rate.")

    disc_pct = min(Decimal("100.00"), max(Decimal("0.00"), _r2(discount_pct)))
    disc_amt = _r2(subtotal * disc_pct / Decimal("100"))
    taxable = max(Decimal("0.00"), _r2(subtotal - disc_amt))

    if lut_export or (place_of_supply or "").startswith("96-"):
        eff_gst = Decimal("0.00")
    else:
        eff_gst = min(Decimal("28.00"), max(Decimal("0.00"), _r2(gst_rate_pct)))

    tax_total = _r2(taxable * eff_gst / Decimal("100"))
    iss_code = (issuer_state_code or "27-MH").strip()[:2]
    pos_code = (place_of_supply or iss_code).strip()[:2]
    tax_mode = "intra_state_cgst_sgst" if iss_code == pos_code else "inter_state_igst"

    if tax_mode == "inter_state_igst":
        cgst, sgst, igst = Decimal("0.00"), Decimal("0.00"), tax_total
    else:
        cgst = _r2(tax_total / Decimal("2"))
        sgst = tax_total - cgst
        igst = Decimal("0.00")

    tds_key = tds_section if tds_section in TDS_RATE_MAP else "none"
    tds_pct = TDS_RATE_MAP[tds_key]
    tds_amt = _r2(taxable * tds_pct / Decimal("100"))
    total_amt = max(Decimal("0.00"), _r2(taxable + tax_total - tds_amt))
    paid = max(Decimal("0.00"), _r2(paid_amount_inr))
    balance = max(Decimal("0.00"), _r2(total_amt - paid))

    return {
        "line_items": cleaned_items,
        "subtotal_inr": subtotal,
        "discount_pct": disc_pct,
        "discount_amount_inr": disc_amt,
        "taxable_inr": taxable,
        "gst_rate_pct": eff_gst,
        "tax_mode": tax_mode,
        "cgst_inr": cgst,
        "sgst_inr": sgst,
        "igst_inr": igst,
        "total_tax_inr": tax_total,
        "tds_section": tds_key,
        "tds_amount_inr": tds_amt,
        "total_amount_inr": total_amt,
        "paid_amount_inr": paid,
        "balance_due_inr": balance,
    }


def serialize_studio_invoice(inv: Invoice) -> dict[str, Any]:
    client = dict(inv.client_snapshot or {})
    if not client and inv.customer:
        client = {
            "name": inv.customer.customer_name,
            "phone": inv.customer.phone or "",
            "email": inv.customer.email or "",
            "gstin": inv.customer.gstin or "",
            "address": inv.customer.address or "",
            "place_of_supply": inv.place_of_supply or "27-MH",
            "category": inv.client_category or "direct",
        }
    items = list(inv.line_items or [])
    if not items:
        items = [
            {
                "description": inv.milestone_label or "Solar EPC Invoice",
                "qty": 1.0,
                "rate": float(inv.subtotal_inr or 0),
                "amount": float(inv.subtotal_inr or 0),
            }
        ]
    eff_status = _derive_effective_status(inv)
    return {
        "id": str(inv.id),
        "invoice_number": inv.invoice_number,
        "doc_type": inv.doc_type or "invoice",
        "doc_type_title": DOC_TYPE_TITLES.get(inv.doc_type or "invoice", "TAX INVOICE"),
        "client_category": inv.client_category or "direct",
        "customer_id": str(inv.customer_id) if inv.customer_id else "",
        "project_id": str(inv.project_id) if inv.project_id else "",
        "quotation_id": str(inv.quotation_id) if inv.quotation_id else "",
        "sales_order_id": str(inv.sales_order_id) if inv.sales_order_id else "",
        "original_invoice_id": str(inv.original_invoice_id) if inv.original_invoice_id else "",
        "client_name": client.get("name") or (inv.customer.customer_name if inv.customer else "Walk-in Client"),
        "client_snapshot": client,
        "milestone_label": inv.milestone_label or (items[0]["description"] if items else "Invoice"),
        "status": eff_status,
        "raw_status": inv.status,
        "tax_mode": inv.tax_mode,
        "payment_terms": inv.payment_terms or "Due on Receipt",
        "place_of_supply": inv.place_of_supply or "27-MH",
        "issue_date": inv.issue_date.isoformat() if inv.issue_date else "",
        "due_date": inv.due_date.isoformat() if inv.due_date else "",
        "subtotal_inr": float(inv.subtotal_inr or 0),
        "discount_pct": float(inv.discount_pct or 0),
        "discount_amount_inr": float(inv.discount_amount_inr or 0),
        "gst_rate_pct": float(inv.gst_rate_pct or 0),
        "cgst_inr": float(inv.cgst_inr or 0),
        "sgst_inr": float(inv.sgst_inr or 0),
        "igst_inr": float(inv.igst_inr or 0),
        "total_tax_inr": float(inv.total_tax_inr or 0),
        "tds_section": inv.tds_section or "none",
        "tds_amount_inr": float(inv.tds_amount_inr or 0),
        "lut_export": bool(inv.lut_export),
        "total_amount_inr": float(inv.total_amount_inr or 0),
        "paid_amount_inr": float(inv.paid_amount_inr or 0),
        "balance_due_inr": float(inv.balance_due_inr or 0),
        "notes": inv.notes or "",
        "line_items": items,
        "branding_preset_id": str(inv.branding_preset_id) if inv.branding_preset_id else "",
        "stationery_snapshot": dict(inv.stationery_snapshot or {}),
        "amount_in_words": amount_in_words_inr(inv.total_amount_inr or 0),
        "payments": [
            {
                "id": str(p.id),
                "receipt_number": p.receipt_number,
                "amount_inr": float(p.amount_inr or 0),
                "payment_mode": p.payment_mode,
                "reference_no": p.reference_no,
                "payment_date": p.payment_date.isoformat() if p.payment_date else "",
                "notes": p.notes,
            }
            for p in inv.payments
        ],
    }


def list_studio_invoices(
    company_id: uuid.UUID | str,
    *,
    search: str = "",
    doc_type: str = "all",
    status: str = "all",
    client_category: str = "all",
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    all_rows = (
        db.session.query(Invoice)
        .filter(Invoice.company_id == cid, Invoice.is_deleted.is_(False))
        .order_by(Invoice.created_at.desc())
        .all()
    )

    today = _ist_today()
    month_total = Decimal("0.00")
    month_count = 0
    collections = Decimal("0.00")
    receivables = Decimal("0.00")
    overdue_count = 0

    filtered: list[dict[str, Any]] = []
    q = (search or "").strip().lower()

    for inv in all_rows:
        item = serialize_studio_invoice(inv)
        if item["status"] != "void":
            if inv.issue_date and inv.issue_date.year == today.year and inv.issue_date.month == today.month:
                month_total += Decimal(str(inv.total_amount_inr or 0))
                month_count += 1
            collections += Decimal(str(inv.paid_amount_inr or 0))
            receivables += Decimal(str(inv.balance_due_inr or 0))
            if item["status"] == "overdue":
                overdue_count += 1

        if doc_type and doc_type != "all":
            if doc_type == "proforma_quotes":
                if item["doc_type"] not in ("proforma", "quote", "estimate"):
                    continue
            elif item["doc_type"] != doc_type:
                continue
        if status and status != "all" and item["status"] != status:
            continue
        if client_category and client_category != "all" and item["client_category"] != client_category:
            continue
        if q:
            snap = item["client_snapshot"]
            hay = " ".join(
                [
                    item["invoice_number"],
                    item["client_name"],
                    item["milestone_label"],
                    str(snap.get("phone") or ""),
                    str(snap.get("gstin") or ""),
                    str(snap.get("email") or ""),
                ]
            ).lower()
            if q not in hay:
                continue
        filtered.append(item)

    kpis = {
        "month_invoiced": float(_r2(month_total)),
        "month_count": month_count,
        "collections_realized": float(_r2(collections)),
        "outstanding_receivables": float(_r2(receivables)),
        "overdue_count": overdue_count,
        "total_active": sum(1 for r in all_rows if r.status != "void"),
    }
    return filtered, kpis


def _sync_invoice_line_items_in_tx(inv: Invoice, items: list[dict[str, Any]]) -> None:
    db.session.query(InvoiceLineItem).filter_by(invoice_id=inv.id, company_id=inv.company_id).delete(synchronize_session=False)
    for idx, li in enumerate(items or [], start=1):
        qty = _dec(li.get("qty"), "1")
        rate = _dec(li.get("rate"), "0")
        amt = _r2(li.get("amount") or (qty * rate))
        gst_pct = _r2(li.get("gst_rate_pct") if li.get("gst_rate_pct") is not None else (inv.gst_rate_pct or 0))
        tax_amt = _r2(amt * gst_pct / Decimal("100"))
        db.session.add(
            InvoiceLineItem(
                company_id=inv.company_id,
                invoice_id=inv.id,
                company_product_id=parse_uuid(li.get("company_product_id")),
                display_order=idx,
                description=str(li.get("description") or "Solar / Service Scope")[:400],
                hsn_code=(str(li.get("hsn_code") or li.get("hsn") or "854143").strip()[:16] or "854143"),
                unit_of_measure=(str(li.get("uom") or li.get("unit_of_measure") or "unit").strip()[:24] or "unit"),
                qty=qty,
                rate_inr=rate,
                gst_rate_pct=gst_pct,
                tax_amount_inr=tax_amt,
                line_total_inr=amt,
            )
        )


def _post_invoice_gl(cid: uuid.UUID, actor: User | None, inv: Invoice) -> JournalEntry | None:
    if inv.status not in ("issued", "partially_paid", "paid", "overdue") or inv.doc_type not in ("invoice", "credit_note"):
        return None
    from .accounting_svc import post_journal_in_tx

    taxable = _r2(Decimal(str(inv.subtotal_inr or 0)) - Decimal(str(inv.discount_amount_inr or 0)))
    tax_total = _r2(inv.total_tax_inr or 0)
    tds = _r2(inv.tds_amount_inr or 0)
    total = _r2(inv.total_amount_inr or 0)
    if total <= 0:
        return None
    is_cn = inv.doc_type == "credit_note"
    lines: list[dict[str, Any]] = []
    if not is_cn:
        lines.append({"account_code": "1100", "debit_inr": total, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} receivable"})
        if tds > 0:
            lines.append({"account_code": "2150", "debit_inr": tds, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} TDS"})
        if taxable > 0:
            lines.append({"account_code": "4000", "credit_inr": taxable, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} revenue"})
        if tax_total > 0:
            lines.append({"account_code": "2100", "credit_inr": tax_total, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} GST"})
    else:
        if taxable > 0:
            lines.append({"account_code": "4000", "debit_inr": taxable, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} credit note"})
        if tax_total > 0:
            lines.append({"account_code": "2100", "debit_inr": tax_total, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} GST reversal"})
        lines.append({"account_code": "1100", "credit_inr": total, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} AR credit"})
        if tds > 0:
            lines.append({"account_code": "2150", "credit_inr": tds, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} TDS reversal"})
    je = post_journal_in_tx(
        cid=cid,
        actor_user_id=actor.id if actor else None,
        entry_date=inv.issue_date,
        reference_type="invoice",
        reference_id=inv.id,
        narration=f"{'Credit Note' if is_cn else 'Invoice'} {inv.invoice_number}",
        lines=lines,
    )
    inv.journal_entry_id = je.id
    return je


def _reverse_invoice_gl_if_needed(cid: uuid.UUID, actor: User | None, inv: Invoice, reason: str) -> None:
    from .accounting_svc import reverse_journal_in_tx

    je = None
    if inv.journal_entry_id:
        je = db.session.query(JournalEntry).filter_by(id=inv.journal_entry_id, company_id=cid).first()
    if not je:
        je = (
            db.session.query(JournalEntry)
            .filter_by(company_id=cid, reference_type="invoice", reference_id=inv.id, status="posted")
            .order_by(JournalEntry.created_at.desc())
            .first()
        )
    if je and je.status == "posted":
        reverse_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id if actor else None,
            original_entry=je,
            reason=reason,
        )
    inv.journal_entry_id = None


def create_invoice(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    customer: Customer,
    project: Project | None = None,
    quotation: Quotation | None = None,
    milestone_label: str = "Solar EPC Invoice",
    subtotal_inr: Decimal = Decimal("0"),
    gst_rate_pct: Decimal = Decimal("12"),
    tax_mode: str = "intra_state_cgst_sgst",
    issue_date: date | None = None,
    due_date: date | None = None,
    notes: str = "",
) -> Invoice:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    if str(customer.company_id) != ctx.company_id:
        raise FinanceServiceError("Customer not found.")
    if subtotal_inr <= 0 or gst_rate_pct < 0:
        raise FinanceServiceError("Subtotal must be positive and GST rate non-negative.")
    if tax_mode not in ("intra_state_cgst_sgst", "inter_state_igst"):
        raise FinanceServiceError("Invalid tax mode.")

    sub = _r2(subtotal_inr)
    tax_total = _r2(sub * gst_rate_pct / Decimal("100"))
    if tax_mode == "inter_state_igst":
        cgst, sgst, igst = Decimal("0.00"), Decimal("0.00"), tax_total
    else:
        cgst = _r2(tax_total / Decimal("2"))
        sgst = tax_total - cgst
        igst = Decimal("0.00")
    grand = sub + tax_total
    stationery = get_letterhead_config(cid)

    with portable_atomic():
        counter = db.session.execute(
            lock_select(db.select(CompanyInvoiceCounter).filter_by(company_id=cid))
        ).scalar_one_or_none()
        if not counter:
            counter = CompanyInvoiceCounter(company_id=cid, last_number=0, receipt_last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        inv_num = f"INV-{counter.last_number:04d}"

        inv = Invoice(
            company_id=cid,
            customer_id=customer.id,
            project_id=project.id if project else None,
            quotation_id=quotation.id if quotation else None,
            invoice_number=inv_num,
            doc_type="invoice",
            client_category="direct",
            milestone_label=(milestone_label or "Solar EPC Invoice").strip()[:120],
            status="issued",
            tax_mode=tax_mode,
            customer_gstin=(customer.gstin or "").strip().upper()[:15],
            issue_date=issue_date or _ist_today(),
            due_date=due_date,
            subtotal_inr=sub,
            gst_rate_pct=_r2(gst_rate_pct),
            cgst_inr=cgst,
            sgst_inr=sgst,
            igst_inr=igst,
            total_tax_inr=tax_total,
            total_amount_inr=grand,
            paid_amount_inr=Decimal("0.00"),
            balance_due_inr=grand,
            notes=(notes or "").strip(),
            client_snapshot={
                "name": customer.customer_name,
                "phone": customer.phone or "",
                "email": customer.email or "",
                "gstin": customer.gstin or "",
                "address": customer.address or "",
                "category": "direct",
            },
            line_items=[
                {
                    "description": (milestone_label or "Solar EPC Invoice").strip()[:240],
                    "qty": 1.0,
                    "rate": float(sub),
                    "amount": float(sub),
                }
            ],
            stationery_snapshot=stationery,
            created_by_id=actor.id,
        )
        db.session.add(inv)
        db.session.flush()
        _sync_invoice_line_items_in_tx(inv, inv.line_items)
        _post_invoice_gl(cid, actor, inv)
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="invoice",
            entity_id=str(inv.id),
            action="create",
            summary=f"Issued invoice {inv.invoice_number} for INR {inv.total_amount_inr}",
            details={"invoice_number": inv.invoice_number, "total": str(inv.total_amount_inr)},
        )
    emit_workspace_event(ctx.company_id, "invoice_created", f"Invoice {inv.invoice_number}", f"INR {inv.total_amount_inr}")
    return inv


def create_studio_invoice(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict[str, Any],
    ip_address: str = "",
) -> Invoice:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)

    doc_type = str(data.get("doc_type") or "invoice").strip()
    if doc_type not in dict(INVOICE_DOC_TYPES):
        raise FinanceServiceError("Invalid document type.")

    client_category = str(data.get("client_category") or "direct").strip()
    if client_category not in dict(INVOICE_CLIENT_CATEGORIES):
        client_category = "direct"

    cust_id = parse_uuid(data.get("customer_id"))
    cust = db.session.query(Customer).filter_by(id=cust_id, company_id=cid).first() if cust_id else None

    c_snap = dict(data.get("client_snapshot") or {})
    client_name = str(c_snap.get("name") or (cust.customer_name if cust else "")).strip()[:160]
    client_phone = str(c_snap.get("phone") or (cust.phone if cust else "")).strip()[:30]
    if not client_name:
        raise FinanceServiceError("Client / Entity name is required.")
    if not client_phone:
        raise FinanceServiceError("Client phone number is required.")
    client_gstin = str(c_snap.get("gstin") or "").strip().upper()[:15]
    if client_gstin and not GSTIN_PATTERN.match(client_gstin):
        raise FinanceServiceError("Enter a valid 15-character client GSTIN.")

    place_of_supply = str(data.get("place_of_supply") or c_snap.get("place_of_supply") or "27-MH").strip()[:64]
    preset_id = parse_uuid(data.get("branding_preset_id"))
    preset = db.session.query(BrandingPreset).filter_by(id=preset_id, company_id=cid).first() if preset_id else None
    base_stationery = serialize_branding_preset(preset) if preset else get_letterhead_config(cid)
    stationery = sanitize_stationery_payload(dict(data.get("stationery_snapshot") or {}), base_stationery, ctx.company_id)

    calc = compute_studio_invoice_math(
        line_items=list(data.get("line_items") or []),
        discount_pct=_dec(data.get("discount_pct"), "0"),
        gst_rate_pct=_dec(data.get("gst_rate_pct"), "18"),
        tds_section=str(data.get("tds_section") or "none"),
        lut_export=bool(data.get("lut_export")),
        issuer_state_code=stationery.get("state_code") or "27-MH",
        place_of_supply=place_of_supply,
    )

    desired_status = str(data.get("status") or "issued").strip()
    if desired_status not in ("draft", "issued"):
        desired_status = "issued"

    issue_dt = _ist_today()
    if data.get("issue_date"):
        try:
            issue_dt = date.fromisoformat(str(data["issue_date"]))
        except ValueError:
            pass
    due_dt = None
    if data.get("due_date"):
        try:
            due_dt = date.fromisoformat(str(data["due_date"]))
        except ValueError:
            pass

    proj_id = parse_uuid(data.get("project_id"))
    proj = db.session.query(Project).filter_by(id=proj_id, company_id=cid).first() if proj_id else None
    quot_id = parse_uuid(data.get("quotation_id"))
    quot = db.session.query(Quotation).filter_by(id=quot_id, company_id=cid).first() if quot_id else None
    so_id = parse_uuid(data.get("sales_order_id"))
    so = db.session.query(SalesOrder).filter_by(id=so_id, company_id=cid).first() if so_id else None
    orig_id = parse_uuid(data.get("original_invoice_id"))
    orig_inv = (
        db.session.query(Invoice).filter_by(id=orig_id, company_id=cid, is_deleted=False).first()
        if orig_id
        else None
    )

    prefix = INVOICE_DOC_PREFIXES.get(doc_type, "INV")
    year_str = f"{issue_dt.year}"

    with portable_atomic():
        counter = db.session.execute(
            lock_select(db.select(CompanyInvoiceCounter).filter_by(company_id=cid))
        ).scalar_one_or_none()
        if not counter:
            counter = CompanyInvoiceCounter(company_id=cid, last_number=0, receipt_last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.last_number += 1
        inv_num = f"{prefix}-{year_str}-{counter.last_number:04d}"

        inv = Invoice(
            company_id=cid,
            customer_id=cust.id if cust else None,
            project_id=proj.id if proj else None,
            quotation_id=quot.id if quot else None,
            sales_order_id=so.id if so else None,
            original_invoice_id=orig_inv.id if orig_inv else None,
            branding_preset_id=preset.id if preset else None,
            invoice_number=inv_num,
            doc_type=doc_type,
            client_category=client_category,
            milestone_label=calc["line_items"][0]["description"][:120],
            status=desired_status,
            tax_mode=calc["tax_mode"],
            payment_terms=str(data.get("payment_terms") or "Due on Receipt")[:40],
            place_of_supply=place_of_supply,
            customer_gstin=client_gstin,
            issue_date=issue_dt,
            due_date=due_dt,
            subtotal_inr=calc["subtotal_inr"],
            discount_pct=calc["discount_pct"],
            discount_amount_inr=calc["discount_amount_inr"],
            gst_rate_pct=calc["gst_rate_pct"],
            cgst_inr=calc["cgst_inr"],
            sgst_inr=calc["sgst_inr"],
            igst_inr=calc["igst_inr"],
            total_tax_inr=calc["total_tax_inr"],
            tds_section=calc["tds_section"],
            tds_amount_inr=calc["tds_amount_inr"],
            lut_export=bool(data.get("lut_export")),
            total_amount_inr=calc["total_amount_inr"],
            paid_amount_inr=Decimal("0.00"),
            balance_due_inr=calc["total_amount_inr"],
            notes=str(data.get("notes") or "").strip(),
            client_snapshot={
                "name": client_name,
                "phone": client_phone,
                "email": str(c_snap.get("email") or "").strip()[:254],
                "gstin": client_gstin,
                "address": str(c_snap.get("address") or "").strip()[:400],
                "place_of_supply": place_of_supply,
                "category": client_category,
            },
            line_items=calc["line_items"],
            stationery_snapshot=stationery,
            created_by_id=actor.id,
        )
        db.session.add(inv)
        db.session.flush()
        _sync_invoice_line_items_in_tx(inv, inv.line_items)
        _post_invoice_gl(cid, actor, inv)
        if doc_type == "credit_note" and desired_status == "issued" and orig_inv:
            locked_orig = db.session.execute(
                lock_select(db.select(Invoice).filter_by(id=orig_inv.id, company_id=cid, is_deleted=False))
            ).scalar_one_or_none()
            if locked_orig and locked_orig.status != "void":
                new_bal = max(Decimal("0.00"), _r2(Decimal(str(locked_orig.balance_due_inr or 0)) - inv.total_amount_inr))
                locked_orig.balance_due_inr = new_bal
                if new_bal == 0 and Decimal(str(locked_orig.total_amount_inr or 0)) > 0:
                    locked_orig.status = "paid"
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="invoice",
            entity_id=str(inv.id),
            action="issue" if desired_status == "issued" else "create",
            summary=f"{'Issued' if desired_status == 'issued' else 'Saved draft'} {inv.invoice_number} for {client_name}",
            details={"doc_type": doc_type, "total": str(inv.total_amount_inr)},
            ip_address=ip_address,
        )
    emit_workspace_event(ctx.company_id, "invoice_created", f"{inv.invoice_number}", f"INR {inv.total_amount_inr}")
    return inv


def update_studio_invoice(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    invoice_id: str,
    data: dict[str, Any],
    ip_address: str = "",
) -> Invoice:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    iid = parse_uuid(invoice_id)
    if not iid:
        raise FinanceServiceError("Invoice not found.")

    with portable_atomic():
        inv = db.session.execute(
            lock_select(db.select(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False))
        ).scalar_one_or_none()
        if not inv:
            raise FinanceServiceError("Invoice not found.")
        if inv.status == "void":
            raise FinanceServiceError("Void invoices cannot be modified.")

        was_issued = inv.status in ("issued", "partially_paid", "paid", "overdue")
        had_gl = bool(inv.journal_entry_id)

        doc_type = str(data.get("doc_type") or inv.doc_type or "invoice").strip()
        if doc_type in dict(INVOICE_DOC_TYPES):
            inv.doc_type = doc_type
        client_cat = str(data.get("client_category") or inv.client_category or "direct").strip()
        if client_cat in dict(INVOICE_CLIENT_CATEGORIES):
            inv.client_category = client_cat

        cust_id = parse_uuid(data.get("customer_id"))
        if cust_id:
            cust = db.session.query(Customer).filter_by(id=cust_id, company_id=cid).first()
            if cust:
                inv.customer_id = cust.id

        c_snap = dict(data.get("client_snapshot") or inv.client_snapshot or {})
        client_name = str(c_snap.get("name") or "").strip()[:160]
        client_phone = str(c_snap.get("phone") or "").strip()[:30]
        if not client_name:
            raise FinanceServiceError("Client / Entity name is required.")
        if not client_phone:
            raise FinanceServiceError("Client phone number is required.")
        client_gstin = str(c_snap.get("gstin") or "").strip().upper()[:15]
        if client_gstin and not GSTIN_PATTERN.match(client_gstin):
            raise FinanceServiceError("Enter a valid 15-character client GSTIN.")

        place_of_supply = str(data.get("place_of_supply") or inv.place_of_supply or "27-MH").strip()[:64]
        preset_id = parse_uuid(data.get("branding_preset_id"))
        if preset_id:
            preset = db.session.query(BrandingPreset).filter_by(id=preset_id, company_id=cid).first()
            if preset:
                inv.branding_preset_id = preset.id

        base_stationery = dict(inv.stationery_snapshot or get_letterhead_config(cid))
        stationery = sanitize_stationery_payload(dict(data.get("stationery_snapshot") or {}), base_stationery, ctx.company_id)

        calc = compute_studio_invoice_math(
            line_items=list(data.get("line_items") or inv.line_items or []),
            discount_pct=_dec(data.get("discount_pct", inv.discount_pct)),
            gst_rate_pct=_dec(data.get("gst_rate_pct", inv.gst_rate_pct)),
            tds_section=str(data.get("tds_section") or inv.tds_section or "none"),
            lut_export=bool(data.get("lut_export", inv.lut_export)),
            issuer_state_code=stationery.get("state_code") or "27-MH",
            place_of_supply=place_of_supply,
            paid_amount_inr=Decimal(str(inv.paid_amount_inr or 0)),
        )

        if data.get("issue_date"):
            try:
                inv.issue_date = date.fromisoformat(str(data["issue_date"]))
            except ValueError:
                pass
        if "due_date" in data:
            try:
                inv.due_date = date.fromisoformat(str(data["due_date"])) if data["due_date"] else None
            except ValueError:
                pass

        inv.payment_terms = str(data.get("payment_terms") or inv.payment_terms or "Due on Receipt")[:40]
        inv.place_of_supply = place_of_supply
        inv.customer_gstin = client_gstin
        inv.milestone_label = calc["line_items"][0]["description"][:120]
        inv.tax_mode = calc["tax_mode"]
        inv.subtotal_inr = calc["subtotal_inr"]
        inv.discount_pct = calc["discount_pct"]
        inv.discount_amount_inr = calc["discount_amount_inr"]
        inv.gst_rate_pct = calc["gst_rate_pct"]
        inv.cgst_inr = calc["cgst_inr"]
        inv.sgst_inr = calc["sgst_inr"]
        inv.igst_inr = calc["igst_inr"]
        inv.total_tax_inr = calc["total_tax_inr"]
        inv.tds_section = calc["tds_section"]
        inv.tds_amount_inr = calc["tds_amount_inr"]
        inv.lut_export = bool(data.get("lut_export", inv.lut_export))
        inv.total_amount_inr = calc["total_amount_inr"]
        inv.balance_due_inr = calc["balance_due_inr"]
        inv.notes = str(data.get("notes", inv.notes) or "").strip()
        inv.line_items = calc["line_items"]
        inv.updated_by_id = actor.id
        inv.client_snapshot = {
            "name": client_name,
            "phone": client_phone,
            "email": str(c_snap.get("email") or "").strip()[:254],
            "gstin": client_gstin,
            "address": str(c_snap.get("address") or "").strip()[:400],
            "place_of_supply": place_of_supply,
            "category": inv.client_category,
        }
        inv.stationery_snapshot = stationery

        req_status = str(data.get("status") or "").strip()
        if inv.balance_due_inr == 0 and inv.paid_amount_inr > 0:
            inv.status = "paid"
        elif inv.paid_amount_inr > 0:
            inv.status = "partially_paid"
        elif req_status in ("draft", "issued"):
            inv.status = req_status

        _sync_invoice_line_items_in_tx(inv, inv.line_items)
        now_issued = inv.status in ("issued", "partially_paid", "paid", "overdue")
        if had_gl or was_issued:
            _reverse_invoice_gl_if_needed(cid, actor, inv, f"Updated {inv.invoice_number}")
        if now_issued:
            _post_invoice_gl(cid, actor, inv)

        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="invoice",
            entity_id=str(inv.id),
            action="update",
            summary=f"Updated {inv.invoice_number} (INR {inv.total_amount_inr})",
            details={"status": inv.status, "total": str(inv.total_amount_inr)},
            ip_address=ip_address,
        )
    return inv


def soft_delete_studio_invoice(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    invoice_id: str,
    ip_address: str = "",
) -> Invoice:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    iid = parse_uuid(invoice_id)
    if not iid:
        raise FinanceServiceError("Invoice not found.")
    with portable_atomic():
        inv = db.session.execute(
            lock_select(db.select(Invoice).filter_by(id=iid, company_id=cid, is_deleted=False))
        ).scalar_one_or_none()
        if not inv:
            raise FinanceServiceError("Invoice not found.")
        if Decimal(str(inv.paid_amount_inr or 0)) > 0:
            raise FinanceServiceError("Cannot delete an invoice that has recorded payments. Void or issue a credit note instead.")
        _reverse_invoice_gl_if_needed(cid, actor, inv, f"Deleted {inv.invoice_number}")
        inv.is_deleted = True
        inv.status = "void"
        inv.balance_due_inr = Decimal("0.00")
        inv.updated_by_id = actor.id
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="invoice",
            entity_id=str(inv.id),
            action="delete",
            summary=f"Archived / deleted invoice {inv.invoice_number}",
            ip_address=ip_address,
        )
    return inv


def record_payment_receipt(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    invoice: Invoice,
    amount_inr: Decimal,
    payment_mode: str = "upi",
    bank_account_id: uuid.UUID | str | None = None,
    tds_deducted_inr: Decimal = Decimal("0.00"),
    reference_no: str = "",
    payment_date: date | None = None,
    notes: str = "",
    ip_address: str = "",
) -> PaymentReceipt:
    require_active_workspace_permission(ctx, "finance:record_payments")
    cid = uuid.UUID(ctx.company_id)
    if str(invoice.company_id) != ctx.company_id:
        raise FinanceServiceError("Invoice not found.")
    if payment_mode not in dict(PAYMENT_MODES):
        raise FinanceServiceError("Invalid payment mode.")

    amt = _r2(amount_inr)
    if amt <= 0:
        raise FinanceServiceError("Payment amount must be positive.")
    tds_amt = _r2(max(Decimal("0.00"), tds_deducted_inr))

    with portable_atomic():
        inv = db.session.execute(
            lock_select(db.select(Invoice).filter_by(id=invoice.id, company_id=cid, is_deleted=False))
        ).scalar_one_or_none()
        if not inv:
            raise FinanceServiceError("Invoice not found.")
        if inv.status == "void":
            raise FinanceServiceError("Cannot record payment on a void invoice.")
        if amt > Decimal(str(inv.balance_due_inr)):
            raise FinanceServiceError(f"Payment INR {amt} exceeds balance due INR {inv.balance_due_inr}.")

        ba_uuid = parse_uuid(bank_account_id)
        locked_ba: BankCashAccount | None = None
        if ba_uuid:
            locked_ba = db.session.execute(
                lock_select(db.select(BankCashAccount).filter_by(id=ba_uuid, company_id=cid, is_active=True))
            ).scalar_one_or_none()
            if not locked_ba:
                raise FinanceServiceError("Selected bank/cash account not found.")
        else:
            desired_kind = "cash" if payment_mode == "cash" else "bank"
            candidates = db.session.query(BankCashAccount).filter_by(company_id=cid, is_active=True, account_kind=desired_kind).all()
            chosen = next((b for b in candidates if b.is_default), None) or (candidates[0] if len(candidates) == 1 else None)
            if chosen:
                locked_ba = db.session.execute(
                    lock_select(db.select(BankCashAccount).filter_by(id=chosen.id, company_id=cid))
                ).scalar_one_or_none()

        counter = db.session.execute(
            lock_select(db.select(CompanyInvoiceCounter).filter_by(company_id=cid))
        ).scalar_one_or_none()
        if not counter:
            counter = CompanyInvoiceCounter(company_id=cid, last_number=0, receipt_last_number=0)
            db.session.add(counter)
            db.session.flush()
        counter.receipt_last_number += 1
        rct_num = f"RCT-{counter.receipt_last_number:04d}"

        rct = PaymentReceipt(
            company_id=cid,
            invoice_id=inv.id,
            customer_id=inv.customer_id,
            bank_account_id=locked_ba.id if locked_ba else None,
            receipt_number=rct_num,
            amount_inr=amt,
            tds_deducted_inr=tds_amt,
            payment_mode=payment_mode,
            reference_no=reference_no.strip()[:80],
            payment_date=payment_date or _ist_today(),
            notes=notes.strip()[:400],
            recorded_by_id=actor.id,
        )
        db.session.add(rct)
        if locked_ba:
            locked_ba.current_balance_inr = _r2(Decimal(str(locked_ba.current_balance_inr or 0)) + amt)

        inv.paid_amount_inr = _r2(Decimal(str(inv.paid_amount_inr)) + amt)
        inv.balance_due_inr = max(Decimal("0.00"), _r2(Decimal(str(inv.total_amount_inr)) - inv.paid_amount_inr))
        inv.status = "paid" if inv.balance_due_inr == 0 else "partially_paid"
        from .accounting_svc import post_journal_in_tx

        cash_acct_code = "1000" if (payment_mode == "cash" or (locked_ba and locked_ba.account_kind == "cash")) else "1010"
        je = post_journal_in_tx(
            cid=cid,
            actor_user_id=actor.id,
            entry_date=rct.payment_date,
            reference_type="payment_receipt",
            reference_id=inv.id,
            narration=f"Payment {rct_num} against {inv.invoice_number}",
            lines=[
                {"account_code": cash_acct_code, "debit_inr": amt, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{rct_num} {payment_mode}"},
                {"account_code": "1100", "credit_inr": amt, "project_id": inv.project_id, "customer_id": inv.customer_id, "description": f"{inv.invoice_number} settlement"},
            ],
        )
        rct.journal_entry_id = je.id
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="payment",
            entity_id=str(inv.id),
            action="payment",
            summary=f"Recorded receipt {rct_num} (INR {amt}) on {inv.invoice_number}",
            details={"mode": payment_mode, "reference": reference_no[:80], "balance_due": str(inv.balance_due_inr)},
            ip_address=ip_address,
        )

    emit_workspace_event(ctx.company_id, "payment_recorded", f"Receipt {rct.receipt_number}", f"INR {rct.amount_inr}")
    return rct


def void_payment_receipt(*, ctx: WorkspaceAuthorizationContext, actor: User, receipt_id: str, reason: str = "") -> Invoice:
    require_active_workspace_permission(ctx, "finance:record_payments")
    cid = uuid.UUID(ctx.company_id)
    rid = parse_uuid(receipt_id)
    if not rid:
        raise FinanceServiceError("Payment receipt not found.")
    from .accounting_svc import reverse_journal_in_tx

    with portable_atomic():
        rct = db.session.execute(
            lock_select(db.select(PaymentReceipt).filter_by(id=rid, company_id=cid))
        ).scalar_one_or_none()
        if not rct:
            raise FinanceServiceError("Payment receipt not found.")
        inv = db.session.execute(
            lock_select(db.select(Invoice).filter_by(id=rct.invoice_id, company_id=cid))
        ).scalar_one()
        amt = _r2(rct.amount_inr or 0)
        if rct.journal_entry_id:
            je = db.session.query(JournalEntry).filter_by(id=rct.journal_entry_id, company_id=cid).first()
            if je and je.status == "posted":
                reverse_journal_in_tx(cid=cid, actor_user_id=actor.id, original_entry=je, reason=reason or f"Void {rct.receipt_number}")
        if rct.bank_account_id and amt > 0:
            ba = db.session.execute(
                lock_select(db.select(BankCashAccount).filter_by(id=rct.bank_account_id, company_id=cid))
            ).scalar_one_or_none()
            if ba:
                ba.current_balance_inr = _r2(Decimal(str(ba.current_balance_inr or 0)) - amt)
        inv.paid_amount_inr = max(Decimal("0.00"), _r2(Decimal(str(inv.paid_amount_inr or 0)) - amt))
        inv.balance_due_inr = max(Decimal("0.00"), _r2(Decimal(str(inv.total_amount_inr or 0)) - inv.paid_amount_inr))
        if inv.status != "void":
            inv.status = "issued" if inv.paid_amount_inr == 0 else "partially_paid"
        rct_num = rct.receipt_number
        db.session.delete(rct)
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="payment",
            entity_id=str(inv.id),
            action="void_payment",
            summary=f"Reversed receipt {rct_num} (INR {amt}) on {inv.invoice_number}",
        )
    return inv


def render_payment_receipt_pdf_bytes(rct: PaymentReceipt) -> bytes:
    font_reg, font_bold = _ensure_pdf_fonts()
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=A4)
    w, h = A4
    margin = 18 * mm
    inv = rct.invoice
    st = (inv.stationery_snapshot if inv else None) or get_letterhead_config(rct.company_id)
    navy = colors.HexColor(st.get("secondary_color") or "#1b2432")
    accent = colors.HexColor(st.get("accent_color") or "#fc012e")
    c.setFont(font_bold, 15)
    c.setFillColor(navy)
    c.drawString(margin, h - 22 * mm, st.get("legal_name") or st.get("brand_name") or "Swaffy Solar")
    c.setFont(font_bold, 12)
    c.setFillColor(accent)
    c.drawRightString(w - margin, h - 22 * mm, f"PAYMENT RECEIPT # {rct.receipt_number}")
    c.line(margin, h - 26 * mm, w - margin, h - 26 * mm)
    c.setFont(font_reg, 10)
    c.setFillColor(colors.black)
    rows = [
        f"Receipt Date: {rct.payment_date.isoformat()}",
        f"Against Invoice: {inv.invoice_number if inv else '-'}",
        f"Received From: {(inv.client_snapshot or {}).get('name') if inv and inv.client_snapshot else (rct.customer.customer_name if rct.customer else '-')}",
        f"Amount Received: {_format_inr_plain(rct.amount_inr)} ({amount_in_words_inr(rct.amount_inr)})",
        f"Payment Mode: {rct.payment_mode.upper()} | Reference: {rct.reference_no or '-'}",
        f"Notes: {rct.notes or '-'}",
    ]
    y = h - 38 * mm
    for line in rows:
        c.drawString(margin, y, line[:95])
        y -= 7 * mm
    c.showPage()
    c.save()
    return buf.getvalue()


def void_invoice(*, ctx: WorkspaceAuthorizationContext, invoice: Invoice, actor: User | None = None) -> Invoice:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    if invoice.company_id != cid:
        raise FinanceServiceError("Invoice not found.")
    with portable_atomic():
        inv = db.session.execute(
            lock_select(db.select(Invoice).filter_by(id=invoice.id, company_id=cid))
        ).scalar_one()
        if inv.status == "void":
            return inv
        if Decimal(str(inv.paid_amount_inr or 0)) > 0:
            raise FinanceServiceError("Cannot void an invoice that already has payments recorded.")
        _reverse_invoice_gl_if_needed(cid, actor, inv, f"Voided {inv.invoice_number}")
        if inv.doc_type == "credit_note" and inv.original_invoice_id:
            orig = db.session.execute(
                lock_select(db.select(Invoice).filter_by(id=inv.original_invoice_id, company_id=cid, is_deleted=False))
            ).scalar_one_or_none()
            if orig and orig.status != "void":
                restored_bal = min(
                    Decimal(str(orig.total_amount_inr or 0)),
                    _r2(Decimal(str(orig.balance_due_inr or 0)) + Decimal(str(inv.total_amount_inr or 0))),
                )
                orig.balance_due_inr = restored_bal
                orig.status = "issued" if Decimal(str(orig.paid_amount_inr or 0)) == 0 else "partially_paid"
        inv.status = "void"
        inv.balance_due_inr = Decimal("0.00")
        if actor:
            inv.updated_by_id = actor.id
    return inv


def _build_upi_qr_reader(upi_vpa: str, payee_name: str, amount: Decimal, inv_no: str) -> ImageReader | None:
    if not upi_vpa or "@" not in upi_vpa:
        return None
    amt_val = max(Decimal("0.00"), _r2(amount))
    uri = f"upi://pay?pa={quote_plus(upi_vpa)}&pn={quote_plus(payee_name[:40])}&am={amt_val:.2f}&tn={quote_plus(inv_no)}&cu=INR"
    qr = qrcode.QRCode(box_size=6, border=1)
    qr.add_data(uri)
    qr.make(fit=True)
    img = qr.make_image(fill_color="#1b2432", back_color="white")
    out = io.BytesIO()
    img.save(out, format="PNG")
    out.seek(0)
    return ImageReader(out)


def _draw_soft_watermark(c: pdf_canvas.Canvas, w: float, h: float, img_bytes: bytes | None, opacity: float, diameter_px: int) -> None:
    if not img_bytes:
        return
    try:
        pil = PILImage.open(io.BytesIO(img_bytes)).convert("RGBA")
        alpha = pil.split()[3].point(lambda p: int(p * max(0.02, min(0.30, opacity))))
        pil.putalpha(alpha)
        out = io.BytesIO()
        pil.save(out, format="PNG")
        out.seek(0)
        size_pt = max(90.0, min(360.0, diameter_px * 0.72))
        c.drawImage(ImageReader(out), (w - size_pt) / 2, (h - size_pt) / 2, width=size_pt, height=size_pt, preserveAspectRatio=True, mask="auto")
    except Exception:
        return


def render_gst_invoice_pdf_bytes(
    invoice: Invoice | dict[str, Any],
    *,
    letterhead_override: dict[str, Any] | None = None,
    preprinted: bool = False,
    landscape_mode: bool = False,
) -> bytes:
    """Render pixel-faithful A4 Vector Letterhead PDF with Bank + UPI QR and Line Items."""
    font_reg, font_bold = _ensure_pdf_fonts()
    cur_sym = "₹" if font_reg == "NotoSans" else "Rs. "

    if isinstance(invoice, dict):
        data = invoice
        stationery = letterhead_override or data.get("stationery_snapshot") or {}
    else:
        data = serialize_studio_invoice(invoice)
        stationery = letterhead_override or data.get("stationery_snapshot") or get_letterhead_config(invoice.company_id)

    accent_hex = stationery.get("accent_color") or "#fc012e"
    navy_hex = stationery.get("secondary_color") or "#1b2432"
    accent_c = colors.HexColor(accent_hex)
    navy_c = colors.HexColor(navy_hex)
    slate_c = colors.HexColor("#475569")
    border_c = colors.HexColor("#cbd5e1")
    light_bg = colors.HexColor("#f8fafc")

    pagesize = landscape(A4) if landscape_mode else A4
    w, h = pagesize
    margin = 14 * mm
    buf = io.BytesIO()
    c = pdf_canvas.Canvas(buf, pagesize=pagesize)
    c.setTitle(f"{data['invoice_number']} — {data['client_name']}")

    # 1. Center Translucent Watermark
    if stationery.get("watermark_enabled", True):
        wm_bytes = load_stationery_image_bytes(stationery.get("watermark_url") or stationery.get("logo_url"))
        _draw_soft_watermark(
            c, w, h, wm_bytes,
            float(stationery.get("watermark_opacity") or 0.08),
            int(stationery.get("watermark_diameter") or 320),
        )

    # 2. Vector Header Block (hidden if preprinted stationery mode)
    top_y = h - 15 * mm
    if not preprinted:
        # Top-right angular geometric corner accent cleanly above company details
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

        # Left Brand Lockup
        logo_bytes = load_stationery_image_bytes(stationery.get("logo_url"))
        brand_x = margin
        if logo_bytes:
            try:
                c.drawImage(ImageReader(io.BytesIO(logo_bytes)), margin, top_y - 14 * mm, width=14 * mm, height=14 * mm, preserveAspectRatio=True, mask="auto")
                brand_x = margin + 17 * mm
            except Exception:
                pass

        brand_words = (stationery.get("brand_name") or "Brand").split()
        first_word = brand_words[0] if brand_words else "BRAND"
        rest_words = " ".join(brand_words[1:])
        c.setFont(font_bold, 14)
        c.setFillColor(navy_c)
        c.drawString(brand_x, top_y - 6 * mm, first_word.upper())
        if rest_words:
            fw = c.stringWidth(first_word.upper() + " ", font_bold, 14)
            c.setFillColor(accent_c)
            c.drawString(brand_x + fw, top_y - 6 * mm, rest_words.upper())

        c.setFont(font_reg, 6.5)
        c.setFillColor(slate_c)
        c.drawString(brand_x, top_y - 11 * mm, (stationery.get("tagline") or "").upper()[:45])

        # Vertical divider & Right Company Entity Block
        div_x = margin + 88 * mm
        c.setStrokeColor(border_c)
        c.setLineWidth(0.75)
        c.line(div_x, top_y + 2 * mm, div_x, top_y - 16 * mm)

        info_x = div_x + 4 * mm
        c.setFont(font_bold, 9.5)
        c.setFillColor(navy_c)
        c.drawString(info_x, top_y - 3 * mm, (stationery.get("legal_name") or "").upper()[:48])
        c.setFont(font_reg, 7.5)
        c.setFillColor(slate_c)
        tax_ids = " | ".join(
            p for p in (
                f"CIN: {stationery['cin']}" if stationery.get("cin") else "",
                f"GSTIN: {stationery['gstin']}" if stationery.get("gstin") else "",
            ) if p
        )
        if tax_ids:
            c.drawString(info_x, top_y - 7.5 * mm, tax_ids[:65])
        c.drawString(info_x, top_y - 12 * mm, (stationery.get("address") or "")[:72])

        # Contact Strip + 3px Crimson Bar
        strip_y = top_y - 22 * mm
        contact_parts = [
            f"Ph: {stationery['phone']}" if stationery.get("phone") else "",
            f"Web: {stationery['website']}" if stationery.get("website") else "",
            f"Email: {stationery['email']}" if stationery.get("email") else "",
        ]
        contact_line = "   |   ".join(p for p in contact_parts if p)
        c.setFont(font_bold, 7.2)
        c.setFillColor(navy_c)
        c.drawString(margin, strip_y + 2 * mm, contact_line[:95])
        c.setStrokeColor(accent_c)
        c.setLineWidth(2.4)
        c.line(margin, strip_y, w - margin, strip_y)
        cursor_y = strip_y - 9 * mm
    else:
        cursor_y = h - 36 * mm

    # 3. Document Heading Row
    doc_title = DOC_TYPE_TITLES.get(data.get("doc_type") or "invoice", "TAX INVOICE")
    c.setFont(font_bold, 17)
    c.setFillColor(navy_c)
    c.drawString(margin, cursor_y, doc_title)
    c.setFont(font_bold, 12)
    c.setFillColor(accent_c)
    c.drawRightString(w - margin, cursor_y + 1 * mm, f"# {data['invoice_number']}")
    cursor_y -= 7 * mm

    # 4. Metadata Boxes (Billed To | Billing Details)
    box_w = (w - 2 * margin - 6 * mm) / 2
    box_h = 28 * mm
    box_top = cursor_y
    c.setStrokeColor(border_c)
    c.setLineWidth(0.7)
    c.setFillColor(light_bg)
    c.rect(margin, box_top - box_h, box_w, box_h, stroke=1, fill=1)
    c.rect(margin + box_w + 6 * mm, box_top - box_h, box_w, box_h, stroke=1, fill=1)

    csnap = data.get("client_snapshot") or {}
    c.setFont(font_bold, 7.5)
    c.setFillColor(accent_c)
    c.drawString(margin + 3 * mm, box_top - 4.5 * mm, "BILLED TO")
    c.setFont(font_bold, 9)
    c.setFillColor(navy_c)
    c.drawString(margin + 3 * mm, box_top - 9 * mm, (data.get("client_name") or "")[:45])
    c.setFont(font_reg, 7.8)
    c.setFillColor(slate_c)
    if csnap.get("gstin"):
        c.drawString(margin + 3 * mm, box_top - 13.5 * mm, f"GSTIN: {csnap['gstin']}")
    c.drawString(margin + 3 * mm, box_top - 18 * mm, (csnap.get("address") or "-")[:56])
    c.drawString(margin + 3 * mm, box_top - 22.5 * mm, f"Ph: {csnap.get('phone') or '-'} | Email: {csnap.get('email') or '-'}"[:58])

    rx = margin + box_w + 9 * mm
    c.setFont(font_bold, 7.5)
    c.setFillColor(accent_c)
    c.drawString(rx, box_top - 4.5 * mm, "BILLING DETAILS")
    c.setFont(font_reg, 8)
    c.setFillColor(navy_c)
    c.drawString(rx, box_top - 9.5 * mm, f"Invoice No: {data['invoice_number']}   [{data['status'].upper()}]")
    c.drawString(rx, box_top - 14 * mm, f"Issue Date: {data['issue_date']}   |   Due Date: {data['due_date'] or '-'}")
    c.drawString(rx, box_top - 18.5 * mm, f"Terms: {data.get('payment_terms', 'Due on Receipt')}")
    c.drawString(rx, box_top - 23 * mm, f"Place of Supply: {data.get('place_of_supply', '-')}")
    cursor_y = box_top - box_h - 6 * mm

    # 5. Line Items Table (4 Columns)
    styles = getSampleStyleSheet()
    cell_st = ParagraphStyle("ICell", parent=styles["Normal"], fontName=font_reg, fontSize=8.5, leading=11)
    tbl_rows = [["Description & Service Scope", "Qty", "Rate", "Amount"]]
    for item in data.get("line_items") or []:
        tbl_rows.append(
            [
                Paragraph(str(item.get("description") or ""), cell_st),
                f"{float(item.get('qty') or 0):g}",
                _format_inr_plain(item.get("rate") or 0, cur_sym),
                _format_inr_plain(item.get("amount") or 0, cur_sym),
            ]
        )
    usable_w = w - 2 * margin
    items_tbl = Table(tbl_rows, colWidths=[usable_w * 0.56, usable_w * 0.10, usable_w * 0.16, usable_w * 0.18])
    items_tbl.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, 0), font_bold),
                ("FONTSIZE", (0, 0), (-1, 0), 8),
                ("BACKGROUND", (0, 0), (-1, 0), navy_c),
                ("TEXTCOLOR", (0, 0), (-1, 0), colors.white),
                ("FONTNAME", (0, 1), (-1, -1), font_reg),
                ("FONTSIZE", (0, 1), (-1, -1), 8.5),
                ("GRID", (0, 0), (-1, -1), 0.5, border_c),
                ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("TOPPADDING", (0, 0), (-1, -1), 5),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    tw, th = items_tbl.wrapOn(c, usable_w, h)
    items_tbl.drawOn(c, margin, cursor_y - th)
    cursor_y = cursor_y - th - 6 * mm

    # 6. Bottom 2-Column Split (Bank + UPI QR Left | Totals Right)
    tot_rows = [["Subtotal", _format_inr_plain(data["subtotal_inr"], cur_sym)]]
    if data.get("discount_amount_inr", 0) > 0:
        tot_rows.append([f"Discount ({data['discount_pct']}%)", f"- {_format_inr_plain(data['discount_amount_inr'], cur_sym)}"])
    if data.get("lut_export"):
        tot_rows.append(["GST (LUT Export 0%)", _format_inr_plain(0, cur_sym)])
    elif data.get("tax_mode") == "inter_state_igst":
        tot_rows.append([f"IGST ({data['gst_rate_pct']}%)", _format_inr_plain(data["igst_inr"], cur_sym)])
    else:
        half_g = data["gst_rate_pct"] / 2
        tot_rows.append([f"CGST ({half_g:g}%)", _format_inr_plain(data["cgst_inr"], cur_sym)])
        tot_rows.append([f"SGST ({half_g:g}%)", _format_inr_plain(data["sgst_inr"], cur_sym)])
    if data.get("tds_amount_inr", 0) > 0:
        tot_rows.append([f"TDS ({data['tds_section']})", f"- {_format_inr_plain(data['tds_amount_inr'], cur_sym)}"])
    tot_rows.append(["Total Value", _format_inr_plain(data["total_amount_inr"], cur_sym)])
    if data.get("paid_amount_inr", 0) > 0:
        tot_rows.append(["Amount Paid", _format_inr_plain(data["paid_amount_inr"], cur_sym)])
    tot_rows.append(["Balance Due", _format_inr_plain(data["balance_due_inr"], cur_sym)])

    right_w = usable_w * 0.44
    tot_tbl = Table(tot_rows, colWidths=[right_w * 0.54, right_w * 0.46])
    tot_tbl.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, -2), font_reg),
                ("FONTNAME", (0, -1), (-1, -1), font_bold),
                ("FONTSIZE", (0, 0), (-1, -1), 8.2),
                ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#fff1f2")),
                ("TEXTCOLOR", (0, -1), (-1, -1), accent_c),
                ("GRID", (0, 0), (-1, -1), 0.5, border_c),
                ("ALIGN", (1, 0), (1, -1), "RIGHT"),
                ("TOPPADDING", (0, 0), (-1, -1), 4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
            ]
        )
    )
    _tw2, th2 = tot_tbl.wrapOn(c, right_w, h)
    tot_tbl.drawOn(c, w - margin - right_w, cursor_y - th2)

    # Bank Transfer Particulars + UPI QR on Left
    left_w = usable_w * 0.52
    bank_h = max(th2, 34 * mm)
    c.setStrokeColor(border_c)
    c.setFillColor(light_bg)
    c.rect(margin, cursor_y - bank_h, left_w, bank_h, stroke=1, fill=1)
    c.setFont(font_bold, 7.5)
    c.setFillColor(accent_c)
    c.drawString(margin + 3 * mm, cursor_y - 4.5 * mm, "BANK TRANSFER PARTICULARS")
    c.setFont(font_reg, 7.6)
    c.setFillColor(navy_c)
    c.drawString(margin + 3 * mm, cursor_y - 9.5 * mm, f"Bank: {stationery.get('bank_name') or '-'}")
    c.drawString(margin + 3 * mm, cursor_y - 14 * mm, f"A/C No: {stationery.get('account_number') or '-'}")
    c.drawString(margin + 3 * mm, cursor_y - 18.5 * mm, f"IFSC: {stationery.get('ifsc') or '-'}  ({stationery.get('account_type') or 'Current'})")
    c.drawString(margin + 3 * mm, cursor_y - 23 * mm, f"Beneficiary: {stationery.get('beneficiary_name') or stationery.get('legal_name') or '-'}"[:44])
    if stationery.get("upi_vpa"):
        c.drawString(margin + 3 * mm, cursor_y - 27.5 * mm, f"UPI VPA: {stationery['upi_vpa']}")
        qr_img = _build_upi_qr_reader(
            stationery["upi_vpa"],
            stationery.get("legal_name") or stationery.get("brand_name") or "Payee",
            Decimal(str(data["balance_due_inr"] or data["total_amount_inr"])),
            data["invoice_number"],
        )
        if qr_img:
            c.drawImage(qr_img, margin + left_w - 24 * mm, cursor_y - 26 * mm, width=21 * mm, height=21 * mm, preserveAspectRatio=True)

    cursor_y = cursor_y - bank_h - 6 * mm

    # 7. Amount in Words Box
    c.setStrokeColor(border_c)
    c.setFillColor(light_bg)
    c.rect(margin, cursor_y - 9 * mm, usable_w, 9 * mm, stroke=1, fill=1)
    c.setFont(font_bold, 7.8)
    c.setFillColor(navy_c)
    c.drawString(margin + 3 * mm, cursor_y - 5.8 * mm, f"Amount in Words: {data['amount_in_words']}"[:105])
    cursor_y -= 15 * mm

    if data.get("notes"):
        c.setFont(font_reg, 7.6)
        c.setFillColor(slate_c)
        c.drawString(margin, cursor_y, f"Remarks: {data['notes']}"[:115])

    # Signatory Block above Footer
    sig_y = 24 * mm
    c.setFont(font_reg, 7.5)
    c.setFillColor(slate_c)
    c.drawString(margin, sig_y, "This is a system-generated document on official company stationery.")
    c.setFont(font_bold, 8.2)
    c.setFillColor(navy_c)
    c.drawRightString(w - margin, sig_y + 4 * mm, f"For {stationery.get('legal_name') or ''}"[:48])
    c.setFont(font_reg, 7.5)
    sig_line = f"{stationery.get('signatory_name') or 'Authorized Signatory'} ({stationery.get('signatory_designation') or 'Signatory'})"
    c.drawRightString(w - margin, sig_y, sig_line[:52])

    # 8. Bottom Angled Footer Banner (hidden in preprinted mode)
    if not preprinted:
        fh = 12 * mm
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
        c.setFont(font_bold, 7.5)
        c.setFillColor(colors.white)
        c.drawCentredString(w / 2, 4.2 * mm, (stationery.get("footer_tagline") or "PEOPLE | NETWORKS | POSSIBILITIES").upper()[:90])

    c.showPage()
    c.save()
    return buf.getvalue()
