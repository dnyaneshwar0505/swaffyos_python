"""Flask application configuration for SQLite (dev) and PostgreSQL (prod)."""
from __future__ import annotations

import os
from datetime import timedelta
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent


def _load_dotenv(env_path: Path) -> None:
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_dotenv(BASE_DIR / ".env")


def normalize_database_url(raw_url: str) -> str:
    url = raw_url.strip()
    if url.startswith("postgres://"):
        url = "postgresql+psycopg://" + url[len("postgres://") :]
    elif url.startswith("postgresql://") and "+psycopg" not in url:
        url = "postgresql+psycopg://" + url[len("postgresql://") :]
    return url


class BaseConfig:
    SECRET_KEY = os.environ.get(
        "SECRET_KEY", "dev-insecure-change-me-swaffy-solar-os-secret-key-0001"
    )
    JWT_SECRET_KEY = os.environ.get(
        "JWT_SECRET_KEY", "dev-insecure-change-me-jwt-secret-key-at-least-32-chars"
    )
    JWT_TOKEN_LOCATION = ["cookies", "headers"]
    JWT_COOKIE_SECURE = False
    JWT_COOKIE_HTTPONLY = True
    JWT_COOKIE_SAMESITE = "Lax"
    JWT_COOKIE_CSRF_PROTECT = True
    JWT_CSRF_CHECK_FORM = True
    JWT_CSRF_IN_COOKIES = True
    JWT_ACCESS_TOKEN_EXPIRES = timedelta(hours=24)
    JWT_REFRESH_TOKEN_EXPIRES = timedelta(days=14)
    JWT_SESSION_COOKIE = False
    TIMEZONE = os.environ.get("APP_TIMEZONE", "Asia/Kolkata")
    APP_TIMEZONE = TIMEZONE
    APP_VERSION = os.environ.get("APP_VERSION", "v1.0.0")
    PLATFORM_BRAND_NAME = os.environ.get("PLATFORM_BRAND_NAME", "SWAFFY SOLAR OS")
    PLATFORM_SUBTITLE = os.environ.get("PLATFORM_SUBTITLE", "OPERATIONS PLATFORM")
    PLATFORM_HQ_CITY = os.environ.get("PLATFORM_HQ_CITY", "PUNE")
    PLATFORM_TAGLINE = os.environ.get("PLATFORM_TAGLINE", "CONNECTING TEAMS FASTER")
    PLATFORM_PRIMARY_COLOR = os.environ.get("PLATFORM_PRIMARY_COLOR", "#fc012e")
    SUPER_ADMIN_EMAIL = os.environ.get("SUPER_ADMIN_EMAIL", "").strip().lower()
    SUPER_ADMIN_PASSWORD = os.environ.get("SUPER_ADMIN_PASSWORD", "")
    RATELIMIT_ENABLED = os.environ.get("RATELIMIT_ENABLED", "1") == "1"

    SQLALCHEMY_TRACK_MODIFICATIONS = False
    SQLALCHEMY_ENGINE_OPTIONS = {"pool_pre_ping": True}

    APP_BASE_URL = os.environ.get("APP_BASE_URL", "http://127.0.0.1:8000").rstrip("/")
    PUBLIC_IP_HASH_SECRET = os.environ.get(
        "PUBLIC_IP_HASH_SECRET", "dev-only-public-ip-hash-secret-change-in-prod-32chars"
    )

    _pdf_env = os.environ.get("SWAFFY_PDF_STORAGE_DIR", "").strip()
    SWAFFY_PDF_STORAGE_DIR = str(Path(_pdf_env) if _pdf_env else (BASE_DIR / "var" / "quotation-pdfs"))
    SWAFFY_PDF_FONTS_DIR = str(BASE_DIR / "assets" / "fonts")


class DevConfig(BaseConfig):
    DEBUG = True
    _raw_db = os.environ.get("DATABASE_URL", "").strip()
    SQLALCHEMY_DATABASE_URI = (
        normalize_database_url(_raw_db) if _raw_db else f"sqlite:///{BASE_DIR / 'db.sqlite3'}"
    )


def _default_prod_cookie_secure() -> bool:
    explicit = os.environ.get("JWT_COOKIE_SECURE")
    if explicit is not None:
        return explicit.lower() in {"1", "true", "yes"}
    base_url = os.environ.get("APP_BASE_URL", "").strip().lower()
    if base_url.startswith("http://"):
        return False
    return True


class ProdConfig(BaseConfig):
    DEBUG = False
    JWT_COOKIE_SECURE = _default_prod_cookie_secure()
    SESSION_COOKIE_SECURE = JWT_COOKIE_SECURE
    SESSION_COOKIE_HTTPONLY = True
    SESSION_COOKIE_SAMESITE = "Lax"

    _raw_db = os.environ.get("DATABASE_URL", "").strip()
    SQLALCHEMY_DATABASE_URI = normalize_database_url(_raw_db) if _raw_db else ""


def validate_prod_config(config: dict) -> None:
    """Fail fast in production if required secrets or PostgreSQL URI are missing/default."""
    if not config.get("SQLALCHEMY_DATABASE_URI"):
        raise RuntimeError("DATABASE_URL must be configured in production (PostgreSQL).")
    for key in ("SECRET_KEY", "JWT_SECRET_KEY", "PUBLIC_IP_HASH_SECRET"):
        val = str(config.get(key) or "")
        if len(val) < 32 or val.startswith("dev-"):
            raise RuntimeError(f"{key} must be set to a strong (>=32 char) non-default secret in production.")


class TestConfig(BaseConfig):
    TESTING = True
    DEBUG = False
    JWT_COOKIE_CSRF_PROTECT = True
    RATELIMIT_ENABLED = False
    SQLALCHEMY_DATABASE_URI = "sqlite:///:memory:"
