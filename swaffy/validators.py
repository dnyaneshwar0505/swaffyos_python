"""Shared domain input validators."""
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


def parse_uuid(value: str | None) -> uuid.UUID | None:
    if not value:
        return None
    try:
        return uuid.UUID(str(value).strip())
    except (ValueError, TypeError):
        return None


def is_valid_media_url(value: str | None) -> bool:
    if not value or len(value) > MAX_MEDIA_URL_LENGTH or ".." in value:
        return False
    return bool(HTTPS_URL_PATTERN.match(value) or STORAGE_OBJECT_PATH_PATTERN.match(value))


def derive_base_company_slug(company_name: str) -> str:
    normalized = re.sub(r"[^a-z0-9]+", "-", company_name.strip().lower()).strip("-")
    return "solar-company" if len(normalized) < 2 else normalized[:64]


def is_valid_company_slug(slug: str) -> bool:
    return 2 <= len(slug) <= 80 and bool(COMPANY_SLUG_PATTERN.match(slug))


def generate_slug_suffix() -> str:
    return secrets.token_hex(3)


def is_valid_phone(phone: str) -> bool:
    clean = phone.strip()
    return 7 <= len(clean) <= 20 and bool(PHONE_CHARACTER_PATTERN.match(clean))
