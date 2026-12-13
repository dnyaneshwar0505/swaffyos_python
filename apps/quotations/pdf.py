"""Official Quotation PDF renderer using ReportLab + bundled NotoSans + SSRF-safe logo fetch."""
from __future__ import annotations

import io
import ipaddress
import socket
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from django.conf import settings
from reportlab.lib import colors
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

MAX_LOGO_BYTES = 512 * 1024
LOGO_FETCH_TIMEOUT_S = 3.0

_FONTS_REGISTERED = False


def _ensure_fonts_registered() -> tuple[str, str]:
    global _FONTS_REGISTERED
    fonts_dir = Path(getattr(settings, "SWAFFY_PDF_FONTS_DIR", ""))
    reg_path = fonts_dir / "NotoSans-Regular.ttf"
    bold_path = fonts_dir / "NotoSans-Bold.ttf"

    if not _FONTS_REGISTERED and reg_path.is_file() and bold_path.is_file():
        pdfmetrics.registerFont(TTFont("NotoSans", str(reg_path)))
        pdfmetrics.registerFont(TTFont("NotoSans-Bold", str(bold_path)))
        _FONTS_REGISTERED = True

    if _FONTS_REGISTERED:
        return "NotoSans", "NotoSans-Bold"
    return "Helvetica", "Helvetica-Bold"


def is_safe_public_https_url(raw_url: str | None) -> bool:
    """Validate an HTTPS URL and block private/loopback/link-local DNS targets (SSRF guard)."""
    if not raw_url or not raw_url.startswith("https://"):
        return False
    parsed = urlparse(raw_url)
    host = parsed.hostname
    if not host:
        return False
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        ip_str = info[4][0]
        try:
            ip_obj = ipaddress.ip_address(ip_str)
        except ValueError:
            return False
        if not ip_obj.is_global:
            return False
    return True


def fetch_safe_logo_bytes(logo_url: str | None) -> bytes | None:
    if not is_safe_public_https_url(logo_url):
        return None
    try:
        with httpx.Client(timeout=LOGO_FETCH_TIMEOUT_S, follow_redirects=False) as client:
            resp = client.get(logo_url)  # type: ignore[arg-type]
            if resp.status_code != 200:
                return None
            content_type = (resp.headers.get("content-type") or "").split(";")[0].strip().lower()
            if content_type not in {"image/png", "image/jpeg"}:
                return None
            if len(resp.content) == 0 or len(resp.content) > MAX_LOGO_BYTES:
                return None
            return resp.content
    except httpx.HTTPError:
        return None


def render_official_quotation_pdf_bytes(snapshot: dict[str, Any]) -> bytes:
    """Render an immutable A4 PDF buffer strictly from a frozen quotation snapshot."""
    font_reg, font_bold = _ensure_fonts_registered()
    buffer = io.BytesIO()
    doc = SimpleDocTemplate(
        buffer,
        pagesize=A4,
        leftMargin=14 * mm,
        rightMargin=14 * mm,
        topMargin=14 * mm,
        bottomMargin=14 * mm,
        title=f"{snapshot['quotationNumber']} R{snapshot['revisionNumber']}",
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "SwaffyTitle",
        parent=styles["Heading1"],
        fontName=font_bold,
        fontSize=15,
        leading=19,
        textColor=colors.HexColor("#0F172A"),
    )
    h2_style = ParagraphStyle(
        "SwaffyH2",
        parent=styles["Heading2"],
        fontName=font_bold,
        fontSize=10.5,
        leading=14,
        textColor=colors.HexColor("#1E293B"),
        spaceBefore=8,
        spaceAfter=4,
    )
    body_style = ParagraphStyle(
        "SwaffyBody",
        parent=styles["Normal"],
        fontName=font_reg,
        fontSize=9,
        leading=12.5,
        textColor=colors.HexColor("#334155"),
    )

    company = snapshot.get("company") or {}
    customer = snapshot.get("customer") or {}
    fin = snapshot.get("financials") or {}

    elements: list[Any] = [
        Paragraph(
            f"{company.get('legalName') or 'Solar EPC Quotation'}",
            title_style,
        ),
        Paragraph(
            f"Quotation: <b>{snapshot['quotationNumber']}</b> (Rev {snapshot['revisionNumber']}) "
            f"| Segment: <b>{snapshot['segment'].title()}</b> "
            f"| System: <b>{snapshot['systemCapacityKw']} kW</b>",
            body_style,
        ),
        Spacer(1, 6),
        Paragraph(
            f"Prepared for: <b>{customer.get('name', '')}</b> "
            f"{'(' + customer.get('phone', '') + ')' if customer.get('phone') else ''}"
            f"{' | ' + customer.get('address', '') if customer.get('address') else ''}",
            body_style,
        ),
        Spacer(1, 8),
    ]

    # Line items table
    elements.append(Paragraph("System Equipment & Line Items", h2_style))
    item_rows = [["Item", "HSN", "Qty", "Rate (INR)", "GST %", "Total (INR)"]]
    for item in snapshot.get("lineItems", []):
        item_rows.append(
            [
                item.get("item_name", ""),
                item.get("hsn_code", "-") or "-",
                str(item.get("quantity", "0")),
                str(item.get("unit_price_inr", "0.00")),
                str(item.get("gst_rate_pct", "0")) + "%",
                str(item.get("line_total_inr", "0.00")),
            ]
        )
    if len(item_rows) == 1:
        item_rows.append(["No line items", "-", "-", "-", "-", "0.00"])

    item_table = Table(item_rows, colWidths=[66 * mm, 20 * mm, 16 * mm, 28 * mm, 18 * mm, 32 * mm])
    item_table.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, 0), font_bold),
                ("FONTNAME", (0, 1), (-1, -1), font_reg),
                ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F1F5F9")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                ("ALIGN", (2, 0), (-1, -1), "RIGHT"),
                ("PADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    elements.append(item_table)

    # Custom charges if present
    charges = snapshot.get("customCharges") or []
    if charges:
        elements.append(Paragraph("Installation & Additional Services", h2_style))
        c_rows = [["Service / Charge", "Amount (INR)", "GST %", "Total (INR)"]]
        for ch in charges:
            c_rows.append(
                [
                    ch.get("label", ""),
                    str(ch.get("amount_inr", "0.00")),
                    str(ch.get("gst_rate_pct", "0")) + "%",
                    str(ch.get("total_amount_inr", "0.00")),
                ]
            )
        c_table = Table(c_rows, colWidths=[96 * mm, 30 * mm, 22 * mm, 32 * mm])
        c_table.setStyle(
            TableStyle(
                [
                    ("FONTNAME", (0, 0), (-1, 0), font_bold),
                    ("FONTNAME", (0, 1), (-1, -1), font_reg),
                    ("FONTSIZE", (0, 0), (-1, -1), 8.5),
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#F1F5F9")),
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                    ("ALIGN", (1, 0), (-1, -1), "RIGHT"),
                    ("PADDING", (0, 0), (-1, -1), 5),
                ]
            )
        )
        elements.append(c_table)

    elements.append(Paragraph("Commercial Summary", h2_style))
    summary_rows = [
        ["Subtotal (Pre-Tax)", f"INR {fin.get('subtotalInr', '0.00')}"],
        ["Discount", f"INR {fin.get('discountInr', '0.00')}"],
        ["Taxable Value", f"INR {fin.get('taxableAmountInr', '0.00')}"],
        ["Total GST", f"INR {fin.get('totalTaxInr', '0.00')}"],
        ["Grand Total", f"INR {fin.get('grandTotalInr', '0.00')}"],
        ["Indicative Subsidy", f"INR {fin.get('subsidyInr', '0.00')}"],
        ["Net Customer Payable", f"INR {fin.get('netCustomerPayableInr', '0.00')}"],
    ]
    sum_table = Table(summary_rows, colWidths=[120 * mm, 60 * mm])
    sum_table.setStyle(
        TableStyle(
            [
                ("FONTNAME", (0, 0), (-1, -2), font_reg),
                ("FONTNAME", (0, -1), (-1, -1), font_bold),
                ("FONTSIZE", (0, 0), (-1, -1), 9),
                ("BACKGROUND", (0, -1), (-1, -1), colors.HexColor("#ECFDF5")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
                ("ALIGN", (1, 0), (1, -1), "RIGHT"),
                ("PADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    elements.append(sum_table)

    if snapshot.get("termsAndConditions"):
        elements.append(Paragraph("Terms & Conditions", h2_style))
        elements.append(Paragraph(str(snapshot["termsAndConditions"]).replace("\n", "<br/>"), body_style))

    doc.build(elements)
    return buffer.getvalue()
