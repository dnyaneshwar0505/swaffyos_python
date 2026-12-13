"""Production settings for Ubuntu Server (Nginx + Gunicorn + PostgreSQL)."""
from __future__ import annotations

import os

from .base import *  # noqa: F401, F403
from .base import parse_database_url

DEBUG = False

_db_url = os.environ.get("DATABASE_URL", "").strip()
if not _db_url:
    raise RuntimeError("DATABASE_URL must be configured in production (PostgreSQL).")

DATABASES = {"default": parse_database_url(_db_url)}

if len(PUBLIC_IP_HASH_SECRET) < 32:
    raise RuntimeError("PUBLIC_IP_HASH_SECRET must be at least 32 characters in production.")

if SECRET_KEY.startswith("dev-insecure-"):
    raise RuntimeError("DJANGO_SECRET_KEY must be set to a strong secret in production.")

# Behind Nginx TLS termination
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")
USE_X_FORWARDED_HOST = True
SECURE_SSL_REDIRECT = os.environ.get("SECURE_SSL_REDIRECT", "True").lower() in {"1", "true", "yes"}
SESSION_COOKIE_SECURE = True
CSRF_COOKIE_SECURE = True
SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_HSTS_SECONDS = 31536000
SECURE_HSTS_INCLUDE_SUBDOMAINS = True
X_FRAME_OPTIONS = "DENY"

CSRF_TRUSTED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("DJANGO_CSRF_TRUSTED_ORIGINS", APP_BASE_URL).split(",")
    if origin.strip()
]
