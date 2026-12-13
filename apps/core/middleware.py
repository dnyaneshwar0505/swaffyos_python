"""Middleware to bind the active company workspace and authorization context per request."""
from __future__ import annotations

from django.utils.deprecation import MiddlewareMixin

from .models import CompanyMembership
from .permissions import WorkspaceAuthorizationContext

ACTIVE_COMPANY_SESSION_KEY = "active_company_id"


class ActiveWorkspaceMiddleware(MiddlewareMixin):
    def process_request(self, request) -> None:
        request.workspace_ctx = None
        request.active_company = None
        request.active_membership = None
        request.available_memberships = []

        user = getattr(request, "user", None)
        if not user or not user.is_authenticated:
            return

        memberships = list(
            CompanyMembership.objects.select_related("company")
            .filter(user=user, status="active", company__is_active=True)
            .order_by("created_at")
        )
        request.available_memberships = memberships
        if not memberships:
            return

        requested_id = request.session.get(ACTIVE_COMPANY_SESSION_KEY)
        active_membership = next(
            (m for m in memberships if str(m.company_id) == str(requested_id)),
            memberships[0],
        )
        if str(active_membership.company_id) != str(requested_id):
            request.session[ACTIVE_COMPANY_SESSION_KEY] = str(active_membership.company_id)

        request.active_membership = active_membership
        request.active_company = active_membership.company
        request.workspace_ctx = WorkspaceAuthorizationContext(
            user_id=str(user.id),
            company_id=str(active_membership.company_id),
            company_name=active_membership.company.name,
            company_slug=active_membership.company.slug,
            business_type=active_membership.company.business_type,
            role=active_membership.role,
            status=active_membership.status,
        )
