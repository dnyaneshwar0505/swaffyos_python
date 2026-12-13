import type { CalculatorSegment } from "@/lib/calculator/types";
import type { Json, Tables } from "@/types/database";

export interface SavedCalculationView {
  id: string;
  companyId: string;
  leadId: string | null;
  surveyId: string | null;
  segment: CalculatorSegment;
  title: string | null;
  displayTitle: string;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  canDelete: boolean;
  summary: {
    recommendedSystemKw: number | null;
    annualGenerationYear1Kwh: number | null;
    year1AnnualSavingsInr: number | null;
    grossCostInr: number | null;
    subsidyInr: number | null;
    netCostInr: number | null;
    fiveYearSavingsInr: number | null;
    twentyFiveYearSavingsInr: number | null;
    paybackYears: number | null;
    estimatedPanelCount: number | null;
    requiredRoofAreaSqft: number | null;
  };
  inputsRecord: Record<string, unknown>;
  assumptionsRecord: Record<string, unknown>;
}

function asObject(value: Json | null | undefined): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function readNum(
  obj: Record<string, unknown>,
  key: string
): number | null {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

/**
 * Safely parses a persisted `public.solar_calculations` row into structured
 * display metrics, inputs, and assumptions without unsafe JSON casts.
 */
export function parseSavedCalculationRow(
  row: Tables<"solar_calculations">,
  options: {
    createdByName?: string | null;
    canDelete?: boolean;
  } = {}
): SavedCalculationView {
  const inputsRecord = asObject(row.inputs);
  const assumptionsRecord = asObject(row.assumptions);
  const outputsRecord = asObject(row.outputs as Json);

  const sizing = asObject((outputsRecord.sizing as Json | undefined) ?? null);
  const generation = asObject(
    (outputsRecord.generation as Json | undefined) ?? null
  );
  const financials = asObject(
    (outputsRecord.financials as Json | undefined) ?? null
  );

  const recommendedSystemKw = readNum(sizing, "recommendedSystemKw");
  const segmentLabel =
    row.segment === "commercial" ? "Commercial" : "Residential";

  const fallbackTitle =
    recommendedSystemKw !== null
      ? `${recommendedSystemKw.toFixed(1)} kW ${segmentLabel} Assessment`
      : `${segmentLabel} Solar Assessment`;

  return {
    id: row.id,
    companyId: row.company_id,
    leadId: row.lead_id,
    surveyId: row.survey_id,
    segment: row.segment,
    title: row.title,
    displayTitle: row.title?.trim() || fallbackTitle,
    createdBy: row.created_by,
    createdByName: options.createdByName ?? null,
    createdAt: row.created_at,
    canDelete: Boolean(options.canDelete),
    summary: {
      recommendedSystemKw,
      annualGenerationYear1Kwh: readNum(generation, "annualGenerationYear1Kwh"),
      year1AnnualSavingsInr: readNum(financials, "year1AnnualSavingsInr"),
      grossCostInr: readNum(financials, "grossCostInr"),
      subsidyInr: readNum(financials, "subsidyInr"),
      netCostInr: readNum(financials, "netCostInr"),
      fiveYearSavingsInr: readNum(financials, "fiveYearSavingsInr"),
      twentyFiveYearSavingsInr: readNum(financials, "twentyFiveYearSavingsInr"),
      paybackYears: readNum(financials, "paybackYears"),
      estimatedPanelCount: readNum(sizing, "estimatedPanelCount"),
      requiredRoofAreaSqft: readNum(sizing, "requiredRoofAreaSqft"),
    },
    inputsRecord,
    assumptionsRecord,
  };
}
