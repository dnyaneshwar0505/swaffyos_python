"""Defense-in-depth SQLAlchemy multi-tenant query & flush isolation."""
from __future__ import annotations

import uuid
from typing import Any

from flask import g, has_request_context
from sqlalchemy import event, or_
from sqlalchemy.orm import with_loader_criteria

from .extensions import db


def _current_tenant_uuid() -> uuid.UUID | None:
    if not has_request_context():
        return None
    if getattr(g, "skip_tenant_isolation", False):
        return None
    ctx = getattr(g, "workspace_ctx", None)
    if not ctx or not getattr(ctx, "company_id", None):
        return None
    try:
        return uuid.UUID(str(ctx.company_id))
    except (ValueError, TypeError):
        return None


def register_tenant_isolation_hooks() -> None:
    """Attach automatic SQLAlchemy ORM read/write tenant isolation listeners once."""
    if getattr(db.session, "_swaffy_tenant_hooks_installed", False):
        return

    from .models import AuditLog, CompanyMembership, Role

    tenant_models = [
        mapper.class_
        for mapper in db.Model.registry.mappers
        if hasattr(mapper.class_, "company_id") and hasattr(mapper.class_, "__tablename__")
    ]
    table_to_model = {cls.__tablename__: cls for cls in tenant_models}

    @event.listens_for(db.session, "do_orm_execute")
    def _enforce_tenant_orm_criteria(execute_state):
        if execute_state.execution_options.get("skip_tenant_scope", False):
            return
        if not (execute_state.is_select or execute_state.is_update or execute_state.is_delete):
            return
        cid = _current_tenant_uuid()
        if cid is None:
            return

        if execute_state.is_select:
            for cls in tenant_models:
                if cls is Role:
                    execute_state.statement = execute_state.statement.options(
                        with_loader_criteria(
                            Role,
                            lambda c: or_(c.company_id == cid, c.company_id.is_(None)),
                            include_aliases=True,
                        )
                    )
                elif cls is CompanyMembership:
                    # Membership queries may enumerate the current user's companies
                    continue
                elif cls is AuditLog:
                    execute_state.statement = execute_state.statement.options(
                        with_loader_criteria(
                            AuditLog,
                            lambda c: c.company_id == cid,
                            include_aliases=True,
                        )
                    )
                else:
                    execute_state.statement = execute_state.statement.options(
                        with_loader_criteria(
                            cls,
                            lambda c: c.company_id == cid,
                            include_aliases=True,
                        )
                    )
        elif execute_state.is_update or execute_state.is_delete:
            tbl = getattr(execute_state.statement, "table", None)
            tname = getattr(tbl, "name", None)
            cls = table_to_model.get(tname)
            if cls is not None and cls is not CompanyMembership:
                execute_state.statement = execute_state.statement.where(cls.company_id == cid)

    @event.listens_for(db.session, "before_flush")
    def _enforce_tenant_before_flush(session, flush_context, instances):
        cid = _current_tenant_uuid()
        if cid is None:
            return
        if getattr(g, "_allow_cross_tenant_write", False):
            return

        for obj in session.new:
            if not hasattr(obj, "company_id"):
                continue
            if isinstance(obj, (Role, AuditLog)):
                if obj.company_id is not None and obj.company_id != cid:
                    raise PermissionError("Cross-tenant write rejected by isolation guard.")
                continue
            if obj.company_id is None:
                obj.company_id = cid
            elif obj.company_id != cid:
                raise PermissionError("Cross-tenant write rejected by isolation guard.")

        for obj in session.dirty:
            if not hasattr(obj, "company_id"):
                continue
            if isinstance(obj, (Role, AuditLog)) and obj.company_id is None:
                continue
            if obj.company_id is not None and obj.company_id != cid:
                raise PermissionError("Cross-tenant update rejected by isolation guard.")

    db.session._swaffy_tenant_hooks_installed = True


def assert_same_tenant(record: Any, company_id: uuid.UUID | str) -> None:
    if record is None:
        return
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    rec_cid = getattr(record, "company_id", None)
    if rec_cid is not None and rec_cid != cid:
        raise PermissionError("Cross-tenant foreign key reference is forbidden.")
