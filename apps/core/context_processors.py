"""Template context processor exposing workspace nav and permissions."""
from __future__ import annotations

from .navigation import resolve_workspace_nav_groups
from .roles import ROLE_DEFINITIONS


def workspace_context(request) -> dict[str, object]:
    ctx = getattr(request, "workspace_ctx", None)
    if not ctx:
        return {
            "workspace_ctx": None,
            "workspace_nav_groups": [],
            "workspace_role_label": None,
            "available_memberships": getattr(request, "available_memberships", []),
        }

    role_def = ROLE_DEFINITIONS.get(ctx.role)
    return {
        "workspace_ctx": ctx,
        "workspace_nav_groups": resolve_workspace_nav_groups(ctx.role),
        "workspace_role_label": role_def.label if role_def else ctx.role,
        "available_memberships": getattr(request, "available_memberships", []),
    }
