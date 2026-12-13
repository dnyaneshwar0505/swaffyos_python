import type {
  CalculatorSegment,
  CommercialCalculatorDefaults,
  CommercialRoofType,
  ResidentialCalculatorDefaults,
} from "@/lib/calculator/types";
import {
  createInitialCommercialFormValues,
  createInitialResidentialFormValues,
  resolveInitialSegment,
  type CommercialFormValues,
  type ResidentialFormValues,
} from "@/lib/calculator/workspaceHelpers";
import type { BusinessType } from "@/lib/permissions/roles";
import type { RoofType } from "@/types/database";

export interface PrefillLeadSource {
  id: string;
  customer_name: string;
  city: string | null;
  state: string | null;
  requirement_type: "residential" | "commercial";
  monthly_bill_inr: number | null;
  monthly_consumption_kwh: number | null;
  expected_capacity_kw: number | null;
}

export interface PrefillSurveySource {
  id: string;
  lead_id: string;
  status: string;
  site_address: string;
  roof_type: RoofType | null;
  available_roof_area_sqft: number | null;
  sanctioned_load_kw: number | null;
}

export interface CalculatorPrefillPackage {
  leadId: string | null;
  surveyId: string | null;
  customerName: string | null;
  locationLabel: string | null;
  leadSegment: CalculatorSegment | null;
  resolvedSegment: CalculatorSegment;
  segmentMismatchWithCompany: boolean;
  prefilledFieldLabels: string[];
  residentialValues: ResidentialFormValues;
  commercialValues: CommercialFormValues;
}

function mapSurveyRoofToCommercial(
  roofType: RoofType | null
): CommercialRoofType | null {
  if (!roofType) {
    return null;
  }
  switch (roofType) {
    case "rcc_flat":
    case "tin_shed":
    case "ground_mount":
    case "carport":
    case "other":
      return roofType;
    case "sloped_tile":
      return "other";
  }
}

/**
 * Builds prefilled calculator form values strictly from verified CRM lead and
 * latest active site survey data. Never fabricates missing fields.
 */
export function buildCalculatorPrefillFromCrm(options: {
  companyBusinessType: BusinessType;
  requestedSegment?: string | null;
  lead: PrefillLeadSource | null;
  surveysForLead: readonly PrefillSurveySource[];
  residentialDefaults: ResidentialCalculatorDefaults;
  commercialDefaults: CommercialCalculatorDefaults;
}): CalculatorPrefillPackage {
  const {
    companyBusinessType,
    requestedSegment,
    lead,
    surveysForLead,
    residentialDefaults,
    commercialDefaults,
  } = options;

  const residentialValues =
    createInitialResidentialFormValues(residentialDefaults);
  const commercialValues =
    createInitialCommercialFormValues(commercialDefaults);

  if (!lead) {
    return {
      leadId: null,
      surveyId: null,
      customerName: null,
      locationLabel: null,
      leadSegment: null,
      resolvedSegment: resolveInitialSegment(
        companyBusinessType,
        requestedSegment
      ),
      segmentMismatchWithCompany: false,
      prefilledFieldLabels: [],
      residentialValues,
      commercialValues,
    };
  }

  const preferredSegment = requestedSegment ?? lead.requirement_type;
  const resolvedSegment = resolveInitialSegment(
    companyBusinessType,
    preferredSegment
  );
  const segmentMismatchWithCompany =
    companyBusinessType !== "both" && lead.requirement_type !== resolvedSegment;

  const activeSurvey =
    surveysForLead.find((s) => s.status !== "cancelled") ?? null;

  const prefilledFieldLabels: string[] = [];

  if (
    lead.monthly_bill_inr !== null &&
    Number.isFinite(lead.monthly_bill_inr) &&
    lead.monthly_bill_inr >= 0
  ) {
    residentialValues.monthlyBillInr = String(lead.monthly_bill_inr);
    commercialValues.monthlyBillInr = String(lead.monthly_bill_inr);
    prefilledFieldLabels.push("Monthly bill");
  }

  if (
    lead.monthly_consumption_kwh !== null &&
    Number.isFinite(lead.monthly_consumption_kwh) &&
    lead.monthly_consumption_kwh >= 0
  ) {
    residentialValues.monthlyConsumptionKwh = String(
      lead.monthly_consumption_kwh
    );
    commercialValues.monthlyConsumptionKwh = String(
      lead.monthly_consumption_kwh
    );
    prefilledFieldLabels.push("Monthly consumption (kWh)");
  }

  // Choose input mode from actually available CRM data
  if (lead.monthly_bill_inr !== null) {
    residentialValues.inputMode = "bill";
  } else if (lead.monthly_consumption_kwh !== null) {
    residentialValues.inputMode = "kwh";
  }

  if (lead.monthly_consumption_kwh !== null) {
    commercialValues.inputMode = "kwh";
  } else if (lead.monthly_bill_inr !== null) {
    commercialValues.inputMode = "bill";
  }

  if (activeSurvey) {
    if (
      activeSurvey.available_roof_area_sqft !== null &&
      Number.isFinite(activeSurvey.available_roof_area_sqft) &&
      activeSurvey.available_roof_area_sqft >= 0
    ) {
      residentialValues.availableRoofAreaSqft = String(
        activeSurvey.available_roof_area_sqft
      );
      commercialValues.availableRoofAreaSqft = String(
        activeSurvey.available_roof_area_sqft
      );
      prefilledFieldLabels.push("Survey roof area");
    }

    if (
      activeSurvey.sanctioned_load_kw !== null &&
      Number.isFinite(activeSurvey.sanctioned_load_kw) &&
      activeSurvey.sanctioned_load_kw >= 0
    ) {
      residentialValues.sanctionedLoadKw = String(
        activeSurvey.sanctioned_load_kw
      );
      commercialValues.contractDemandOrSanctionedLoadKw = String(
        activeSurvey.sanctioned_load_kw
      );
      prefilledFieldLabels.push("Sanctioned load / contract demand");
    }

    const mappedRoofType = mapSurveyRoofToCommercial(activeSurvey.roof_type);
    if (mappedRoofType) {
      commercialValues.roofType = mappedRoofType;
      prefilledFieldLabels.push("Roof type");
    }
  }

  const locationParts = [lead.city, lead.state].filter(Boolean);

  return {
    leadId: lead.id,
    surveyId: activeSurvey?.id ?? null,
    customerName: lead.customer_name,
    locationLabel: locationParts.length > 0 ? locationParts.join(", ") : null,
    leadSegment: lead.requirement_type,
    resolvedSegment,
    segmentMismatchWithCompany,
    prefilledFieldLabels,
    residentialValues,
    commercialValues,
  };
}
