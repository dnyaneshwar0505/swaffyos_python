"""Uniform server timezone utilities (configurable APP_TIMEZONE, default Asia/Kolkata)."""
from __future__ import annotations

import os
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def get_app_timezone_name() -> str:
    return (os.environ.get("APP_TIMEZONE") or os.environ.get("TIMEZONE") or "Asia/Kolkata").strip() or "Asia/Kolkata"


def get_app_zoneinfo() -> ZoneInfo:
    name = get_app_timezone_name()
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError:
        return ZoneInfo("UTC")


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def app_now() -> datetime:
    return datetime.now(get_app_zoneinfo())


def to_app_tz(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(get_app_zoneinfo())


def format_app_dt(dt: datetime | None, fmt: str = "%d %b %Y, %I:%M %p") -> str:
    local = to_app_tz(dt)
    if local is None:
        return "-"
    return local.strftime(fmt)
