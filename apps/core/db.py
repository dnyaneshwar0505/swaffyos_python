"""Database portability helpers for SQLite (local dev) and PostgreSQL (prod)."""
from __future__ import annotations

from contextlib import contextmanager
from typing import Iterator, TypeVar

from django.db import connection, transaction
from django.db.models import QuerySet

T = TypeVar("T", bound=QuerySet)


def is_postgresql() -> bool:
    """Return True when running against PostgreSQL."""
    return connection.vendor == "postgresql"


def lock_queryset(qs: T) -> T:
    """Apply SELECT ... FOR UPDATE on PostgreSQL; no-op on SQLite inside atomic()."""
    if is_postgresql():
        return qs.select_for_update()
    return qs


@contextmanager
def portable_atomic() -> Iterator[None]:
    """Atomic transaction that acquires SQLite's immediate write lock when needed."""
    with transaction.atomic():
        if connection.vendor == "sqlite" and not connection.in_atomic_block:
            with connection.cursor() as cursor:
                cursor.execute("BEGIN IMMEDIATE")
        yield
