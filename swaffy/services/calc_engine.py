"""Pure Python Indian Solar Sizing & 25-Year Financial Calculation Engine."""
from __future__ import annotations

import copy
import math
from typing import Any

DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG: dict[str, Any] = {
    "segment": "residential",
    "energyTariffPerKwh": 8.0,
    "generationFactorKwhPerKwMonth": 120.0,
    "costPerKwInr": 60000.0,
    "roofAreaPerKwSqft": 100.0,
    "panelWattageW": 550.0,
    "minSystemKw": 1.0,
    "maxSystemKw": 10.0,
    "stepKw": 0.5,
    "annualDegradationPct": 0.5,
    "exportTariffPerKwh": 0.0,
    "co2KgPerKwh": 0.82,
    "co2KgPerTreePerYear": 20.0,
    "subsidy": {
        "schemeName": "PM Surya Ghar: Muft Bijli Yojana",
        "tier1CapKw": 2.0,
        "tier1RatePerKwInr": 30000.0,
        "tier2CapKw": 3.0,
        "tier2RatePerKwInr": 18000.0,
        "maxCentralSubsidyInr": 78000.0,
        "eligibilityDisclaimer": (
            "PM Surya Ghar subsidy applies strictly to eligible residential domestic "
            "connections using DCR-compliant modules and approved DISCOM net-metering."
        ),
    },
}

DEFAULT_COMMERCIAL_CALCULATOR_CONFIG: dict[str, Any] = {
    "segment": "commercial",
    "energyTariffPerKwh": 9.5,
    "generationFactorKwhPerKwMonth": 120.0,
    "costPerKwInr": 50000.0,
    "roofAreaPerKwSqft": 80.0,
    "roofAreaByTypeSqftPerKw": {"rcc_flat": 95.0, "tin_shed": 80.0, "ground_mount": 110.0, "carport": 90.0, "other": 80.0},
    "panelWattageW": 550.0,
    "minSystemKw": 1.0,
    "maxSystemKw": 2000.0,
    "stepKw": 1.0,
    "defaultSelfConsumptionPct": 80.0,
    "annualDegradationPct": 0.5,
    "exportTariffPerKwh": 0.0,
    "dcToAcRatio": 1.15,
    "co2KgPerKwh": 0.82,
    "co2KgPerTreePerYear": 20.0,
}

PROJECTION_YEARS = 25
FIVE_YEAR_WINDOW = 5
MAX_PAYBACK_SEARCH_YEARS = 100


def merge_company_calculator_defaults(raw: dict | None) -> tuple[dict, dict]:
    res = copy.deepcopy(DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG)
    com = copy.deepcopy(DEFAULT_COMMERCIAL_CALCULATOR_CONFIG)
    if isinstance(raw, dict):
        if isinstance(raw.get("residential"), dict):
            res.update({k: v for k, v in raw["residential"].items() if v is not None and k != "subsidy"})
        if isinstance(raw.get("commercial"), dict):
            com.update({k: v for k, v in raw["commercial"].items() if v is not None and k != "roofAreaByTypeSqftPerKw"})
    return res, com


def clamp_number(value: float, min_val: float, max_val: float) -> float:
    return min(max_val, max(min_val, value)) if math.isfinite(value) else min_val


def round_to_nearest_step(value: float, step: float = 0.5) -> float:
    if not math.isfinite(value) or value <= 0 or not math.isfinite(step) or step <= 0:
        return 0.0
    inv = 1.0 / step
    return math.floor(value * inv + 0.5 + 1e-12) / inv


def floor_to_nearest_step(value: float, step: float = 0.5) -> float:
    if not math.isfinite(value) or value <= 0 or not math.isfinite(step) or step <= 0:
        return 0.0
    inv = 1.0 / step
    return math.floor(value * inv + 1e-9) / inv


def _f(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        n = float(value)
        return n if math.isfinite(n) else None
    except (TypeError, ValueError):
        return None


def _nonneg(v: Any, fb: float = 0.0) -> float:
    n = _f(v)
    return fb if n is None else max(0.0, n)


def _pos(v: Any, fb: float) -> float:
    n = _f(v)
    return fb if n is None or n <= 0 else n


def calculate_pm_surya_ghar_subsidy(system_kw: float, cfg: dict | None = None) -> int:
    sub = cfg or DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG["subsidy"]
    if not math.isfinite(system_kw) or system_kw <= 0:
        return 0
    t1 = max(0.0, float(sub["tier1CapKw"]))
    t2 = max(t1, float(sub["tier2CapKw"]))
    r1 = max(0.0, float(sub["tier1RatePerKwInr"]))
    r2 = max(0.0, float(sub["tier2RatePerKwInr"]))
    cap = max(0.0, float(sub["maxCentralSubsidyInr"]))

    if system_kw <= t1:
        raw = system_kw * r1
    elif system_kw <= t2:
        raw = t1 * r1 + (system_kw - t1) * r2
    else:
        raw = t1 * r1 + (t2 - t1) * r2
    return round(min(max(0.0, raw), cap))


def _resolve_consumption(mode: str | None, bill: Any, kwh: Any, fixed: Any, tariff: float) -> dict[str, Any]:
    has_kwh = _f(kwh) is not None
    resolved_mode = mode or ("kwh" if has_kwh and _f(bill) is None else "bill")
    fixed_chg = _nonneg(fixed, 0.0)

    if resolved_mode == "kwh":
        m_kwh = _nonneg(kwh, 0.0)
        spend = round(m_kwh * tariff)
        exp_bill = _f(bill)
        r_bill = round(max(0.0, exp_bill)) if exp_bill is not None else round(spend + fixed_chg)
        return {
            "inputModeResolved": resolved_mode,
            "monthlyBillInr": r_bill,
            "monthlyFixedOrDemandChargeInr": round(fixed_chg),
            "monthlyBillableEnergySpendInr": spend,
            "estimatedMonthlyConsumptionKwh": round(m_kwh * 100) / 100,
            "annualConsumptionKwh": m_kwh * 12,
        }

    raw_bill = round(_nonneg(bill, 0.0))
    spend = max(0.0, raw_bill - fixed_chg)
    m_kwh = spend / tariff if tariff > 0 else 0.0
    return {
        "inputModeResolved": resolved_mode,
        "monthlyBillInr": raw_bill,
        "monthlyFixedOrDemandChargeInr": round(fixed_chg),
        "monthlyBillableEnergySpendInr": round(spend),
        "estimatedMonthlyConsumptionKwh": round(m_kwh * 100) / 100,
        "annualConsumptionKwh": m_kwh * 12,
    }


def _split_energy(segment: str, gen_kwh: float, cons_kwh: float, self_pct: float | None) -> tuple[float, float]:
    if gen_kwh <= 0:
        return 0.0, 0.0
    if segment == "residential":
        self_c = min(gen_kwh, cons_kwh) if cons_kwh > 0 else 0.0
        return self_c, max(0.0, gen_kwh - self_c)
    ratio = clamp_number(self_pct if self_pct is not None else 80.0, 0.0, 100.0) / 100.0
    self_c = min(gen_kwh * ratio, cons_kwh) if cons_kwh > 0 else 0.0
    return self_c, max(0.0, gen_kwh - self_c)


def _core_calc(
    *,
    segment: str,
    consumption: dict[str, Any],
    assumptions: dict[str, Any],
    manual_kw: float | None,
    roof_sqft: float | None,
    sanctioned_kw: float | None,
    dc_to_ac: float,
    co2_kg_kwh: float,
    co2_tree_yr: float,
    subsidy_fn,
) -> dict[str, Any]:
    warnings: list[dict[str, str]] = []
    if consumption["estimatedMonthlyConsumptionKwh"] <= 0 and manual_kw is None:
        warnings.append({"code": "ZERO_CONSUMPTION_INPUT", "severity": "warning", "message": "Enter a monthly bill, kWh consumption, or manual capacity override."})

    raw_kw = consumption["estimatedMonthlyConsumptionKwh"] / assumptions["generationFactorKwhPerKwMonth"] if consumption["estimatedMonthlyConsumptionKwh"] > 0 else 0.0
    uncapped_kw = clamp_number(round_to_nearest_step(raw_kw, assumptions["stepKw"]), assumptions["minSystemKw"], assumptions["maxSystemKw"]) if raw_kw > 0 else 0.0
    roof_max = floor_to_nearest_step(roof_sqft / assumptions["roofAreaPerKwSqft"], assumptions["stepKw"]) if roof_sqft is not None else None

    is_manual = manual_kw is not None
    rec_kw = uncapped_kw
    is_roof_constrained = False

    if is_manual:
        rec_kw = clamp_number(round_to_nearest_step(manual_kw, assumptions["stepKw"]), 0.0, assumptions["maxSystemKw"])
        if roof_max is not None and rec_kw > roof_max:
            is_roof_constrained = True
            warnings.append({"code": "MANUAL_EXCEEDS_ROOF_AREA", "severity": "warning", "message": f"Selected {rec_kw:.1f} kW exceeds estimated {roof_max:.1f} kW roof limit."})
    elif roof_max is not None and uncapped_kw > roof_max:
        rec_kw = roof_max
        is_roof_constrained = True
        warnings.append({"code": "ROOF_AREA_CONSTRAINED", "severity": "warning", "message": f"System capped at {roof_max:.1f} kW due to available roof area."})

    exceeds_sanctioned = sanctioned_kw is not None and rec_kw > sanctioned_kw
    if exceeds_sanctioned:
        warnings.append({"code": "EXCEEDS_SANCTIONED_LOAD", "severity": "warning", "message": f"Recommended {rec_kw:.1f} kW exceeds sanctioned load ({sanctioned_kw} kW)."})

    panel_count = math.ceil((rec_kw * 1000.0) / assumptions["panelWattageW"]) if rec_kw > 0 else 0
    inv_kw = round((rec_kw / dc_to_ac) * 10.0) / 10.0 if rec_kw > 0 else 0.0
    req_roof = round(rec_kw * assumptions["roofAreaPerKwSqft"])

    gross_cost = round(rec_kw * assumptions["costPerKwInr"])
    subsidy = min(gross_cost, subsidy_fn(rec_kw)) if assumptions["subsidyEligible"] and rec_kw > 0 else 0
    net_cost = max(0, gross_cost - subsidy)

    m_gen_y1 = round(rec_kw * assumptions["generationFactorKwhPerKwMonth"] * 100) / 100
    a_gen_y1 = m_gen_y1 * 12.0
    y1_self, y1_export = _split_energy(segment, a_gen_y1, consumption["annualConsumptionKwh"], assumptions["selfConsumptionRatioPct"])

    annual_grid_spend = round(consumption["monthlyBillableEnergySpendInr"] * 12)
    timeline: list[dict[str, Any]] = []
    cum_sav = 0
    life_gen = 0.0

    for yr in range(1, PROJECTION_YEARS + 1):
        deg = math.pow(1.0 - assumptions["annualDegradationPct"] / 100.0, yr - 1)
        ann_gen = round(a_gen_y1 * deg * 100) / 100
        life_gen += ann_gen
        s_kwh, e_kwh = _split_energy(segment, ann_gen, consumption["annualConsumptionKwh"], assumptions["selfConsumptionRatioPct"])
        ann_sav = round(s_kwh * assumptions["energyTariffPerKwh"] + e_kwh * assumptions["exportTariffPerKwh"])
        cum_sav += ann_sav
        timeline.append(
            {
                "year": yr,
                "annualGenerationKwh": ann_gen,
                "annualEnergySavingsInr": ann_sav,
                "cumulativeSavingsInr": cum_sav,
                "cumulativeGridEnergySpendWithoutSolarInr": annual_grid_spend * yr,
                "cumulativeNetPositionInr": max(0, cum_sav - net_cost),
            }
        )

    y1_sav = timeline[0]["annualEnergySavingsInr"]
    five_yr_sav = timeline[FIVE_YEAR_WINDOW - 1]["cumulativeSavingsInr"]
    payback: float | None = None
    if y1_sav <= 0:
        payback = None
    elif net_cost <= 0:
        payback = 0.0
    else:
        idx = next((i for i, r in enumerate(timeline) if r["cumulativeSavingsInr"] >= net_cost), -1)
        if idx >= 0:
            prev_c = 0 if idx == 0 else timeline[idx - 1]["cumulativeSavingsInr"]
            cur_s = timeline[idx]["annualEnergySavingsInr"]
            payback = round(idx + ((net_cost - prev_c) / cur_s if cur_s > 0 else 1.0), 1)
        else:
            payback = round(net_cost / y1_sav, 1)

    y1_co2 = round(a_gen_y1 * co2_kg_kwh)
    return {
        "segment": segment,
        "assumptions": assumptions,
        "consumption": consumption,
        "sizing": {
            "uncappedRecommendedKw": uncapped_kw,
            "roofMaxCapacityKw": roof_max,
            "recommendedSystemKw": rec_kw,
            "isManualOverride": is_manual,
            "isRoofConstrained": is_roof_constrained,
            "exceedsSanctionedLoad": exceeds_sanctioned,
            "sanctionedLoadKw": sanctioned_kw,
            "estimatedPanelCount": panel_count,
            "estimatedInverterKw": inv_kw,
            "requiredRoofAreaSqft": req_roof,
            "availableRoofAreaSqft": roof_sqft,
        },
        "generation": {
            "monthlyGenerationYear1Kwh": round(m_gen_y1),
            "annualGenerationYear1Kwh": round(a_gen_y1),
            "year1SelfConsumedOrOffsetKwh": round(y1_self),
            "year1ExportedOrSurplusKwh": round(y1_export),
            "lifetime25YearGenerationKwh": round(life_gen),
        },
        "financials": {
            "grossCostInr": gross_cost,
            "subsidyInr": subsidy,
            "netCostInr": net_cost,
            "year1AnnualSavingsInr": y1_sav,
            "fiveYearSavingsInr": five_yr_sav,
            "twentyFiveYearSavingsInr": cum_sav,
            "twentyFiveYearNetGainInr": max(0, cum_sav - net_cost),
            "breaksEvenWithin25Years": y1_sav > 0 and cum_sav >= net_cost,
            "paybackYears": payback,
        },
        "environment": {
            "year1Co2SavedKg": y1_co2,
            "lifetime25YearCo2SavedTonnes": round((life_gen * co2_kg_kwh) / 1000.0, 1),
            "equivalentTreesYear1": round(y1_co2 / co2_tree_yr),
        },
        "timeline": timeline,
        "warnings": warnings,
    }


def calculate_residential_solar(input_data: dict[str, Any], company_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    cfg = company_defaults or DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    tariff = _nonneg(input_data.get("energyTariffPerKwh"), float(cfg["energyTariffPerKwh"]))
    consumption = _resolve_consumption(
        input_data.get("inputMode"), input_data.get("monthlyBillInr"), input_data.get("monthlyConsumptionKwh"), input_data.get("monthlyFixedChargeInr"), tariff
    )
    subsidy_req = input_data.get("applyPmSuryaGharSubsidy") is not False
    assumptions = {
        "segment": "residential",
        "energyTariffPerKwh": tariff,
        "exportTariffPerKwh": _nonneg(input_data.get("exportTariffPerKwh"), float(cfg["exportTariffPerKwh"])),
        "generationFactorKwhPerKwMonth": _pos(input_data.get("generationFactorKwhPerKwMonth"), float(cfg["generationFactorKwhPerKwMonth"])),
        "costPerKwInr": _nonneg(input_data.get("costPerKwInr"), float(cfg["costPerKwInr"])),
        "roofAreaPerKwSqft": _pos(input_data.get("roofAreaPerKwSqft"), float(cfg["roofAreaPerKwSqft"])),
        "panelWattageW": _pos(input_data.get("panelWattageW"), float(cfg["panelWattageW"])),
        "minSystemKw": _nonneg(input_data.get("minSystemKw"), float(cfg["minSystemKw"])),
        "maxSystemKw": _pos(input_data.get("maxSystemKw"), float(cfg["maxSystemKw"])),
        "stepKw": _pos(input_data.get("stepKw"), float(cfg["stepKw"])),
        "annualDegradationPct": clamp_number(_nonneg(input_data.get("annualDegradationPct"), float(cfg["annualDegradationPct"])), 0.0, 5.0),
        "selfConsumptionRatioPct": None,
        "subsidyRequested": subsidy_req,
        "subsidyEligible": subsidy_req,
    }
    man = _f(input_data.get("manualCapacityKw"))
    roof = _f(input_data.get("availableRoofAreaSqft"))
    sanc = _f(input_data.get("sanctionedLoadKw"))
    return _core_calc(
        segment="residential",
        consumption=consumption,
        assumptions=assumptions,
        manual_kw=man if man and man > 0 else None,
        roof_sqft=max(0.0, roof) if roof is not None else None,
        sanctioned_kw=max(0.0, sanc) if sanc is not None else None,
        dc_to_ac=1.1,
        co2_kg_kwh=float(cfg["co2KgPerKwh"]),
        co2_tree_yr=float(cfg["co2KgPerTreePerYear"]),
        subsidy_fn=lambda kw: calculate_pm_surya_ghar_subsidy(kw, cfg["subsidy"]),
    )


def calculate_commercial_solar(input_data: dict[str, Any], company_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    cfg = company_defaults or DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    tariff = _nonneg(input_data.get("energyTariffPerKwh"), float(cfg["energyTariffPerKwh"]))
    has_kwh = _f(input_data.get("monthlyConsumptionKwh")) is not None
    mode = input_data.get("inputMode") or ("kwh" if has_kwh else "bill")
    consumption = _resolve_consumption(
        mode, input_data.get("monthlyBillInr"), input_data.get("monthlyConsumptionKwh"), input_data.get("monthlyFixedDemandChargeInr"), tariff
    )
    assumptions = {
        "segment": "commercial",
        "energyTariffPerKwh": tariff,
        "exportTariffPerKwh": _nonneg(input_data.get("exportTariffPerKwh"), float(cfg["exportTariffPerKwh"])),
        "generationFactorKwhPerKwMonth": _pos(input_data.get("generationFactorKwhPerKwMonth"), float(cfg["generationFactorKwhPerKwMonth"])),
        "costPerKwInr": _nonneg(input_data.get("costPerKwInr"), float(cfg["costPerKwInr"])),
        "roofAreaPerKwSqft": _pos(input_data.get("roofAreaPerKwSqft"), float(cfg["roofAreaPerKwSqft"])),
        "panelWattageW": _pos(input_data.get("panelWattageW"), float(cfg["panelWattageW"])),
        "minSystemKw": _nonneg(input_data.get("minSystemKw"), float(cfg["minSystemKw"])),
        "maxSystemKw": _pos(input_data.get("maxSystemKw"), float(cfg["maxSystemKw"])),
        "stepKw": _pos(input_data.get("stepKw"), float(cfg["stepKw"])),
        "annualDegradationPct": clamp_number(_nonneg(input_data.get("annualDegradationPct"), float(cfg["annualDegradationPct"])), 0.0, 5.0),
        "selfConsumptionRatioPct": clamp_number(_nonneg(input_data.get("selfConsumptionRatioPct"), float(cfg["defaultSelfConsumptionPct"])), 0.0, 100.0),
        "subsidyRequested": False,
        "subsidyEligible": False,
    }
    man = _f(input_data.get("manualCapacityKw"))
    roof = _f(input_data.get("availableRoofAreaSqft"))
    sanc = _f(input_data.get("contractDemandOrSanctionedLoadKw"))
    return _core_calc(
        segment="commercial",
        consumption=consumption,
        assumptions=assumptions,
        manual_kw=man if man and man > 0 else None,
        roof_sqft=max(0.0, roof) if roof is not None else None,
        sanctioned_kw=max(0.0, sanc) if sanc is not None else None,
        dc_to_ac=float(cfg.get("dcToAcRatio", 1.15)),
        co2_kg_kwh=float(cfg["co2KgPerKwh"]),
        co2_tree_yr=float(cfg["co2KgPerTreePerYear"]),
        subsidy_fn=lambda kw: 0,
    )


def calculate_solar_assessment(
    input_data: dict[str, Any], *, residential_defaults: dict | None = None, commercial_defaults: dict | None = None
) -> dict[str, Any]:
    if input_data.get("segment") == "commercial":
        return calculate_commercial_solar(input_data, commercial_defaults)
    return calculate_residential_solar(input_data, residential_defaults)
