"use client";

import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { saveSolarCalculationAction } from "@/lib/calculator/actions";
import { formatINR, formatLakhs } from "@/lib/calculator/engine";
import type {
  CalculatorPrefillPackage,
  PrefillSurveySource,
} from "@/lib/calculator/prefill";
import type { CalculatorLeadOption } from "@/lib/calculator/queries";
import type {
  CalculatorSegment,
  CommercialRoofType,
  ConsumptionInputMode,
  SolarCalculationResult,
} from "@/lib/calculator/types";
import {
  createInitialCommercialFormValues,
  createInitialResidentialFormValues,
  evaluateCommercialForm,
  evaluateResidentialForm,
  type CommercialFormValues,
  type ResidentialFormValues,
} from "@/lib/calculator/workspaceHelpers";
import { cn } from "@/lib/utils/cn";
import type { ResolvedCompanyCalculatorDefaults } from "@/schemas/calculator";

interface SolarCalculatorWorkspaceProps {
  availableSegments: CalculatorSegment[];
  initialSegment: CalculatorSegment;
  companyDefaults: ResolvedCompanyCalculatorDefaults;
  hasCustomDefaults: boolean;
  canConfigureDefaults?: boolean;
  prefill?: CalculatorPrefillPackage | null;
  requestedLeadNotFound?: boolean;
  leadOptions?: CalculatorLeadOption[];
  surveyOptions?: PrefillSurveySource[];
}

function generateSubmissionToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function buildCommercialRoofTypeOptions(
  areaByType: Record<CommercialRoofType, number>
): readonly { value: CommercialRoofType; label: string }[] {
  return [
    { value: "tin_shed", label: `Tin / Metal Shed (${areaByType.tin_shed} sq.ft./kW)` },
    { value: "rcc_flat", label: `RCC Flat Roof (${areaByType.rcc_flat} sq.ft./kW)` },
    { value: "ground_mount", label: `Ground Mount (${areaByType.ground_mount} sq.ft./kW)` },
    { value: "carport", label: `Carport Structure (${areaByType.carport} sq.ft./kW)` },
    { value: "other", label: `Other (${areaByType.other} sq.ft./kW)` },
  ];
}

const RESIDENTIAL_BILL_PRESETS = [3000, 5000, 8000, 12000] as const;
const COMMERCIAL_KWH_PRESETS = [5000, 15000, 40000, 80000] as const;

export function SolarCalculatorWorkspace({
  availableSegments,
  initialSegment,
  companyDefaults,
  hasCustomDefaults,
  canConfigureDefaults = false,
  prefill = null,
  requestedLeadNotFound = false,
  leadOptions = [],
  surveyOptions = [],
}: SolarCalculatorWorkspaceProps) {
  const [segment, setSegment] = useState<CalculatorSegment>(initialSegment);
  const [residentialValues, setResidentialValues] =
    useState<ResidentialFormValues>(() =>
      prefill?.residentialValues
        ? prefill.residentialValues
        : createInitialResidentialFormValues(companyDefaults.residential)
    );
  const [commercialValues, setCommercialValues] =
    useState<CommercialFormValues>(() =>
      prefill?.commercialValues
        ? prefill.commercialValues
        : createInitialCommercialFormValues(companyDefaults.commercial)
    );
  const [methodologyOpen, setMethodologyOpen] = useState(false);

  const [saveTitle, setSaveTitle] = useState("");
  const [selectedLeadId, setSelectedLeadId] = useState(prefill?.leadId ?? "");
  const [selectedSurveyId, setSelectedSurveyId] = useState(
    prefill?.surveyId ?? ""
  );
  const [submissionToken, setSubmissionToken] = useState<string>(() =>
    generateSubmissionToken()
  );
  const [isSaving, setIsSaving] = useState(false);
  const inFlightSaveRef = useRef(false);
  const [saveFeedback, setSaveFeedback] = useState<{
    status: "ok" | "error";
    message: string;
    savedId?: string;
    leadId?: string | null;
  } | null>(null);

  const canSwitchSegments = availableSegments.length > 1;

  const evaluation = useMemo(() => {
    if (segment === "commercial") {
      return evaluateCommercialForm(
        commercialValues,
        companyDefaults.commercial
      );
    }
    return evaluateResidentialForm(
      residentialValues,
      companyDefaults.residential
    );
  }, [segment, residentialValues, commercialValues, companyDefaults]);

  const result: SolarCalculationResult | null = evaluation.result;
  const fieldErrors = evaluation.fieldErrors;

  const surveysForSelectedLead = useMemo(
    () =>
      selectedLeadId
        ? surveyOptions.filter((survey) => survey.lead_id === selectedLeadId)
        : [],
    [selectedLeadId, surveyOptions]
  );

  function markDraftModified() {
    setSaveFeedback(null);
    setSubmissionToken(generateSubmissionToken());
  }

  function handleSegmentSwitch(nextSegment: CalculatorSegment) {
    setSegment(nextSegment);
    markDraftModified();
  }

  function handleResidentialChange(next: ResidentialFormValues) {
    setResidentialValues(next);
    markDraftModified();
  }

  function handleCommercialChange(next: CommercialFormValues) {
    setCommercialValues(next);
    markDraftModified();
  }

  function handleLeadSelection(nextLeadId: string) {
    setSelectedLeadId(nextLeadId);
    setSelectedSurveyId((prevSurveyId) => {
      if (!nextLeadId) {
        return "";
      }
      const stillBelongs = surveyOptions.some(
        (s) => s.id === prevSurveyId && s.lead_id === nextLeadId
      );
      return stillBelongs ? prevSurveyId : "";
    });
    markDraftModified();
  }

  async function handleSaveCalculation(e: React.FormEvent) {
    e.preventDefault();
    if (inFlightSaveRef.current || isSaving) {
      return;
    }
    if (evaluation.status !== "valid" || !evaluation.parsedInput) {
      setSaveFeedback({
        status: "error",
        message: "Complete valid electricity usage inputs before saving.",
      });
      return;
    }

    inFlightSaveRef.current = true;
    setIsSaving(true);
    setSaveFeedback(null);

    try {
      const response = await saveSolarCalculationAction({
        title: saveTitle.trim() || null,
        leadId: selectedLeadId || null,
        surveyId: selectedLeadId && selectedSurveyId ? selectedSurveyId : null,
        submissionToken,
        calculationInput: evaluation.parsedInput,
      });

      if (response.status === "ok") {
        setSaveFeedback({
          status: "ok",
          message: response.message,
          savedId: response.id,
          leadId: response.leadId ?? (selectedLeadId || null),
        });
      } else {
        setSaveFeedback({
          status: "error",
          message: response.message,
        });
      }
    } catch {
      setSaveFeedback({
        status: "error",
        message: "Network error while saving solar calculation. Please retry.",
      });
    } finally {
      inFlightSaveRef.current = false;
      setIsSaving(false);
    }
  }

  function handleReset() {
    markDraftModified();
    if (segment === "commercial") {
      setCommercialValues(
        createInitialCommercialFormValues(companyDefaults.commercial)
      );
      return;
    }
    setResidentialValues(
      createInitialResidentialFormValues(companyDefaults.residential)
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Solar Engineering &amp; Estimation
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Solar Calculator
          </h1>
          <p className="mt-1 text-xs text-slate-600">
            Preliminary sizing, generation, subsidy, and payback estimate using{" "}
            {hasCustomDefaults
              ? "your company's configured benchmarks"
              : "provisional Indian solar benchmarks"}
            .
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canSwitchSegments ? (
            <div
              role="group"
              aria-label="Calculator segment"
              className="inline-flex rounded-lg border border-slate-200 bg-white p-1"
            >
              <button
                type="button"
                onClick={() => handleSegmentSwitch("residential")}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  segment === "residential"
                    ? "bg-slate-900 text-white"
                    : "text-slate-600 hover:text-slate-900"
                )}
              >
                Residential Solar
              </button>
              <button
                type="button"
                onClick={() => handleSegmentSwitch("commercial")}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                  segment === "commercial"
                    ? "bg-slate-900 text-white"
                    : "text-slate-600 hover:text-slate-900"
                )}
              >
                Commercial &amp; Industrial
              </button>
            </div>
          ) : (
            <span className="inline-flex items-center rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700">
              {segment === "commercial"
                ? "Commercial & Industrial Solar"
                : "Residential Solar"}
            </span>
          )}

          <Link
            href="/settings/calculator"
            className={buttonClasses({ variant: "ghost", size: "sm" })}
          >
            {canConfigureDefaults ? "Configure Defaults" : "View Defaults"}
          </Link>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleReset}
          >
            Reset
          </Button>
        </div>
      </div>

      {requestedLeadNotFound ? (
        <Alert tone="info" title="Requested lead not available">
          The lead link could not be loaded in your active workspace scope. You
          can still calculate a fresh estimate or pick an accessible lead before
          saving.
        </Alert>
      ) : null}

      {prefill?.leadId ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 px-4 py-3 text-xs text-slate-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <p className="font-semibold text-slate-900">
                Prefilled from CRM Lead: {prefill.customerName}
                {prefill.locationLabel ? ` (${prefill.locationLabel})` : ""}
              </p>
              <p className="text-slate-700">
                {prefill.prefilledFieldLabels.length > 0 ? (
                  <>
                    <span className="font-medium">Loaded from CRM:</span>{" "}
                    {prefill.prefilledFieldLabels.join(", ")}.{" "}
                  </>
                ) : (
                  <>No numeric bill, usage, or roof measurements saved on this lead yet. </>
                )}
                <span className="text-slate-600">
                  Tariff, yield, panel wattage, and turnkey cost use{" "}
                  {hasCustomDefaults ? "company" : "provisional benchmark"} defaults.
                </span>
              </p>
              {prefill.segmentMismatchWithCompany ? (
                <p className="font-medium text-amber-800">
                  Note: Lead segment is {prefill.leadSegment}, while your workspace is
                  configured for {prefill.resolvedSegment} solar.
                </p>
              ) : null}
            </div>
            <Link
              href={`/leads/${prefill.leadId}`}
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Back to lead
            </Link>
          </div>
        </div>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1.02fr_1fr] lg:items-start">
        <section
          aria-label="Solar calculation inputs"
          className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6"
        >
          {segment === "residential" ? (
            <ResidentialInputsForm
              values={residentialValues}
              fieldErrors={fieldErrors}
              onChange={handleResidentialChange}
            />
          ) : (
            <CommercialInputsForm
              values={commercialValues}
              fieldErrors={fieldErrors}
              roofAreaByType={companyDefaults.commercial.roofAreaByTypeSqftPerKw}
              onChange={handleCommercialChange}
            />
          )}
        </section>

        <section
          aria-label="Calculated solar assessment"
          className="space-y-5"
        >
          {result ? (
            <>
              <LiveResultsPanel result={result} />

              <form
                onSubmit={handleSaveCalculation}
                aria-label="Save calculation to workspace or CRM"
                className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 pb-3">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-900">
                      Save Calculation
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Persist an auditable snapshot standalone or linked to a CRM lead.
                    </p>
                  </div>
                  <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
                    {segment === "commercial" ? "Commercial" : "Residential"}
                  </span>
                </div>

                {saveFeedback ? (
                  <Alert
                    tone={saveFeedback.status === "ok" ? "success" : "error"}
                    title={
                      saveFeedback.status === "ok"
                        ? "Solar calculation saved"
                        : "Could not save calculation"
                    }
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{saveFeedback.message}</span>
                      {saveFeedback.status === "ok" && saveFeedback.leadId ? (
                        <Link
                          href={`/leads/${saveFeedback.leadId}`}
                          className="font-semibold underline underline-offset-2"
                        >
                          View on lead profile →
                        </Link>
                      ) : null}
                    </div>
                  </Alert>
                ) : null}

                <Input
                  id="save-calc-title"
                  label="Calculation title (optional)"
                  maxLength={160}
                  placeholder={`e.g. ${result.sizing.recommendedSystemKw.toFixed(
                    1
                  )} kW ${segment === "commercial" ? "C&I" : "Home"} Proposal`}
                  value={saveTitle}
                  onChange={(e) => {
                    setSaveTitle(e.target.value);
                    markDraftModified();
                  }}
                />

                <div className="grid gap-3 sm:grid-cols-2">
                  <Select
                    id="save-calc-lead"
                    label="Link to lead (optional)"
                    value={selectedLeadId}
                    onChange={(e) => handleLeadSelection(e.target.value)}
                  >
                    <option value="">Standalone (no lead linked)</option>
                    {leadOptions.map((leadOption) => (
                      <option key={leadOption.id} value={leadOption.id}>
                        {leadOption.customer_name} · {leadOption.phone}
                      </option>
                    ))}
                  </Select>

                  {selectedLeadId ? (
                    surveysForSelectedLead.length > 0 ? (
                      <Select
                        id="save-calc-survey"
                        label="Link site survey (optional)"
                        value={selectedSurveyId}
                        onChange={(e) => {
                          setSelectedSurveyId(e.target.value);
                          markDraftModified();
                        }}
                      >
                        <option value="">No specific survey</option>
                        {surveysForSelectedLead.map((surveyOption) => (
                          <option key={surveyOption.id} value={surveyOption.id}>
                            {surveyOption.status.toUpperCase()} ·{" "}
                            {surveyOption.available_roof_area_sqft !== null
                              ? `${surveyOption.available_roof_area_sqft} sq.ft.`
                              : surveyOption.site_address.slice(0, 32)}
                          </option>
                        ))}
                      </Select>
                    ) : (
                      <div className="flex flex-col justify-end rounded-lg border border-dashed border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
                        No site surveys recorded for the selected lead.
                      </div>
                    )
                  ) : (
                    <div className="flex flex-col justify-end rounded-lg border border-dashed border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500">
                      Select a lead to link a site survey and log CRM activity.
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <p className="text-[11px] text-slate-500">
                    Outputs are recalculated and verified server-side on save.
                  </p>
                  <Button
                    type="submit"
                    size="sm"
                    disabled={isSaving || evaluation.status !== "valid"}
                  >
                    {isSaving ? "Saving calculation..." : "Save Calculation"}
                  </Button>
                </div>
              </form>
            </>
          ) : (
            <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center">
              <p className="text-sm font-semibold text-slate-900">
                {evaluation.status === "invalid"
                  ? "Fix highlighted input errors to view estimates"
                  : "Enter electricity usage to generate an estimate"}
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-xs leading-relaxed text-slate-500">
                {segment === "residential"
                  ? "Provide a valid monthly electricity bill, monthly kWh usage, or manual system kW override on the left."
                  : "Provide a valid monthly kWh consumption, monthly energy bill, or manual kW capacity override on the left."}
              </p>
            </div>
          )}
        </section>
      </div>

      <section
        aria-label="Calculation methodology"
        className="rounded-xl border border-slate-200 bg-white"
      >
        <button
          type="button"
          onClick={() => setMethodologyOpen((prev) => !prev)}
          aria-expanded={methodologyOpen}
          className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left text-sm font-semibold text-slate-900 hover:bg-slate-50/70"
        >
          <span>How is this calculated?</span>
          <span className="text-xs font-medium text-slate-500">
            {methodologyOpen ? "Hide methodology ▲" : "View methodology ▼"}
          </span>
        </button>

        {methodologyOpen ? (
          <MethodologyDetails
            segment={segment}
            activeResult={result}
            companyDefaults={companyDefaults}
          />
        ) : null}
      </section>
    </div>
  );
}

function ResidentialInputsForm({
  values,
  fieldErrors,
  onChange,
}: {
  values: ResidentialFormValues;
  fieldErrors: Record<string, string>;
  onChange: (next: ResidentialFormValues) => void;
}) {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Residential Consumption &amp; Site Inputs
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Sized against monthly energy consumption after fixed meter charges.
          </p>
        </div>

        <div
          role="group"
          aria-label="Residential input mode"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs"
        >
          {(["bill", "kwh"] as const).map((mode: ConsumptionInputMode) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChange({ ...values, inputMode: mode })}
              className={cn(
                "rounded-md px-2.5 py-1 font-medium transition-colors",
                values.inputMode === mode
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              {mode === "bill" ? "By Bill (₹)" : "By Usage (kWh)"}
            </button>
          ))}
        </div>
      </div>

      {values.inputMode === "bill" ? (
        <div className="space-y-2.5">
          <Input
            id="res-monthly-bill"
            type="number"
            min="0"
            step="100"
            label="Monthly electricity bill (INR)"
            placeholder="e.g. 5000"
            value={values.monthlyBillInr}
            error={fieldErrors.monthlyBillInr}
            onChange={(e) =>
              onChange({ ...values, monthlyBillInr: e.target.value })
            }
          />
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-slate-500">Quick fill:</span>
            {RESIDENTIAL_BILL_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() =>
                  onChange({ ...values, monthlyBillInr: String(preset) })
                }
                className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700 hover:border-slate-300 hover:bg-slate-100"
              >
                {formatINR(preset)}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <Input
          id="res-monthly-kwh"
          type="number"
          min="0"
          step="10"
          label="Monthly electricity consumption (kWh)"
          placeholder="e.g. 500"
          value={values.monthlyConsumptionKwh}
          error={fieldErrors.monthlyConsumptionKwh}
          onChange={(e) =>
            onChange({ ...values, monthlyConsumptionKwh: e.target.value })
          }
        />
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Input
          id="res-tariff"
          type="number"
          min="0"
          step="0.25"
          label="Energy tariff (₹/kWh)"
          value={values.energyTariffPerKwh}
          error={fieldErrors.energyTariffPerKwh}
          onChange={(e) =>
            onChange({ ...values, energyTariffPerKwh: e.target.value })
          }
        />
        <Input
          id="res-fixed-charge"
          type="number"
          min="0"
          step="50"
          label="Fixed charges (₹/mo)"
          hint="Not offset by solar"
          value={values.monthlyFixedChargeInr}
          error={fieldErrors.monthlyFixedChargeInr}
          onChange={(e) =>
            onChange({ ...values, monthlyFixedChargeInr: e.target.value })
          }
        />
        <Input
          id="res-panel-wattage"
          type="number"
          min="100"
          step="5"
          label="Panel wattage (W)"
          value={values.panelWattageW}
          error={fieldErrors.panelWattageW}
          onChange={(e) =>
            onChange({ ...values, panelWattageW: e.target.value })
          }
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        <Input
          id="res-roof-area"
          type="number"
          min="0"
          step="10"
          label="Roof area (sq ft)"
          hint="Optional"
          placeholder="e.g. 500"
          value={values.availableRoofAreaSqft}
          error={fieldErrors.availableRoofAreaSqft}
          onChange={(e) =>
            onChange({ ...values, availableRoofAreaSqft: e.target.value })
          }
        />
        <Input
          id="res-sanctioned-load"
          type="number"
          min="0"
          step="0.5"
          label="Sanctioned load (kW)"
          hint="Optional"
          placeholder="e.g. 5"
          value={values.sanctionedLoadKw}
          error={fieldErrors.sanctionedLoadKw}
          onChange={(e) =>
            onChange({ ...values, sanctionedLoadKw: e.target.value })
          }
        />
        <Input
          id="res-manual-kw"
          type="number"
          min="0.5"
          step="0.5"
          label="Capacity override (kW)"
          hint="Optional"
          placeholder="Auto"
          value={values.manualCapacityKw}
          error={fieldErrors.manualCapacityKw}
          onChange={(e) =>
            onChange({ ...values, manualCapacityKw: e.target.value })
          }
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2 sm:items-end">
        <Input
          id="res-export-tariff"
          type="number"
          min="0"
          step="0.25"
          label="Surplus export rate (₹/kWh)"
          hint="Default ₹0"
          value={values.exportTariffPerKwh}
          error={fieldErrors.exportTariffPerKwh}
          onChange={(e) =>
            onChange({ ...values, exportTariffPerKwh: e.target.value })
          }
        />

        <label className="flex h-10 cursor-pointer items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-800">
          <input
            type="checkbox"
            checked={values.applyPmSuryaGharSubsidy}
            onChange={(e) =>
              onChange({
                ...values,
                applyPmSuryaGharSubsidy: e.target.checked,
              })
            }
            className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
          />
          Apply PM Surya Ghar Subsidy estimate
        </label>
      </div>
    </div>
  );
}

function CommercialInputsForm({
  values,
  fieldErrors,
  roofAreaByType,
  onChange,
}: {
  values: CommercialFormValues;
  fieldErrors: Record<string, string>;
  roofAreaByType: Record<CommercialRoofType, number>;
  onChange: (next: CommercialFormValues) => void;
}) {
  const roofTypeOptions = useMemo(
    () => buildCommercialRoofTypeOptions(roofAreaByType),
    [roofAreaByType]
  );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Commercial &amp; Industrial Inputs
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Models energy offset, daytime self-consumption, and roof/demand
            limits.
          </p>
        </div>

        <div
          role="group"
          aria-label="Commercial input mode"
          className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs"
        >
          {(["kwh", "bill"] as const).map((mode: ConsumptionInputMode) => (
            <button
              key={mode}
              type="button"
              onClick={() => onChange({ ...values, inputMode: mode })}
              className={cn(
                "rounded-md px-2.5 py-1 font-medium transition-colors",
                values.inputMode === mode
                  ? "bg-white text-slate-900 shadow-xs"
                  : "text-slate-600 hover:text-slate-900"
              )}
            >
              {mode === "kwh" ? "By Usage (kWh)" : "By Bill (₹)"}
            </button>
          ))}
        </div>
      </div>

      {values.inputMode === "kwh" ? (
        <div className="space-y-2.5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="com-monthly-kwh"
              type="number"
              min="0"
              step="100"
              label="Monthly electricity usage (kWh)"
              placeholder="e.g. 12000"
              value={values.monthlyConsumptionKwh}
              error={fieldErrors.monthlyConsumptionKwh}
              onChange={(e) =>
                onChange({ ...values, monthlyConsumptionKwh: e.target.value })
              }
            />
            <Input
              id="com-ref-bill"
              type="number"
              min="0"
              step="500"
              label="Monthly bill reference (₹)"
              hint="Optional"
              placeholder="e.g. 130000"
              value={values.monthlyBillInr}
              error={fieldErrors.monthlyBillInr}
              onChange={(e) =>
                onChange({ ...values, monthlyBillInr: e.target.value })
              }
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-slate-500">Quick fill:</span>
            {COMMERCIAL_KWH_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() =>
                  onChange({ ...values, monthlyConsumptionKwh: String(preset) })
                }
                className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-xs font-medium text-slate-700 hover:border-slate-300 hover:bg-slate-100"
              >
                {preset.toLocaleString("en-IN")} kWh
              </button>
            ))}
          </div>
        </div>
      ) : (
        <Input
          id="com-monthly-bill"
          type="number"
          min="0"
          step="1000"
          label="Total monthly electricity bill (INR)"
          placeholder="e.g. 150000"
          value={values.monthlyBillInr}
          error={fieldErrors.monthlyBillInr}
          onChange={(e) =>
            onChange({ ...values, monthlyBillInr: e.target.value })
          }
        />
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <Input
          id="com-tariff"
          type="number"
          min="0"
          step="0.25"
          label="Energy tariff (₹/kWh)"
          value={values.energyTariffPerKwh}
          error={fieldErrors.energyTariffPerKwh}
          onChange={(e) =>
            onChange({ ...values, energyTariffPerKwh: e.target.value })
          }
        />
        <Input
          id="com-demand-charge"
          type="number"
          min="0"
          step="500"
          label="Fixed / demand charge (₹/mo)"
          hint="Not offset by solar"
          value={values.monthlyFixedDemandChargeInr}
          error={fieldErrors.monthlyFixedDemandChargeInr}
          onChange={(e) =>
            onChange({
              ...values,
              monthlyFixedDemandChargeInr: e.target.value,
            })
          }
        />
        <Input
          id="com-contract-demand"
          type="number"
          min="0"
          step="1"
          label="Contract demand (kW)"
          hint="Optional"
          placeholder="e.g. 120"
          value={values.contractDemandOrSanctionedLoadKw}
          error={fieldErrors.contractDemandOrSanctionedLoadKw}
          onChange={(e) =>
            onChange({
              ...values,
              contractDemandOrSanctionedLoadKw: e.target.value,
            })
          }
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Select
          id="com-roof-type"
          label="Roof / mounting type"
          value={values.roofType}
          onChange={(e) =>
            onChange({
              ...values,
              roofType: e.target.value as CommercialRoofType,
            })
          }
        >
          {roofTypeOptions.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </Select>

        <Input
          id="com-roof-area"
          type="number"
          min="0"
          step="100"
          label="Available roof area (sq ft)"
          hint="Optional"
          placeholder="e.g. 10000"
          value={values.availableRoofAreaSqft}
          error={fieldErrors.availableRoofAreaSqft}
          onChange={(e) =>
            onChange({ ...values, availableRoofAreaSqft: e.target.value })
          }
        />
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Input
          id="com-self-consumption"
          type="number"
          min="0"
          max="100"
          step="5"
          label="Self-consumption (%)"
          value={values.selfConsumptionRatioPct}
          error={fieldErrors.selfConsumptionRatioPct}
          onChange={(e) =>
            onChange({ ...values, selfConsumptionRatioPct: e.target.value })
          }
        />
        <Input
          id="com-export-tariff"
          type="number"
          min="0"
          step="0.25"
          label="Export rate (₹/kWh)"
          value={values.exportTariffPerKwh}
          error={fieldErrors.exportTariffPerKwh}
          onChange={(e) =>
            onChange({ ...values, exportTariffPerKwh: e.target.value })
          }
        />
        <Input
          id="com-panel-wattage"
          type="number"
          min="100"
          step="5"
          label="Panel wattage (W)"
          value={values.panelWattageW}
          error={fieldErrors.panelWattageW}
          onChange={(e) =>
            onChange({ ...values, panelWattageW: e.target.value })
          }
        />
        <Input
          id="com-manual-kw"
          type="number"
          min="1"
          step="1"
          label="Capacity override (kW)"
          hint="Optional"
          placeholder="Auto"
          value={values.manualCapacityKw}
          error={fieldErrors.manualCapacityKw}
          onChange={(e) =>
            onChange({ ...values, manualCapacityKw: e.target.value })
          }
        />
      </div>
    </div>
  );
}

function LiveResultsPanel({ result }: { result: SolarCalculationResult }) {
  const { sizing, generation, financials, environment, timeline, warnings } =
    result;
  const firstFiveYears = timeline.slice(0, 5);
  const maxFiveYearVal = Math.max(
    1,
    financials.netCostInr,
    ...firstFiveYears.map((y) => y.cumulativeSavingsInr)
  );
  const engineeringWarnings = warnings.filter((w) => w.severity !== "info");
  const engineeringAdvisories = warnings.filter((w) => w.severity === "info");

  return (
    <div className="space-y-4">
      {engineeringWarnings.map((warning) => (
        <Alert key={warning.code} tone="warning">
          {warning.message}
        </Alert>
      ))}

      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
              Provisional Solar Assessment
            </p>
            <p className="text-xs text-slate-500">
              Based on{" "}
              {result.consumption.estimatedMonthlyConsumptionKwh.toLocaleString(
                "en-IN"
              )}{" "}
              kWh/mo estimated energy demand
            </p>
          </div>
          {sizing.isManualOverride ? (
            <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
              Manual Override
            </span>
          ) : null}
        </div>

        <div className="mt-4 grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-amber-200/80 bg-amber-50/40 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-600">
              Recommended System
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
              {sizing.recommendedSystemKw.toFixed(1)} kW
            </p>
            <p className="mt-0.5 text-xs text-slate-600">
              {sizing.estimatedPanelCount} × {result.assumptions.panelWattageW}W · ~
              {sizing.estimatedInverterKw} kW AC
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-600">
              Year 1 Generation
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
              {generation.annualGenerationYear1Kwh.toLocaleString("en-IN")} kWh
            </p>
            <p className="mt-0.5 text-xs text-slate-600">
              ~{generation.monthlyGenerationYear1Kwh.toLocaleString("en-IN")}{" "}
              kWh/mo · {sizing.requiredRoofAreaSqft.toLocaleString("en-IN")}{" "}
              sq.ft.
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-600">
              Est. Year 1 Savings
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
              {formatINR(financials.year1AnnualSavingsInr)}
            </p>
            <p className="mt-0.5 text-xs text-slate-600">
              {generation.year1SelfConsumedOrOffsetKwh.toLocaleString("en-IN")}{" "}
              kWh offset ·{" "}
              {generation.year1ExportedOrSurplusKwh.toLocaleString("en-IN")}{" "}
              kWh exported
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-600">
              Estimated Payback
            </p>
            <p className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
              {financials.paybackYears !== null
                ? `${financials.paybackYears} yrs`
                : "N/A"}
            </p>
            <p className="mt-0.5 text-xs text-slate-600">
              {financials.paybackYears !== null
                ? "Degradation-adjusted estimate"
                : "No bill savings generated"}
            </p>
          </div>
        </div>

        <dl className="mt-4 divide-y divide-slate-100 border-t border-slate-200 text-xs">
          <div className="flex items-center justify-between py-2.5">
            <dt className="text-slate-600">
              Estimated gross investment (₹
              {result.assumptions.costPerKwInr.toLocaleString("en-IN")}/kW)
            </dt>
            <dd className="font-medium text-slate-900">
              {formatINR(financials.grossCostInr)}
            </dd>
          </div>

          <div className="flex items-center justify-between py-2.5">
            <dt className="text-slate-600">
              Estimated subsidy{" "}
              {result.segment === "commercial"
                ? "(Ineligible for Commercial)"
                : result.assumptions.subsidyEligible
                  ? "(Indicative only, unconfirmed)"
                  : "(Disabled)"}
            </dt>
            <dd
              className={cn(
                "font-medium",
                financials.subsidyInr > 0
                  ? "text-emerald-700"
                  : "text-slate-500"
              )}
            >
              {financials.subsidyInr > 0
                ? `-${formatINR(financials.subsidyInr)}`
                : "₹0"}
            </dd>
          </div>

          <div className="flex items-center justify-between py-2.5">
            <dt className="font-semibold text-slate-900">
              Estimated net investment
            </dt>
            <dd className="text-sm font-semibold text-slate-900">
              {formatINR(financials.netCostInr)}
            </dd>
          </div>
        </dl>
      </div>

      <div className="rounded-xl border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-slate-900">
            5-Year &amp; 25-Year Projections
          </h3>
          <span className="text-[11px] text-slate-500">
            Includes {result.assumptions.annualDegradationPct}%/yr panel degradation
          </span>
        </div>

        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              5-Year Est. Savings
            </p>
            <p className="mt-1 text-lg font-semibold text-slate-900">
              {formatLakhs(financials.fiveYearSavingsInr)}
            </p>
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50/70 p-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
              25-Year Est. Savings
            </p>
            <p className="mt-1 text-lg font-semibold text-slate-900">
              {formatLakhs(financials.twentyFiveYearSavingsInr)}
            </p>
          </div>
        </div>

        <div className="mt-4 space-y-2">
          {firstFiveYears.map((point) => {
            const pct = Math.min(
              100,
              Math.round((point.cumulativeSavingsInr / maxFiveYearVal) * 100)
            );
            return (
              <div key={point.year} className="space-y-1 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-slate-700">
                    Year {point.year}
                    {point.isBreakEven ? " · Break-even reached" : ""}
                  </span>
                  <span className="font-medium text-slate-900">
                    {formatLakhs(point.cumulativeSavingsInr)}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      point.isBreakEven ? "bg-emerald-600" : "bg-amber-500"
                    )}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>

        <p className="mt-4 border-t border-slate-100 pt-3 text-xs text-slate-500">
          Estimated environmental offset:{" "}
          <strong className="font-medium text-slate-700">
            {environment.year1Co2SavedKg.toLocaleString("en-IN")} kg CO₂/yr
          </strong>{" "}
          ({environment.lifetime25YearCo2SavedTonnes} tonnes over 25 years · ~
          {environment.equivalentTreesYear1} trees/yr).
        </p>
      </div>

      {engineeringAdvisories.length > 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wider text-slate-700">
            Engineering Advisories &amp; Site Verification
          </p>
          <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-slate-600">
            {engineeringAdvisories.map((advisory) => (
              <li key={advisory.code}>{advisory.message}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <Alert tone="info" title="Provisional estimate & non-certification scope">
        <ul className="list-disc space-y-1 pl-4">
          {result.disclaimers.map((disclaimer, index) => (
            <li key={index}>{disclaimer}</li>
          ))}
        </ul>
      </Alert>
    </div>
  );
}

function MethodologyDetails({
  segment,
  activeResult,
  companyDefaults,
}: {
  segment: CalculatorSegment;
  activeResult: SolarCalculationResult | null;
  companyDefaults: ResolvedCompanyCalculatorDefaults;
}) {
  const assumptions = activeResult?.assumptions;
  const defaultsForSegment =
    segment === "commercial"
      ? companyDefaults.commercial
      : companyDefaults.residential;

  const energyTariff =
    assumptions?.energyTariffPerKwh ?? defaultsForSegment.energyTariffPerKwh;
  const genFactor =
    assumptions?.generationFactorKwhPerKwMonth ??
    defaultsForSegment.generationFactorKwhPerKwMonth;
  const costPerKw = assumptions?.costPerKwInr ?? defaultsForSegment.costPerKwInr;
  const roofPerKw =
    assumptions?.roofAreaPerKwSqft ?? defaultsForSegment.roofAreaPerKwSqft;
  const degradation =
    assumptions?.annualDegradationPct ?? defaultsForSegment.annualDegradationPct;
  const maxResidentialSubsidy = formatINR(
    companyDefaults.residential.subsidy.maxCentralSubsidyInr
  );

  return (
    <div className="space-y-4 border-t border-slate-200 px-5 py-5 text-xs leading-relaxed text-slate-600">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-2">
          <p className="font-semibold text-slate-900">1. Sizing &amp; Constraints</p>
          <p>
            Monthly energy usage is taken directly from kWh or derived from{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px] text-slate-800">
              (Monthly Bill − Fixed/Demand Charges) ÷ Energy Tariff
            </code>
            . Fixed meter and kVA demand charges are excluded because rooftop
            solar offsets energy units rather than fixed utility fees.
          </p>
          <p>
            Recommended capacity divides monthly kWh by {genFactor}{" "}
            kWh/kW/month, clamps between {defaultsForSegment.minSystemKw} and{" "}
            {defaultsForSegment.maxSystemKw} kW in {defaultsForSegment.stepKw} kW
            increments, and caps automatically if available roof space restricts
            capacity.
          </p>
        </div>

        <div className="space-y-2">
          <p className="font-semibold text-slate-900">
            2. Generation-Grounded Savings &amp; Subsidies
          </p>
          <p>
            Annual savings are strictly tied to modeled kWh generation (never a
            flat percentage of total bill).{" "}
            {segment === "commercial"
              ? `Commercial savings apply ${
                  assumptions?.selfConsumptionRatioPct ??
                  companyDefaults.commercial.defaultSelfConsumptionPct
                }% daytime self-consumption at ₹${energyTariff}/kWh and value exported surplus separately at ₹${
                  assumptions?.exportTariffPerKwh ??
                  companyDefaults.commercial.exportTariffPerKwh
                }/kWh. PM Surya Ghar residential subsidy does not apply (₹0).`
              : `Residential solar generation offsets consumption up to annual usage at ₹${energyTariff}/kWh, with surplus valued at the configured export rate (₹${
                  assumptions?.exportTariffPerKwh ??
                  companyDefaults.residential.exportTariffPerKwh
                }/kWh). Optional PM Surya Ghar subsidy follows configured slabs capped at ${maxResidentialSubsidy}, subject to eligibility.`}
          </p>
          <p>
            Multi-year projections apply {degradation}% annual PV output
            degradation from Year 2 through Year 25 using a conservative
            constant-tariff baseline.
          </p>
        </div>
      </div>

      <div className="overflow-x-auto rounded-lg border border-slate-200">
        <table className="w-full border-collapse text-left text-xs">
          <thead className="bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
            <tr>
              <th className="px-3 py-2">Parameter</th>
              <th className="px-3 py-2">Active Benchmark</th>
              <th className="px-3 py-2">Notes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            <tr>
              <td className="px-3 py-2 font-medium text-slate-900">
                Generation Benchmark
              </td>
              <td className="px-3 py-2">{genFactor} kWh / kW / mo</td>
              <td className="px-3 py-2">
                Indicative yield (~{(genFactor / 30).toFixed(1)} kWh/kW/day);
                verify irradiance &amp; shading on site.
              </td>
            </tr>
            <tr>
              <td className="px-3 py-2 font-medium text-slate-900">
                Turnkey Cost Benchmark
              </td>
              <td className="px-3 py-2">{formatINR(costPerKw)} / kW</td>
              <td className="px-3 py-2">
                Company-configurable pre-subsidy turnkey estimate.
              </td>
            </tr>
            <tr>
              <td className="px-3 py-2 font-medium text-slate-900">
                Roof Area Factor
              </td>
              <td className="px-3 py-2">{roofPerKw} sq.ft. / kW</td>
              <td className="px-3 py-2">
                Shadow-free mounting footprint including spacing.
              </td>
            </tr>
            <tr>
              <td className="px-3 py-2 font-medium text-slate-900">
                Annual Degradation
              </td>
              <td className="px-3 py-2">{degradation}% / year</td>
              <td className="px-3 py-2">
                Applied multiplicatively from Year 2 through Year 25.
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
