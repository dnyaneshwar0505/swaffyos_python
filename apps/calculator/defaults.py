"""Provisional Indian solar benchmark defaults matching src/lib/calculator/defaults.ts."""
from __future__ import annotations

import copy

DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG: dict[str, object] = {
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
            "connections using DCR-compliant modules and approved DISCOM net-metering, "
            "subject to MNRE portal rules."
        ),
    },
}

DEFAULT_COMMERCIAL_CALCULATOR_CONFIG: dict[str, object] = {
    "segment": "commercial",
    "energyTariffPerKwh": 9.5,
    "generationFactorKwhPerKwMonth": 120.0,
    "costPerKwInr": 50000.0,
    "roofAreaPerKwSqft": 80.0,
    "roofAreaByTypeSqftPerKw": {
        "rcc_flat": 95.0,
        "tin_shed": 80.0,
        "ground_mount": 110.0,
        "carport": 90.0,
        "other": 80.0,
    },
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

CALCULATOR_STANDARD_DISCLAIMERS: tuple[str, ...] = (
    "Values shown are preliminary commercial/engineering estimates using configurable company benchmarks, not a binding quote, guaranteed savings figure, or guaranteed generation yield.",
    "This calculator does not certify structural roof safety, electrical code compliance, DISCOM net-metering eligibility, grid interconnection approval, or final installation feasibility—these require a qualified on-site survey.",
    "Fixed monthly meter charges and kVA contract demand charges are excluded from solar energy offset unless separately engineered.",
    "Surplus exported units default to ₹0/kWh unless an applicable DISCOM feed-in/banking tariff is explicitly configured and verified.",
)


def merge_company_calculator_defaults(raw: dict | None) -> tuple[dict, dict]:
    res = copy.deepcopy(DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG)
    com = copy.deepcopy(DEFAULT_COMMERCIAL_CALCULATOR_CONFIG)
    if not isinstance(raw, dict):
        return res, com
    if isinstance(raw.get("residential"), dict):
        for k, v in raw["residential"].items():
            if k == "subsidy" and isinstance(v, dict):
                res["subsidy"].update(v)
            elif v is not None:
                res[k] = v
    if isinstance(raw.get("commercial"), dict):
        for k, v in raw["commercial"].items():
            if k == "roofAreaByTypeSqftPerKw" and isinstance(v, dict):
                com["roofAreaByTypeSqftPerKw"].update(v)
            elif v is not None:
                com[k] = v
    return res, com
