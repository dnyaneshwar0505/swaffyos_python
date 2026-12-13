import pytest

from apps.core.models import CompanyMembership, User
from apps.core.permissions import (
    AuthorizationError,
    WorkspaceAuthorizationContext,
    can_manage_target_role,
    has_permission,
    require_active_workspace_permission,
)
from apps.core.services import (
    WorkspaceServiceError,
    add_or_update_company_member,
    create_company_workspace,
)


@pytest.mark.django_db
def test_workspace_creation_and_slug_collision():
    owner = User.objects.create_user(email="owner@sunindia.in", password="Password123!", full_name="Owner One")
    c1 = create_company_workspace(
        owner=owner,
        company_name="SunIndia Solar",
        business_type="both",
        contact_email="hello@sunindia.in",
        contact_phone="+91 9876543210",
    )
    c2 = create_company_workspace(
        owner=owner,
        company_name="SunIndia Solar",
        business_type="residential",
        contact_email="hello2@sunindia.in",
        contact_phone="+91 9876543211",
    )
    assert c1.slug == "sunindia-solar"
    assert c2.slug.startswith("sunindia-solar-")
    assert CompanyMembership.objects.filter(company=c1, user=owner, role="owner", status="active").exists()


@pytest.mark.django_db
def test_rbac_role_boundaries_and_admin_restrictions():
    assert has_permission("owner", "company:transfer_ownership")
    assert not has_permission("company_admin", "company:transfer_ownership")
    assert not has_permission("sales_executive", "products:view_cost")
    assert can_manage_target_role("owner", "company_admin")
    assert not can_manage_target_role("company_admin", "company_admin")
    assert can_manage_target_role("company_admin", "sales_executive")

    owner = User.objects.create_user(email="o@acme.in", password="Password123!")
    company = create_company_workspace(
        owner=owner,
        company_name="Acme Solar",
        business_type="both",
        contact_email="hi@acme.in",
        contact_phone="9876543210",
    )
    admin_ctx = WorkspaceAuthorizationContext(
        user_id=str(owner.id),
        company_id=str(company.id),
        company_name=company.name,
        company_slug=company.slug,
        business_type=company.business_type,
        role="company_admin",
        status="active",
    )
    with pytest.raises(WorkspaceServiceError):
        add_or_update_company_member(
            ctx=admin_ctx,
            actor=owner,
            target_email="otheradmin@acme.in",
            target_role="company_admin",
        )

    with pytest.raises(AuthorizationError):
        require_active_workspace_permission(
            WorkspaceAuthorizationContext(
                user_id=str(owner.id),
                company_id=str(company.id),
                company_name=company.name,
                company_slug=company.slug,
                business_type=company.business_type,
                role="sales_executive",
                status="active",
            ),
            "quotations:approve",
        )
