import re
from datetime import date, timedelta
from decimal import Decimal

import pytest

from swaffy.extensions import db
from swaffy.models import Lead, Quotation, SolarCalculation, SolarCalculatorConfigVersion
from swaffy.security import WorkspaceAuthorizationContext
from swaffy.services.calc_engine import (
    DEFAULT_MSEDCL_TARIFFS,
    CalculatorValidationError,
    calculate_pm_surya_ghar_subsidy,
    calculate_solar_assessment,
    compute_msedcl_monthly_bill,
    default_full_calculator_config,
    get_active_calculator_config,
    save_calculator_config_version,
    solve_kwh_from_monthly_bill,
)
from swaffy.services.crm_svc import create_lead
from swaffy.services.quote_svc import (
    add_line_item,
    build_official_pdf_snapshot,
    create_draft_quotation,
    render_official_quotation_pdf_bytes,
)
from swaffy.services.workspace_svc import create_company_workspace, register_user


def _csrf_form(html: str) -> str:
    m = re.search(r'name="csrf_token"\s+value="([^"]+)"', html)
    return m.group(1) if m else ""


def _csrf_cookie(client) -> str:
    c = client.get_cookie("csrf_access_token")
    return c.value if c else ""


def _login(client, email: str, password: str = "Password123!"):
    c = _csrf_cookie(client)
    if c:
        client.post("/logout", data={"csrf_token": c})
    csrf = _csrf_form(client.get("/login").get_data(as_text=True))
    res = client.post("/login", data={"csrf_token": csrf, "email": email, "password": password})
    assert res.status_code == 302
    return res


def test_msedcl_slab_bill_and_inverse_solver_accuracy():
    # Verify forward bill + reverse kWh solver round-trip matches exactly for LT-I 1-Phase
    lt1 = DEFAULT_MSEDCL_TARIFFS["msedcl_lt1_res_1p"]
    bill_350 = compute_msedcl_monthly_bill(350.0, lt1)
    assert bill_350["fixedChargeInr"] == 130.0
    assert bill_350["wheelingChargeInr"] == round(350.0 * 1.60, 2)
    # Slab math: 100*3.96 + 200*10.80 + 50*15.03 = 396 + 2160 + 751.50 = 3307.50
    assert bill_350["energyChargeInr"] == 3307.50
    # Total pre-ED = 130 + 3307.5 + 560 = 3997.50; ED @ 16% = 639.60; Total = 4637.10
    assert bill_350["electricityDutyInr"] == 639.60
    assert bill_350["totalBillInr"] == 4637.10

    solved_kwh, below_min = solve_kwh_from_monthly_bill(4637.10, lt1)
    assert below_min is False
    assert abs(solved_kwh - 350.0) < 0.05

    # Below fixed charge minimum -> 0 kWh and below_min flag True
    solved_low, below_min_low = solve_kwh_from_monthly_bill(100.0, lt1)
    assert below_min_low is True
    assert solved_low == 0.0


def test_residential_commercial_industrial_tariff_and_subsidy_eligibility():
    # 1. Residential eligible for PM Surya Ghar (LT-I)
    res = calculate_solar_assessment(
        {
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 350,
            "applyPmSuryaGharSubsidy": True,
        }
    )
    assert res["financials"]["subsidyEligible"] is True
    assert res["financials"]["subsidyInr"] > 0
    assert res["consumption"]["postSolarBillMonthlyInr"] >= res["consumption"]["nonOffsettableChargesMonthlyInr"]
    assert res["sizing"]["actualDcCapacityKwp"] == round(res["sizing"]["estimatedPanelCount"] * res["sizing"]["panelWattageW"] / 1000.0, 3)

    # 2. Residential RWA/GHS special provision
    assert calculate_pm_surya_ghar_subsidy(50.0, segment="residential", is_rwa_common_area=True) == 900000

    # 3. Commercial customer: subsidy MUST be 0 even if toggle passed as True; demand charge remains payable
    com = calculate_solar_assessment(
        {
            "segment": "commercial",
            "tariffCategory": "msedcl_lt2_com_gt20",
            "locationKey": "mumbai",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 8000,
            "contractDemandKva": 60,
            "applyPmSuryaGharSubsidy": True,
        }
    )
    assert com["financials"]["subsidyEligible"] is False
    assert com["financials"]["subsidyInr"] == 0
    assert any(w["code"] == "SUBSIDY_NOT_APPLICABLE_CI" for w in com["warnings"])
    assert com["consumption"]["nonOffsettableChargesMonthlyInr"] > 0
    assert com["consumption"]["postSolarBillMonthlyInr"] >= com["consumption"]["nonOffsettableChargesMonthlyInr"]

    # 4. Industrial customer: LT-V tariff & subsidy strictly 0
    ind = calculate_solar_assessment(
        {
            "segment": "industrial",
            "tariffCategory": "msedcl_lt5_ind_gt20",
            "locationKey": "nagpur",
            "inputMode": "annual_kwh",
            "annualConsumptionKwh": 180000,
            "contractDemandKva": 120,
            "applyPmSuryaGharSubsidy": True,
        }
    )
    assert ind["segment"] == "industrial"
    assert ind["financials"]["subsidyInr"] == 0
    assert ind["consumption"]["annualConsumptionKwh"] == 180000.0


def test_locations_tilt_shading_and_system_compatibility_checks():
    nagpur = calculate_solar_assessment({"segment": "residential", "locationKey": "nagpur", "manualCapacityKw": 3.0})
    mumbai = calculate_solar_assessment({"segment": "residential", "locationKey": "mumbai", "manualCapacityKw": 3.0})
    north = calculate_solar_assessment({"segment": "residential", "locationKey": "pune", "tiltOrientation": "north_suboptimal", "manualCapacityKw": 3.0})
    south = calculate_solar_assessment({"segment": "residential", "locationKey": "pune", "tiltOrientation": "south_optimal", "manualCapacityKw": 3.0})
    unknown_loc = calculate_solar_assessment({"segment": "residential", "locationKey": "custom_other", "manualCapacityKw": 3.0})

    # Nagpur higher GHI than Mumbai coastal monsoon profile
    assert nagpur["generation"]["annualGenerationYear1Kwh"] > mumbai["generation"]["annualGenerationYear1Kwh"]
    assert south["generation"]["annualGenerationYear1Kwh"] > north["generation"]["annualGenerationYear1Kwh"]
    assert len(nagpur["generation"]["monthlySeasonalProfile"]) == 12
    assert unknown_loc["assumptions"]["isLocationVerified"] is False
    assert any(w["code"] == "LOCATION_IRRADIATION_ESTIMATE" for w in unknown_loc["warnings"])

    # High consumption + tight roof area caps recommendation cleanly while distinguishing uncapped size
    roof_cap = calculate_solar_assessment(
        {
            "segment": "commercial",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 5000,
            "availableRoofAreaSqft": 1000,
        }
    )
    assert roof_cap["sizing"]["isRoofConstrained"] is True
    assert roof_cap["sizing"]["roofMaxCapacityKw"] < roof_cap["sizing"]["uncappedRecommendedKw"]
    assert any(w["code"] == "ROOF_AREA_CONSTRAINED" for w in roof_cap["warnings"])

    # DC/AC inverter incompatibility warning
    bad_inv = calculate_solar_assessment(
        {
            "segment": "residential",
            "locationKey": "pune",
            "manualCapacityKw": 5.0,
            "inverterCapacityKw": 2.0,  # DC/AC ratio > 2.5
        }
    )
    assert any(w["code"] == "INVERTER_DC_AC_MISMATCH" for w in bad_inv["warnings"])


def test_net_metering_vs_net_billing_and_cost_gst_payback_roi():
    # Same 3.0 kW system, 400 kWh/mo consumption, 30% direct daytime self-consumption -> 70% needs night import.
    # Under Net Metering exports bank 1:1 against night imports (retail rate); under Net Billing exports only earn APPC (3.10).
    nm = calculate_solar_assessment(
        {
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 400,
            "manualCapacityKw": 3.0,
            "settlementMode": "net_metering",
            "exportTariffPerKwh": 3.10,
            "selfConsumptionRatioPct": 30.0,
        }
    )
    nb = calculate_solar_assessment(
        {
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 400,
            "manualCapacityKw": 3.0,
            "settlementMode": "net_billing",
            "exportTariffPerKwh": 3.10,
            "selfConsumptionRatioPct": 30.0,
        }
    )
    assert nm["financials"]["year1GrossBillSavingsInr"] > nb["financials"]["year1GrossBillSavingsInr"]
    assert nm["generation"]["year1NetMeteringOffsetKwh"] > 0
    assert nb["generation"]["year1NetMeteringOffsetKwh"] == 0

    # Verify cost breakdown + 8.9% Composite GST + Discount + Margin + Payback + ROI math
    costed = calculate_solar_assessment(
        {
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 350,
            "manualCapacityKw": 3.0,  # 6 x 550W = 3.3 kWp
            "costPerKwInr": 50000.0,
            "dealerMarginPct": 10.0,
            "discountInr": 5000.0,
            "gstRatePct": 8.9,
            "omCostPerKwYearInr": 600.0,
            "applyPmSuryaGharSubsidy": True,
        }
    )
    cb = costed["costBreakdown"]
    assert cb["baseProjectCostInr"] == cb["panelsCostInr"] + cb["inverterCostInr"] + cb["structureCostInr"] + cb["bosCablesProtectionCostInr"] + cb["installationTransportCostInr"] + cb["otherExpensesInr"]
    assert cb["sellingPriceBeforeDiscountInr"] == cb["baseProjectCostInr"] + cb["dealerMarginInr"]
    assert cb["taxableAmountInr"] == cb["sellingPriceBeforeDiscountInr"] - cb["discountInr"]
    assert cb["gstAmountInr"] == round(cb["taxableAmountInr"] * 8.9 / 100.0)
    assert cb["finalQuotationPriceInr"] == cb["taxableAmountInr"] + cb["gstAmountInr"]
    assert costed["financials"]["netCostInr"] == cb["finalQuotationPriceInr"] - costed["financials"]["subsidyInr"]
    assert costed["financials"]["year1AnnualSavingsInr"] == costed["financials"]["year1GrossBillSavingsInr"] - costed["financials"]["annualOmCostInr"]
    expected_payback = round(costed["financials"]["netCostInr"] / costed["financials"]["year1AnnualSavingsInr"], 1)
    assert costed["financials"]["paybackYears"] == expected_payback


def test_zero_or_negative_net_savings_and_strict_validation(app, client):
    # Zero/low bill below fixed charge with zero-export (or high O&M) -> net annual savings <= 0 -> payback MUST be None
    zero_sav = calculate_solar_assessment(
        {
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "bill",
            "monthlyBillInr": 100.0,
            "settlementMode": "behind_meter",
            "manualCapacityKw": 1.0,
        }
    )
    assert zero_sav["financials"]["year1AnnualSavingsInr"] <= 0
    assert zero_sav["financials"]["paybackYears"] is None
    assert any(w["code"] == "NON_POSITIVE_NET_SAVINGS" for w in zero_sav["warnings"])

    # Invalid inputs rejected strictly
    for bad in (
        {"segment": "residential", "inputMode": "bill", "monthlyBillInr": -500},
        {"segment": "commercial", "inputMode": "kwh", "monthlyConsumptionKwh": 0},
        {"segment": "invalid_seg", "inputMode": "bill", "monthlyBillInr": 1000},
        {"segment": "residential", "inputMode": "bill", "monthlyBillInr": 2000, "shadingLossPct": 95},
    ):
        with pytest.raises(CalculatorValidationError):
            calculate_solar_assessment(bad, strict_validate=True)

    # Preview API returns HTTP 400 with actionable error messages
    owner = register_user(email="calc_val@solar.in", password="Password123!", full_name="Val Owner")
    create_company_workspace(owner=owner, company_name="ValSolar", business_type="both", contact_email="val@solar.in", contact_phone="9876500001")
    db.session.commit()
    _login(client, owner.email)
    csrf = _csrf_cookie(client)
    bad_resp = client.post(
        "/api/calculator/preview",
        json={"segment": "residential", "inputMode": "bill", "monthlyBillInr": -100},
        headers={"X-CSRF-TOKEN": csrf},
    )
    assert bad_resp.status_code == 400
    assert len(bad_resp.get_json()["errors"]) >= 1


def test_admin_versioning_expiry_warning_and_quotation_pdf_sync(app, client):
    owner = register_user(email="calc_ver@solar.in", password="Password123!", full_name="Ver Owner")
    comp = create_company_workspace(owner=owner, company_name="VerSolar", business_type="both", contact_email="ver@solar.in", contact_phone="9876500002")
    ctx = WorkspaceAuthorizationContext(str(owner.id), str(comp.id), comp.name, comp.slug, "both", "owner", "active")

    # Save an expired config version v1
    cfg = default_full_calculator_config()
    save_calculator_config_version(
        company_id=comp.id,
        actor=owner,
        config_json=cfg,
        effective_from=date.today() - timedelta(days=30),
        valid_until=date.today() - timedelta(days=2),
        policy_source_note="Old Tariff Order Test",
        change_notes="Expired test schedule",
    )
    lead = create_lead(ctx=ctx, actor=owner, data={"customer_name": "Kulkarni Bungalow", "phone": "9820001122", "city": "Pune", "requirement_type": "residential"})
    db.session.commit()

    # Check expiry warning appears on /calculator preview
    _login(client, owner.email)
    calc_html = client.get(f"/calculator?lead_id={lead.id}").get_data(as_text=True)
    assert "expired on" in calc_html

    # Renew config to v2 via Admin Settings POST
    csrf = _csrf_form(client.get("/settings/calculator").get_data(as_text=True))
    set_res = client.post(
        "/settings/calculator",
        data={
            "csrf_token": csrf,
            "effective_from": date.today().isoformat(),
            "valid_until": (date.today() + timedelta(days=365)).isoformat(),
            "policy_source_note": "MERC Case No. 75 of 2025 Verified",
            "change_notes": "Renewed annual schedule",
            "is_verified": "on",
            "res_cost": "54000",
            "res_gst": "8.9",
        },
    )
    assert set_res.status_code == 302
    assert db.session.query(SolarCalculatorConfigVersion).filter_by(company_id=comp.id).count() == 2
    assert get_active_calculator_config(comp.id)["isExpired"] is False

    # Save a SolarCalculation via /calculator POST -> links config_version_id & syncs Lead!
    c_form = client.get(f"/calculator?lead_id={lead.id}").get_data(as_text=True)
    c_csrf = _csrf_form(c_form)
    save_res = client.post(
        "/calculator",
        data={
            "csrf_token": c_csrf,
            "segment": "residential",
            "tariffCategory": "msedcl_lt1_res_1p",
            "locationKey": "pune",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": "400",
            "applyPmSuryaGharSubsidy": "on",
            "title": "Kulkarni 3.3kWp",
            "lead_id": str(lead.id),
            "sync_to_lead": "on",
        },
    )
    assert save_res.status_code == 302

    calc = db.session.query(SolarCalculation).filter_by(company_id=comp.id, title="Kulkarni 3.3kWp").one()
    assert calc.config_version_id is not None
    db.session.refresh(lead)
    assert float(lead.expected_capacity_kw) == float(calc.recommended_system_kw)

    # Create Quotation from calculation -> Verify PDF & HTML use EXACT calculation yield & subsidy
    nq_html = client.get(f"/quotations/new?calculation_id={calc.id}").get_data(as_text=True)
    assert str(calc.recommended_system_kw) in nq_html

    q = create_draft_quotation(
        ctx=ctx,
        actor=owner,
        data={
            "lead_id": str(lead.id),
            "calculation_id": str(calc.id),
            "title": "Kulkarni Solar Quote",
            "segment": "residential",
            "system_capacity_kw": str(calc.recommended_system_kw),
            "subsidy_inr": str(calc.subsidy_inr),
            "customer_name": lead.customer_name,
        },
    )
    add_line_item(ctx=ctx, quotation=q, company_product=None, item_name="Solar EPC Turnkey Package", description="", hsn_code="8541", unit_of_measure="set", quantity=Decimal("1"), unit_price_inr=Decimal(str(calc.outputs_snapshot["costBreakdown"]["taxableAmountInr"])), gst_rate_pct=Decimal("8.9"))
    db.session.commit()

    snap = build_official_pdf_snapshot(q)
    expected_ann_gen = int(round(calc.outputs_snapshot["generation"]["annualGenerationYear1Kwh"]))
    assert snap["solarAssessment"]["annualGenerationYear1Kwh"] == calc.outputs_snapshot["generation"]["annualGenerationYear1Kwh"]
    pdf_bytes = render_official_quotation_pdf_bytes(snap)
    assert pdf_bytes.startswith(b"%PDF")

    q_html = client.get(f"/quotations/{q.id}").get_data(as_text=True)
    assert f"~{expected_ann_gen} kWh/yr" in q_html


def test_pan_india_states_discoms_and_non_substitution(app, client):
    # 1. Maharashtra / MSEDCL Residential & Commercial
    mh_res = calculate_solar_assessment(
        {
            "segment": "residential",
            "stateCode": "MH",
            "cityName": "Pune",
            "discomCode": "msedcl",
            "tariffCategory": "msedcl_lt1_res_1p",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 350,
            "sanctionedLoadKw": 5.0,
        }
    )
    assert mh_res["assumptions"]["stateCode"] == "MH"
    assert mh_res["assumptions"]["discomCode"] == "msedcl"
    assert mh_res["assumptions"]["tariffVerified"] is True

    mh_com = calculate_solar_assessment(
        {
            "segment": "commercial",
            "stateCode": "MH",
            "cityName": "Nagpur",
            "discomCode": "msedcl",
            "tariffCategory": "msedcl_lt2_com_lt20",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 1200,
            "contractDemandOrSanctionedLoadKw": 15.0,
        }
    )
    assert mh_com["assumptions"]["tariffCategory"] == "msedcl_lt2_com_lt20"
    assert mh_com["assumptions"]["tariffVerified"] is True
    assert mh_com["financials"]["subsidyInr"] == 0.0

    # 2. Other verified states: Karnataka (BESCOM), Delhi (BRPL), Gujarat (UGVCL)
    ka_res = calculate_solar_assessment(
        {
            "segment": "residential",
            "stateCode": "KA",
            "cityName": "Bengaluru",
            "discomCode": "bescom",
            "tariffCategory": "kerc_bescom_lt2_dom",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 400,
            "sanctionedLoadKw": 4.0,
        }
    )
    assert ka_res["assumptions"]["stateCode"] == "KA"
    assert ka_res["assumptions"]["discomCode"] == "bescom"
    assert ka_res["assumptions"]["sercName"] == "KERC"
    assert ka_res["assumptions"]["tariffVerified"] is True

    dl_res = calculate_solar_assessment(
        {
            "segment": "residential",
            "stateCode": "DL",
            "cityName": "New Delhi",
            "discomCode": "brpl",
            "tariffCategory": "derc_brpl_dom",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 450,
            "sanctionedLoadKw": 4.0,
        }
    )
    assert dl_res["assumptions"]["stateCode"] == "DL"
    assert dl_res["assumptions"]["sercName"] == "DERC"
    assert dl_res["assumptions"]["tariffVerified"] is True

    gj_res = calculate_solar_assessment(
        {
            "segment": "residential",
            "stateCode": "GJ",
            "cityName": "Gandhinagar",
            "discomCode": "ugvcl",
            "tariffCategory": "gerc_ugvcl_rgp_urban",
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 350,
            "sanctionedLoadKw": 4.0,
        }
    )
    assert gj_res["assumptions"]["stateCode"] == "GJ"
    assert gj_res["assumptions"]["sercName"] == "GERC"
    assert gj_res["assumptions"]["tariffVerified"] is True

    # 3. Unavailable tariff state/DISCOM (Tamil Nadu / TANGEDCO) MUST NOT substitute MSEDCL
    tn_unavail = calculate_solar_assessment(
        {
            "segment": "residential",
            "stateCode": "TN",
            "cityName": "Chennai",
            "discomCode": "tangedco",
            "tariffCategory": "msedcl_lt1_res_1p",  # even if stale MSEDCL value passed, must be rejected!
            "inputMode": "kwh",
            "monthlyConsumptionKwh": 400,
        }
    )
    assert tn_unavail["assumptions"]["stateCode"] == "TN"
    assert tn_unavail["assumptions"]["discomCode"] == "tangedco"
    assert tn_unavail["assumptions"]["tariffCategory"] == "custom_flat"
    assert tn_unavail["assumptions"]["tariffVerified"] is False
    assert any(w["code"] == "DISCOM_TARIFF_UNAVAILABLE" for w in tn_unavail["warnings"])

    # 4. Custom flat tariff override works transparently and stays labelled as estimate
    custom_est = calculate_solar_assessment(
        {
            "segment": "commercial",
            "stateCode": "TN",
            "cityName": "Coimbatore",
            "discomCode": "tangedco",
            "tariffCategory": "custom_flat",
            "energyTariffPerKwh": 8.50,
            "inputMode": "bill",
            "monthlyBillInr": 17000,
        }
    )
    assert custom_est["assumptions"]["tariffCategory"] == "custom_flat"
    assert custom_est["assumptions"]["tariffVerified"] is False
    assert any(w["code"] == "CUSTOM_FLAT_TARIFF_ESTIMATE" for w in custom_est["warnings"])
    assert custom_est["consumption"]["estimatedMonthlyConsumptionKwh"] == 2000

    # 5. Multi-DISCOM lookup API + Admin tariff creation for TN/TANGEDCO via HTTP
    owner = register_user(email="panindia@solar.in", password="Password123!", full_name="PanIndia Owner")
    create_company_workspace(
        owner=owner,
        company_name="PanIndia Solar",
        business_type="both",
        contact_email="pan@solar.in",
        contact_phone="9876540001",
    )
    db.session.commit()
    _login(client, owner.email)

    # Mumbai multi-DISCOM response + consumer bill auto-detection
    mum_resp = client.get("/api/calculator/discoms?state=MH&city=Mumbai&bill_no=1234567890").get_json()
    mum_codes = {d["code"] for d in mum_resp["discoms"]}
    assert {"msedcl", "adani_mumbai", "tata_power_mumbai", "best_mumbai"}.issubset(mum_codes)
    assert mum_resp["detectedDiscom"] == "best_mumbai"
    # BESCOM tariffs contain NO MSEDCL categories
    ka_resp = client.get("/api/calculator/discoms?state=KA&city=Bengaluru").get_json()
    bescom_tariffs = {t["code"] for t in ka_resp["tariffsByDiscom"]["bescom"]}
    assert "kerc_bescom_lt2_dom" in bescom_tariffs
    assert "msedcl_lt1_res_1p" not in bescom_tariffs

    # Admin configures TANGEDCO commercial tariff via /settings/calculator
    set_csrf = _csrf_form(client.get("/settings/calculator").get_data(as_text=True))
    add_res = client.post(
        "/settings/calculator",
        data={
            "csrf_token": set_csrf,
            "policy_source_note": "Added TNERC Commercial",
            "new_tf_state": "TN",
            "new_tf_discom": "tangedco",
            "new_tf_seg": "commercial",
            "new_tf_label": "TNERC LT-V Commercial",
            "new_tf_rate": "9.10",
            "new_tf_fixed_kw": "180",
            "new_tf_eff_date": "2026-04-01",
            "new_tf_source": "TNERC Tariff Order 2025-26",
        },
    )
    assert add_res.status_code == 302
    tn_resp = client.get("/api/calculator/discoms?state=TN&city=Chennai").get_json()
    tn_tariffs = {t["code"]: t for t in tn_resp["tariffsByDiscom"]["tangedco"]}
    assert any(t["label"] == "TNERC LT-V Commercial" and t["verified"] for t in tn_tariffs.values())

