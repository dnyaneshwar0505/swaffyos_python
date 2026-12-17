"""Universal Letterhead Configuration, Branding Presets, Asset Uploads, and Audit Logging."""
from __future__ import annotations

import io
import re
import uuid
import xml.etree.ElementTree as ET
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any

from flask import current_app

from ..db_utils import portable_atomic
from ..extensions import db
from ..models import (
    AuditLog,
    BrandingPreset,
    Company,
    CompanyBusinessProfile,
    CompanyFinancialProfile,
    Quotation,
    SystemSetting,
    User,
)
from ..security import WorkspaceAuthorizationContext, require_active_workspace_permission
from ..validators import GSTIN_PATTERN, IFSC_PATTERN, PAN_PATTERN, parse_uuid
from .quote_svc import fetch_safe_logo_bytes, sanitize_json_snapshot

LETTERHEAD_SETTING_KEY = "letterhead_config"
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
TWO_DP = Decimal("0.01")


class LetterheadServiceError(Exception):
    pass


def record_audit_log(
    *,
    company_id: uuid.UUID | str,
    actor: User | None,
    entity_type: str,
    entity_id: str,
    action: str,
    summary: str,
    details: dict[str, Any] | None = None,
    ip_address: str = "",
) -> None:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    db.session.add(
        AuditLog(
            company_id=cid,
            actor_user_id=actor.id if actor else None,
            actor_email=(actor.email if actor else "")[:320],
            entity_type=entity_type[:40],
            entity_id=str(entity_id)[:64],
            action=action[:32],
            summary=summary[:240],
            details=details or {},
            ip_address=(ip_address or "")[:64],
        )
    )


def _int_to_words_indian(n: int) -> str:
    if n == 0:
        return "Zero"
    ones = [
        "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
        "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
        "Seventeen", "Eighteen", "Nineteen",
    ]
    tens = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"]

    def _two_digits(num: int) -> str:
        if num < 20:
            return ones[num]
        return f"{tens[num // 10]} {ones[num % 10]}".strip()

    def _three_digits(num: int) -> str:
        if num < 100:
            return _two_digits(num)
        rem = num % 100
        return f"{ones[num // 100]} Hundred" + (f" {_two_digits(rem)}" if rem else "")

    parts: list[str] = []
    crore, rem = divmod(n, 10_000_000)
    if crore:
        parts.append(f"{_int_to_words_indian(crore)} Crore")
    lakh, rem = divmod(rem, 100_000)
    if lakh:
        parts.append(f"{_two_digits(lakh)} Lakh")
    thousand, rem = divmod(rem, 1000)
    if thousand:
        parts.append(f"{_two_digits(thousand)} Thousand")
    if rem:
        parts.append(_three_digits(rem))
    return " ".join(p for p in parts if p).strip()


def amount_in_words_inr(amount: Decimal | float | int | str) -> str:
    try:
        dec = abs(Decimal(str(amount or 0)).quantize(TWO_DP, rounding=ROUND_HALF_UP))
    except (InvalidOperation, ValueError):
        dec = Decimal("0.00")
    rupees = int(dec)
    paise = int(((dec - rupees) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    r_words = _int_to_words_indian(rupees)
    if paise > 0:
        p_words = _int_to_words_indian(paise)
        return f"{r_words} Rupees and {p_words} Paise Only"
    return f"{r_words} Rupees Only"


def default_letterhead_config(company_id: uuid.UUID | str) -> dict[str, Any]:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    comp = db.session.get(Company, cid)
    bp = db.session.get(CompanyBusinessProfile, cid)
    fp = db.session.get(CompanyFinancialProfile, cid)

    legal_name = (bp.legal_name if bp and bp.legal_name else (comp.name if comp else "Your Legal Entity Pvt. Ltd."))
    brand_name = (comp.name if comp and comp.name else legal_name)
    addr_parts = [p for p in (bp.registered_address if bp else None, bp.city if bp else None, bp.state if bp else None, bp.pin_code if bp else None) if p]
    if not addr_parts and comp:
        addr_parts = [p for p in (comp.city, comp.state) if p]

    return {
        "brand_name": brand_name,
        "legal_name": legal_name,
        "tagline": "ENGINEERED ENERGY SYSTEMS",
        "cin": "",
        "gstin": (bp.gstin if bp and bp.gstin else ""),
        "pan": (fp.pan if fp and fp.pan else ""),
        "state_code": "27-MH",
        "address": ", ".join(addr_parts),
        "phone": (bp.contact_phone if bp and bp.contact_phone else (comp.contact_phone if comp else "")),
        "support_phone": "",
        "website": "",
        "email": (bp.contact_email if bp and bp.contact_email else (comp.contact_email if comp else "")),
        "footer_tagline": "PEOPLE | NETWORKS | POSSIBILITIES",
        "logo_url": (bp.logo_url if bp and bp.logo_url else (comp.logo_url if comp and comp.logo_url else "")),
        "watermark_url": (bp.logo_url if bp and bp.logo_url else ""),
        "watermark_enabled": True,
        "watermark_opacity": 0.08,
        "watermark_diameter": 320,
        "bank_name": (fp.bank_name if fp and fp.bank_name else ""),
        "bank_branch": (fp.bank_branch if fp and fp.bank_branch else ""),
        "beneficiary_name": (fp.bank_account_holder_name if fp and fp.bank_account_holder_name else legal_name),
        "account_number": (fp.bank_account_number if fp and fp.bank_account_number else ""),
        "ifsc": (fp.bank_ifsc_code if fp and fp.bank_ifsc_code else ""),
        "account_type": "Current",
        "upi_vpa": "",
        "signatory_name": (bp.signatory_name if bp and bp.signatory_name else ""),
        "signatory_designation": (bp.signatory_designation if bp and bp.signatory_designation else "Authorized Signatory"),
        "accent_color": (bp.primary_color if bp and bp.primary_color else (comp.primary_color if comp and comp.primary_color else "#0085fe")),
        "secondary_color": "#1b2432",
    }


def sanitize_stationery_payload(data: dict[str, Any], base: dict[str, Any], company_id: str) -> dict[str, Any]:
    out = dict(base)

    def _str(key: str, max_len: int = 200, upper: bool = False) -> str:
        val = str(data.get(key, out.get(key, "")) or "").strip()[:max_len]
        return val.upper() if upper else val

    gstin = _str("gstin", 15, upper=True)
    if gstin and not GSTIN_PATTERN.match(gstin):
        raise LetterheadServiceError("Enter a valid 15-character GSTIN.")
    pan = _str("pan", 10, upper=True)
    if pan and not PAN_PATTERN.match(pan):
        raise LetterheadServiceError("Enter a valid 10-character PAN.")
    ifsc = _str("ifsc", 11, upper=True)
    if ifsc and not IFSC_PATTERN.match(ifsc):
        raise LetterheadServiceError("Enter a valid 11-character bank IFSC code.")

    for img_key in ("logo_url", "watermark_url"):
        if img_key in data:
            raw_img = str(data.get(img_key) or "").strip()[:500]
            if raw_img and not (
                raw_img.startswith("https://")
                or raw_img.startswith(f"/static/uploads/stationery/{company_id}/")
                or raw_img.startswith(f"/static/uploads/logos/{company_id}/")
            ):
                raise LetterheadServiceError("Image URL must be a valid HTTPS URL or uploaded workspace stationery file.")
            out[img_key] = raw_img

    accent = _str("accent_color", 7) or "#0085fe"
    secondary = _str("secondary_color", 7) or "#1b2432"
    out["accent_color"] = accent if HEX_COLOR_RE.match(accent) else "#0085fe"
    out["secondary_color"] = secondary if HEX_COLOR_RE.match(secondary) else "#1b2432"

    try:
        opacity = float(data.get("watermark_opacity", out.get("watermark_opacity", 0.08)))
    except (TypeError, ValueError):
        opacity = 0.08
    out["watermark_opacity"] = round(max(0.02, min(0.30, opacity)), 2)

    try:
        diameter = int(data.get("watermark_diameter", out.get("watermark_diameter", 320)))
    except (TypeError, ValueError):
        diameter = 320
    out["watermark_diameter"] = max(140, min(560, diameter))

    wm_raw = data.get("watermark_enabled", out.get("watermark_enabled", True))
    out["watermark_enabled"] = wm_raw if isinstance(wm_raw, bool) else str(wm_raw).lower() in ("1", "true", "on", "yes")

    out.update(
        {
            "brand_name": _str("brand_name", 160) or out.get("brand_name") or "Brand Name",
            "legal_name": _str("legal_name", 160) or out.get("legal_name") or "Legal Entity Pvt. Ltd.",
            "tagline": _str("tagline", 200),
            "cin": _str("cin", 32, upper=True),
            "gstin": gstin,
            "pan": pan,
            "state_code": _str("state_code", 16) or "27-MH",
            "address": _str("address", 400),
            "phone": _str("phone", 40),
            "support_phone": _str("support_phone", 40),
            "website": _str("website", 254),
            "email": _str("email", 254),
            "footer_tagline": _str("footer_tagline", 200) or "PEOPLE | NETWORKS | POSSIBILITIES",
            "bank_name": _str("bank_name", 120),
            "bank_branch": _str("bank_branch", 120),
            "beneficiary_name": _str("beneficiary_name", 160),
            "account_number": _str("account_number", 32),
            "ifsc": ifsc,
            "account_type": _str("account_type", 32) or "Current",
            "upi_vpa": _str("upi_vpa", 120),
            "signatory_name": _str("signatory_name", 120),
            "signatory_designation": _str("signatory_designation", 120) or "Authorized Signatory",
        }
    )
    return out


def get_letterhead_config(company_id: uuid.UUID | str) -> dict[str, Any]:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    defaults = default_letterhead_config(cid)
    row = db.session.query(SystemSetting).filter_by(company_id=cid, setting_key=LETTERHEAD_SETTING_KEY).first()
    if not row or not isinstance(row.setting_value, dict):
        return defaults
    merged = {**defaults, **row.setting_value}
    return merged


def save_letterhead_config(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict[str, Any],
    ip_address: str = "",
) -> dict[str, Any]:
    require_active_workspace_permission(ctx, "company:manage_settings")
    cid = uuid.UUID(ctx.company_id)
    current = get_letterhead_config(cid)
    cleaned = sanitize_stationery_payload(data, current, ctx.company_id)

    with portable_atomic():
        row = db.session.query(SystemSetting).filter_by(company_id=cid, setting_key=LETTERHEAD_SETTING_KEY).first()
        if not row:
            row = SystemSetting(company_id=cid, setting_key=LETTERHEAD_SETTING_KEY, setting_value=cleaned, updated_by_id=actor.id)
            db.session.add(row)
        else:
            row.setting_value = cleaned
            row.updated_by_id = actor.id

        # Synchronize shared company/business/financial profiles, default preset, and draft quotations
        comp = db.session.get(Company, cid)
        bp = db.session.get(CompanyBusinessProfile, cid)
        fp = db.session.get(CompanyFinancialProfile, cid)
        if not bp and comp:
            bp = CompanyBusinessProfile(company_id=cid, legal_name=cleaned["legal_name"])
            db.session.add(bp)
        if bp:
            bp.legal_name = cleaned["legal_name"]
            bp.gstin = cleaned["gstin"] or None
            bp.registered_address = cleaned["address"] or None
            bp.contact_email = cleaned["email"] or None
            bp.contact_phone = cleaned["phone"] or None
            bp.signatory_name = cleaned["signatory_name"] or None
            bp.signatory_designation = cleaned["signatory_designation"] or None
            bp.logo_url = cleaned.get("logo_url") or None
            bp.primary_color = cleaned["accent_color"]
        if fp:
            fp.pan = cleaned["pan"] or None
            fp.bank_name = cleaned["bank_name"] or None
            fp.bank_branch = cleaned["bank_branch"] or None
            fp.bank_account_holder_name = cleaned["beneficiary_name"] or None
            fp.bank_account_number = cleaned["account_number"] or None
            fp.bank_ifsc_code = cleaned["ifsc"] or None
        if comp:
            comp.logo_url = cleaned.get("logo_url") or None

        default_preset = db.session.query(BrandingPreset).filter_by(company_id=cid, is_default=True).first()
        if default_preset:
            for field in (
                "brand_name", "legal_name", "tagline", "cin", "gstin", "pan", "state_code",
                "address", "phone", "support_phone", "website", "email", "footer_tagline",
                "logo_url", "watermark_url", "bank_name", "bank_branch", "beneficiary_name",
                "account_number", "ifsc", "account_type", "upi_vpa", "signatory_name",
                "signatory_designation", "accent_color", "secondary_color",
            ):
                setattr(default_preset, field, cleaned[field])
            default_preset.watermark_enabled = bool(cleaned["watermark_enabled"])
            default_preset.watermark_opacity = Decimal(str(cleaned["watermark_opacity"]))
            default_preset.watermark_diameter = int(cleaned["watermark_diameter"])

        # Propagate letterhead identity to editable draft & in_review quotations
        draft_quotes = db.session.query(Quotation).filter(
            Quotation.company_id == cid, Quotation.status.in_(["draft", "in_review"])
        ).all()
        for dq in draft_quotes:
            snap = dict(dq.company_snapshot or {})
            snap.update(
                {
                    "legalName": cleaned["legal_name"],
                    "gstin": cleaned["gstin"] or None,
                    "registeredAddress": cleaned["address"] or snap.get("registeredAddress"),
                    "contactEmail": cleaned["email"] or None,
                    "contactPhone": cleaned["phone"] or None,
                    "signatoryName": cleaned["signatory_name"] or None,
                    "signatoryDesignation": cleaned["signatory_designation"] or None,
                    "logoUrl": cleaned.get("logo_url") or None,
                    "primaryColor": cleaned["accent_color"],
                }
            )
            dq.company_snapshot = sanitize_json_snapshot(snap)

        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="letterhead",
            entity_id=LETTERHEAD_SETTING_KEY,
            action="config_update",
            summary=f"Updated universal letterhead configuration for {cleaned['legal_name']}",
            details={"accent_color": cleaned["accent_color"], "gstin": cleaned["gstin"]},
            ip_address=ip_address,
        )
    return cleaned


def reset_letterhead_config(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    ip_address: str = "",
) -> dict[str, Any]:
    require_active_workspace_permission(ctx, "company:manage_settings")
    cid = uuid.UUID(ctx.company_id)
    with portable_atomic():
        db.session.query(SystemSetting).filter_by(company_id=cid, setting_key=LETTERHEAD_SETTING_KEY).delete()
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="letterhead",
            entity_id=LETTERHEAD_SETTING_KEY,
            action="config_reset",
            summary="Reset universal letterhead settings to workspace defaults",
            ip_address=ip_address,
        )
    return default_letterhead_config(cid)


def serialize_branding_preset(p: BrandingPreset) -> dict[str, Any]:
    return {
        "id": str(p.id),
        "preset_name": p.preset_name,
        "is_default": p.is_default,
        "brand_name": p.brand_name,
        "legal_name": p.legal_name,
        "tagline": p.tagline,
        "cin": p.cin,
        "gstin": p.gstin,
        "pan": p.pan,
        "state_code": p.state_code,
        "address": p.address,
        "phone": p.phone,
        "support_phone": p.support_phone,
        "website": p.website,
        "email": p.email,
        "footer_tagline": p.footer_tagline,
        "logo_url": p.logo_url,
        "watermark_url": p.watermark_url,
        "watermark_enabled": p.watermark_enabled,
        "watermark_opacity": float(p.watermark_opacity or 0.08),
        "watermark_diameter": int(p.watermark_diameter or 320),
        "bank_name": p.bank_name,
        "bank_branch": p.bank_branch,
        "beneficiary_name": p.beneficiary_name,
        "account_number": p.account_number,
        "ifsc": p.ifsc,
        "account_type": p.account_type,
        "upi_vpa": p.upi_vpa,
        "signatory_name": p.signatory_name,
        "signatory_designation": p.signatory_designation,
        "accent_color": p.accent_color,
        "secondary_color": p.secondary_color,
    }


def list_branding_presets(company_id: uuid.UUID | str) -> list[BrandingPreset]:
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    presets = (
        db.session.query(BrandingPreset)
        .filter_by(company_id=cid)
        .order_by(BrandingPreset.is_default.desc(), BrandingPreset.created_at.asc())
        .all()
    )
    if not presets:
        cfg = get_letterhead_config(cid)
        with portable_atomic():
            default_p = BrandingPreset(
                company_id=cid,
                preset_name=f"{cfg['brand_name']} (Primary)",
                is_default=True,
                brand_name=cfg["brand_name"],
                legal_name=cfg["legal_name"],
                tagline=cfg["tagline"],
                cin=cfg["cin"],
                gstin=cfg["gstin"],
                pan=cfg["pan"],
                state_code=cfg["state_code"],
                address=cfg["address"],
                phone=cfg["phone"],
                support_phone=cfg["support_phone"],
                website=cfg["website"],
                email=cfg["email"],
                footer_tagline=cfg["footer_tagline"],
                logo_url=cfg["logo_url"],
                watermark_url=cfg["watermark_url"],
                watermark_enabled=bool(cfg["watermark_enabled"]),
                watermark_opacity=Decimal(str(cfg["watermark_opacity"])),
                watermark_diameter=int(cfg["watermark_diameter"]),
                bank_name=cfg["bank_name"],
                bank_branch=cfg["bank_branch"],
                beneficiary_name=cfg["beneficiary_name"],
                account_number=cfg["account_number"],
                ifsc=cfg["ifsc"],
                account_type=cfg["account_type"],
                upi_vpa=cfg["upi_vpa"],
                signatory_name=cfg["signatory_name"],
                signatory_designation=cfg["signatory_designation"],
                accent_color=cfg["accent_color"],
                secondary_color=cfg["secondary_color"],
            )
            db.session.add(default_p)
        presets = [default_p]
    return presets


def save_branding_preset(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    data: dict[str, Any],
    preset_id: str | None = None,
    ip_address: str = "",
) -> BrandingPreset:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    preset_name = (data.get("preset_name") or "").strip()[:120]
    if not preset_name:
        raise LetterheadServiceError("Preset name is required.")

    base_cfg = get_letterhead_config(cid)
    pid = parse_uuid(preset_id) if preset_id else None
    existing = db.session.query(BrandingPreset).filter_by(id=pid, company_id=cid).first() if pid else None
    if preset_id and not existing:
        raise LetterheadServiceError("Branding preset not found.")
    if existing:
        base_cfg = serialize_branding_preset(existing)

    cleaned = sanitize_stationery_payload(data, base_cfg, ctx.company_id)
    make_default = bool(data.get("is_default"))

    with portable_atomic():
        if make_default:
            db.session.query(BrandingPreset).filter_by(company_id=cid).update({"is_default": False})

        target = existing or BrandingPreset(company_id=cid, created_by_id=actor.id, preset_name=preset_name)
        target.preset_name = preset_name
        target.is_default = make_default or (not existing and db.session.query(BrandingPreset).filter_by(company_id=cid).count() == 0)
        for field in (
            "brand_name", "legal_name", "tagline", "cin", "gstin", "pan", "state_code",
            "address", "phone", "support_phone", "website", "email", "footer_tagline",
            "logo_url", "watermark_url", "bank_name", "bank_branch", "beneficiary_name",
            "account_number", "ifsc", "account_type", "upi_vpa", "signatory_name",
            "signatory_designation", "accent_color", "secondary_color",
        ):
            setattr(target, field, cleaned[field])
        target.watermark_enabled = bool(cleaned["watermark_enabled"])
        target.watermark_opacity = Decimal(str(cleaned["watermark_opacity"]))
        target.watermark_diameter = int(cleaned["watermark_diameter"])
        if not existing:
            db.session.add(target)
            db.session.flush()

        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="branding_preset",
            entity_id=str(target.id),
            action="update" if existing else "create",
            summary=f"{'Updated' if existing else 'Created'} branding preset '{target.preset_name}'",
            ip_address=ip_address,
        )
    return target


def set_default_branding_preset(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    preset_id: str,
    ip_address: str = "",
) -> BrandingPreset:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    pid = parse_uuid(preset_id)
    preset = db.session.query(BrandingPreset).filter_by(id=pid, company_id=cid).first() if pid else None
    if not preset:
        raise LetterheadServiceError("Branding preset not found.")
    with portable_atomic():
        db.session.query(BrandingPreset).filter_by(company_id=cid).update({"is_default": False})
        preset.is_default = True
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="branding_preset",
            entity_id=str(preset.id),
            action="set_default",
            summary=f"Set default branding preset '{preset.preset_name}'",
            ip_address=ip_address,
        )
    return preset


def delete_branding_preset(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    preset_id: str,
    ip_address: str = "",
) -> None:
    require_active_workspace_permission(ctx, "finance:manage_invoices")
    cid = uuid.UUID(ctx.company_id)
    pid = parse_uuid(preset_id)
    preset = db.session.query(BrandingPreset).filter_by(id=pid, company_id=cid).first() if pid else None
    if not preset:
        raise LetterheadServiceError("Branding preset not found.")
    total = db.session.query(BrandingPreset).filter_by(company_id=cid).count()
    if total <= 1:
        raise LetterheadServiceError("At least one branding preset must remain in the workspace.")
    was_default = preset.is_default
    name = preset.preset_name
    with portable_atomic():
        db.session.delete(preset)
        if was_default:
            nxt = db.session.query(BrandingPreset).filter_by(company_id=cid).order_by(BrandingPreset.created_at.asc()).first()
            if nxt:
                nxt.is_default = True
        record_audit_log(
            company_id=cid,
            actor=actor,
            entity_type="branding_preset",
            entity_id=preset_id,
            action="delete",
            summary=f"Deleted branding preset '{name}'",
            ip_address=ip_address,
        )


_SAFE_SVG_TAGS = {
    "svg", "g", "path", "circle", "ellipse", "rect", "polygon", "polyline",
    "line", "defs", "lineargradient", "radialgradient", "stop", "title", "desc",
}


def _sanitize_svg_bytes(raw: bytes) -> bytes:
    """Strictly parse and allowlist SVG geometry tags, stripping all scripts/events/foreignObject."""
    if b"<!ENTITY" in raw.upper() or b"<!DOCTYPE" in raw.upper():
        raise LetterheadServiceError("SVG DOCTYPE / entity declarations are not permitted.")
    try:
        root = ET.fromstring(raw.decode("utf-8"))
    except Exception as exc:
        raise LetterheadServiceError("Invalid SVG logo file.") from exc

    def _local_tag(tag: str) -> str:
        return tag.split("}", 1)[-1].lower()

    if _local_tag(root.tag) != "svg":
        raise LetterheadServiceError("Invalid SVG root element.")

    def _clean_elem(elem: ET.Element) -> None:
        clean_children = []
        for child in list(elem):
            if _local_tag(child.tag) in _SAFE_SVG_TAGS:
                _clean_elem(child)
                clean_children.append(child)
        elem[:] = clean_children
        for attr in list(elem.attrib.keys()):
            attr_low = attr.split("}", 1)[-1].lower()
            val_low = str(elem.attrib[attr] or "").strip().lower()
            if attr_low.startswith("on") or attr_low in ("href", "xlink:href") and "javascript:" in val_low:
                del elem.attrib[attr]
            elif "javascript:" in val_low or "data:text/html" in val_low:
                del elem.attrib[attr]

    _clean_elem(root)
    ET.register_namespace("", "http://www.w3.org/2000/svg")
    return ET.tostring(root, encoding="utf-8", xml_declaration=False)


def save_stationery_asset(*, company_id: str, file_storage, kind: str = "logo") -> str:
    if not file_storage or not getattr(file_storage, "filename", ""):
        raise LetterheadServiceError("Select a PNG, JPG, or WEBP image file.")
    raw = file_storage.read(1024 * 1024 + 1)
    if not raw or len(raw) > 1024 * 1024:
        raise LetterheadServiceError("Image file must be 1 MB or smaller.")

    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        ext = "png"
    elif raw.startswith(b"\xff\xd8\xff"):
        ext = "jpg"
    elif raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        ext = "webp"
    else:
        raise LetterheadServiceError("Unsupported image format. Upload a valid PNG, JPG, or WEBP image.")

    try:
        from PIL import Image as _PILImage

        with _PILImage.open(io.BytesIO(raw)) as _im:
            _im.verify()
    except Exception as exc:
        raise LetterheadServiceError("Corrupted or invalid image file.") from exc

    safe_kind = "watermark" if kind == "watermark" else "logo"
    cid_str = str(uuid.UUID(company_id))
    root = (Path(current_app.root_path).parent / "static" / "uploads" / "stationery").resolve()
    dest_dir = (root / cid_str).resolve()
    if root not in dest_dir.parents:
        raise LetterheadServiceError("Invalid stationery upload directory.")
    dest_dir.mkdir(parents=True, exist_ok=True)
    fname = f"{safe_kind}_{uuid.uuid4()}.{ext}"
    (dest_dir / fname).write_bytes(raw)
    return f"/static/uploads/stationery/{cid_str}/{fname}"


def load_stationery_image_bytes(url_or_path: str | None) -> bytes | None:
    if not url_or_path or not isinstance(url_or_path, str):
        return None
    s = url_or_path.strip()
    if s.startswith("/static/uploads/stationery/") or s.startswith("/static/uploads/logos/"):
        base_static = (Path(current_app.root_path).parent / "static").resolve()
        rel = s[len("/static/"):]
        disk_path = (base_static / rel).resolve()
        if base_static not in disk_path.parents or not disk_path.is_file():
            return None
        raw = disk_path.read_bytes()
        return raw if len(raw) <= 2 * 1024 * 1024 else None
    return fetch_safe_logo_bytes(s)


def draw_branded_pdf_header(
    c,
    *,
    w: float,
    h: float,
    lh: dict[str, Any],
    doc_title: str,
    subtitle_left: str = "",
    subtitle_left_2: str = "",
    subtitle_right_top: str = "",
    subtitle_right_bot: str = "",
    banner_height: float = 76.0,
) -> float:
    """Draw a white-label branded PDF header banner with logo, brand name, and accent strip."""
    from reportlab.lib import colors as _rl_colors
    from reportlab.lib.utils import ImageReader as _ImageReader

    sec_hex = str(lh.get("secondary_color") or "#1b2432").strip()
    acc_hex = str(lh.get("accent_color") or "#0085fe").strip()
    sec_c = _rl_colors.HexColor(sec_hex if HEX_COLOR_RE.match(sec_hex) else "#1b2432")
    acc_c = _rl_colors.HexColor(acc_hex if HEX_COLOR_RE.match(acc_hex) else "#0085fe")

    c.setFillColor(sec_c)
    c.rect(0, h - banner_height, w, banner_height, fill=1, stroke=0)
    c.setFillColor(acc_c)
    c.rect(0, h - banner_height, w, 3, fill=1, stroke=0)

    text_x = 36
    logo_bytes = load_stationery_image_bytes(lh.get("logo_url"))
    if logo_bytes:
        try:
            img_r = _ImageReader(io.BytesIO(logo_bytes))
            c.setFillColor(_rl_colors.white)
            c.roundRect(36, h - banner_height + (banner_height - 38) / 2, 38, 38, 5, fill=1, stroke=0)
            c.drawImage(img_r, 38, h - banner_height + (banner_height - 34) / 2, width=34, height=34, preserveAspectRatio=True, mask="auto")
            text_x = 82
        except Exception:
            text_x = 36

    c.setFillColor(_rl_colors.white)
    c.setFont("Helvetica-Bold", 14.5)
    c.drawString(text_x, h - 29, str(lh.get("legal_name") or lh.get("brand_name") or "Swaffy Solar OS")[:42])
    c.setFont("Helvetica", 8.3)
    if subtitle_left:
        c.drawString(text_x, h - 44, subtitle_left[:68])
    if subtitle_left_2:
        c.drawString(text_x, h - 58, subtitle_left_2[:68])

    c.setFont("Helvetica-Bold", 14)
    c.drawRightString(w - 36, h - 29, doc_title[:36])
    c.setFont("Helvetica", 8.8)
    if subtitle_right_top:
        c.drawRightString(w - 36, h - 45, subtitle_right_top[:48])
    if subtitle_right_bot:
        c.drawRightString(w - 36, h - 59, subtitle_right_bot[:48])
    return h - banner_height - 24

