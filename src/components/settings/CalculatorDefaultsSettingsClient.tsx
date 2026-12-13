"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
  resetCompanyCalculatorDefaultsAction,
  updateSegmentCalculatorDefaultsAction,
} from "@/lib/calculator/actions";
import {
  DEFAULT_COMMERCIAL_CALCULATOR_CONFIG,
  DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG,
} from "@/lib/calculator/defaults";
import { formatINR } from "@/lib/calculator/engine";
import {
  createCommercialDefaultsFormValues,
  createResidentialDefaultsFormValues,
  validateCommercialDefaultsForm,
  validateResidentialDefaultsForm,
  type CommercialDefaultsFormValues,
  type ResidentialDefaultsFormValues,
} from "@/lib/calculator/settingsHelpers";
import type { CalculatorSegment } from "@/lib/calculator/types";
import type { ResolvedCompanyCalculatorDefaults } from "@/schemas/calculator";

interface CalculatorDefaultsSettingsClientProps {
  availableSegments: CalculatorSegment[];
  companyName: string;
  initialDefaults: ResolvedCompanyCalculatorDefaults;
  hasCustomResidentialDefaults: boolean;
  hasCustomCommercialDefaults: boolean;
  canConfigure: boolean;
  roleLabel: string;
}

type SectionFeedback = {
  status: "ok" | "error";
  message: string;
} | null;

function ComparisonTag({
  isCustomized,
  systemDefaultText,
}: {
  isCustomized: boolean;
  systemDefaultText: string;
}) {
  return (
    <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
      {isCustomized ? (
        <span className="font-medium text-amber-800">
          Company custom · System fallback: {systemDefaultText}
        </span>
      ) : (
        <span>System default: {systemDefaultText}</span>
      )}
    </p>
  );
}

export function CalculatorDefaultsSettingsClient({
  availableSegments,
  companyName,
  initialDefaults,
  hasCustomResidentialDefaults,
  hasCustomCommercialDefaults,
  canConfigure,
  roleLabel,
}: CalculatorDefaultsSettingsClientProps) {
  const router = useRouter();
  const showResidential = availableSegments.includes("residential");
  const showCommercial = availableSegments.includes("commercial");

  const initialResForm = useMemo(
    () => createResidentialDefaultsFormValues(initialDefaults.residential),
    [initialDefaults.residential]
  );
  const initialComForm = useMemo(
    () => createCommercialDefaultsFormValues(initialDefaults.commercial),
    [initialDefaults.commercial]
  );

  const [resValues, setResValues] =
    useState<ResidentialDefaultsFormValues>(initialResForm);
  const [comValues, setComValues] =
    useState<CommercialDefaultsFormValues>(initialComForm);

  const [resErrors, setResErrors] = useState<Record<string, string>>({});
  const [comErrors, setComErrors] = useState<Record<string, string>>({});

  const [resFeedback, setResFeedback] = useState<SectionFeedback>(null);
  const [comFeedback, setComFeedback] = useState<SectionFeedback>(null);

  const [resBusy, setResBusy] = useState<"save" | "reset" | null>(null);
  const [comBusy, setComBusy] = useState<"save" | "reset" | null>(null);

  const [confirmResReset, setConfirmResReset] = useState(false);
  const [confirmComReset, setConfirmComReset] = useState(false);

  const resInFlightRef = useRef(false);
  const comInFlightRef = useRef(false);

  const isResDirty =
    JSON.stringify(resValues) !== JSON.stringify(initialResForm);
  const isComDirty =
    JSON.stringify(comValues) !== JSON.stringify(initialComForm);

  async function handleSaveResidential(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfigure || resInFlightRef.current || resBusy !== null) {
      return;
    }

    setResFeedback(null);
    const validation = validateResidentialDefaultsForm(resValues);
    if (!validation.ok) {
      setResErrors(validation.fieldErrors);
      setResFeedback({ status: "error", message: validation.message });
      return;
    }

    setResErrors({});
    setConfirmResReset(false);
    resInFlightRef.current = true;
    setResBusy("save");

    try {
      const result = await updateSegmentCalculatorDefaultsAction({
        segment: "residential",
        defaults: validation.data,
      });

      if (result.status === "ok") {
        setResFeedback({ status: "ok", message: result.message });
        router.refresh();
      } else {
        setResFeedback({ status: "error", message: result.message });
      }
    } catch {
      setResFeedback({
        status: "error",
        message: "Network error while saving residential defaults.",
      });
    } finally {
      resInFlightRef.current = false;
      setResBusy(null);
    }
  }

  async function handleResetResidential() {
    if (!canConfigure || resInFlightRef.current || resBusy !== null) {
      return;
    }

    setResErrors({});
    setResFeedback(null);
    resInFlightRef.current = true;
    setResBusy("reset");

    try {
      const result = await resetCompanyCalculatorDefaultsAction("residential");
      if (result.status === "ok") {
        setResValues(
          createResidentialDefaultsFormValues(
            DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG
          )
        );
        setConfirmResReset(false);
        setResFeedback({ status: "ok", message: result.message });
        router.refresh();
      } else {
        setResFeedback({ status: "error", message: result.message });
      }
    } catch {
      setResFeedback({
        status: "error",
        message: "Network error while resetting residential defaults.",
      });
    } finally {
      resInFlightRef.current = false;
      setResBusy(null);
    }
  }

  async function handleSaveCommercial(e: React.FormEvent) {
    e.preventDefault();
    if (!canConfigure || comInFlightRef.current || comBusy !== null) {
      return;
    }

    setComFeedback(null);
    const validation = validateCommercialDefaultsForm(comValues);
    if (!validation.ok) {
      setComErrors(validation.fieldErrors);
      setComFeedback({ status: "error", message: validation.message });
      return;
    }

    setComErrors({});
    setConfirmComReset(false);
    comInFlightRef.current = true;
    setComBusy("save");

    try {
      const result = await updateSegmentCalculatorDefaultsAction({
        segment: "commercial",
        defaults: validation.data,
      });

      if (result.status === "ok") {
        setComFeedback({ status: "ok", message: result.message });
        router.refresh();
      } else {
        setComFeedback({ status: "error", message: result.message });
      }
    } catch {
      setComFeedback({
        status: "error",
        message: "Network error while saving commercial defaults.",
      });
    } finally {
      comInFlightRef.current = false;
      setComBusy(null);
    }
  }

  async function handleResetCommercial() {
    if (!canConfigure || comInFlightRef.current || comBusy !== null) {
      return;
    }

    setComErrors({});
    setComFeedback(null);
    comInFlightRef.current = true;
    setComBusy("reset");

    try {
      const result = await resetCompanyCalculatorDefaultsAction("commercial");
      if (result.status === "ok") {
        setComValues(
          createCommercialDefaultsFormValues(
            DEFAULT_COMMERCIAL_CALCULATOR_CONFIG
          )
        );
        setConfirmComReset(false);
        setComFeedback({ status: "ok", message: result.message });
        router.refresh();
      } else {
        setComFeedback({ status: "error", message: result.message });
      }
    } catch {
      setComFeedback({
        status: "error",
        message: "Network error while resetting commercial defaults.",
      });
    } finally {
      comInFlightRef.current = false;
      setComBusy(null);
    }
  }

  const sysRes = DEFAULT_RESIDENTIAL_CALCULATOR_CONFIG;
  const sysCom = DEFAULT_COMMERCIAL_CALCULATOR_CONFIG;

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Company Engineering Standards
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Solar Calculator Defaults
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Configure operational pricing, yield, sizing, and subsidy benchmarks for{" "}
            <span className="font-medium text-slate-900">{companyName}</span>.
          </p>
        </div>

        <Link
          href="/calculator"
          className={buttonClasses({ variant: "secondary", size: "sm" })}
        >
          Open Solar Calculator
        </Link>
      </div>

      {!canConfigure ? (
        <Alert tone="info" title="View-only benchmark settings">
          Your role ({roleLabel}) can inspect these defaults and run
          calculations, while modifying or resetting company calculator defaults
          is restricted to company Owners and Admins.
        </Alert>
      ) : (
        <Alert tone="info" title="Snapshot integrity & estimation scope">
          Updated benchmarks apply to new calculations only. Existing saved lead
          assessments keep their historical assumptions and outputs unchanged.
          These parameters represent indicative company benchmarks rather than
          DISCOM or yield guarantees.
        </Alert>
      )}

      {showResidential ? (
        <form
          onSubmit={handleSaveResidential}
          aria-label="Residential calculator defaults"
          className="rounded-xl border border-slate-200 bg-white p-6 space-y-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-base font-semibold text-slate-900">
                  Residential Solar Defaults
                </h2>
                <span
                  className={
                    hasCustomResidentialDefaults
                      ? "rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                      : "rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
                  }
                >
                  {hasCustomResidentialDefaults
                    ? "Company Configured"
                    : "Using System Fallback"}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Applies to residential rooftop proposals, bill-to-kWh sizing, and
                PM Surya Ghar residential subsidy modeling.
              </p>
            </div>
          </div>

          {resFeedback ? (
            <Alert
              tone={resFeedback.status === "ok" ? "success" : "error"}
              title={
                resFeedback.status === "ok"
                  ? "Residential defaults updated"
                  : "Unable to save residential defaults"
              }
            >
              {resFeedback.message}
            </Alert>
          ) : null}

          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <Input
                id="res-default-tariff"
                type="number"
                step="0.1"
                min="0"
                max="100"
                disabled={!canConfigure || resBusy !== null}
                label="Electricity tariff (₹/kWh)"
                hint="Grid offset rate"
                value={resValues.energyTariffPerKwh}
                error={resErrors.energyTariffPerKwh}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    energyTariffPerKwh: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.energyTariffPerKwh) !==
                  sysRes.energyTariffPerKwh
                }
                systemDefaultText={`₹${sysRes.energyTariffPerKwh}/kWh`}
              />
            </div>

            <div>
              <Input
                id="res-default-generation"
                type="number"
                step="1"
                min="30"
                max="300"
                disabled={!canConfigure || resBusy !== null}
                label="Monthly generation per kW (kWh)"
                hint="Solar yield benchmark"
                value={resValues.generationFactorKwhPerKwMonth}
                error={resErrors.generationFactorKwhPerKwMonth}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    generationFactorKwhPerKwMonth: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.generationFactorKwhPerKwMonth) !==
                  sysRes.generationFactorKwhPerKwMonth
                }
                systemDefaultText={`${sysRes.generationFactorKwhPerKwMonth} kWh/kW/mo`}
              />
            </div>

            <div>
              <Input
                id="res-default-cost"
                type="number"
                step="500"
                min="0"
                max="500000"
                disabled={!canConfigure || resBusy !== null}
                label="Installation cost per kW (₹)"
                hint="Pre-subsidy turnkey cost"
                value={resValues.costPerKwInr}
                error={resErrors.costPerKwInr}
                onChange={(e) =>
                  setResValues((v) => ({ ...v, costPerKwInr: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.costPerKwInr) !== sysRes.costPerKwInr
                }
                systemDefaultText={`${formatINR(sysRes.costPerKwInr)}/kW`}
              />
            </div>

            <div>
              <Input
                id="res-default-roof-area"
                type="number"
                step="1"
                min="20"
                max="500"
                disabled={!canConfigure || resBusy !== null}
                label="Roof area per kW (sq. ft.)"
                hint="Shadow-free footprint"
                value={resValues.roofAreaPerKwSqft}
                error={resErrors.roofAreaPerKwSqft}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    roofAreaPerKwSqft: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.roofAreaPerKwSqft) !==
                  sysRes.roofAreaPerKwSqft
                }
                systemDefaultText={`${sysRes.roofAreaPerKwSqft} sq. ft./kW`}
              />
            </div>

            <div>
              <Input
                id="res-default-panel-watt"
                type="number"
                step="5"
                min="100"
                max="2000"
                disabled={!canConfigure || resBusy !== null}
                label="Default panel wattage (Wp)"
                hint="Used to estimate panel count"
                value={resValues.panelWattageW}
                error={resErrors.panelWattageW}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    panelWattageW: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.panelWattageW) !== sysRes.panelWattageW
                }
                systemDefaultText={`${sysRes.panelWattageW} Wp`}
              />
            </div>

            <div>
              <Input
                id="res-default-export"
                type="number"
                step="0.25"
                min="0"
                max="50"
                disabled={!canConfigure || resBusy !== null}
                label="Export credit (₹/kWh)"
                hint="Surplus exported units rate"
                value={resValues.exportTariffPerKwh}
                error={resErrors.exportTariffPerKwh}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    exportTariffPerKwh: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.exportTariffPerKwh) !==
                  sysRes.exportTariffPerKwh
                }
                systemDefaultText={`₹${sysRes.exportTariffPerKwh}/kWh`}
              />
            </div>

            <div>
              <Input
                id="res-default-min-kw"
                type="number"
                step="0.5"
                min="0.5"
                max="50"
                disabled={!canConfigure || resBusy !== null}
                label="Minimum system capacity (kW)"
                hint="Auto-sizing lower bound"
                value={resValues.minSystemKw}
                error={resErrors.minSystemKw}
                onChange={(e) =>
                  setResValues((v) => ({ ...v, minSystemKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.minSystemKw) !== sysRes.minSystemKw
                }
                systemDefaultText={`${sysRes.minSystemKw} kW`}
              />
            </div>

            <div>
              <Input
                id="res-default-max-kw"
                type="number"
                step="0.5"
                min="1"
                max="100"
                disabled={!canConfigure || resBusy !== null}
                label="Maximum system capacity (kW)"
                hint="Auto-sizing upper cap"
                value={resValues.maxSystemKw}
                error={resErrors.maxSystemKw}
                onChange={(e) =>
                  setResValues((v) => ({ ...v, maxSystemKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.maxSystemKw) !== sysRes.maxSystemKw
                }
                systemDefaultText={`${sysRes.maxSystemKw} kW`}
              />
            </div>

            <div>
              <Input
                id="res-default-step-kw"
                type="number"
                step="0.1"
                min="0.1"
                max="10"
                disabled={!canConfigure || resBusy !== null}
                label="Capacity increment (kW)"
                hint="Sizing rounding step"
                value={resValues.stepKw}
                error={resErrors.stepKw}
                onChange={(e) =>
                  setResValues((v) => ({ ...v, stepKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={Number(resValues.stepKw) !== sysRes.stepKw}
                systemDefaultText={`${sysRes.stepKw} kW`}
              />
            </div>

            <div>
              <Input
                id="res-default-degradation"
                type="number"
                step="0.05"
                min="0"
                max="5"
                disabled={!canConfigure || resBusy !== null}
                label="Annual panel degradation (%)"
                hint="Applied Year 2 to Year 25"
                value={resValues.annualDegradationPct}
                error={resErrors.annualDegradationPct}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    annualDegradationPct: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(resValues.annualDegradationPct) !==
                  sysRes.annualDegradationPct
                }
                systemDefaultText={`${sysRes.annualDegradationPct}%/yr`}
              />
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Residential Subsidy Slabs &amp; Eligibility Assumptions
              </h3>
              <p className="mt-0.5 text-xs text-slate-600">
                Configures tiered subsidy math ({sysRes.subsidy.schemeName}) when
                the estimator marks a consumer eligible.
              </p>
            </div>

            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <Input
                  id="res-subsidy-tier1-cap"
                  type="number"
                  step="0.5"
                  min="0"
                  max="10"
                  disabled={!canConfigure || resBusy !== null}
                  label="Tier 1 capacity cap (kW)"
                  value={resValues.tier1CapKw}
                  error={resErrors["subsidy.tier1CapKw"]}
                  onChange={(e) =>
                    setResValues((v) => ({ ...v, tier1CapKw: e.target.value }))
                  }
                />
                <ComparisonTag
                  isCustomized={
                    Number(resValues.tier1CapKw) !== sysRes.subsidy.tier1CapKw
                  }
                  systemDefaultText={`${sysRes.subsidy.tier1CapKw} kW`}
                />
              </div>

              <div>
                <Input
                  id="res-subsidy-tier1-rate"
                  type="number"
                  step="1000"
                  min="0"
                  max="100000"
                  disabled={!canConfigure || resBusy !== null}
                  label="Tier 1 rate per kW (₹)"
                  value={resValues.tier1RatePerKwInr}
                  error={resErrors["subsidy.tier1RatePerKwInr"]}
                  onChange={(e) =>
                    setResValues((v) => ({
                      ...v,
                      tier1RatePerKwInr: e.target.value,
                    }))
                  }
                />
                <ComparisonTag
                  isCustomized={
                    Number(resValues.tier1RatePerKwInr) !==
                    sysRes.subsidy.tier1RatePerKwInr
                  }
                  systemDefaultText={`${formatINR(
                    sysRes.subsidy.tier1RatePerKwInr
                  )}/kW`}
                />
              </div>

              <div>
                <Input
                  id="res-subsidy-tier2-cap"
                  type="number"
                  step="0.5"
                  min="0"
                  max="10"
                  disabled={!canConfigure || resBusy !== null}
                  label="Tier 2 capacity cap (kW)"
                  value={resValues.tier2CapKw}
                  error={resErrors["subsidy.tier2CapKw"]}
                  onChange={(e) =>
                    setResValues((v) => ({ ...v, tier2CapKw: e.target.value }))
                  }
                />
                <ComparisonTag
                  isCustomized={
                    Number(resValues.tier2CapKw) !== sysRes.subsidy.tier2CapKw
                  }
                  systemDefaultText={`${sysRes.subsidy.tier2CapKw} kW`}
                />
              </div>

              <div>
                <Input
                  id="res-subsidy-tier2-rate"
                  type="number"
                  step="1000"
                  min="0"
                  max="100000"
                  disabled={!canConfigure || resBusy !== null}
                  label="Tier 2 incremental rate per kW (₹)"
                  value={resValues.tier2RatePerKwInr}
                  error={resErrors["subsidy.tier2RatePerKwInr"]}
                  onChange={(e) =>
                    setResValues((v) => ({
                      ...v,
                      tier2RatePerKwInr: e.target.value,
                    }))
                  }
                />
                <ComparisonTag
                  isCustomized={
                    Number(resValues.tier2RatePerKwInr) !==
                    sysRes.subsidy.tier2RatePerKwInr
                  }
                  systemDefaultText={`${formatINR(
                    sysRes.subsidy.tier2RatePerKwInr
                  )}/kW`}
                />
              </div>

              <div>
                <Input
                  id="res-subsidy-max"
                  type="number"
                  step="1000"
                  min="0"
                  max="500000"
                  disabled={!canConfigure || resBusy !== null}
                  label="Maximum central subsidy (₹)"
                  value={resValues.maxCentralSubsidyInr}
                  error={resErrors["subsidy.maxCentralSubsidyInr"]}
                  onChange={(e) =>
                    setResValues((v) => ({
                      ...v,
                      maxCentralSubsidyInr: e.target.value,
                    }))
                  }
                />
                <ComparisonTag
                  isCustomized={
                    Number(resValues.maxCentralSubsidyInr) !==
                    sysRes.subsidy.maxCentralSubsidyInr
                  }
                  systemDefaultText={formatINR(
                    sysRes.subsidy.maxCentralSubsidyInr
                  )}
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="res-subsidy-eligibility"
                className="block text-sm font-medium text-slate-800"
              >
                Subsidy eligibility note displayed in quotes
              </label>
              <textarea
                id="res-subsidy-eligibility"
                rows={2}
                maxLength={400}
                disabled={!canConfigure || resBusy !== null}
                value={resValues.eligibilityDisclaimer}
                onChange={(e) =>
                  setResValues((v) => ({
                    ...v,
                    eligibilityDisclaimer: e.target.value,
                  }))
                }
                className="block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs text-slate-900 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
              />
              {resErrors["subsidy.eligibilityDisclaimer"] ? (
                <p className="text-xs font-medium text-rose-600">
                  {resErrors["subsidy.eligibilityDisclaimer"]}
                </p>
              ) : null}
            </div>
          </div>

          {canConfigure ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
              {confirmResReset ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <span className="font-medium">
                    Reset residential settings to system fallback defaults?
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={resBusy !== null}
                    onClick={handleResetResidential}
                  >
                    {resBusy === "reset" ? "Resetting..." : "Confirm Reset"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={resBusy !== null}
                    onClick={() => setConfirmResReset(false)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={resBusy !== null || !hasCustomResidentialDefaults}
                  onClick={() => setConfirmResReset(true)}
                >
                  Reset to System Defaults
                </Button>
              )}

              <Button
                type="submit"
                size="sm"
                disabled={resBusy !== null || !isResDirty}
              >
                {resBusy === "save" ? "Saving changes..." : "Save Changes"}
              </Button>
            </div>
          ) : null}
        </form>
      ) : null}

      {showCommercial ? (
        <form
          onSubmit={handleSaveCommercial}
          aria-label="Commercial calculator defaults"
          className="rounded-xl border border-slate-200 bg-white p-6 space-y-6"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-200 pb-4">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-base font-semibold text-slate-900">
                  Commercial &amp; Industrial Solar Defaults
                </h2>
                <span
                  className={
                    hasCustomCommercialDefaults
                      ? "rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                      : "rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600"
                  }
                >
                  {hasCustomCommercialDefaults
                    ? "Company Configured"
                    : "Using System Fallback"}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-500">
                Applies to C&amp;I rooftop and ground-mount quotes. PM Surya Ghar
                residential subsidy is always excluded (₹0) for commercial systems.
              </p>
            </div>
          </div>

          {comFeedback ? (
            <Alert
              tone={comFeedback.status === "ok" ? "success" : "error"}
              title={
                comFeedback.status === "ok"
                  ? "Commercial defaults updated"
                  : "Unable to save commercial defaults"
              }
            >
              {comFeedback.message}
            </Alert>
          ) : null}

          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            <div>
              <Input
                id="com-default-tariff"
                type="number"
                step="0.1"
                min="0"
                max="100"
                disabled={!canConfigure || comBusy !== null}
                label="Electricity tariff (₹/kWh)"
                hint="C&I grid offset rate"
                value={comValues.energyTariffPerKwh}
                error={comErrors.energyTariffPerKwh}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    energyTariffPerKwh: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.energyTariffPerKwh) !==
                  sysCom.energyTariffPerKwh
                }
                systemDefaultText={`₹${sysCom.energyTariffPerKwh}/kWh`}
              />
            </div>

            <div>
              <Input
                id="com-default-generation"
                type="number"
                step="1"
                min="30"
                max="300"
                disabled={!canConfigure || comBusy !== null}
                label="Monthly generation per kW (kWh)"
                hint="Solar yield benchmark"
                value={comValues.generationFactorKwhPerKwMonth}
                error={comErrors.generationFactorKwhPerKwMonth}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    generationFactorKwhPerKwMonth: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.generationFactorKwhPerKwMonth) !==
                  sysCom.generationFactorKwhPerKwMonth
                }
                systemDefaultText={`${sysCom.generationFactorKwhPerKwMonth} kWh/kW/mo`}
              />
            </div>

            <div>
              <Input
                id="com-default-cost"
                type="number"
                step="500"
                min="0"
                max="500000"
                disabled={!canConfigure || comBusy !== null}
                label="Installation cost per kW (₹)"
                hint="C&I turnkey benchmark"
                value={comValues.costPerKwInr}
                error={comErrors.costPerKwInr}
                onChange={(e) =>
                  setComValues((v) => ({ ...v, costPerKwInr: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.costPerKwInr) !== sysCom.costPerKwInr
                }
                systemDefaultText={`${formatINR(sysCom.costPerKwInr)}/kW`}
              />
            </div>

            <div>
              <Input
                id="com-default-roof-area"
                type="number"
                step="1"
                min="20"
                max="500"
                disabled={!canConfigure || comBusy !== null}
                label="Roof area per kW (sq. ft.)"
                hint="Baseline commercial shed footprint"
                value={comValues.roofAreaPerKwSqft}
                error={comErrors.roofAreaPerKwSqft}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    roofAreaPerKwSqft: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.roofAreaPerKwSqft) !==
                  sysCom.roofAreaPerKwSqft
                }
                systemDefaultText={`${sysCom.roofAreaPerKwSqft} sq. ft./kW`}
              />
            </div>

            <div>
              <Input
                id="com-default-panel-watt"
                type="number"
                step="5"
                min="100"
                max="2000"
                disabled={!canConfigure || comBusy !== null}
                label="Default panel wattage (Wp)"
                hint="Used to estimate panel count"
                value={comValues.panelWattageW}
                error={comErrors.panelWattageW}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    panelWattageW: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.panelWattageW) !== sysCom.panelWattageW
                }
                systemDefaultText={`${sysCom.panelWattageW} Wp`}
              />
            </div>

            <div>
              <Input
                id="com-default-self-consumption"
                type="number"
                step="1"
                min="0"
                max="100"
                disabled={!canConfigure || comBusy !== null}
                label="Default self-consumption (%)"
                hint="Daytime load share"
                value={comValues.defaultSelfConsumptionPct}
                error={comErrors.defaultSelfConsumptionPct}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    defaultSelfConsumptionPct: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.defaultSelfConsumptionPct) !==
                  sysCom.defaultSelfConsumptionPct
                }
                systemDefaultText={`${sysCom.defaultSelfConsumptionPct}%`}
              />
            </div>

            <div>
              <Input
                id="com-default-export"
                type="number"
                step="0.25"
                min="0"
                max="50"
                disabled={!canConfigure || comBusy !== null}
                label="Export credit (₹/kWh)"
                hint="Surplus exported units rate"
                value={comValues.exportTariffPerKwh}
                error={comErrors.exportTariffPerKwh}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    exportTariffPerKwh: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.exportTariffPerKwh) !==
                  sysCom.exportTariffPerKwh
                }
                systemDefaultText={`₹${sysCom.exportTariffPerKwh}/kWh`}
              />
            </div>

            <div>
              <Input
                id="com-default-min-kw"
                type="number"
                step="1"
                min="1"
                max="1000"
                disabled={!canConfigure || comBusy !== null}
                label="Minimum system capacity (kW)"
                hint="Auto-sizing lower bound"
                value={comValues.minSystemKw}
                error={comErrors.minSystemKw}
                onChange={(e) =>
                  setComValues((v) => ({ ...v, minSystemKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.minSystemKw) !== sysCom.minSystemKw
                }
                systemDefaultText={`${sysCom.minSystemKw} kW`}
              />
            </div>

            <div>
              <Input
                id="com-default-max-kw"
                type="number"
                step="5"
                min="1"
                max="10000"
                disabled={!canConfigure || comBusy !== null}
                label="Maximum system capacity (kW)"
                hint="Auto-sizing upper cap"
                value={comValues.maxSystemKw}
                error={comErrors.maxSystemKw}
                onChange={(e) =>
                  setComValues((v) => ({ ...v, maxSystemKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.maxSystemKw) !== sysCom.maxSystemKw
                }
                systemDefaultText={`${sysCom.maxSystemKw} kW`}
              />
            </div>

            <div>
              <Input
                id="com-default-step-kw"
                type="number"
                step="0.5"
                min="0.5"
                max="100"
                disabled={!canConfigure || comBusy !== null}
                label="Capacity increment (kW)"
                hint="Sizing rounding step"
                value={comValues.stepKw}
                error={comErrors.stepKw}
                onChange={(e) =>
                  setComValues((v) => ({ ...v, stepKw: e.target.value }))
                }
              />
              <ComparisonTag
                isCustomized={Number(comValues.stepKw) !== sysCom.stepKw}
                systemDefaultText={`${sysCom.stepKw} kW`}
              />
            </div>

            <div>
              <Input
                id="com-default-degradation"
                type="number"
                step="0.05"
                min="0"
                max="5"
                disabled={!canConfigure || comBusy !== null}
                label="Annual panel degradation (%)"
                hint="Applied Year 2 to Year 25"
                value={comValues.annualDegradationPct}
                error={comErrors.annualDegradationPct}
                onChange={(e) =>
                  setComValues((v) => ({
                    ...v,
                    annualDegradationPct: e.target.value,
                  }))
                }
              />
              <ComparisonTag
                isCustomized={
                  Number(comValues.annualDegradationPct) !==
                  sysCom.annualDegradationPct
                }
                systemDefaultText={`${sysCom.annualDegradationPct}%/yr`}
              />
            </div>
          </div>

          {canConfigure ? (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-4">
              {confirmComReset ? (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                  <span className="font-medium">
                    Reset commercial settings to system fallback defaults?
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={comBusy !== null}
                    onClick={handleResetCommercial}
                  >
                    {comBusy === "reset" ? "Resetting..." : "Confirm Reset"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={comBusy !== null}
                    onClick={() => setConfirmComReset(false)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={comBusy !== null || !hasCustomCommercialDefaults}
                  onClick={() => setConfirmComReset(true)}
                >
                  Reset to System Defaults
                </Button>
              )}

              <Button
                type="submit"
                size="sm"
                disabled={comBusy !== null || !isComDirty}
              >
                {comBusy === "save" ? "Saving changes..." : "Save Changes"}
              </Button>
            </div>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}
