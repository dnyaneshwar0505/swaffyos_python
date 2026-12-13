"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { deleteSolarCalculationAction } from "@/lib/calculator/actions";
import { formatINR } from "@/lib/calculator/engine";
import type { SavedCalculationView } from "@/lib/calculator/snapshot";
import { formatDisplayDateTime } from "@/lib/utils/dates";

interface LeadSolarAssessmentsSectionProps {
  leadId: string;
  calculations: SavedCalculationView[];
  canUseCalculator: boolean;
}

const KEY_LABELS: Record<string, string> = {
  segment: "Segment",
  inputMode: "Consumption Input Mode",
  monthlyBillInr: "Monthly Electricity Bill (INR)",
  monthlyConsumptionKwh: "Monthly Usage (kWh)",
  energyTariffPerKwh: "Energy Tariff (INR/kWh)",
  monthlyFixedChargeInr: "Monthly Fixed Charge (INR)",
  monthlyFixedDemandChargeInr: "Monthly Fixed / Demand Charge (INR)",
  availableRoofAreaSqft: "Available Roof Area (sq.ft.)",
  sanctionedLoadKw: "Sanctioned Load (kW)",
  contractDemandOrSanctionedLoadKw: "Contract Demand / Sanctioned Load (kW)",
  panelWattageW: "Panel Wattage (W)",
  manualCapacityKw: "Manual Capacity Override (kW)",
  exportTariffPerKwh: "Export Tariff (INR/kWh)",
  applyPmSuryaGharSubsidy: "PM Surya Ghar Subsidy Applied",
  roofType: "Roof / Mounting Type",
  selfConsumptionRatioPct: "Self-Consumption Ratio (%)",
  monthlyGenerationPerKwKwh: "Yield Benchmark (kWh/kW/mo)",
  costPerKwInr: "Turnkey Cost Benchmark (INR/kW)",
  roofAreaSqftPerKw: "Roof Footprint (sq.ft./kW)",
  annualDegradationPct: "Annual Degradation (%)",
  systemLifetimeYears: "System Lifetime (years)",
};

function formatSnapshotKey(key: string): string {
  if (KEY_LABELS[key]) {
    return KEY_LABELS[key];
  }
  return key
    .replace(/([A-Z])/g, " $1")
    .replace(/^./, (char) => char.toUpperCase())
    .trim();
}

function formatSnapshotValue(value: unknown): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? value.toLocaleString("en-IN")
      : value.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  }
  if (typeof value === "string") {
    return value.replace(/_/g, " ");
  }
  return JSON.stringify(value);
}

export function LeadSolarAssessmentsSection({
  leadId,
  calculations,
  canUseCalculator,
}: LeadSolarAssessmentsSectionProps) {
  const router = useRouter();
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleConfirmDelete(calcId: string) {
    if (deletingId) {
      return;
    }
    setDeletingId(calcId);
    setErrorMsg(null);

    try {
      const res = await deleteSolarCalculationAction(calcId);
      if (res.status === "ok") {
        setConfirmDeleteId(null);
        if (expandedId === calcId) {
          setExpandedId(null);
        }
        router.refresh();
      } else {
        setErrorMsg(res.message);
      }
    } catch {
      setErrorMsg("Network error while deleting solar calculation.");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <section
      aria-label="Solar assessments"
      className="rounded-xl border border-slate-200 bg-white p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Solar Assessments ({calculations.length})
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Saved system sizing, generation, and financial snapshots linked to this lead.
          </p>
        </div>

        {canUseCalculator ? (
          <Link
            href={`/calculator?leadId=${leadId}`}
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Open in Solar Calculator
          </Link>
        ) : null}
      </div>

      {errorMsg ? (
        <Alert tone="error" className="mt-4">
          {errorMsg}
        </Alert>
      ) : null}

      {calculations.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50/70 p-5 text-center">
          <p className="text-xs font-medium text-slate-700">
            No solar calculations saved for this lead yet.
          </p>
          {canUseCalculator ? (
            <p className="mt-1 text-xs text-slate-500">
              Use{" "}
              <Link
                href={`/calculator?leadId=${leadId}`}
                className="font-semibold text-slate-900 underline underline-offset-2"
              >
                Open in Solar Calculator
              </Link>{" "}
              to prefill lead and site survey inputs and save an assessment.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="mt-4 space-y-4">
          {calculations.map((calc) => {
            const isExpanded = expandedId === calc.id;
            const isConfirmingDelete = confirmDeleteId === calc.id;
            const isDeleting = deletingId === calc.id;
            const { summary } = calc;

            return (
              <article
                key={calc.id}
                className="rounded-xl border border-slate-200 bg-slate-50/50 p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {calc.displayTitle}
                      </h3>
                      <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700">
                        {calc.segment === "commercial"
                          ? "Commercial"
                          : "Residential"}
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500">
                      Saved {formatDisplayDateTime(calc.createdAt)} · by{" "}
                      {calc.createdByName ?? "Team member"}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        setExpandedId(isExpanded ? null : calc.id)
                      }
                      aria-expanded={isExpanded}
                    >
                      {isExpanded ? "Hide details" : "Inspect snapshot"}
                    </Button>

                    {calc.canDelete ? (
                      isConfirmingDelete ? (
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            className="border-red-600 bg-red-600 hover:border-red-700 hover:bg-red-700 active:bg-red-800"
                            disabled={isDeleting}
                            onClick={() => handleConfirmDelete(calc.id)}
                          >
                            {isDeleting ? "Deleting..." : "Confirm delete"}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={isDeleting}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setConfirmDeleteId(calc.id)}
                        >
                          Delete
                        </Button>
                      )
                    ) : null}
                  </div>
                </div>

                <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-slate-200 bg-white p-3 sm:grid-cols-5">
                  <div>
                    <dt className="text-[11px] text-slate-500">System Size</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                      {summary.recommendedSystemKw !== null
                        ? `${summary.recommendedSystemKw.toFixed(1)} kW`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">
                      Annual Generation
                    </dt>
                    <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                      {summary.annualGenerationYear1Kwh !== null
                        ? `${Math.round(
                            summary.annualGenerationYear1Kwh
                          ).toLocaleString("en-IN")} kWh`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">
                      Year 1 Savings
                    </dt>
                    <dd className="mt-0.5 text-sm font-semibold text-emerald-700">
                      {summary.year1AnnualSavingsInr !== null
                        ? `${formatINR(summary.year1AnnualSavingsInr)}/yr`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">
                      Net Investment
                    </dt>
                    <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                      {summary.netCostInr !== null
                        ? formatINR(summary.netCostInr)
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-slate-500">Payback</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-slate-900">
                      {summary.paybackYears !== null
                        ? `${summary.paybackYears.toFixed(1)} yrs`
                        : "—"}
                    </dd>
                  </div>
                </dl>

                {isExpanded ? (
                  <div className="mt-3 grid gap-3 rounded-lg border border-slate-200 bg-white p-4 text-xs sm:grid-cols-2">
                    <div>
                      <p className="mb-2 font-semibold text-slate-900">
                        Submitted Inputs
                      </p>
                      <dl className="space-y-1.5">
                        {Object.entries(calc.inputsRecord).map(([k, v]) => (
                          <div
                            key={k}
                            className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1"
                          >
                            <dt className="text-slate-500">
                              {formatSnapshotKey(k)}
                            </dt>
                            <dd className="font-medium text-slate-900">
                              {formatSnapshotValue(v)}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>

                    <div className="space-y-4">
                      <div>
                        <p className="mb-2 font-semibold text-slate-900">
                          Engine Outputs &amp; Benchmarks
                        </p>
                        <dl className="space-y-1.5">
                          <div className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1">
                            <dt className="text-slate-500">Gross System Cost</dt>
                            <dd className="font-medium text-slate-900">
                              {summary.grossCostInr !== null
                                ? formatINR(summary.grossCostInr)
                                : "—"}
                            </dd>
                          </div>
                          <div className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1">
                            <dt className="text-slate-500">Subsidy Applied</dt>
                            <dd className="font-medium text-slate-900">
                              {summary.subsidyInr !== null
                                ? formatINR(summary.subsidyInr)
                                : "—"}
                            </dd>
                          </div>
                          <div className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1">
                            <dt className="text-slate-500">Estimated Panels</dt>
                            <dd className="font-medium text-slate-900">
                              {summary.estimatedPanelCount !== null
                                ? `${summary.estimatedPanelCount} panels`
                                : "—"}
                            </dd>
                          </div>
                          <div className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1">
                            <dt className="text-slate-500">
                              Required Shadow-Free Area
                            </dt>
                            <dd className="font-medium text-slate-900">
                              {summary.requiredRoofAreaSqft !== null
                                ? `${Math.round(
                                    summary.requiredRoofAreaSqft
                                  ).toLocaleString("en-IN")} sq.ft.`
                                : "—"}
                            </dd>
                          </div>
                          <div className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1">
                            <dt className="text-slate-500">25-Year Savings</dt>
                            <dd className="font-medium text-slate-900">
                              {summary.twentyFiveYearSavingsInr !== null
                                ? formatINR(summary.twentyFiveYearSavingsInr)
                                : "—"}
                            </dd>
                          </div>
                          {Object.entries(calc.assumptionsRecord).map(
                            ([k, v]) => (
                              <div
                                key={k}
                                className="flex items-baseline justify-between gap-2 border-b border-slate-100 pb-1"
                              >
                                <dt className="text-slate-500">
                                  {formatSnapshotKey(k)}
                                </dt>
                                <dd className="font-medium text-slate-900">
                                  {formatSnapshotValue(v)}
                                </dd>
                              </div>
                            )
                          )}
                        </dl>
                      </div>
                    </div>
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
