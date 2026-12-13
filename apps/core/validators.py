"""Shared input validators matching src/lib/utils/validation.ts and domain schemas."""
from __future__ import annotations

import re
import secrets
import uuid

MAX_MEDIA_URL_LENGTH = 2048

HTTPS_URL_PATTERN = re.compile(r'^https://[^\s<>"\'`]+$')
STORAGE_OBJECT_PATH_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9][A-Za-z0-9/_.-]*$"
)
COMPANY_SLUG_PATTERN = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
PHONE_CHARACTER_PATTERN = re.compile(r"^[0-9+\-\s()]+$")
GSTIN_PATTERN = re.compile(r"^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$")
PAN_PATTERN = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")
PIN_CODE_PATTERN = re.compile(r"^[1-9][0-9]{5}$")
IFSC_PATTERN = re.compile(r"^[A-Z]{4}0[A-Z0-9]{6}$")
BANK_ACCOUNT_PATTERN = re.compile(r"^[A-Za-z0-9]{6,24}$")
HEX_COLOR_PATTERN = re.compile(r"^#[0-9A-Fa-f]{6}$")


def is_valid_uuid(value: str | None) -> bool:
    if not value:
        return False
    try:
        uuid.UUID(str(value).strip())
        return True
    except (ValueError, TypeError):
        return False


def is_valid_media_url(value: str | None) -> bool:
    if not value or len(value) > MAX_MEDIA_URL_LENGTH:
        return False
    if ".." in value:
        return False
    return bool(HTTPS_URL_PATTERN.match(value) or STORAGE_OBJECT_PATH_PATTERN.match(value))


def sanitize_optional_media_url(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    trimmed = value.strip()
    if not trimmed:
        return None
    return trimmed if is_valid_media_url(trimmed) else None


def derive_base_company_slug(company_name: str) -> str:
    normalized = re.sub(r"[^a-z0-9]+", "-", company_name.strip().lower()).strip("-")
    if len(normalized) < 2:
        return "solar-company"
    return normalized[:64]


def is_valid_company_slug(slug: str) -> bool:
    return 2 <= len(slug) <= 80 and bool(COMPANY_SLUG_PATTERN.match(slug))


def generate_slug_suffix() -> str:
    return secrets.token_hex(3)


def format_inr(amount: float | int) -> str:
    """Format an integer/float amount using Indian digit grouping (₹1,23,456)."""
    try:
        n = round(max(0.0, float(amount)))
    except (TypeError, ValueError):
        return "₹0"
    s = str(n)
    if len(s) <= 3:
        return f"₹{s}"
    last3 = s[-3:]
    rest = s[:-3]
    parts = []
    while len(rest) > 2:
        parts.append(rest[-2:])
        rest = rest[:-2]
    if rest:
        parts.append(rest)
    return "₹" + ",".join(reversed(parts)) + "," + last3
