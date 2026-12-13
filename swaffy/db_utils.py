"""SQLite (dev) & PostgreSQL (prod) transaction and row-locking helpers."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Iterator

from .extensions import db


@dataclass(frozen=True)
class Pagination:
    items: list[Any]
    page: int
    per_page: int
    total: int
    pages: int

    @property
    def has_prev(self) -> bool:
        return self.page > 1

    @property
    def has_next(self) -> bool:
        return self.page < self.pages


def parse_page_arg(raw_page: str | None, default: int = 1) -> int:
    try:
        p = int((raw_page or "").strip() or default)
        return max(1, p)
    except (TypeError, ValueError):
        return default


def paginate_query(query, page: int = 1, per_page: int = 25) -> Pagination:
    per = max(1, min(100, int(per_page)))
    total = int(query.count())
    pages = max(1, (total + per - 1) // per)
    cur = max(1, min(int(page), pages))
    items = query.offset((cur - 1) * per).limit(per).all()
    return Pagination(items=items, page=cur, per_page=per, total=total, pages=pages)


def is_postgresql() -> bool:
    return db.engine.dialect.name == "postgresql"


def lock_select(stmt):
    """Apply SELECT ... FOR UPDATE on PostgreSQL; no-op on SQLite."""
    if is_postgresql():
        return stmt.with_for_update()
    return stmt


@contextmanager
def portable_atomic() -> Iterator[None]:
    """Commit top-level transaction or use a SAVEPOINT when nested."""
    depth = int(db.session.info.get("_atomic_depth", 0))
    db.session.info["_atomic_depth"] = depth + 1
    try:
        if depth > 0:
            with db.session.begin_nested():
                yield
        else:
            try:
                yield
                db.session.commit()
            except Exception:
                db.session.rollback()
                raise
    finally:
        db.session.info["_atomic_depth"] = depth
