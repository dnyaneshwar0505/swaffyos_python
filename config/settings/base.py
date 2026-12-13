"""Shared Django settings for Swaffy Solar OS."""
from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent.parent.parent
REPO_ROOT = BASE_DIR.parent


def _load_dotenv(env_path: Path) -> None:
    """Minimal zero-dependency .env loader for local development."""
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


_load_dotenv(BASE_DIR / ".env")


def parse_database_url(url: str) -> dict[str, object]:
    """Parse a PostgreSQL or SQLite DATABASE_URL into Django DATABASES['default']."""
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    if scheme in {"postgres", "postgresql", "postgresql+psycopg"}:
        return {
            "ENGINE": "django.db.backends.postgresql",
            "NAME": unquote(parsed.path.lstrip("/")),
            "USER": unquote(parsed.username or ""),
            "PASSWORD": unquote(parsed.password or ""),
            "HOST": parsed.hostname or "127.0.0.1",
            "PORT": str(parsed.port or 5432),
            "CONN_MAX_AGE": int(os.environ.get("DB_CONN_MAX_AGE", "60")),
            "OPTIONS": {},
        }
    if scheme == "sqlite":
        db_name = unquote(parsed.path)
        if db_name == "/:memory:":
            db_name = ":memory:"
        elif db_name.startswith("/") and os.name == "nt" and len(db_name) > 2 and db_name[2] == ":":
            db_name = db_name[1:]
        return {
            "ENGINE": "django.db.backends.sqlite3",
            "NAME": db_name or str(BASE_DIR / "db.sqlite3"),
        }
    raise ValueError(f"Unsupported DATABASE_URL scheme: {scheme}")


SECRET_KEY = os.environ.get(
    "DJANGO_SECRET_KEY",
    "dev-insecure-change-me-swaffy-solar-os-local-secret-key-0001",
)

DEBUG = os.environ.get("DJANGO_DEBUG", "False").lower() in {"1", "true", "yes"}

ALLOWED_HOSTS: list[str] = [
    h.strip()
    for h in os.environ.get("DJANGO_ALLOWED_HOSTS", "localhost,127.0.0.1").split(",")
    if h.strip()
]

APP_BASE_URL = os.environ.get("APP_BASE_URL", "http://127.0.0.1:8000").rstrip("/")

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "apps.core",
    "apps.crm",
    "apps.calculator",
    "apps.catalog",
    "apps.quotations",
    "apps.projects",
    "apps.inventory",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    "apps.core.middleware.ActiveWorkspaceMiddleware",
    "apps.quotations.middleware.PublicProposalSecurityHeadersMiddleware",
]

ROOT_URLCONF = "config.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
                "apps.core.context_processors.workspace_context",
            ],
        },
    },
]

WSGI_APPLICATION = "config.wsgi.application"
ASGI_APPLICATION = "config.asgi.application"

AUTH_USER_MODEL = "core.User"

PASSWORD_HASHERS = [
    "django.contrib.auth.hashers.Argon2PasswordHasher",
    "django.contrib.auth.hashers.PBKDF2PasswordHasher",
]

AUTH_PASSWORD_VALIDATORS = [
    {"NAME": "django.contrib.auth.password_validation.MinimumLengthValidator", "OPTIONS": {"min_length": 8}},
]

LOGIN_URL = "/login/"
LOGIN_REDIRECT_URL = "/workspace/"
LOGOUT_REDIRECT_URL = "/login/?signedOut=1"

LANGUAGE_CODE = "en-us"
TIME_ZONE = "Asia/Kolkata"
USE_I18N = True
USE_TZ = True

STATIC_URL = "/static/"
STATICFILES_DIRS = [BASE_DIR / "static"]
STATIC_ROOT = BASE_DIR / "staticfiles"
STORAGES = {
    "default": {
        "BACKEND": "django.core.files.storage.FileSystemStorage",
    },
    "staticfiles": {
        "BACKEND": "whitenoise.storage.CompressedManifestStaticFilesStorage",
    },
}

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# Session & Cookie Hardening
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = "Lax"
CSRF_COOKIE_HTTPONLY = False  # Needed if JS reads csrftoken for fetch; CSRF still enforced
CSRF_COOKIE_SAMESITE = "Lax"

# Application-specific security & storage settings
PUBLIC_IP_HASH_SECRET = os.environ.get(
    "PUBLIC_IP_HASH_SECRET",
    "dev-only-public-ip-hash-secret-change-in-prod-32chars",
)

_pdf_dir_env = os.environ.get("SWAFFY_PDF_STORAGE_DIR", "").strip()
SWAFFY_PDF_STORAGE_DIR = (
    Path(_pdf_dir_env) if _pdf_dir_env else BASE_DIR / "var" / "quotation-pdfs"
)

# Bundled NotoSans fonts for PDF generation (fallback to repo assets if present)
_py_fonts_dir = BASE_DIR / "assets" / "fonts"
_next_fonts_dir = REPO_ROOT / "src" / "lib" / "quotations" / "pdf" / "fonts"
SWAFFY_PDF_FONTS_DIR = _py_fonts_dir if _py_fonts_dir.is_dir() else _next_fonts_dir
