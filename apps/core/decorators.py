"""View decorators enforcing authentication, active workspace, and RBAC permissions."""
from __future__ import annotations

from functools import wraps
from typing import Callable, Iterable

from django.contrib.auth.views import redirect_to_login
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import redirect, render

from .permissions import (
    AuthorizationError,
    require_active_workspace_permission,
    require_any_active_workspace_permission,
)


def _wants_json(request: HttpRequest) -> bool:
    return request.path.startswith("/api/") or "application/json" in request.headers.get(
        "Accept", ""
    )


def workspace_required(view_func: Callable[..., HttpResponse]):
    """Require an authenticated user with an active company workspace."""

    @wraps(view_func)
    def _wrapped(request: HttpRequest, *args, **kwargs) -> HttpResponse:
        if not request.user.is_authenticated:
            if _wants_json(request):
                return JsonResponse({"error": "Authentication required."}, status=401)
            return redirect_to_login(request.get_full_path())

        ctx = getattr(request, "workspace_ctx", None)
        if not ctx or ctx.status != "active":
            if _wants_json(request):
                return JsonResponse(
                    {"error": "Active company workspace membership is required."},
                    status=403,
                )
            return redirect("/onboarding/")

        return view_func(request, *args, **kwargs)

    return _wrapped


def workspace_permission_required(permission: str):
    """Require active workspace membership AND a specific RBAC permission."""

    def decorator(view_func: Callable[..., HttpResponse]):
        @wraps(view_func)
        @workspace_required
        def _wrapped(request: HttpRequest, *args, **kwargs) -> HttpResponse:
            try:
                require_active_workspace_permission(request.workspace_ctx, permission)
            except AuthorizationError as exc:
                if _wants_json(request):
                    return JsonResponse({"error": str(exc)}, status=403)
                return render(
                    request,
                    "core/forbidden.html",
                    {"message": str(exc)},
                    status=403,
                )
            return view_func(request, *args, **kwargs)

        return _wrapped

    return decorator


def workspace_any_permission_required(permissions: Iterable[str]):
    """Require active workspace membership AND at least one of the listed permissions."""
    perms = tuple(permissions)

    def decorator(view_func: Callable[..., HttpResponse]):
        @wraps(view_func)
        @workspace_required
        def _wrapped(request: HttpRequest, *args, **kwargs) -> HttpResponse:
            try:
                require_any_active_workspace_permission(request.workspace_ctx, perms)
            except AuthorizationError as exc:
                if _wants_json(request):
                    return JsonResponse({"error": str(exc)}, status=403)
                return render(
                    request,
                    "core/forbidden.html",
                    {"message": str(exc)},
                    status=403,
                )
            return view_func(request, *args, **kwargs)

        return _wrapped

    return decorator
