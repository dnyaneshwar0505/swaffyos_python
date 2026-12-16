import pytest

from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.calc_engine import (
    calculate_commercial_solar,
    calculate_pm_surya_ghar_subsidy,
    calculate_residential_solar,
)
from swaffy.services.crm_svc import CrmServiceError, create_lead, get_visible_lead_or_raise
from swaffy.services.workspace_svc import create_company_workspace, register_user


def test_pm_surya_ghar_subsidy_tiers():
    assert calculate_pm_surya_ghar_subsidy(1.0) == 30000
    assert calculate_pm_surya_ghar_subsidy(2.0) == 60000
    assert calculate_pm_surya_ghar_subsidy(2.5) == 69000
    assert calculate_pm_surya_ghar_subsidy(3.0) == 78000
    assert calculate_pm_surya_ghar_subsidy(5.0) == 78000


def test_residential_vs_commercial_calculator():
    res = calculate_residential_solar({"segment": "residential", "monthlyBillInr": 4800, "locationKey": "pune"})
    assert res["sizing"]["estimatedPanelCount"] * res["sizing"]["panelWattageW"] / 1000.0 == res["sizing"]["actualDcCapacityKwp"]
    assert res["sizing"]["actualDcCapacityKwp"] == res["sizing"]["recommendedSystemKw"]
    assert res["financials"]["subsidyInr"] > 0
    assert res["consumption"]["postSolarBillMonthlyInr"] >= res["consumption"]["nonOffsettableChargesMonthlyInr"]

    com = calculate_commercial_solar({"segment": "commercial", "monthlyConsumptionKwh": 12000, "locationKey": "pune"})
    assert com["financials"]["subsidyInr"] == 0
    assert com["sizing"]["estimatedPanelCount"] * com["sizing"]["panelWattageW"] / 1000.0 == com["sizing"]["actualDcCapacityKwp"]
    assert com["financials"]["paybackYears"] is not None


def test_crm_tenant_isolation(app):
    u1 = register_user(email="u1@a.in", password="Password123!", full_name="U1")
    u2 = register_user(email="u2@b.in", password="Password123!", full_name="U2")
    c1 = create_company_workspace(owner=u1, company_name="Alpha Solar", business_type="both", contact_email="a@a.in", contact_phone="9999999991")
    c2 = create_company_workspace(owner=u2, company_name="Beta Solar", business_type="both", contact_email="b@b.in", contact_phone="9999999992")

    ctx1 = WorkspaceAuthorizationContext(str(u1.id), str(c1.id), c1.name, c1.slug, "both", "owner", "active")
    ctx2 = WorkspaceAuthorizationContext(str(u2.id), str(c2.id), c2.name, c2.slug, "both", "owner", "active")

    lead = create_lead(ctx=ctx1, actor=u1, data={"customer_name": "Rohan Kulkarni", "phone": "9820012345", "requirement_type": "residential"})
    with pytest.raises(CrmServiceError):
        get_visible_lead_or_raise(ctx2, u2, str(lead.id))
