"""Quotation pricing, GST tax math, snapshot sanitization, and canonical hashing."""
from __future__ import annotations

import hashlib
import json
import re
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS = frozenset(
    {
        "purchasecost",
        "purchasecostinr",
        "purchaseprice",
        "costprice",
        "unitcost",
        "unitcostinr",
        "costperunit",
        "buyingprice",
        "suppliercost",
        "suppliercostinr",
        "supplierprice",
        "vendorcost",
        "profit",
        "profitpct",
        "profitinr",
        "margin",
        "marginpct",
        "netmargin",
        "netmarginpct",
        "grossmargin",
        "grossmarginpct",
        "grossmargininr",
        "markup",
        "markuppct",
        "grossprofit",
        "grossprofitinr",
        "grossprofitpct",
        "pan",
        "pannumber",
        "companypan",
        "companypannumber",
        "bankaccount",
        "bankaccountnumber",
        "accountnumber",
        "bankifsc",
        "bankifsccode",
        "companyifsc",
        "ifsc",
        "ifscode",
        "ifsccode",
        "bankaccountholdername",
        "bankname",
        "bankbranch",
        "internalnotes",
        "internalreviewnotes",
        "internalpricingnotes",
    }
)

TWO_DP = Decimal("0.01")


def round_inr(val: Decimal) -> Decimal:
    return val.quantize(TWO_DP, rounding=ROUND_HALF_UP)


def normalize_snapshot_key(key: str) -> str:
    return re.sub(r"[\s_-]+", "", key.lower())


def has_forbidden_snapshot_key(payload: Any) -> bool:
    if isinstance(payload, list):
        return any(has_forbidden_snapshot_key(item) for item in payload)
    if isinstance(payload, dict):
        for k, v in payload.items():
            if normalize_snapshot_key(str(k)) in FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS:
                return True
            if has_forbidden_snapshot_key(v):
                return True
    return False


def sanitize_json_snapshot(payload: Any) -> Any:
    if payload is None or isinstance(payload, (str, bool, int)):
        return payload
    if isinstance(payload, float):
        return payload
    if isinstance(payload, Decimal):
        return str(payload)
    if isinstance(payload, list):
        return [sanitize_json_snapshot(item) for item in payload]
    if isinstance(payload, dict):
        out: dict[str, Any] = {}
        for k, v in payload.items():
            if v is None:
                continue
            if normalize_snapshot_key(str(k)) in FORBIDDEN_NORMALIZED_SNAPSHOT_KEYS:
                continue
            out[str(k)] = sanitize_json_snapshot(v)
        return out
    return str(payload)


def compute_line_item_totals(
    *, quantity: Decimal, unit_price_inr: Decimal, gst_rate_pct: Decimal
) -> tuple[Decimal, Decimal, Decimal]:
    taxable = round_inr(max(Decimal("0"), quantity) * max(Decimal("0"), unit_price_inr))
    tax = round_inr(taxable * max(Decimal("0"), gst_rate_pct) / Decimal("100"))
    return taxable, tax, taxable + tax


def compute_custom_charge_totals(
    *, amount_inr: Decimal, gst_rate_pct: Decimal
) -> tuple[Decimal, Decimal]:
    amt = round_inr(max(Decimal("0"), amount_inr))
    tax = round_inr(amt * max(Decimal("0"), gst_rate_pct) / Decimal("100"))
    return tax, amt + tax


def recalculate_quotation_totals(quotation) -> None:
    """Recompute subtotal, discount-adjusted GST split, grand total, and net payable."""
    items = list(quotation.line_items.all())
    charges = list(quotation.custom_charges.all())

    raw_taxable = sum((i.taxable_amount_inr for i in items), Decimal("0.00")) + sum(
        (c.amount_inr for c in charges), Decimal("0.00")
    )
    raw_tax = sum((i.tax_amount_inr for i in items), Decimal("0.00")) + sum(
        (c.tax_amount_inr for c in charges), Decimal("0.00")
    )

    discount = min(raw_taxable, max(Decimal("0.00"), quotation.discount_inr))
    taxable_after_discount = max(Decimal("0.00"), raw_taxable - discount)

    if raw_taxable > 0 and discount > 0:
        ratio = taxable_after_discount / raw_taxable
        total_tax = round_inr(raw_tax * ratio)
    else:
        total_tax = round_inr(raw_tax)

    if quotation.tax_mode == "inter_state_igst":
        cgst = Decimal("0.00")
        sgst = Decimal("0.00")
        igst = total_tax
    else:
        cgst = round_inr(total_tax / Decimal("2"))
        sgst = total_tax - cgst
        igst = Decimal("0.00")

    grand_total = taxable_after_discount + total_tax
    subsidy = min(grand_total, max(Decimal("0.00"), quotation.subsidy_inr))
    net_payable = max(Decimal("0.00"), grand_total - subsidy)

    quotation.subtotal_inr = round_inr(raw_taxable)
    quotation.discount_inr = round_inr(discount)
    quotation.taxable_amount_inr = round_inr(taxable_after_discount)
    quotation.cgst_inr = cgst
    quotation.sgst_inr = sgst
    quotation.igst_inr = igst
    quotation.total_tax_inr = total_tax
    quotation.grand_total_inr = round_inr(grand_total)
    quotation.net_customer_payable_inr = round_inr(net_payable)
    quotation.save(
        update_fields=[
            "subtotal_inr",
            "discount_inr",
            "taxable_amount_inr",
            "cgst_inr",
            "sgst_inr",
            "igst_inr",
            "total_tax_inr",
            "grand_total_inr",
            "net_customer_payable_inr",
            "updated_at",
        ]
    )


def build_official_pdf_snapshot(quotation) -> dict[str, Any]:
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
        for i in quotation.line_items.order_by("display_order", "id")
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
        for c in quotation.custom_charges.order_by("display_order", "id")
    ]
    milestones = [
        {
            "label": m.label,
            "percentage": str(m.percentage),
            "amount_inr": str(m.amount_inr),
        }
        for m in quotation.payment_milestones.order_by("display_order", "id")
    ]
    payload = {
        "templateVersion": "py-v1",
        "quotationId": str(quotation.id),
        "quotationNumber": quotation.quotation_number,
        "revisionNumber": quotation.revision_number,
        "status": quotation.status,
        "segment": quotation.segment,
        "taxMode": quotation.tax_mode,
        "title": quotation.title,
        "validUntil": quotation.valid_until.isoformat() if quotation.valid_until else None,
        "systemCapacityKw": str(quotation.system_capacity_kw),
        "customer": {
            "name": quotation.customer_name,
            "phone": quotation.customer_phone,
            "email": quotation.customer_email,
            "address": quotation.customer_address,
            "gstin": quotation.customer_gstin,
        },
        "company": sanitize_json_snapshot(quotation.company_snapshot),
        "financials": {
            "subtotalInr": str(quotation.subtotal_inr),
            "discountInr": str(quotation.discount_inr),
            "taxableAmountInr": str(quotation.taxable_amount_inr),
            "cgstInr": str(quotation.cgst_inr),
            "sgstInr": str(quotation.sgst_inr),
            "igstInr": str(quotation.igst_inr),
            "totalTaxInr": str(quotation.total_tax_inr),
            "grandTotalInr": str(quotation.grand_total_inr),
            "subsidyInr": str(quotation.subsidy_inr),
            "netCustomerPayableInr": str(quotation.net_customer_payable_inr),
        },
        "lineItems": items,
        "customCharges": charges,
        "paymentMilestones": milestones,
        "customerNotes": quotation.customer_notes,
        "termsAndConditions": quotation.terms_and_conditions,
    }
    if has_forbidden_snapshot_key(payload):
        raise ValueError("Forbidden confidential field detected in quotation PDF snapshot.")
    return payload


def compute_canonical_snapshot_hash(snapshot: dict[str, Any]) -> str:
    canonical = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compute_sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
