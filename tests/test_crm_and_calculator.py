import pytest

from apps.calculator.engine import (
    calculate_commercial_solar,
    calculate_pm_surya_ghar_subsidy,
    calculate_residential_solar,
)
from apps.core.models import User
from apps.core.permissions import WorkspaceAuthorizationContext
from apps.core.services import create_company_workspace
from apps.crm.services import CrmServiceError, create_lead, get_visible_lead_or_raise


def test_pm_surya_ghar_subsidy_tiers():
    assert calculate_pm_surya_ghar_subsidy(1.0) == 30000
    assert calculate_pm_surya_ghar_subsidy(2.0) == 60000
    assert calculate_pm_surya_ghar_subsidy(2.5) == 69000
    assert calculate_pm_surya_ghar_subsidy(3.0) == 78000
    assert calculate_pm_surya_ghar_subsidy(5.0) == 78000


def test_residential_vs_commercial_calculator():
    res = calculate_residential_solar({"segment": "residential", "monthlyBillInr": 4800})
    assert res["sizing"]["recommendedSystemKw"] == 5.0
    assert res["financials"]["subsidyInr"] == 78000
    assert res["financials"]["netCostInr"] == res["financials"]["grossCostInr"] - 78000

    com = calculate_commercial_solar({"segment": "commercial", "monthlyConsumptionKwh": 12000})
    assert com["financials"]["subsidyInr"] == 0
    assert com["sizing"]["recommendedSystemKw"] == 100.0
    assert com["financials"]["paybackYears"] is not None


@pytest.mark.django_db
def test_crm_tenant_isolation():
    u1 = User.objects.create_user(email="u1@a.in", password="Password123!")
    u2 = User.objects.create_user(email="u2@b.in", password="Password123!")
    c1 = create_company_workspace(
        owner=u1, company_name="Alpha Solar", business_type="both", contact_email="a@a.in", contact_phone="9999999991"
    )
    c2 = create_company_workspace(
        owner=u2, company_name="Beta Solar", business_type="both", contact_email="b@b.in", contact_phone="9999999992"
    )
    ctx1 = WorkspaceAuthorizationContext(str(u1.id), str(c1.id), c1.name, c1.slug, "both", "owner", "active")
    ctx2 = WorkspaceAuthorizationContext(str(u2.id), str(c2.id), c2.name, c2.slug, "both", "owner", "active")

    lead = create_lead(
        ctx=ctx1,
        actor=u1,
        data={"customer_name": "Rohan Kulkarni", "phone": "9820012345", "requirement_type": "residential"},
    )
    with pytest.raises(CrmServiceError):
        get_visible_lead_or_raise(ctx2, u2, str(lead.id))
