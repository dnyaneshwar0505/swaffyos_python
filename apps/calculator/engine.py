"""Pure Python solar calculation engine mirroring src/lib/calculator/engine.ts."""
from __future__ import annotations

import math
from typing import Any

from .defaults import (
    CALCULATOR_STANDARD_DISCLAIMERS,
    DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
    DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
)

PROJECTION_YEARS = 25
FIVE_YEAR_WINDOW = 5
MAX_PAYBACK_SEARCH_YEARS = 100


def clamp_number(value: float, min_val: float, max_val: float) -> float:
    if not math.isfinite(value):
        return min_val
    return min(max_val, max(min_val, value))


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


def _to_float(value: Any) -> float | None:
    if value is None or value == "":
        return None
    try:
        num = float(value)
        return num if math.isfinite(num) else None
    except (TypeError, ValueError):
        return None


def _to_non_negative(value: Any, fallback: float = 0.0) -> float:
    num = _to_float(value)
    return fallback if num is None else max(0.0, num)


def _to_positive_or_default(value: Any, fallback: float) -> float:
    num = _to_float(value)
    return fallback if num is None or num <= 0 else num


def _to_optional_non_negative(value: Any) -> float | None:
    num = _to_float(value)
    return None if num is None else max(0.0, num)


def _to_optional_positive(value: Any) -> float | None:
    num = _to_float(value)
    return None if num is None or num <= 0 else num


def calculate_pm_surya_ghar_subsidy(system_kw: float, subsidy_config: dict | None = None) -> int:
    cfg = subsidy_config or DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG["subsidy"]
    if not math.isfinite(system_kw) or system_kw <= 0:
        return 0
    tier1_cap = max(0.0, float(cfg["tier1CapKw"]))
    tier2_cap = max(tier1_cap, float(cfg["tier2CapKw"]))
    tier1_rate = max(0.0, float(cfg["tier1RatePerKwInr"]))
    tier2_rate = max(0.0, float(cfg["tier2RatePerKwInr"]))
    max_subsidy = max(0.0, float(cfg["maxCentralSubsidyInr"]))

    if system_kw <= tier1_cap:
        raw = system_kw * tier1_rate
    elif system_kw <= tier2_cap:
        raw = tier1_cap * tier1_rate + (system_kw - tier1_cap) * tier2_rate
    else:
        raw = tier1_cap * tier1_rate + (tier2_cap - tier1_cap) * tier2_rate

    return round(min(max(0.0, raw), max_subsidy))


def _resolve_consumption(
    *,
    input_mode: str | None,
    monthly_bill_inr: Any,
    monthly_consumption_kwh: Any,
    monthly_fixed_or_demand_charge_inr: Any,
    energy_tariff_per_kwh: float,
) -> dict[str, Any]:
    has_kwh = _to_float(monthly_consumption_kwh) is not None
    mode = input_mode or ("kwh" if has_kwh and _to_float(monthly_bill_inr) is None else "bill")
    fixed_charge = _to_non_negative(monthly_fixed_or_demand_charge_inr, 0.0)

    if mode == "kwh":
        monthly_kwh = _to_non_negative(monthly_consumption_kwh, 0.0)
        billable_spend = round(monthly_kwh * energy_tariff_per_kwh)
        explicit_bill = _to_optional_non_negative(monthly_bill_inr)
        resolved_bill = round(explicit_bill) if explicit_bill is not None else round(billable_spend + fixed_charge)
        return {
            "inputModeResolved": mode,
            "monthlyBillInr": resolved_bill,
            "monthlyFixedOrDemandChargeInr": round(fixed_charge),
            "monthlyBillableEnergySpendInr": billable_spend,
            "estimatedMonthlyConsumptionKwh": round(monthly_kwh * 100) / 100,
            "annualConsumptionKwh": monthly_kwh * 12,
        }

    raw_bill = round(_to_non_negative(monthly_bill_inr, 0.0))
    billable_spend = max(0.0, raw_bill - fixed_charge)
    monthly_kwh = billable_spend / energy_tariff_per_kwh if energy_tariff_per_kwh > 0 else 0.0
    return {
        "inputModeResolved": mode,
        "monthlyBillInr": raw_bill,
        "monthlyFixedOrDemandChargeInr": round(fixed_charge),
        "monthlyBillableEnergySpendInr": round(billable_spend),
        "estimatedMonthlyConsumptionKwh": round(monthly_kwh * 100) / 100,
        "annualConsumptionKwh": monthly_kwh * 12,
    }


def _split_annual_energy(
    segment: str,
    annual_gen_kwh: float,
    annual_consumption_kwh: float,
    self_consumption_pct: float | None,
) -> tuple[float, float]:
    safe_gen = max(0.0, annual_gen_kwh)
    safe_cons = max(0.0, annual_consumption_kwh)
    if safe_gen <= 0:
        return 0.0, 0.0
    if segment == "residential":
        self_consumed = min(safe_gen, safe_cons) if safe_cons > 0 else 0.0
        return self_consumed, max(0.0, safe_gen - self_consumed)
    ratio = clamp_number(self_consumption_pct if self_consumption_pct is not None else 80.0, 0.0, 100.0) / 100.0
    self_consumed = min(safe_gen * ratio, safe_cons) if safe_cons > 0 else 0.0
    return self_consumed, max(0.0, safe_gen - self_consumed)


def _run_core_calculation(
    *,
    segment: str,
    consumption: dict[str, Any],
    assumptions: dict[str, Any],
    manual_capacity_kw: float | None,
    available_roof_area_sqft: float | None,
    sanctioned_load_kw: float | None,
    dc_to_ac_ratio: float,
    co2_kg_per_kwh: float,
    co2_kg_per_tree_per_year: float,
    subsidy_amount_fn,
    extra_disclaimers: list[str],
) -> dict[str, Any]:
    warnings: list[dict[str, str]] = []
    if consumption["estimatedMonthlyConsumptionKwh"] <= 0 and manual_capacity_kw is None:
        fixed_absorbed = (
            consumption["monthlyBillInr"] > 0
            and consumption["monthlyFixedOrDemandChargeInr"] >= consumption["monthlyBillInr"]
        )
        warnings.append(
            {
                "code": "ZERO_CONSUMPTION_INPUT",
                "severity": "warning",
                "message": (
                    "Monthly fixed/demand charges meet or exceed the entered electricity bill, leaving ₹0 offsettable energy spend. Enter kWh consumption or a capacity override."
                    if fixed_absorbed
                    else "Electricity consumption is zero; enter a monthly bill or kWh usage (or specify a manual capacity override) to size a system."
                ),
            }
        )

    raw_recommended_kw = (
        consumption["estimatedMonthlyConsumptionKwh"] / assumptions["generationFactorKwhPerKwMonth"]
        if consumption["estimatedMonthlyConsumptionKwh"] > 0
        else 0.0
    )
    uncapped_kw = (
        clamp_number(
            round_to_nearest_step(raw_recommended_kw, assumptions["stepKw"]),
            assumptions["minSystemKw"],
            assumptions["maxSystemKw"],
        )
        if raw_recommended_kw > 0
        else 0.0
    )
    roof_max_kw = (
        floor_to_nearest_step(available_roof_area_sqft / assumptions["roofAreaPerKwSqft"], assumptions["stepKw"])
        if available_roof_area_sqft is not None
        else None
    )

    is_manual = manual_capacity_kw is not None
    recommended_kw = uncapped_kw
    is_roof_constrained = False

    if is_manual:
        rounded_manual = round_to_nearest_step(manual_capacity_kw, assumptions["stepKw"])
        recommended_kw = clamp_number(rounded_manual, 0.0, assumptions["maxSystemKw"])
        if manual_capacity_kw > assumptions["maxSystemKw"]:
            warnings.append(
                {
                    "code": "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
                    "severity": "warning",
                    "message": f"Manual capacity ({manual_capacity_kw:.1f} kW) exceeds the configured maximum limit ({assumptions['maxSystemKw']:.1f} kW) and was capped at {recommended_kw:.1f} kW.",
                }
            )
        elif recommended_kw > 0 and recommended_kw < assumptions["minSystemKw"]:
            warnings.append(
                {
                    "code": "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
                    "severity": "warning",
                    "message": f"Selected {recommended_kw:.1f} kW capacity is below the configured minimum system size ({assumptions['minSystemKw']:.1f} kW).",
                }
            )
        if roof_max_kw is not None and recommended_kw > roof_max_kw:
            is_roof_constrained = True
            warnings.append(
                {
                    "code": "MANUAL_EXCEEDS_ROOF_AREA",
                    "severity": "warning",
                    "message": f"Selected {recommended_kw:.1f} kW capacity exceeds the estimated {roof_max_kw:.1f} kW limit for {available_roof_area_sqft} sq.ft. of available roof area.",
                }
            )
    elif roof_max_kw is not None and uncapped_kw > roof_max_kw:
        recommended_kw = roof_max_kw
        is_roof_constrained = True
        warnings.append(
            {
                "code": "ROOF_AREA_CONSTRAINED",
                "severity": "warning",
                "message": f"System capacity was capped at {roof_max_kw:.1f} kW to fit within {available_roof_area_sqft} sq.ft. of available roof space.",
            }
        )
    elif raw_recommended_kw > assumptions["maxSystemKw"]:
        warnings.append(
            {
                "code": "CAPACITY_OUTSIDE_CONFIGURED_LIMITS",
                "severity": "info",
                "message": f"Unconstrained consumption demand (~{raw_recommended_kw:.1f} kW) exceeds the configured maximum auto-size limit ({assumptions['maxSystemKw']:.1f} kW).",
            }
        )

    exceeds_sanctioned = sanctioned_load_kw is not None and recommended_kw > sanctioned_load_kw
    if exceeds_sanctioned and sanctioned_load_kw is not None:
        warnings.append(
            {
                "code": "EXCEEDS_SANCTIONED_LOAD",
                "severity": "warning",
                "message": f"Recommended {recommended_kw:.1f} kW exceeds sanctioned load / contract demand ({sanctioned_load_kw} kW). Load enhancement or DISCOM approval may be required.",
            }
        )

    estimated_panel_count = (
        math.ceil((recommended_kw * 1000.0) / assumptions["panelWattageW"]) if recommended_kw > 0 else 0
    )
    estimated_inverter_kw = (
        round((recommended_kw / dc_to_ac_ratio) * 10.0) / 10.0 if recommended_kw > 0 else 0.0
    )
    required_roof_sqft = round(recommended_kw * assumptions["roofAreaPerKwSqft"])

    gross_cost = round(recommended_kw * assumptions["costPerKwInr"])
    subsidy = (
        min(gross_cost, subsidy_amount_fn(recommended_kw))
        if assumptions["subsidyEligible"] and recommended_kw > 0
        else 0
    )
    net_cost = max(0, gross_cost - subsidy)

    monthly_gen_y1 = round(recommended_kw * assumptions["generationFactorKwhPerKwMonth"] * 100) / 100
    annual_gen_y1 = monthly_gen_y1 * 12.0
    y1_self, y1_export = _split_annual_energy(
        segment, annual_gen_y1, consumption["annualConsumptionKwh"], assumptions["selfConsumptionRatioPct"]
    )

    annual_grid_bill_without_solar = round(consumption["monthlyBillableEnergySpendInr"] * 12)
    timeline: list[dict[str, Any]] = []
    cum_savings = 0
    lifetime_gen = 0.0

    for year in range(1, PROJECTION_YEARS + 1):
        deg = math.pow(1.0 - assumptions["annualDegradationPct"] / 100.0, year - 1)
        ann_gen = round(annual_gen_y1 * deg * 100) / 100
        lifetime_gen += ann_gen
        s_kwh, e_kwh = _split_annual_energy(
            segment, ann_gen, consumption["annualConsumptionKwh"], assumptions["selfConsumptionRatioPct"]
        )
        ann_savings = round(
            s_kwh * assumptions["energyTariffPerKwh"] + e_kwh * assumptions["exportTariffPerKwh"]
        )
        cum_savings += ann_savings
        timeline.append(
            {
                "year": year,
                "degradationFactor": round(deg, 4),
                "annualGenerationKwh": ann_gen,
                "selfConsumedKwh": round(s_kwh),
                "exportedKwh": round(e_kwh),
                "annualEnergySavingsInr": ann_savings,
                "cumulativeSavingsInr": cum_savings,
                "cumulativeGridEnergySpendWithoutSolarInr": annual_grid_bill_without_solar * year,
                "cumulativeNetPositionInr": max(0, cum_savings - net_cost),
                "isBreakEven": ann_savings > 0 if net_cost == 0 else cum_savings >= net_cost,
            }
        )

    y1_savings = timeline[0]["annualEnergySavingsInr"] if timeline else 0
    five_yr_savings = timeline[FIVE_YEAR_WINDOW - 1]["cumulativeSavingsInr"]
    twenty_five_yr_savings = cum_savings
    twenty_five_yr_net_gain = max(0, twenty_five_yr_savings - net_cost)

    payback_years: float | None = None
    if y1_savings <= 0:
        payback_years = None
    elif net_cost <= 0:
        payback_years = 0.0
    else:
        idx = next((i for i, row in enumerate(timeline) if row["cumulativeSavingsInr"] >= net_cost), -1)
        if idx >= 0:
            prev_cum = 0 if idx == 0 else timeline[idx - 1]["cumulativeSavingsInr"]
            curr_sav = timeline[idx]["annualEnergySavingsInr"]
            frac = (net_cost - prev_cum) / curr_sav if curr_sav > 0 else 1.0
            payback_years = round(idx + frac, 1)
        else:
            running = float(cum_savings)
            resolved: float | None = None
            for yr in range(PROJECTION_YEARS + 1, MAX_PAYBACK_SEARCH_YEARS + 1):
                deg = math.pow(1.0 - assumptions["annualDegradationPct"] / 100.0, yr - 1)
                s_kwh, e_kwh = _split_annual_energy(
                    segment, annual_gen_y1 * deg, consumption["annualConsumptionKwh"], assumptions["selfConsumptionRatioPct"]
                )
                yr_sav = s_kwh * assumptions["energyTariffPerKwh"] + e_kwh * assumptions["exportTariffPerKwh"]
                if yr_sav <= 0:
                    break
                prev = running
                running += yr_sav
                if running >= net_cost:
                    resolved = round(yr - 1 + (net_cost - prev) / yr_sav, 1)
                    break
            payback_years = resolved if resolved is not None else round(net_cost / y1_savings, 1)

    y1_co2_kg = round(annual_gen_y1 * co2_kg_per_kwh)
    return {
        "segment": segment,
        "assumptions": assumptions,
        "consumption": consumption,
        "sizing": {
            "uncappedRecommendedKw": uncapped_kw,
            "roofMaxCapacityKw": roof_max_kw,
            "recommendedSystemKw": recommended_kw,
            "isManualOverride": is_manual,
            "isRoofConstrained": is_roof_constrained,
            "exceedsSanctionedLoad": exceeds_sanctioned,
            "sanctionedLoadKw": sanctioned_load_kw,
            "estimatedPanelCount": estimated_panel_count,
            "estimatedInverterKw": estimated_inverter_kw,
            "requiredRoofAreaSqft": required_roof_sqft,
            "availableRoofAreaSqft": available_roof_area_sqft,
        },
        "generation": {
            "monthlyGenerationYear1Kwh": round(monthly_gen_y1),
            "annualGenerationYear1Kwh": round(annual_gen_y1),
            "year1SelfConsumedOrOffsetKwh": round(y1_self),
            "year1ExportedOrSurplusKwh": round(y1_export),
            "lifetime25YearGenerationKwh": round(lifetime_gen),
        },
        "financials": {
            "grossCostInr": gross_cost,
            "subsidyInr": subsidy,
            "netCostInr": net_cost,
            "year1AnnualSavingsInr": y1_savings,
            "fiveYearSavingsInr": five_yr_savings,
            "twentyFiveYearSavingsInr": twenty_five_yr_savings,
            "twentyFiveYearNetGainInr": twenty_five_yr_net_gain,
            "breaksEvenWithin25Years": y1_savings > 0 and cum_savings >= net_cost,
            "paybackYears": payback_years,
        },
        "environment": {
            "year1Co2SavedKg": y1_co2_kg,
            "lifetime25YearCo2SavedTonnes": round((lifetime_gen * co2_kg_per_kwh) / 1000.0, 1),
            "equivalentTreesYear1": round(y1_co2_kg / co2_kg_per_tree_per_year),
        },
        "timeline": timeline,
        "warnings": warnings,
        "disclaimers": [*CALCULATOR_STANDARD_DISCLAIMERS, *extra_disclaimers],
    }


def calculate_residential_solar(
    input_data: dict[str, Any],
    company_defaults: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = company_defaults or DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
    energy_tariff = _to_non_negative(input_data.get("energyTariffPerKwh"), float(cfg["energyTariffPerKwh"]))
    export_tariff = _to_non_negative(input_data.get("exportTariffPerKwh"), float(cfg["exportTariffPerKwh"]))
    gen_factor = _to_positive_or_default(
        input_data.get("generationFactorKwhPerKwMonth"), float(cfg["generationFactorKwhPerKwMonth"])
    )
    cost_per_kw = _to_non_negative(input_data.get("costPerKwInr"), float(cfg["costPerKwInr"]))
    roof_area_per_kw = _to_positive_or_default(input_data.get("roofAreaPerKwSqft"), float(cfg["roofAreaPerKwSqft"]))
    panel_wattage = _to_positive_or_default(input_data.get("panelWattageW"), float(cfg["panelWattageW"]))
    step_kw = _to_positive_or_default(input_data.get("stepKw"), float(cfg["stepKw"]))
    min_kw = _to_non_negative(input_data.get("minSystemKw"), float(cfg["minSystemKw"]))
    max_kw = max(min_kw, _to_positive_or_default(input_data.get("maxSystemKw"), float(cfg["maxSystemKw"])))
    degradation = clamp_number(
        _to_non_negative(input_data.get("annualDegradationPct"), float(cfg["annualDegradationPct"])),
        0.0,
        5.0,
    )

    consumption = _resolve_consumption(
        input_mode=input_data.get("inputMode"),
        monthly_bill_inr=input_data.get("monthlyBillInr"),
        monthly_consumption_kwh=input_data.get("monthlyConsumptionKwh"),
        monthly_fixed_or_demand_charge_inr=input_data.get("monthlyFixedChargeInr"),
        energy_tariff_per_kwh=energy_tariff,
    )

    subsidy_requested = input_data.get("applyPmSuryaGharSubsidy") is not False
    assumptions = {
        "segment": "residential",
        "inputModeResolved": consumption["inputModeResolved"],
        "energyTariffPerKwh": energy_tariff,
        "exportTariffPerKwh": export_tariff,
        "generationFactorKwhPerKwMonth": gen_factor,
        "costPerKwInr": cost_per_kw,
        "roofAreaPerKwSqft": roof_area_per_kw,
        "panelWattageW": panel_wattage,
        "minSystemKw": min_kw,
        "maxSystemKw": max_kw,
        "stepKw": step_kw,
        "annualDegradationPct": degradation,
        "selfConsumptionRatioPct": None,
        "subsidyRequested": subsidy_requested,
        "subsidyEligible": subsidy_requested,
        "isProvisionalBenchmark": True,
    }
    subsidy_cfg = cfg["subsidy"]
    return _run_core_calculation(
        segment="residential",
        consumption=consumption,
        assumptions=assumptions,
        manual_capacity_kw=_to_optional_positive(input_data.get("manualCapacityKw")),
        available_roof_area_sqft=_to_optional_non_negative(input_data.get("availableRoofAreaSqft")),
        sanctioned_load_kw=_to_optional_non_negative(input_data.get("sanctionedLoadKw")),
        dc_to_ac_ratio=1.1,
        co2_kg_per_kwh=float(cfg["co2KgPerKwh"]),
        co2_kg_per_tree_per_year=float(cfg["co2KgPerTreePerYear"]),
        subsidy_amount_fn=lambda kw: calculate_pm_surya_ghar_subsidy(kw, subsidy_cfg),
        extra_disclaimers=[subsidy_cfg["eligibilityDisclaimer"]] if subsidy_requested else [],
    )


def calculate_commercial_solar(
    input_data: dict[str, Any],
    company_defaults: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = company_defaults or DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
    energy_tariff = _to_non_negative(input_data.get("energyTariffPerKwh"), float(cfg["energyTariffPerKwh"]))
    export_tariff = _to_non_negative(input_data.get("exportTariffPerKwh"), float(cfg["exportTariffPerKwh"]))
    gen_factor = _to_positive_or_default(
        input_data.get("generationFactorKwhPerKwMonth"), float(cfg["generationFactorKwhPerKwMonth"])
    )
    cost_per_kw = _to_non_negative(input_data.get("costPerKwInr"), float(cfg["costPerKwInr"]))
    roof_type = input_data.get("roofType")
    by_roof = cfg.get("roofAreaByTypeSqftPerKw", {})
    default_area = float(by_roof.get(roof_type, cfg["roofAreaPerKwSqft"]))
    roof_area_per_kw = _to_positive_or_default(input_data.get("roofAreaPerKwSqft"), default_area)
    panel_wattage = _to_positive_or_default(input_data.get("panelWattageW"), float(cfg["panelWattageW"]))
    step_kw = _to_positive_or_default(input_data.get("stepKw"), float(cfg["stepKw"]))
    min_kw = _to_non_negative(input_data.get("minSystemKw"), float(cfg["minSystemKw"]))
    max_kw = max(min_kw, _to_positive_or_default(input_data.get("maxSystemKw"), float(cfg["maxSystemKw"])))
    self_cons = clamp_number(
        _to_non_negative(input_data.get("selfConsumptionRatioPct"), float(cfg["defaultSelfConsumptionPct"])),
        0.0,
        100.0,
    )
    degradation = clamp_number(
        _to_non_negative(input_data.get("annualDegradationPct"), float(cfg["annualDegradationPct"])),
        0.0,
        5.0,
    )

    has_kwh = _to_float(input_data.get("monthlyConsumptionKwh")) is not None
    mode = input_data.get("inputMode") or ("kwh" if has_kwh else "bill")
    consumption = _resolve_consumption(
        input_mode=mode,
        monthly_bill_inr=input_data.get("monthlyBillInr"),
        monthly_consumption_kwh=input_data.get("monthlyConsumptionKwh"),
        monthly_fixed_or_demand_charge_inr=input_data.get("monthlyFixedDemandChargeInr"),
        energy_tariff_per_kwh=energy_tariff,
    )

    assumptions = {
        "segment": "commercial",
        "inputModeResolved": consumption["inputModeResolved"],
        "energyTariffPerKwh": energy_tariff,
        "exportTariffPerKwh": export_tariff,
        "generationFactorKwhPerKwMonth": gen_factor,
        "costPerKwInr": cost_per_kw,
        "roofAreaPerKwSqft": roof_area_per_kw,
        "panelWattageW": panel_wattage,
        "minSystemKw": min_kw,
        "maxSystemKw": max_kw,
        "stepKw": step_kw,
        "annualDegradationPct": degradation,
        "selfConsumptionRatioPct": self_cons,
        "subsidyRequested": False,
        "subsidyEligible": False,
        "isProvisionalBenchmark": True,
    }
    return _run_core_calculation(
        segment="commercial",
        consumption=consumption,
        assumptions=assumptions,
        manual_capacity_kw=_to_optional_positive(input_data.get("manualCapacityKw")),
        available_roof_area_sqft=_to_optional_non_negative(input_data.get("availableRoofAreaSqft")),
        sanctioned_load_kw=_to_optional_non_negative(input_data.get("contractDemandOrSanctionedLoadKw")),
        dc_to_ac_ratio=float(cfg.get("dcToAcRatio", 1.15)),
        co2_kg_per_kwh=float(cfg["co2KgPerKwh"]),
        co2_kg_per_tree_per_year=float(cfg["co2KgPerTreePerYear"]),
        subsidy_amount_fn=lambda kw: 0,
        extra_disclaimers=[
            "Commercial and industrial rooftop installations are ineligible for residential PM Surya Ghar central subsidy (₹0 subsidy applied)."
        ],
    )


def calculate_solar_assessment(
    input_data: dict[str, Any],
    *,
    residential_defaults: dict[str, Any] | None = None,
    commercial_defaults: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if input_data.get("segment") == "commercial":
        return calculate_commercial_solar(input_data, commercial_defaults)
    return calculate_residential_solar(input_data, residential_defaults)
