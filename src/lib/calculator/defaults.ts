import type {
  CommercialCalculatorDefaults,
  ResidentialCalculatorDefaults,
} from "./types";

/**
 * Provisional Indian Solar Benchmark Defaults for SWAFFY SOLAR OS.
 *
 * IMPORTANT:
 * These values are company-configurable operational benchmarks, NOT universal
 * engineering guarantees or regulatory tariffs. Actual feasibility, generation,
 * subsidy disbursement, and net-metering credits vary by DISCOM, state SERC
 * regulations, roof geometry, shading, and site survey measurements.
 */
export const DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG: ResidentialCalculatorDefaults =
  {
    segment: "residential",
    energyTariffPerKwh: 8.0, // INR / kWh
    generationFactorKwhPerKwMonth: 120, // ~4.0 kWh / kW / day * 30 days
    costPerKwInr: 60000, // INR / kW turnkey benchmark
    roofAreaPerKwSqft: 100, // sq.ft. / kW shadow-free
    panelWattageW: 550, // 550 Wp module benchmark
    minSystemKw: 1.0,
    maxSystemKw: 10.0,
    stepKw: 0.5,
    annualDegradationPct: 0.5, // 0.5% / year (Year 2+)
    exportTariffPerKwh: 0, // Conservative zero credit unless configured
    co2KgPerKwh: 0.82,
    co2KgPerTreePerYear: 20,
    subsidy: {
      schemeName: "PM Surya Ghar: Muft Bijli Yojana",
      tier1CapKw: 2.0,
      tier1RatePerKwInr: 30000,
      tier2CapKw: 3.0,
      tier2RatePerKwInr: 18000,
      maxCentralSubsidyInr: 78000,
      eligibilityDisclaimer:
        "PM Surya Ghar subsidy applies strictly to eligible residential domestic connections using DCR-compliant modules and approved DISCOM net-metering, subject to MNRE portal rules.",
    },
  };

export const DEFAULT_COMMERCIAL_CALCULATOR_CONFIG: CommercialCalculatorDefaults =
  {
    segment: "commercial",
    energyTariffPerKwh: 9.5, // INR / kWh benchmark
    generationFactorKwhPerKwMonth: 120, // ~4.0 kWh / kW / day * 30 days
    costPerKwInr: 50000, // INR / kW commercial turnkey benchmark (pre-GST)
    roofAreaPerKwSqft: 80, // sq.ft. / kW commercial benchmark
    roofAreaByTypeSqftPerKw: {
      rcc_flat: 95,
      tin_shed: 80,
      ground_mount: 110,
      carport: 90,
      other: 80,
    },
    panelWattageW: 550, // 550 Wp module benchmark
    minSystemKw: 1.0,
    maxSystemKw: 2000.0,
    stepKw: 1.0,
    defaultSelfConsumptionPct: 80, // 80% daytime self-consumption benchmark
    annualDegradationPct: 0.5, // 0.5% / year (Year 2+)
    exportTariffPerKwh: 0, // Conservative zero export credit unless configured
    dcToAcRatio: 1.15,
    co2KgPerKwh: 0.82,
    co2KgPerTreePerYear: 20,
  };

export const CALCULATOR_STANDARD_DISCLAIMERS = [
  "Values shown are preliminary commercial/engineering estimates using configurable company benchmarks, not a binding quote, guaranteed savings figure, or guaranteed generation yield.",
  "This calculator does not certify structural roof safety, electrical code compliance, DISCOM net-metering eligibility, grid interconnection approval, or final installation feasibility—these require a qualified on-site survey.",
  "Fixed monthly meter charges and kVA contract demand charges are excluded from solar energy offset unless separately engineered.",
  "Surplus exported units default to ₹0/kWh unless an applicable DISCOM feed-in/banking tariff is explicitly configured and verified.",
] as const;
