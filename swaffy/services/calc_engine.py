"""Verified Indian (Maharashtra / MSEDCL) Solar Sizing, Tariff, Net-Metering & 25-Year Financial Calculation Engine."""
from __future__ import annotations

import copy
import math
import uuid
from datetime import date, datetime, timezone
from typing import Any

from ..constants import ROOF_TILT_ORIENTATIONS, SOLAR_SEGMENTS, SOLAR_SETTLEMENT_MODES
from ..db_utils import portable_atomic
from ..extensions import db
from ..models import CompanySettings, SolarCalculatorConfigVersion, User
from .india_tariffs import (
    INDIA_DISCOMS,
    INDIA_STATES_UTS,
    VERIFIED_TARIFF_SCHEDULES,
    get_discoms_for_state,
    get_tariffs_for_discom,
    resolve_state_code,
)

# ==============================================================================
# VERIFIED MAHARASHTRA LOCATIONS (Reference Surface Irradiance & Seasonal Profile)
# ==============================================================================
# Normalized 12-month seasonal solar profile for Maharashtra (Jan..Dec, mean = 1.00):
# Reflects peak pre-monsoon (Mar-May) and monsoon drop (Jun-Sep).
MAHARASHTRA_SEASONAL_FACTORS: tuple[tuple[str, float], ...] = (
    ("Jan", 0.98),
    ("Feb", 1.08),
    ("Mar", 1.21),
    ("Apr", 1.24),
    ("May", 1.21),
    ("Jun", 0.85),
    ("Jul", 0.67),
    ("Aug", 0.71),
    ("Sep", 0.89),
    ("Oct", 1.06),
    ("Nov", 1.07),
    ("Dec", 1.03),
)

MAHARASHTRA_LOCATIONS: dict[str, dict[str, Any]] = {
    "pune": {"label": "Pune, Maharashtra", "ghiKwhPerSqmDay": 5.25, "tempLossPct": 5.5, "verified": True},
    "mumbai": {"label": "Mumbai / Suburban, Maharashtra", "ghiKwhPerSqmDay": 4.85, "tempLossPct": 6.0, "verified": True},
    "thane": {"label": "Thane / Navi Mumbai, Maharashtra", "ghiKwhPerSqmDay": 4.90, "tempLossPct": 6.0, "verified": True},
    "nashik": {"label": "Nashik, Maharashtra", "ghiKwhPerSqmDay": 5.35, "tempLossPct": 5.5, "verified": True},
    "nagpur": {"label": "Nagpur (Vidarbha), Maharashtra", "ghiKwhPerSqmDay": 5.50, "tempLossPct": 7.5, "verified": True},
    "sambhajinagar": {"label": "Chhatrapati Sambhajinagar, Maharashtra", "ghiKwhPerSqmDay": 5.42, "tempLossPct": 6.5, "verified": True},
    "solapur": {"label": "Solapur, Maharashtra", "ghiKwhPerSqmDay": 5.60, "tempLossPct": 7.2, "verified": True},
    "kolhapur": {"label": "Kolhapur, Maharashtra", "ghiKwhPerSqmDay": 5.10, "tempLossPct": 5.5, "verified": True},
    "satara": {"label": "Satara, Maharashtra", "ghiKwhPerSqmDay": 5.20, "tempLossPct": 5.2, "verified": True},
    "ahmednagar": {"label": "Ahilyanagar (Ahmednagar), Maharashtra", "ghiKwhPerSqmDay": 5.38, "tempLossPct": 6.2, "verified": True},
    "jalgaon": {"label": "Jalgaon, Maharashtra", "ghiKwhPerSqmDay": 5.45, "tempLossPct": 7.4, "verified": True},
    "amravati": {"label": "Amravati, Maharashtra", "ghiKwhPerSqmDay": 5.44, "tempLossPct": 7.2, "verified": True},
    "custom_other": {"label": "Other / Outside Preset Region (Estimate)", "ghiKwhPerSqmDay": 4.95, "tempLossPct": 6.0, "verified": False},
}

# ==============================================================================
# VERIFIED MSEDCL TARIFF SCHEDULES (MERC Case No. 75 of 2025 Reference)
# All schedules are stored as defaults and editable via Versioned Admin Config.
# ==============================================================================
DEFAULT_MSEDCL_TARIFFS: dict[str, dict[str, Any]] = VERIFIED_TARIFF_SCHEDULES

DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG: dict[str, Any] = {
    "segment": "residential",
    "defaultTariffCategory": "msedcl_lt1_res_1p",
    "energyTariffPerKwh": 8.0,
    "generationFactorKwhPerKwMonth": 120.0,
    "costPerKwInr": 56000.0,
    "roofAreaPerKwSqft": 95.0,
    "panelWattageW": 550.0,
    "minSystemKw": 1.0,
    "maxSystemKw": 10.0,
    "stepKw": 0.5,
    "annualDegradationPct": 0.5,
    "exportTariffPerKwh": 3.10,
    "defaultSelfConsumptionPct": 45.0,
    "dcToAcRatio": 1.10,
    "omCostPerKwYearInr": 650.0,
    "tariffEscalationPct": 0.0,
    "dealerMarginPct": 0.0,
    "gstRatePct": 8.9,  # 56th GST Council (Sep 2025): 70% Goods @ 5% + 30% Services @ 18%
    "inverterEfficiencyLossPct": 2.5,
    "cableLossPct": 2.0,
    "soilingLossPct": 3.0,
    "co2KgPerKwh": 0.82,
    "co2KgPerTreePerYear": 20.0,
    "costSplitPct": {
        "panels": 50.0,
        "inverter": 17.0,
        "structure": 11.0,
        "bosCablesProtection": 12.0,
        "installationTransport": 10.0,
    },
    "subsidy": {
        "schemeName": "PM Surya Ghar: Muft Bijli Yojana",
        "tier1CapKw": 2.0,
        "tier1RatePerKwInr": 30000.0,
        "tier2CapKw": 3.0,
        "tier2RatePerKwInr": 18000.0,
        "maxCentralSubsidyInr": 78000.0,
        "rwaRatePerKwInr": 18000.0,
        "rwaMaxKw": 500.0,
        "eligibilityDisclaimer": (
            "PM Surya Ghar subsidy (up to ₹78,000 for domestic connections; ₹18,000/kW for eligible GHS/RWA common load) "
            "requires an active residential grid connection, ALMM/DCR-compliant solar modules, and registration via a "
            "listed vendor at pmsuryaghar.gov.in. Final approval and DBT disbursement depend on DISCOM inspection and MNRE clearance."
        ),
    },
}

DEFAULT_COMMERCIAL_CALCULATOR_CONFIG: dict[str, Any] = {
    "segment": "commercial",
    "defaultTariffCategory": "msedcl_lt2_com_lt20",
    "energyTariffPerKwh": 9.5,
    "generationFactorKwhPerKwMonth": 125.0,
    "costPerKwInr": 46000.0,
    "roofAreaPerKwSqft": 85.0,
    "roofAreaByTypeSqftPerKw": {"rcc_flat": 95.0, "tin_shed": 75.0, "ground_mount": 110.0, "carport": 90.0, "sloped_tile": 85.0, "other": 85.0},
    "panelWattageW": 550.0,
    "minSystemKw": 1.0,
    "maxSystemKw": 2000.0,
    "stepKw": 1.0,
    "defaultSelfConsumptionPct": 75.0,
    "annualDegradationPct": 0.5,
    "exportTariffPerKwh": 3.10,
    "dcToAcRatio": 1.15,
    "omCostPerKwYearInr": 550.0,
    "tariffEscalationPct": 0.0,
    "dealerMarginPct": 0.0,
    "gstRatePct": 8.9,
    "inverterEfficiencyLossPct": 2.5,
    "cableLossPct": 2.0,
    "soilingLossPct": 3.0,
    "co2KgPerKwh": 0.82,
    "co2KgPerTreePerYear": 20.0,
    "costSplitPct": {
        "panels": 53.0,
        "inverter": 15.0,
        "structure": 11.0,
        "bosCablesProtection": 11.0,
        "installationTransport": 10.0,
    },
}

DEFAULT_INDUSTRIAL_CALCULATOR_CONFIG: dict[str, Any] = {
    "segment": "industrial",
    "defaultTariffCategory": "msedcl_lt5_ind_gt20",
    "energyTariffPerKwh": 9.0,
    "generationFactorKwhPerKwMonth": 128.0,
    "costPerKwInr": 43000.0,
    "roofAreaPerKwSqft": 78.0,
    "roofAreaByTypeSqftPerKw": {"rcc_flat": 95.0, "tin_shed": 75.0, "ground_mount": 110.0, "carport": 90.0, "sloped_tile": 85.0, "other": 78.0},
    "panelWattageW": 580.0,
    "minSystemKw": 5.0,
    "maxSystemKw": 5000.0,
    "stepKw": 1.0,
    "defaultSelfConsumptionPct": 85.0,
    "annualDegradationPct": 0.5,
    "exportTariffPerKwh": 3.10,
    "dcToAcRatio": 1.15,
    "omCostPerKwYearInr": 500.0,
    "tariffEscalationPct": 0.0,
    "dealerMarginPct": 0.0,
    "gstRatePct": 8.9,
    "inverterEfficiencyLossPct": 2.3,
    "cableLossPct": 2.0,
    "soilingLossPct": 3.5,
    "co2KgPerKwh": 0.82,
    "co2KgPerTreePerYear": 20.0,
    "costSplitPct": {
        "panels": 54.0,
        "inverter": 14.0,
        "structure": 11.0,
        "bosCablesProtection": 11.0,
        "installationTransport": 10.0,
    },
}

PROJECTION_YEARS = 25
FIVE_YEAR_WINDOW = 5


class CalculatorValidationError(ValueError):
    """Raised when customer or system sizing inputs fail strict validation."""

    def __init__(self, errors: list[str] | str):
        self.errors = [errors] if isinstance(errors, str) else list(errors)
        super().__init__("; ".join(self.errors))


def default_full_calculator_config() -> dict[str, Any]:
    return {
        "residential": copy.deepcopy(DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG),
        "commercial": copy.deepcopy(DEFAULT_COMMERCIAL_CALCULATOR_CONFIG),
        "industrial": copy.deepcopy(DEFAULT_INDUSTRIAL_CALCULATOR_CONFIG),
        "tariffs": copy.deepcopy(DEFAULT_MSEDCL_TARIFFS),
        "locations": copy.deepcopy(MAHARASHTRA_LOCATIONS),
    }


def merge_company_calculator_defaults(raw: dict | None) -> tuple[dict, dict]:
    """Preserve existing 2-tuple signature while hydrating full defaults."""
    full = merge_full_calculator_config(raw)
    return full["residential"], full["commercial"]


def merge_full_calculator_config(raw: dict | None) -> dict[str, Any]:
    cfg = default_full_calculator_config()
    if not isinstance(raw, dict):
        return cfg
    for seg in ("residential", "commercial", "industrial"):
        if isinstance(raw.get(seg), dict):
            for k, v in raw[seg].items():
                if v is None:
                    continue
                if k == "subsidy" and isinstance(v, dict) and seg == "residential":
                    cfg["residential"]["subsidy"].update({sk: sv for sk, sv in v.items() if sv is not None})
                elif k == "costSplitPct" and isinstance(v, dict):
                    cfg[seg]["costSplitPct"].update({sk: sv for sk, sv in v.items() if sv is not None})
                elif k != "roofAreaByTypeSqftPerKw":
                    cfg[seg][k] = v
    if isinstance(raw.get("tariffs"), dict):
        for tcode, tdata in raw["tariffs"].items():
            if isinstance(tdata, dict):
                if tcode in cfg["tariffs"]:
                    cfg["tariffs"][tcode].update({k: v for k, v in tdata.items() if v is not None})
                else:
                    cfg["tariffs"][tcode] = tdata
    return cfg


def get_active_calculator_config(company_id: uuid.UUID | str) -> dict[str, Any]:
    """Load latest versioned Admin Config (falling back to CompanySettings -> defaults) + expiry metadata."""
    cid = company_id if isinstance(company_id, uuid.UUID) else uuid.UUID(str(company_id))
    latest = (
        db.session.query(SolarCalculatorConfigVersion)
        .filter_by(company_id=cid)
        .order_by(SolarCalculatorConfigVersion.version_number.desc())
        .first()
    )
    cs = db.session.get(CompanySettings, cid)
    raw = latest.config_json if latest else (cs.calculator_defaults_json if cs else None)
    merged = merge_full_calculator_config(raw)

    today = datetime.now(timezone.utc).date()
    is_expired = bool(latest and latest.valid_until and latest.valid_until < today)
    return {
        "config": merged,
        "version": latest,
        "versionId": str(latest.id) if latest else None,
        "versionNumber": latest.version_number if latest else 0,
        "effectiveFrom": latest.effective_from.isoformat() if latest else None,
        "validUntil": latest.valid_until.isoformat() if (latest and latest.valid_until) else None,
        "isExpired": is_expired,
        "policySourceNote": (
            latest.policy_source_note
            if (latest and latest.policy_source_note)
            else "MERC Case No. 75 of 2025 (Ref.) | PM Surya Ghar (MNRE) | 56th GST Council (Sep 2025)"
        ),
        "isVerified": latest.is_verified if latest else True,
    }


def save_calculator_config_version(
    *,
    company_id: uuid.UUID,
    actor: User,
    config_json: dict[str, Any],
    effective_from: date | None = None,
    valid_until: date | None = None,
    policy_source_note: str = "",
    change_notes: str = "",
    is_verified: bool = True,
) -> SolarCalculatorConfigVersion:
    """Persist an immutable new version in SolarCalculatorConfigVersion and mirror to CompanySettings."""
    with portable_atomic():
        latest = (
            db.session.query(SolarCalculatorConfigVersion)
            .filter_by(company_id=company_id)
            .order_by(SolarCalculatorConfigVersion.version_number.desc())
            .first()
        )
        next_ver = (latest.version_number + 1) if latest else 1
        rec = SolarCalculatorConfigVersion(
            company_id=company_id,
            version_number=next_ver,
            effective_from=effective_from or datetime.now(timezone.utc).date(),
            valid_until=valid_until,
            policy_source_note=(policy_source_note or "Admin-verified tariff & pricing schedule")[:300],
            is_verified=bool(is_verified),
            config_json=config_json,
            change_notes=(change_notes or "Updated calculator benchmarks & tariffs")[:400],
            updated_by_id=actor.id,
        )
        db.session.add(rec)
        cs = db.session.get(CompanySettings, company_id)
        if not cs:
            cs = CompanySettings(company_id=company_id)
            db.session.add(cs)
        cs.calculator_defaults_json = config_json
        cs.updated_by_id = actor.id
    return rec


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


def calculate_pm_surya_ghar_subsidy(
    system_kw: float,
    cfg: dict | None = None,
    *,
    segment: str = "residential",
    is_rwa_common_area: bool = False,
) -> int:
    """PM Surya Ghar: Muft Bijli Yojana CFA calculation.
    Strictly 0 for non-residential (commercial/industrial) projects.
    """
    if segment != "residential":
        return 0
    sub = cfg or DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG["subsidy"]
    if not math.isfinite(system_kw) or system_kw <= 0:
        return 0

    if is_rwa_common_area:
        rwa_rate = max(0.0, float(sub.get("rwaRatePerKwInr", 18000.0)))
        rwa_max_kw = max(0.0, float(sub.get("rwaMaxKw", 500.0)))
        eff_kw = min(system_kw, rwa_max_kw)
        return round(eff_kw * rwa_rate)

    t1 = max(0.0, float(sub.get("tier1CapKw", 2.0)))
    t2 = max(t1, float(sub.get("tier2CapKw", 3.0)))
    r1 = max(0.0, float(sub.get("tier1RatePerKwInr", 30000.0)))
    r2 = max(0.0, float(sub.get("tier2RatePerKwInr", 18000.0)))
    cap = max(0.0, float(sub.get("maxCentralSubsidyInr", 78000.0)))

    if system_kw <= t1:
        raw = system_kw * r1
    elif system_kw <= t2:
        raw = t1 * r1 + (system_kw - t1) * r2
    else:
        raw = t1 * r1 + (t2 - t1) * r2
    return round(min(max(0.0, raw), cap))


def _resolve_fixed_charge_inr(tariff_cfg: dict[str, Any], sanctioned_load_kw: float) -> float:
    load = max(1.0, float(sanctioned_load_kw or 0.0)) if sanctioned_load_kw and sanctioned_load_kw > 0 else 2.0
    if tariff_cfg.get("loadTieredFixedFlat"):
        for tier in tariff_cfg["loadTieredFixedFlat"]:
            up_to = tier.get("upToKw")
            if up_to is None or load <= float(up_to):
                return max(0.0, float(tier.get("flatInr") or 0.0))
    if tariff_cfg.get("loadTieredFixedPerKw"):
        for tier in tariff_cfg["loadTieredFixedPerKw"]:
            up_to = tier.get("upToKw")
            if up_to is None or load <= float(up_to):
                return load * max(0.0, float(tier.get("ratePerKw") or 0.0))
    per_kw = max(0.0, float(tariff_cfg.get("fixedChargePerKwInr") or 0.0))
    flat_f = max(0.0, float(tariff_cfg.get("fixedChargeInr") or 0.0))
    return flat_f + (load * per_kw if per_kw > 0 else 0.0)


def compute_msedcl_monthly_bill(
    kwh: float,
    tariff_cfg: dict[str, Any],
    *,
    sanctioned_load_kw: float = 0.0,
    contract_demand_kva: float = 0.0,
    custom_fac_per_kwh: float | None = None,
) -> dict[str, float]:
    """Compute monthly electricity bill using SERC/DISCOM fixed, per-kW, demand, slab, wheeling, PPAC/FPPPA, and ED rules."""
    units = max(0.0, float(kwh))
    slabs = tariff_cfg.get("slabs") or [{"upToKwh": None, "ratePerKwh": 8.0}]
    fixed_chg = _resolve_fixed_charge_inr(tariff_cfg, sanctioned_load_kw)
    dem_rate = max(0.0, float(tariff_cfg.get("demandChargePerKvaInr") or 0.0))
    demand_chg = max(0.0, float(contract_demand_kva or 0.0)) * dem_rate
    wheeling_rate = max(0.0, float(tariff_cfg.get("wheelingChargePerKwh") or 0.0))
    ed_pct = max(0.0, float(tariff_cfg.get("electricityDutyPct") or 0.0))
    ppac_pct = max(0.0, float(tariff_cfg.get("ppacPct") or 0.0))
    surcharge_u = max(0.0, float(tariff_cfg.get("perUnitSurchargeInr") or 0.0))
    fac_rate = float(custom_fac_per_kwh) if custom_fac_per_kwh is not None else max(0.0, float(tariff_cfg.get("facPerKwh") or 0.0))
    tod_rate = float(tariff_cfg.get("todAdjustmentPerKwh") or 0.0)

    energy_chg = 0.0
    prev_limit = 0.0
    rem = units
    for slab in slabs:
        up_to = slab.get("upToKwh")
        rate = max(0.0, float(slab.get("ratePerKwh") or 0.0))
        if up_to is None:
            energy_chg += rem * rate
            rem = 0.0
            break
        span = max(0.0, float(up_to) - prev_limit)
        take = min(rem, span)
        energy_chg += take * rate
        rem -= take
        prev_limit = float(up_to)
        if rem <= 1e-9:
            break
    if rem > 1e-9 and slabs:
        energy_chg += rem * max(0.0, float(slabs[-1].get("ratePerKwh") or 0.0))

    wheeling_chg = units * wheeling_rate
    fac_chg = units * (fac_rate + surcharge_u)
    tod_chg = units * tod_rate
    ppac_on_energy = (energy_chg + wheeling_chg) * (ppac_pct / 100.0)
    ppac_on_fixed = (fixed_chg + demand_chg) * (ppac_pct / 100.0)

    reducible_pre_ed = max(0.0, energy_chg + wheeling_chg + fac_chg + tod_chg + ppac_on_energy)
    fixed_demand_pre_ed = fixed_chg + demand_chg + ppac_on_fixed

    ed_on_energy = reducible_pre_ed * (ed_pct / 100.0)
    ed_on_fixed = fixed_demand_pre_ed * (ed_pct / 100.0)
    total_ed = ed_on_energy + ed_on_fixed

    total_bill = fixed_demand_pre_ed + reducible_pre_ed + total_ed
    return {
        "unitsKwh": round(units, 2),
        "fixedChargeInr": round(fixed_chg, 2),
        "demandChargeInr": round(demand_chg, 2),
        "energyChargeInr": round(energy_chg, 2),
        "wheelingChargeInr": round(wheeling_chg, 2),
        "facChargeInr": round(fac_chg + tod_chg + ppac_on_energy + ppac_on_fixed, 2),
        "electricityDutyInr": round(total_ed, 2),
        "reducibleChargesInr": round(reducible_pre_ed + ed_on_energy, 2),
        "nonOffsettableFixedAndLeviesInr": round(fixed_demand_pre_ed + ed_on_fixed, 2),
        "totalBillInr": round(total_bill, 2),
    }


def solve_kwh_from_monthly_bill(
    target_bill_inr: float,
    tariff_cfg: dict[str, Any],
    *,
    sanctioned_load_kw: float = 0.0,
    contract_demand_kva: float = 0.0,
    custom_fac_per_kwh: float | None = None,
) -> tuple[float, bool]:
    """Invert utility tariff schedule deterministically. Returns (estimated_kwh, below_minimum_bill_flag)."""
    zero_bill = compute_msedcl_monthly_bill(
        0.0, tariff_cfg, sanctioned_load_kw=sanctioned_load_kw, contract_demand_kva=contract_demand_kva, custom_fac_per_kwh=custom_fac_per_kwh
    )
    if target_bill_inr <= 0:
        return 0.0, False
    if target_bill_inr <= zero_bill["totalBillInr"]:
        return 0.0, True

    lo, hi = 0.0, 250000.0
    for _ in range(52):
        mid = (lo + hi) * 0.5
        b = compute_msedcl_monthly_bill(
            mid, tariff_cfg, sanctioned_load_kw=sanctioned_load_kw, contract_demand_kva=contract_demand_kva, custom_fac_per_kwh=custom_fac_per_kwh
        )["totalBillInr"]
        if b < target_bill_inr:
            lo = mid
        else:
            hi = mid
    return round((lo + hi) * 0.5, 2), False


def validate_calculator_inputs(input_data: dict[str, Any]) -> list[str]:
    """Validate all calculator inputs strictly; return list of human-readable errors."""
    errors: list[str] = []
    seg = str(input_data.get("segment") or "residential").strip().lower()
    if seg not in ("residential", "commercial", "industrial"):
        errors.append("Select a valid customer segment: Residential, Commercial, or Industrial.")

    def _check_raw_num(key: str, label: str, *, allow_zero: bool = True, min_val: float = 0.0, max_val: float | None = None):
        raw = input_data.get(key)
        if raw is None or raw == "":
            return None
        val = _f(raw)
        if val is None:
            errors.append(f"{label} must be a valid finite number.")
            return None
        if allow_zero and val < min_val:
            errors.append(f"{label} cannot be less than {min_val}.")
        elif not allow_zero and val <= min_val:
            errors.append(f"{label} must be greater than {min_val}.")
        if max_val is not None and val > max_val:
            errors.append(f"{label} cannot exceed {max_val}.")
        return val

    bill = _check_raw_num("monthlyBillInr", "Monthly electricity bill", allow_zero=True, min_val=0.0, max_val=100000000.0)
    m_kwh = _check_raw_num("monthlyConsumptionKwh", "Monthly electricity consumption (kWh)", allow_zero=True, min_val=0.0, max_val=5000000.0)
    a_kwh = _check_raw_num("annualConsumptionKwh", "Annual electricity consumption (kWh)", allow_zero=True, min_val=0.0, max_val=60000000.0)
    man_kw = _check_raw_num("manualCapacityKw", "Manual system capacity (kW)", allow_zero=False, min_val=0.0, max_val=10000.0)
    _check_raw_num("availableRoofAreaSqft", "Available shadow-free roof area (sq.ft.)", allow_zero=False, min_val=0.0, max_val=5000000.0)
    _check_raw_num("sanctionedLoadKw", "Sanctioned load (kW)", allow_zero=False, min_val=0.0, max_val=20000.0)
    _check_raw_num("contractDemandOrSanctionedLoadKw", "Contract demand / sanctioned load", allow_zero=False, min_val=0.0, max_val=20000.0)
    _check_raw_num("panelWattageW", "Panel wattage (Wp)", allow_zero=False, min_val=100.0, max_val=1000.0)
    _check_raw_num("inverterCapacityKw", "Inverter AC capacity (kW)", allow_zero=False, min_val=0.0, max_val=10000.0)
    _check_raw_num("shadingLossPct", "Shading loss (%)", allow_zero=True, min_val=0.0, max_val=80.0)
    _check_raw_num("selfConsumptionRatioPct", "Direct self-consumption (%)", allow_zero=True, min_val=0.0, max_val=100.0)
    _check_raw_num("discountInr", "Discount (INR)", allow_zero=True, min_val=0.0)
    _check_raw_num("dealerMarginPct", "Dealer margin (%)", allow_zero=True, min_val=0.0, max_val=100.0)
    _check_raw_num("gstRatePct", "GST rate (%)", allow_zero=True, min_val=0.0, max_val=50.0)
    _check_raw_num("energyTariffPerKwh", "Custom tariff (INR/kWh)", allow_zero=False, min_val=0.0, max_val=100.0)

    mode = str(input_data.get("inputMode") or "").strip()
    if mode == "bill" and (bill is None or bill <= 0) and (man_kw is None or man_kw <= 0):
        errors.append("Enter a positive Monthly Bill (INR) or specify a Manual System Capacity (kW).")
    elif mode == "kwh" and (m_kwh is None or m_kwh <= 0) and (man_kw is None or man_kw <= 0):
        errors.append("Enter positive Monthly Units (kWh) or specify a Manual System Capacity (kW).")
    elif mode == "annual_kwh" and (a_kwh is None or a_kwh <= 0) and (man_kw is None or man_kw <= 0):
        errors.append("Enter positive Annual Units (kWh) or specify a Manual System Capacity (kW).")
    elif not mode and (bill is None or bill <= 0) and (m_kwh is None or m_kwh <= 0) and (a_kwh is None or a_kwh <= 0) and (man_kw is None or man_kw <= 0):
        errors.append("Provide monthly bill, monthly/annual kWh consumption, or manual kW capacity.")

    return errors


def _resolve_tariff_cfg(
    segment: str,
    state_code: str,
    discom_code: str,
    input_data: dict[str, Any],
    full_cfg: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, str]]]:
    warnings: list[dict[str, str]] = []
    tariffs = full_cfg.get("tariffs") or DEFAULT_MSEDCL_TARIFFS
    seg_cfg = full_cfg[segment]

    # Backward compatibility: if caller passed a locationKey without state/discom (older tests/calls),
    # allow legacy Maharashtra/MSEDCL default lookup ONLY when state_code/discom_code weren't specified.
    has_scope = bool(state_code or discom_code)
    discom_meta = copy.deepcopy(INDIA_DISCOMS.get(discom_code) or INDIA_DISCOMS["other_state_discom"])
    req_cat = str(input_data.get("tariffCategory") or "").strip()

    if input_data.get("energyTariffPerKwh") not in (None, "") and (not req_cat or req_cat == "custom_flat"):
        req_cat = "custom_flat"

    if req_cat == "custom_flat":
        base_t = copy.deepcopy(tariffs.get("custom_flat", DEFAULT_MSEDCL_TARIFFS["custom_flat"]))
    elif has_scope:
        allowed = [t for t in get_tariffs_for_discom(discom_code, state_code=state_code, all_tariffs=tariffs) if t["code"] != "custom_flat"]
        by_code = {t["code"]: t for t in allowed}
        if req_cat and req_cat in by_code:
            base_t = copy.deepcopy(by_code[req_cat])
        elif not req_cat or req_cat not in by_code:
            # Pick DISCOM's verified schedule for the requested segment ONLY — never substitute MSEDCL!
            seg_matches = [t for t in allowed if t.get("segment") == segment]
            if seg_matches:
                base_t = copy.deepcopy(seg_matches[0])
            else:
                base_t = copy.deepcopy(tariffs.get("custom_flat", DEFAULT_MSEDCL_TARIFFS["custom_flat"]))
                st_label = INDIA_STATES_UTS.get(state_code, {}).get("name", state_code or "selected state")
                d_label = (input_data.get("customDiscomName") or "").strip() or discom_meta.get("name", "selected DISCOM")
                warnings.append(
                    {
                        "code": "DISCOM_TARIFF_UNAVAILABLE",
                        "severity": "warning",
                        "message": f"Verified {segment} tariff order is not available for {d_label} ({st_label}). Using Custom Flat Tariff estimate — enter rate from customer bill or configure in Admin Settings.",
                    }
                )
    else:
        # Unscoped legacy call without state/discom
        chosen_code = req_cat or (seg_cfg.get("defaultTariffCategory") or "msedcl_lt1_res_1p")
        base_t = copy.deepcopy(tariffs.get(chosen_code) or tariffs.get("custom_flat", DEFAULT_MSEDCL_TARIFFS["custom_flat"]))
        if base_t.get("discom") and not discom_code:
            discom_code = str(base_t["discom"]).lower()
            discom_meta = copy.deepcopy(INDIA_DISCOMS.get(discom_code) or discom_meta)
        if base_t.get("state") and not state_code and base_t["state"] != "ANY":
            state_code = str(base_t["state"]).upper()

    if base_t.get("code") == "custom_flat" or base_t.get("tariffMode") == "flat_custom":
        rate = _f(input_data.get("energyTariffPerKwh"))
        is_explicit_rate = rate is not None and rate > 0
        if not is_explicit_rate:
            rate = float(seg_cfg.get("energyTariffPerKwh") or 8.0)
        base_t["slabs"] = [{"upToKwh": None, "ratePerKwh": rate}]
        fixed_ovr = _f(input_data.get("monthlyFixedChargeInr") or input_data.get("monthlyFixedDemandChargeInr"))
        if fixed_ovr is not None:
            base_t["fixedChargeInr"] = max(0.0, fixed_ovr)
        base_t["verified"] = False
        warnings.append(
            {
                "code": "CUSTOM_FLAT_TARIFF_ESTIMATE",
                "severity": "info",
                "message": f"Using custom flat tariff estimate (₹{rate:.2f}/kWh). Verify fixed/demand charges, slabs & levies on customer electricity bill.",
            }
        )
    else:
        t_seg = base_t.get("segment")
        if t_seg in ("residential", "commercial", "industrial") and t_seg != segment:
            warnings.append(
                {
                    "code": "TARIFF_CATEGORY_SEGMENT_MISMATCH",
                    "severity": "warning",
                    "message": f"Selected tariff '{base_t['label']}' belongs to {t_seg.title()} consumers while segment is {segment.title()}. Verify electricity bill category.",
                }
            )
    return base_t, discom_meta, warnings


def _calculate_yield_profile(
    state_code: str,
    city_name: str,
    district_name: str,
    location_key: str,
    tilt_key: str,
    seg_cfg: dict[str, Any],
    input_data: dict[str, Any],
    full_cfg: dict[str, Any],
) -> tuple[dict[str, Any], list[dict[str, str]]]:
    warnings: list[dict[str, str]] = []
    locations = full_cfg.get("locations") or MAHARASHTRA_LOCATIONS
    city_clean = (city_name or "").strip()
    dist_clean = (district_name or "").strip()
    city_lower = city_clean.lower()

    # Match preset city if explicit locationKey or Maharashtra city matches within selected state
    loc = None
    force_custom_loc = location_key == "custom_other"
    if not force_custom_loc and location_key and location_key in locations and (not state_code or state_code == "MH"):
        loc = locations[location_key]
    elif not force_custom_loc and city_lower and (not state_code or state_code == "MH"):
        for lk, ldata in locations.items():
            if lk != "custom_other" and lk in city_lower:
                loc = ldata
                break

    state_meta = INDIA_STATES_UTS.get(state_code) if (state_code and not force_custom_loc) else None
    if loc is not None:
        loc_label = loc["label"]
        ghi = float(loc.get("ghiKwhPerSqmDay", 5.0))
        default_temp_loss = float(loc.get("tempLossPct", 6.0))
        is_loc_verified = bool(loc.get("verified"))
        irrad_basis = f"preset city {loc_label}"
    elif state_meta is not None:
        place_parts = [p for p in (city_clean, dist_clean, state_meta["name"]) if p]
        loc_label = ", ".join(dict.fromkeys(place_parts))
        ghi = float(state_meta["ghi"])
        default_temp_loss = float(state_meta.get("tempLossPct", 6.2))
        is_loc_verified = True
        irrad_basis = f"{state_meta['name']} state reference irradiance (estimate)"
    else:
        loc = locations.get("custom_other") or MAHARASHTRA_LOCATIONS["custom_other"]
        place_parts = [p for p in (city_clean, dist_clean) if p]
        loc_label = ", ".join(place_parts) if place_parts else loc["label"]
        ghi = float(loc.get("ghiKwhPerSqmDay", 4.95))
        default_temp_loss = float(loc.get("tempLossPct", 6.0))
        is_loc_verified = False
        irrad_basis = loc_label

    tilt_map = {k: (lbl, mult) for k, lbl, mult in ROOF_TILT_ORIENTATIONS}
    tilt_label, tilt_factor = tilt_map.get(tilt_key, tilt_map["south_optimal"])

    temp_loss = clamp_number(_nonneg(input_data.get("temperatureLossPct"), default_temp_loss), 0.0, 25.0)
    inv_loss = clamp_number(_nonneg(input_data.get("inverterLossPct"), float(seg_cfg.get("inverterEfficiencyLossPct", 2.5))), 0.0, 15.0)
    cable_loss = clamp_number(_nonneg(input_data.get("cableLossPct"), float(seg_cfg.get("cableLossPct", 2.0))), 0.0, 10.0)
    soiling_loss = clamp_number(_nonneg(input_data.get("soilingLossPct"), float(seg_cfg.get("soilingLossPct", 3.0))), 0.0, 20.0)
    shading_loss = clamp_number(_nonneg(input_data.get("shadingLossPct"), 0.0), 0.0, 80.0)

    pr = (1.0 - temp_loss / 100.0) * (1.0 - inv_loss / 100.0) * (1.0 - cable_loss / 100.0) * (1.0 - soiling_loss / 100.0) * (1.0 - shading_loss / 100.0)
    pr_pct = round(pr * 100.0, 2)

    manual_gen = _f(input_data.get("generationFactorKwhPerKwMonth"))
    is_location_verified = is_loc_verified and manual_gen is None

    if manual_gen is not None and manual_gen > 0:
        annual_yield_per_kwp = manual_gen * 12.0
        yield_note = f"Using custom generation factor {manual_gen:.1f} kWh/kWp/month (estimate)."
        warnings.append({"code": "CUSTOM_GENERATION_ESTIMATE", "severity": "info", "message": yield_note})
    elif not is_loc_verified:
        base_mo = float(seg_cfg.get("generationFactorKwhPerKwMonth", 120.0))
        annual_yield_per_kwp = base_mo * 12.0 * tilt_factor * (1.0 - shading_loss / 100.0)
        yield_note = f"Location-specific irradiance unavailable for '{loc_label}' — using configured baseline {base_mo:.0f} kWh/kW/month adjusted for tilt & shading (estimate)."
        warnings.append({"code": "LOCATION_IRRADIATION_ESTIMATE", "severity": "warning", "message": yield_note})
    else:
        annual_yield_per_kwp = ghi * 365.0 * tilt_factor * pr
        yield_note = f"Based on reference GHI {ghi:.2f} kWh/m²/day ({irrad_basis}), {tilt_label}, PR {pr_pct:.1f}%."

    return {
        "locationKey": location_key or state_code.lower(),
        "locationLabel": loc_label,
        "isLocationVerified": is_location_verified,
        "ghiKwhPerSqmDay": ghi,
        "tiltOrientationKey": tilt_key,
        "tiltOrientationLabel": tilt_label,
        "tiltFactor": tilt_factor,
        "losses": {
            "temperatureLossPct": temp_loss,
            "inverterEfficiencyLossPct": inv_loss,
            "cableLossPct": cable_loss,
            "soilingLossPct": soiling_loss,
            "shadingLossPct": shading_loss,
        },
        "performanceRatioPct": pr_pct,
        "annualYieldPerKwpKwh": round(annual_yield_per_kwp, 2),
        "monthlyYieldPerKwpKwh": round(annual_yield_per_kwp / 12.0, 2),
        "yieldNote": yield_note,
    }, warnings


def calculate_solar_assessment(
    input_data: dict[str, Any],
    *,
    residential_defaults: dict | None = None,
    commercial_defaults: dict | None = None,
    full_config: dict | None = None,
    strict_validate: bool = False,
) -> dict[str, Any]:
    """Deterministic Solar Assessment covering Residential, Commercial, and Industrial projects."""
    if strict_validate:
        errs = validate_calculator_inputs(input_data)
        if errs:
            raise CalculatorValidationError(errs)

    cfg = copy.deepcopy(full_config) if isinstance(full_config, dict) else default_full_calculator_config()
    if residential_defaults:
        cfg["residential"].update({k: v for k, v in residential_defaults.items() if v is not None})
    if commercial_defaults:
        cfg["commercial"].update({k: v for k, v in commercial_defaults.items() if v is not None})

    segment = str(input_data.get("segment") or "residential").strip().lower()
    if segment not in ("residential", "commercial", "industrial"):
        segment = "residential"
    seg_cfg = cfg[segment]

    state_code = resolve_state_code(input_data.get("stateCode") or input_data.get("stateName"))
    discom_code = str(input_data.get("discomCode") or "").strip().lower()
    city_name = str(input_data.get("cityName") or "").strip()
    district_name = str(input_data.get("districtName") or "").strip()
    location_key = str(input_data.get("locationKey") or "").strip().lower()

    if not state_code and location_key and location_key in MAHARASHTRA_LOCATIONS and location_key != "custom_other":
        state_code = "MH"
        if not discom_code:
            discom_code = "msedcl"

    warnings: list[dict[str, str]] = []
    tariff_cfg, discom_meta, tariff_warns = _resolve_tariff_cfg(segment, state_code, discom_code, input_data, cfg)
    warnings.extend(tariff_warns)

    if not state_code and tariff_cfg.get("state") and tariff_cfg["state"] != "ANY":
        state_code = str(tariff_cfg["state"]).upper()
    if not discom_code and tariff_cfg.get("discom") and tariff_cfg["discom"] != "ANY":
        discom_code = str(tariff_cfg["discom"]).lower()
        discom_meta = copy.deepcopy(INDIA_DISCOMS.get(discom_code) or discom_meta)

    tilt_key = str(input_data.get("tiltOrientation") or "south_optimal").strip()
    yield_info, yield_warns = _calculate_yield_profile(state_code, city_name, district_name, location_key, tilt_key, seg_cfg, input_data, cfg)
    warnings.extend(yield_warns)

    # Consumption & Utility Current Bill Calculation
    sanctioned_kw = _f(input_data.get("sanctionedLoadKw") or input_data.get("contractDemandOrSanctionedLoadKw"))
    sanctioned_kw_num = float(sanctioned_kw or 0.0)
    contract_kva = _nonneg(input_data.get("contractDemandKva"), sanctioned_kw_num)
    custom_fac = _f(input_data.get("facPerKwh"))

    raw_mode = str(input_data.get("inputMode") or "").strip().lower()
    has_ann = _f(input_data.get("annualConsumptionKwh")) is not None
    has_kwh = _f(input_data.get("monthlyConsumptionKwh")) is not None
    mode = raw_mode or ("annual_kwh" if has_ann else ("kwh" if has_kwh and _f(input_data.get("monthlyBillInr")) is None else "bill"))

    below_min_bill = False
    if mode == "annual_kwh":
        ann_kwh = _nonneg(input_data.get("annualConsumptionKwh"), 0.0)
        m_kwh = ann_kwh / 12.0
        cur_bill = compute_msedcl_monthly_bill(
            m_kwh, tariff_cfg, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
    elif mode == "kwh":
        m_kwh = _nonneg(input_data.get("monthlyConsumptionKwh"), 0.0)
        ann_kwh = m_kwh * 12.0
        cur_bill = compute_msedcl_monthly_bill(
            m_kwh, tariff_cfg, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
    else:
        entered_bill = _nonneg(input_data.get("monthlyBillInr"), 0.0)
        m_kwh, below_min_bill = solve_kwh_from_monthly_bill(
            entered_bill, tariff_cfg, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
        ann_kwh = m_kwh * 12.0
        cur_bill = compute_msedcl_monthly_bill(
            m_kwh, tariff_cfg, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
        if below_min_bill:
            warnings.append(
                {
                    "code": "BILL_BELOW_FIXED_MINIMUM",
                    "severity": "warning",
                    "message": f"Entered monthly bill (₹{entered_bill:.0f}) is below this tariff's minimum fixed/demand charges (₹{cur_bill['totalBillInr']:.0f}). Estimated energy consumption is 0 kWh.",
                }
            )

    manual_kw = _f(input_data.get("manualCapacityKw"))
    if manual_kw is not None and manual_kw <= 0:
        manual_kw = None
    roof_sqft = _f(input_data.get("availableRoofAreaSqft"))
    roof_sqft = max(0.0, roof_sqft) if roof_sqft is not None else None

    roof_type = str(input_data.get("roofType") or "rcc_flat")
    area_map = seg_cfg.get("roofAreaByTypeSqftPerKw") or {}
    roof_area_per_kw = float(area_map.get(roof_type, seg_cfg["roofAreaPerKwSqft"]))
    panel_wattage = clamp_number(_pos(input_data.get("panelWattageW"), float(seg_cfg["panelWattageW"])), 100.0, 1000.0)
    step_kw = _pos(seg_cfg.get("stepKw"), 0.5)
    min_kw = _nonneg(seg_cfg.get("minSystemKw"), 1.0)
    max_kw = _pos(seg_cfg.get("maxSystemKw"), 2000.0)

    if m_kwh <= 0 and manual_kw is None:
        warnings.append(
            {
                "code": "ZERO_CONSUMPTION_INPUT",
                "severity": "warning",
                "message": "Enter a monthly electricity bill, consumption (kWh), or manual solar kW capacity.",
            }
        )

    monthly_yield_per_kwp = yield_info["monthlyYieldPerKwpKwh"]
    raw_energy_kw = (m_kwh / monthly_yield_per_kwp) if (m_kwh > 0 and monthly_yield_per_kwp > 0) else 0.0
    uncapped_kw = clamp_number(round_to_nearest_step(raw_energy_kw, step_kw), min_kw, max_kw) if raw_energy_kw > 0 else 0.0
    roof_max_kw = floor_to_nearest_step(roof_sqft / roof_area_per_kw, step_kw) if roof_sqft is not None else None

    target_kw = uncapped_kw
    is_roof_constrained = False
    if manual_kw is not None:
        target_kw = clamp_number(round_to_nearest_step(manual_kw, step_kw), 0.0, max_kw)
        if roof_max_kw is not None and target_kw > roof_max_kw:
            is_roof_constrained = True
            warnings.append(
                {
                    "code": "MANUAL_EXCEEDS_ROOF_AREA",
                    "severity": "warning",
                    "message": f"Selected {target_kw:.2f} kW requires ~{round(target_kw * roof_area_per_kw)} sq.ft., exceeding your {roof_sqft:.0f} sq.ft. roof ({roof_max_kw:.2f} kW max).",
                }
            )
    elif roof_max_kw is not None and uncapped_kw > roof_max_kw:
        target_kw = roof_max_kw
        is_roof_constrained = True
        warnings.append(
            {
                "code": "ROOF_AREA_CONSTRAINED",
                "severity": "warning",
                "message": f"Recommended size capped from {uncapped_kw:.2f} kW to {roof_max_kw:.2f} kW due to available roof area ({roof_sqft:.0f} sq.ft.).",
            }
        )

    # Exact integer panel count -> True DC kWp = panelCount * panelWattageW / 1000
    manual_panel_count = _f(input_data.get("manualPanelCount"))
    if manual_panel_count is not None and manual_panel_count >= 1:
        panel_count = int(manual_panel_count)
    else:
        panel_count = math.ceil((target_kw * 1000.0) / panel_wattage) if target_kw > 0 else 0

    actual_dc_kwp = round((panel_count * panel_wattage) / 1000.0, 3)
    default_dc_ac = float(seg_cfg.get("dcToAcRatio", 1.15))
    manual_inv_kw = _f(input_data.get("inverterCapacityKw"))
    if manual_inv_kw is not None and manual_inv_kw > 0:
        inverter_ac_kw = round(manual_inv_kw, 2)
    else:
        inverter_ac_kw = round((actual_dc_kwp / default_dc_ac) * 10.0) / 10.0 if actual_dc_kwp > 0 else 0.0

    dc_to_ac_ratio = round(actual_dc_kwp / inverter_ac_kw, 2) if (inverter_ac_kw > 0 and actual_dc_kwp > 0) else 0.0
    if actual_dc_kwp > 0 and inverter_ac_kw > 0:
        if dc_to_ac_ratio > 1.35:
            warnings.append(
                {
                    "code": "INVERTER_DC_AC_MISMATCH",
                    "severity": "warning",
                    "message": f"High DC/AC ratio ({dc_to_ac_ratio:.2f}): {actual_dc_kwp:.2f} kWp DC array with {inverter_ac_kw:.2f} kW AC inverter may cause midday clipping losses.",
                }
            )
        elif dc_to_ac_ratio < 0.85:
            warnings.append(
                {
                    "code": "INVERTER_DC_AC_MISMATCH",
                    "severity": "warning",
                    "message": f"Undersized DC array for inverter (DC/AC {dc_to_ac_ratio:.2f}): {actual_dc_kwp:.2f} kWp on {inverter_ac_kw:.2f} kW inverter lowers efficiency.",
                }
            )

    exceeds_sanctioned = sanctioned_kw is not None and actual_dc_kwp > sanctioned_kw
    if exceeds_sanctioned:
        warnings.append(
            {
                "code": "EXCEEDS_SANCTIONED_LOAD",
                "severity": "warning",
                "message": f"System capacity ({actual_dc_kwp:.2f} kWp) exceeds sanctioned load ({sanctioned_kw} kW); DISCOM load enhancement or net-metering approval required under MERC Regulations.",
            }
        )
    if roof_max_kw is not None and actual_dc_kwp > (roof_max_kw + 0.4) and not is_roof_constrained:
        warnings.append(
            {
                "code": "ROOF_TIGHT_FOR_PANELS",
                "severity": "info",
                "message": f"{panel_count} panels ({actual_dc_kwp:.2f} kWp) need ~{round(actual_dc_kwp * roof_area_per_kw)} sq.ft.",
            }
        )

    req_roof = round(actual_dc_kwp * roof_area_per_kw) if actual_dc_kwp > 0 else 0

    # Generation calculations (Daily, Seasonal 12-Month, Year-1 Annual, 25-Yr Cumulative)
    y1_ann_gen = round(actual_dc_kwp * yield_info["annualYieldPerKwpKwh"], 2)
    y1_mo_gen = round(y1_ann_gen / 12.0, 2)
    y1_daily_gen = round(y1_ann_gen / 365.0, 2)
    monthly_profile = [
        {"month": m_lbl, "factor": m_wt, "generationKwh": round(y1_mo_gen * m_wt, 1)}
        for m_lbl, m_wt in MAHARASHTRA_SEASONAL_FACTORS
    ]

    # Settlement & Post-Solar Bill Engine
    settlement_mode = str(input_data.get("settlementMode") or "net_metering").strip().lower()
    if settlement_mode not in ("net_metering", "net_billing", "behind_meter"):
        settlement_mode = "net_metering"

    default_self_pct = float(seg_cfg.get("defaultSelfConsumptionPct", 45.0 if segment == "residential" else 75.0))
    self_pct = clamp_number(_nonneg(input_data.get("selfConsumptionRatioPct"), default_self_pct), 0.0, 100.0)
    export_rate = _nonneg(input_data.get("exportTariffPerKwh"), float(tariff_cfg.get("exportAppcPerKwh", seg_cfg.get("exportTariffPerKwh", 3.10))))

    def _compute_annual_settlement(ann_solar_gen: float, ann_demand_kwh: float, tariff_mult: float = 1.0) -> dict[str, float]:
        mo_gen = ann_solar_gen / 12.0
        mo_cons = ann_demand_kwh / 12.0
        direct_self_mo = min(mo_gen * (self_pct / 100.0), mo_cons) if mo_cons > 0 else 0.0
        exported_mo = max(0.0, mo_gen - direct_self_mo)
        gross_import_mo = max(0.0, mo_cons - direct_self_mo)

        if settlement_mode == "net_metering":
            banked_offset_mo = min(gross_import_mo, exported_mo)
            net_import_mo = max(0.0, gross_import_mo - banked_offset_mo)
            surplus_export_mo = max(0.0, exported_mo - banked_offset_mo)
            export_credit_mo = surplus_export_mo * export_rate * tariff_mult
        elif settlement_mode == "net_billing":
            banked_offset_mo = 0.0
            net_import_mo = gross_import_mo
            surplus_export_mo = exported_mo
            export_credit_mo = surplus_export_mo * export_rate * tariff_mult
        else:  # behind_meter / zero-export
            banked_offset_mo = 0.0
            net_import_mo = gross_import_mo
            surplus_export_mo = 0.0
            export_credit_mo = 0.0

        t_scaled = copy.deepcopy(tariff_cfg)
        if tariff_mult != 1.0:
            t_scaled["slabs"] = [{"upToKwh": s.get("upToKwh"), "ratePerKwh": float(s["ratePerKwh"]) * tariff_mult} for s in t_scaled["slabs"]]
            t_scaled["wheelingChargePerKwh"] = float(t_scaled.get("wheelingChargePerKwh") or 0.0) * tariff_mult
            t_scaled["fixedChargeInr"] = float(t_scaled.get("fixedChargeInr") or 0.0) * tariff_mult
            t_scaled["fixedChargePerKwInr"] = float(t_scaled.get("fixedChargePerKwInr") or 0.0) * tariff_mult
            t_scaled["demandChargePerKvaInr"] = float(t_scaled.get("demandChargePerKvaInr") or 0.0) * tariff_mult

        no_solar_bill = compute_msedcl_monthly_bill(
            mo_cons, t_scaled, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
        import_bill = compute_msedcl_monthly_bill(
            net_import_mo, t_scaled, sanctioned_load_kw=sanctioned_kw_num, contract_demand_kva=contract_kva, custom_fac_per_kwh=custom_fac
        )
        # Statutory fixed/demand charges and ED on them CANNOT be erased by solar exports;
        # export credits reduce variable import charges first, and remaining FY surplus is settled at APPC.
        fixed_non_offsettable = import_bill["nonOffsettableFixedAndLeviesInr"]
        remaining_variable_bill = max(0.0, import_bill["reducibleChargesInr"] - export_credit_mo)
        payable_post_bill_mo = fixed_non_offsettable + remaining_variable_bill
        excess_appc_credit_mo = max(0.0, export_credit_mo - import_bill["reducibleChargesInr"])
        gross_sav_yr = max(0.0, ((no_solar_bill["totalBillInr"] - payable_post_bill_mo) + excess_appc_credit_mo) * 12.0)

        return {
            "directSelfConsumedYr": round(direct_self_mo * 12.0, 2),
            "grossExportedYr": round(exported_mo * 12.0, 2),
            "bankedOffsetYr": round(banked_offset_mo * 12.0, 2),
            "netGridImportYr": round(net_import_mo * 12.0, 2),
            "surplusExportYr": round(surplus_export_mo * 12.0, 2),
            "exportCreditYr": round(export_credit_mo * 12.0, 2),
            "noSolarMonthlyBill": no_solar_bill["totalBillInr"],
            "postSolarMonthlyBill": round(payable_post_bill_mo, 2),
            "nonOffsettableFixedMo": fixed_non_offsettable,
            "chargesReducedBySolarMo": round(max(0.0, no_solar_bill["totalBillInr"] - payable_post_bill_mo), 2),
            "grossBillSavingsYr": round(gross_sav_yr),
        }

    y1_settle = _compute_annual_settlement(y1_ann_gen, ann_kwh, tariff_mult=1.0)

    # Itemized Cost, Margin, Discount, GST, Subsidy & Net Investment
    rate_per_kw = _nonneg(input_data.get("costPerKwInr"), float(seg_cfg["costPerKwInr"]))
    default_equip_base = round(actual_dc_kwp * rate_per_kw) if actual_dc_kwp > 0 else 0
    split = seg_cfg.get("costSplitPct") or {"panels": 52, "inverter": 16, "structure": 11, "bosCablesProtection": 11, "installationTransport": 10}

    use_itemized = any(input_data.get(k) not in (None, "") for k in ("panelsCostInr", "inverterCostInr", "structureCostInr", "bosCostInr", "installationCostInr"))
    if use_itemized:
        c_panels = round(_nonneg(input_data.get("panelsCostInr"), 0.0))
        c_inv = round(_nonneg(input_data.get("inverterCostInr"), 0.0))
        c_struct = round(_nonneg(input_data.get("structureCostInr"), 0.0))
        c_bos = round(_nonneg(input_data.get("bosCostInr"), 0.0))
        c_inst = round(_nonneg(input_data.get("installationCostInr"), 0.0))
    else:
        c_panels = round(default_equip_base * float(split.get("panels", 52.0)) / 100.0)
        c_inv = round(default_equip_base * float(split.get("inverter", 16.0)) / 100.0)
        c_struct = round(default_equip_base * float(split.get("structure", 11.0)) / 100.0)
        c_bos = round(default_equip_base * float(split.get("bosCablesProtection", 11.0)) / 100.0)
        c_inst = max(0, default_equip_base - (c_panels + c_inv + c_struct + c_bos))
    c_other = round(_nonneg(input_data.get("otherExpensesInr"), 0.0))
    base_cost = c_panels + c_inv + c_struct + c_bos + c_inst + c_other

    margin_pct = clamp_number(_nonneg(input_data.get("dealerMarginPct"), float(seg_cfg.get("dealerMarginPct", 0.0))), 0.0, 100.0)
    margin_inr = round(base_cost * margin_pct / 100.0)
    selling_before_disc = base_cost + margin_inr

    disc_inr = min(selling_before_disc, round(_nonneg(input_data.get("discountInr"), 0.0)))
    taxable_inr = max(0, selling_before_disc - disc_inr)

    gst_pct = clamp_number(_nonneg(input_data.get("gstRatePct"), float(seg_cfg.get("gstRatePct", 8.9))), 0.0, 50.0)
    gst_inr = round(taxable_inr * gst_pct / 100.0)
    gross_cost = taxable_inr + gst_inr

    # Subsidy rules: strictly residential only!
    subsidy_req = input_data.get("applyPmSuryaGharSubsidy") is not False
    is_rwa = bool(input_data.get("isRwaCommonArea") in (True, "on", "true", "1"))
    is_domestic_tariff = tariff_cfg.get("segment") in ("residential", "any")
    subsidy_eligible = (segment == "residential") and is_domestic_tariff and subsidy_req
    if segment in ("commercial", "industrial") and input_data.get("applyPmSuryaGharSubsidy") in (True, "on", "true", "1"):
        warnings.append(
            {
                "code": "SUBSIDY_NOT_APPLICABLE_CI",
                "severity": "info",
                "message": "PM Surya Ghar central subsidy is strictly for residential domestic connections and is excluded for Commercial/Industrial systems.",
            }
        )
    subsidy = min(gross_cost, calculate_pm_surya_ghar_subsidy(actual_dc_kwp, cfg["residential"]["subsidy"], segment=segment, is_rwa_common_area=is_rwa)) if (subsidy_eligible and actual_dc_kwp > 0) else 0
    net_cost = max(0, gross_cost - subsidy)

    # 25-Year Financial Projection with Degradation, O&M, Optional Escalation & Inverter Replacement
    deg_pct = clamp_number(_nonneg(input_data.get("annualDegradationPct"), float(seg_cfg.get("annualDegradationPct", 0.5))), 0.0, 5.0)
    om_per_kw = _nonneg(input_data.get("omCostPerKwYearInr"), float(seg_cfg.get("omCostPerKwYearInr", 600.0)))
    annual_om_y1 = round(actual_dc_kwp * om_per_kw) if actual_dc_kwp > 0 else 0
    tariff_esc_pct = clamp_number(_nonneg(input_data.get("tariffEscalationPct"), float(seg_cfg.get("tariffEscalationPct", 0.0))), 0.0, 12.0)
    include_inv_repl = bool(input_data.get("includeInverterReplacement") in (True, "on", "true", "1"))

    timeline: list[dict[str, Any]] = []
    cum_gross_sav = 0
    cum_net_sav = 0
    cum_grid_no_solar = 0
    life_gen = 0.0

    for yr in range(1, PROJECTION_YEARS + 1):
        deg = math.pow(1.0 - deg_pct / 100.0, yr - 1)
        t_mult = math.pow(1.0 + tariff_esc_pct / 100.0, yr - 1)
        ann_gen = round(y1_ann_gen * deg * 100) / 100
        life_gen += ann_gen

        yr_settle = _compute_annual_settlement(ann_gen, ann_kwh, tariff_mult=t_mult)
        gross_sav = yr_settle["grossBillSavingsYr"]
        om_yr = annual_om_y1
        inv_repl_yr = c_inv if (include_inv_repl and yr == 13) else 0
        net_sav = gross_sav - om_yr - inv_repl_yr

        cum_gross_sav += gross_sav
        cum_net_sav += net_sav
        cum_grid_no_solar += round(yr_settle["noSolarMonthlyBill"] * 12)
        timeline.append(
            {
                "year": yr,
                "annualGenerationKwh": ann_gen,
                "annualEnergySavingsInr": gross_sav,
                "annualOmCostInr": om_yr + inv_repl_yr,
                "annualNetSavingsInr": net_sav,
                "cumulativeSavingsInr": cum_net_sav,
                "cumulativeGrossSavingsInr": cum_gross_sav,
                "cumulativeGridEnergySpendWithoutSolarInr": cum_grid_no_solar,
                "cumulativeNetPositionInr": cum_net_sav - net_cost,
            }
        )

    y1_gross_sav = timeline[0]["annualEnergySavingsInr"]
    y1_net_sav = timeline[0]["annualNetSavingsInr"]
    five_yr_sav = timeline[FIVE_YEAR_WINDOW - 1]["cumulativeSavingsInr"]

    # Simple Payback = Net Customer Investment / Year-1 Net Annual Savings (strictly None if savings <= 0)
    payback: float | None = None
    if y1_net_sav <= 0 or net_cost <= 0:
        payback = None if y1_net_sav <= 0 else 0.0
        if y1_net_sav <= 0 and actual_dc_kwp > 0:
            warnings.append(
                {
                    "code": "NON_POSITIVE_NET_SAVINGS",
                    "severity": "warning",
                    "message": "Estimated annual electricity savings do not exceed annual O&M cost; simple payback is N/A.",
                }
            )
    else:
        payback = round(net_cost / y1_net_sav, 1)

    roi_pct: float | None = None
    if net_cost > 0 and cum_net_sav > 0:
        avg_annual_net = cum_net_sav / PROJECTION_YEARS
        roi_pct = round((avg_annual_net / net_cost) * 100.0, 1)

    nm_cap_kw = float(discom_meta.get("netMeteringCapKw") or 5000.0)
    if actual_dc_kwp > nm_cap_kw:
        warnings.append(
            {
                "code": "EXCEEDS_DISCOM_NET_METERING_CAP",
                "severity": "warning",
                "message": f"DC capacity ({actual_dc_kwp:.2f} kWp) exceeds {discom_meta.get('name')} standard net-metering ceiling (~{nm_cap_kw:.0f} kW); check gross metering / group captive rules.",
            }
        )

    co2_kg_kwh = float(seg_cfg.get("co2KgPerKwh", 0.82))
    co2_tree_yr = float(seg_cfg.get("co2KgPerTreePerYear", 20.0))
    y1_co2 = round(y1_ann_gen * co2_kg_kwh)
    st_name = INDIA_STATES_UTS.get(state_code, {}).get("name", state_code or "India")
    d_name = (input_data.get("customDiscomName") or "").strip() or discom_meta.get("name", "Utility / DISCOM")

    return {
        "segment": segment,
        "assumptions": {
            "segment": segment,
            "stateCode": state_code,
            "stateName": st_name,
            "cityName": city_name,
            "districtName": district_name,
            "discomCode": discom_code or discom_meta.get("code", ""),
            "discomName": d_name,
            "sercName": discom_meta.get("serc", "State SERC"),
            "netMeteringNote": discom_meta.get("netMeteringNote", ""),
            "tariffCategory": tariff_cfg["code"],
            "tariffLabel": tariff_cfg["label"],
            "tariffSourceNote": tariff_cfg.get("sourceNote", ""),
            "tariffEffectiveDate": tariff_cfg.get("effectiveDate", ""),
            "tariffVerified": bool(tariff_cfg.get("verified")),
            "settlementMode": settlement_mode,
            "settlementLabel": dict((m[0], m[1]) for m in SOLAR_SETTLEMENT_MODES).get(settlement_mode, settlement_mode),
            "exportTariffPerKwh": export_rate,
            "locationKey": yield_info["locationKey"],
            "locationLabel": yield_info["locationLabel"],
            "isLocationVerified": yield_info["isLocationVerified"],
            "ghiKwhPerSqmDay": yield_info["ghiKwhPerSqmDay"],
            "tiltOrientation": yield_info["tiltOrientationKey"],
            "performanceRatioPct": yield_info["performanceRatioPct"],
            "losses": yield_info["losses"],
            "panelWattageW": panel_wattage,
            "roofAreaPerKwSqft": roof_area_per_kw,
            "dcToAcRatio": dc_to_ac_ratio or default_dc_ac,
            "annualDegradationPct": deg_pct,
            "tariffEscalationPct": tariff_esc_pct,
            "omCostPerKwYearInr": om_per_kw,
            "includeInverterReplacement": include_inv_repl,
            "selfConsumptionRatioPct": self_pct,
            "gstRatePct": gst_pct,
            "dealerMarginPct": margin_pct,
            "subsidyScheme": cfg["residential"]["subsidy"]["schemeName"] if segment == "residential" else "Not Applicable",
            "subsidyDisclaimer": cfg["residential"]["subsidy"]["eligibilityDisclaimer"] if subsidy_eligible else "Subsidy applies only to eligible residential connections.",
            "assumptionsDisclosure": (
                f"Yield: {yield_info['yieldNote']} Future tariff escalation ({tariff_esc_pct:.1f}%/yr) and weather variations are illustrative estimates, not guarantees."
            ),
        },
        "consumption": {
            "inputModeResolved": mode,
            "monthlyBillInr": round(cur_bill["totalBillInr"]),
            "monthlyFixedOrDemandChargeInr": round(cur_bill["nonOffsettableFixedAndLeviesInr"]),
            "monthlyBillableEnergySpendInr": round(cur_bill["reducibleChargesInr"]),
            "estimatedMonthlyConsumptionKwh": round(m_kwh, 2),
            "annualConsumptionKwh": round(ann_kwh, 2),
            "currentBillBreakdown": cur_bill,
            "postSolarBillMonthlyInr": round(y1_settle["postSolarMonthlyBill"]),
            "nonOffsettableChargesMonthlyInr": round(y1_settle["nonOffsettableFixedMo"]),
            "chargesReducedBySolarMonthlyInr": round(y1_settle["chargesReducedBySolarMo"]),
        },
        "sizing": {
            "uncappedRecommendedKw": uncapped_kw,
            "roofMaxCapacityKw": roof_max_kw,
            "recommendedSystemKw": actual_dc_kwp,
            "nominalAcTierKw": target_kw,
            "actualDcCapacityKwp": actual_dc_kwp,
            "panelWattageW": panel_wattage,
            "estimatedPanelCount": panel_count,
            "estimatedInverterKw": inverter_ac_kw,
            "dcToAcRatio": dc_to_ac_ratio,
            "isManualOverride": manual_kw is not None,
            "isRoofConstrained": is_roof_constrained,
            "exceedsSanctionedLoad": exceeds_sanctioned,
            "sanctionedLoadKw": sanctioned_kw,
            "contractDemandKva": contract_kva,
            "requiredRoofAreaSqft": req_roof,
            "availableRoofAreaSqft": roof_sqft,
        },
        "generation": {
            "dailyGenerationYear1Kwh": y1_daily_gen,
            "monthlyGenerationYear1Kwh": round(y1_mo_gen, 1),
            "annualGenerationYear1Kwh": round(y1_ann_gen),
            "year1SelfConsumedOrOffsetKwh": round(y1_settle["directSelfConsumedYr"]),
            "year1ExportedOrSurplusKwh": round(y1_settle["grossExportedYr"]),
            "year1NetMeteringOffsetKwh": round(y1_settle["bankedOffsetYr"]),
            "year1NetGridImportKwh": round(y1_settle["netGridImportYr"]),
            "year1UnadjustedSurplusExportKwh": round(y1_settle["surplusExportYr"]),
            "lifetime25YearGenerationKwh": round(life_gen),
            "monthlySeasonalProfile": monthly_profile,
        },
        "costBreakdown": {
            "panelsCostInr": c_panels,
            "inverterCostInr": c_inv,
            "structureCostInr": c_struct,
            "bosCablesProtectionCostInr": c_bos,
            "installationTransportCostInr": c_inst,
            "otherExpensesInr": c_other,
            "baseProjectCostInr": base_cost,
            "dealerMarginInr": margin_inr,
            "dealerMarginPct": margin_pct,
            "sellingPriceBeforeDiscountInr": selling_before_disc,
            "discountInr": disc_inr,
            "taxableAmountInr": taxable_inr,
            "gstRatePct": gst_pct,
            "gstAmountInr": gst_inr,
            "finalQuotationPriceInr": gross_cost,
            "subsidyInr": subsidy,
            "netCustomerInvestmentInr": net_cost,
        },
        "financials": {
            "grossCostInr": gross_cost,
            "taxableAmountInr": taxable_inr,
            "gstAmountInr": gst_inr,
            "discountInr": disc_inr,
            "subsidyInr": subsidy,
            "subsidyEligible": subsidy_eligible,
            "netCostInr": net_cost,
            "monthlyBillSavingsInr": round(y1_gross_sav / 12.0),
            "year1GrossBillSavingsInr": y1_gross_sav,
            "annualOmCostInr": annual_om_y1,
            "year1AnnualSavingsInr": y1_net_sav,
            "fiveYearSavingsInr": five_yr_sav,
            "twentyFiveYearSavingsInr": cum_net_sav,
            "twentyFiveYearGrossSavingsInr": cum_gross_sav,
            "twentyFiveYearNetGainInr": cum_net_sav - net_cost,
            "breaksEvenWithin25Years": y1_net_sav > 0 and cum_net_sav >= net_cost,
            "paybackYears": payback,
            "annualizedRoi25YrPct": roi_pct,
            "roiFormula": "Average Annual Net Savings Over 25 Years / Net Customer Investment × 100",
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
    return calculate_solar_assessment({**input_data, "segment": "residential"}, residential_defaults=company_defaults)


def calculate_commercial_solar(input_data: dict[str, Any], company_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    return calculate_solar_assessment({**input_data, "segment": "commercial"}, commercial_defaults=company_defaults)


def calculate_industrial_solar(input_data: dict[str, Any], company_defaults: dict[str, Any] | None = None) -> dict[str, Any]:
    full = default_full_calculator_config()
    if company_defaults:
        full["industrial"].update({k: v for k, v in company_defaults.items() if v is not None})
    return calculate_solar_assessment({**input_data, "segment": "industrial"}, full_config=full)
