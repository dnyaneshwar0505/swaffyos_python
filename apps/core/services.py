"""Transactional workspace & team management services."""
from __future__ import annotations

from django.core.exceptions import ValidationError
from django.db import IntegrityError
from django.utils import timezone

from .db import lock_queryset, portable_atomic
from .models import Company, CompanyMembership, CompanySettings, Profile, User
from .permissions import (
    WorkspaceAuthorizationContext,
    can_manage_target_role,
    require_active_workspace_permission,
)
from .roles import BUSINESS_TYPES, COMPANY_ROLES, MEMBERSHIP_STATUSES
from .validators import (
    derive_base_company_slug,
    generate_slug_suffix,
    is_valid_company_slug,
)


class WorkspaceServiceError(Exception):
    pass


def create_company_workspace(
    *,
    owner: User,
    company_name: str,
    business_type: str,
    contact_email: str,
    contact_phone: str,
    company_slug: str = "",
    city: str = "",
    state: str = "",
    owner_full_name: str = "",
    owner_phone: str = "",
) -> Company:
    """Atomically create a Company, active owner membership, and default settings."""
    clean_name = company_name.strip()
    if not (2 <= len(clean_name) <= 120):
        raise WorkspaceServiceError("Company name must be between 2 and 120 characters.")
    if business_type not in BUSINESS_TYPES:
        raise WorkspaceServiceError("Business type must be residential, commercial, or both.")

    clean_slug = company_slug.strip().lower()
    explicit_slug = bool(clean_slug)
    if explicit_slug and not is_valid_company_slug(clean_slug):
        raise WorkspaceServiceError(
            "Workspace slug must be 2–80 characters using lowercase letters, numbers, and hyphens."
        )

    with portable_atomic():
        if explicit_slug:
            if Company.objects.filter(slug=clean_slug).exists():
                raise WorkspaceServiceError("Company slug is already in use.")
            chosen_slug = clean_slug
        else:
            base = derive_base_company_slug(clean_name)
            chosen_slug = ""
            for attempt in range(6):
                candidate = base if attempt == 0 else f"{base}-{generate_slug_suffix()}"
                if not Company.objects.filter(slug=candidate).exists():
                    chosen_slug = candidate
                    break
            if not chosen_slug:
                raise WorkspaceServiceError(
                    "Could not allocate a unique company slug after bounded retries."
                )

        if owner_full_name.strip() or owner_phone.strip():
            profile, _ = Profile.objects.get_or_create(
                user=owner, defaults={"email": owner.email}
            )
            if owner_full_name.strip():
                profile.full_name = owner_full_name.strip()[:120]
            if owner_phone.strip():
                profile.phone = owner_phone.strip()[:20]
            profile.save()

        try:
            company = Company.objects.create(
                name=clean_name,
                slug=chosen_slug,
                business_type=business_type,
                owner_user=owner,
                contact_email=contact_email.strip().lower(),
                contact_phone=contact_phone.strip(),
                city=city.strip()[:80],
                state=state.strip()[:80],
            )
        except IntegrityError as exc:
            raise WorkspaceServiceError("Company slug is already in use.") from exc

        CompanyMembership.objects.create(
            company=company,
            user=owner,
            role="owner",
            status="active",
            joined_at=timezone.now(),
        )
        CompanySettings.objects.create(company=company)

    return company


def add_or_update_company_member(
    *,
    ctx: WorkspaceAuthorizationContext,
    actor: User,
    target_email: str,
    target_role: str,
    target_status: str = "active",
    full_name: str = "",
) -> CompanyMembership:
    """Invite or update a team member respecting owner/company_admin role boundaries."""
    require_active_workspace_permission(ctx, "team:manage_members")
    if target_role not in COMPANY_ROLES:
        raise WorkspaceServiceError("Invalid team role.")
    if target_status not in MEMBERSHIP_STATUSES:
        raise WorkspaceServiceError("Invalid membership status.")

    if not can_manage_target_role(ctx.role, target_role):
        raise WorkspaceServiceError(
            f"Role '{ctx.role}' is not permitted to assign role '{target_role}'."
        )

    clean_email = target_email.strip().lower()
    if not clean_email or "@" not in clean_email:
        raise WorkspaceServiceError("Enter a valid email address.")

    with portable_atomic():
        target_user = User.objects.filter(email=clean_email).first()
        if target_user is None:
            # Provision invited user account with unusable password until they set/reset password.
            target_user = User.objects.create_user(
                email=clean_email,
                password=None,
                full_name=full_name.strip(),
            )

        existing = (
            lock_queryset(
                CompanyMembership.objects.filter(company_id=ctx.company_id, user=target_user)
            )
            .first()
        )
        if existing is not None:
            if existing.role == "owner":
                raise WorkspaceServiceError("Owner membership cannot be modified here.")
            if existing.role == "company_admin" and ctx.role != "owner":
                raise WorkspaceServiceError(
                    "Only the workspace owner can modify Company Admin memberships."
                )
            existing.role = target_role
            existing.status = target_status
            if target_status == "active" and existing.joined_at is None:
                existing.joined_at = timezone.now()
            existing.full_clean()
            existing.save()
            return existing

        membership = CompanyMembership(
            company_id=ctx.company_id,
            user=target_user,
            role=target_role,
            status=target_status,
            invited_by=actor,
            joined_at=timezone.now() if target_status == "active" else None,
        )
        try:
            membership.full_clean()
        except ValidationError as exc:
            raise WorkspaceServiceError("; ".join(exc.messages)) from exc
        membership.save()
        return membership
