import "server-only";

import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import type {
  PrefillLeadSource,
  PrefillSurveySource,
} from "@/lib/calculator/prefill";
import {
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  detectCustomCalculatorDefaultSegments,
  resolveCompanyCalculatorDefaults,
  type ResolvedCompanyCalculatorDefaults,
} from "@/schemas/calculator";
import type { Tables } from "@/types/database";

function isSchemaMissingError(message: string | undefined): boolean {
  if (!message) {
    return false;
  }
  const normalized = message.toLowerCase();
  return (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache") ||
    normalized.includes("column")
  );
}

/**
 * Loads company-specific calculator assumptions from `company_settings.calculator_defaults`
 * under PostgreSQL RLS, falling back cleanly to provisional defaults when unset.
 */
export async function getCompanyCalculatorDefaults(
  context: WorkspaceAuthorizationContext
): Promise<{
  defaults: ResolvedCompanyCalculatorDefaults;
  hasCustomDefaults: boolean;
  hasCustomResidentialDefaults: boolean;
  hasCustomCommercialDefaults: boolean;
  migrationPending: boolean;
}> {
  if (
    !hasAnyPermission(context.role, ["calculator:use", "calculator:configure"])
  ) {
    return {
      defaults: resolveCompanyCalculatorDefaults(null),
      hasCustomDefaults: false,
      hasCustomResidentialDefaults: false,
      hasCustomCommercialDefaults: false,
      migrationPending: false,
    };
  }

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("company_settings")
    .select("calculator_defaults")
    .eq("company_id", context.companyId)
    .maybeSingle();

  if (error) {
    if (isSchemaMissingError(error.message)) {
      return {
        defaults: resolveCompanyCalculatorDefaults(null),
        hasCustomDefaults: false,
        hasCustomResidentialDefaults: false,
        hasCustomCommercialDefaults: false,
        migrationPending: true,
      };
    }
    return {
      defaults: resolveCompanyCalculatorDefaults(null),
      hasCustomDefaults: false,
      hasCustomResidentialDefaults: false,
      hasCustomCommercialDefaults: false,
      migrationPending: false,
    };
  }

  const raw = data?.calculator_defaults ?? null;
  const customFlags = detectCustomCalculatorDefaultSegments(raw);
  return {
    defaults: resolveCompanyCalculatorDefaults(raw),
    hasCustomDefaults:
      customFlags.hasCustomResidential || customFlags.hasCustomCommercial,
    hasCustomResidentialDefaults: customFlags.hasCustomResidential,
    hasCustomCommercialDefaults: customFlags.hasCustomCommercial,
    migrationPending: false,
  };
}

/**
 * Lists saved solar calculations for the caller's active company workspace
 * strictly under PostgreSQL RLS and `calculator:use` permission checks.
 */
export async function listCompanySolarCalculations(
  context: WorkspaceAuthorizationContext,
  options: { leadId?: string; surveyId?: string; limit?: number } = {}
): Promise<{
  calculations: Tables<"solar_calculations">[];
  migrationPending: boolean;
}> {
  requireActiveWorkspacePermission(context, "calculator:use");

  const supabase = await createSupabaseServerClient();
  let query = supabase
    .from("solar_calculations")
    .select("*")
    .eq("company_id", context.companyId)
    .order("created_at", { ascending: false });

  if (options.leadId) {
    query = query.eq("lead_id", options.leadId);
  }
  if (options.surveyId) {
    query = query.eq("survey_id", options.surveyId);
  }
  if (options.limit && options.limit > 0) {
    query = query.limit(options.limit);
  }

  const { data, error } = await query;
  if (error) {
    return {
      calculations: [],
      migrationPending: isSchemaMissingError(error.message),
    };
  }

  return {
    calculations: data ?? [],
    migrationPending: false,
  };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface CalculatorLeadOption extends PrefillLeadSource {
  phone: string;
}

export interface CalculatorCrmContext {
  leadOptions: CalculatorLeadOption[];
  surveyOptions: PrefillSurveySource[];
  requestedLead: CalculatorLeadOption | null;
  surveysForRequestedLead: PrefillSurveySource[];
  requestedLeadNotFound: boolean;
}

/**
 * Loads CRM leads and surveys accessible under RLS for linking and prefilling
 * calculations in `/calculator` (optionally verifying a `?leadId=` query param).
 */
export async function getCalculatorCrmContext(
  context: WorkspaceAuthorizationContext,
  requestedLeadId?: string | null
): Promise<CalculatorCrmContext> {
  if (!hasPermission(context.role, "calculator:use")) {
    return {
      leadOptions: [],
      surveyOptions: [],
      requestedLead: null,
      surveysForRequestedLead: [],
      requestedLeadNotFound: Boolean(requestedLeadId),
    };
  }

  const supabase = await createSupabaseServerClient();
  const normalizedLeadId = requestedLeadId?.trim() || null;
  const hasValidRequestedLeadId =
    normalizedLeadId !== null && UUID_PATTERN.test(normalizedLeadId);

  const [leadsRes, surveysRes, requestedLeadRes, requestedSurveysRes] =
    await Promise.all([
      supabase
        .from("leads")
        .select(
          "id, customer_name, phone, city, state, requirement_type, monthly_bill_inr, monthly_consumption_kwh, expected_capacity_kw"
        )
        .eq("company_id", context.companyId)
        .order("updated_at", { ascending: false })
        .limit(100),
      supabase
        .from("site_surveys")
        .select(
          "id, lead_id, status, site_address, roof_type, available_roof_area_sqft, sanctioned_load_kw"
        )
        .eq("company_id", context.companyId)
        .order("created_at", { ascending: false })
        .limit(200),
      hasValidRequestedLeadId
        ? supabase
            .from("leads")
            .select(
              "id, customer_name, phone, city, state, requirement_type, monthly_bill_inr, monthly_consumption_kwh, expected_capacity_kw"
            )
            .eq("company_id", context.companyId)
            .eq("id", normalizedLeadId)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
      hasValidRequestedLeadId
        ? supabase
            .from("site_surveys")
            .select(
              "id, lead_id, status, site_address, roof_type, available_roof_area_sqft, sanctioned_load_kw"
            )
            .eq("company_id", context.companyId)
            .eq("lead_id", normalizedLeadId)
            .order("created_at", { ascending: false })
        : Promise.resolve({ data: null, error: null }),
    ]);

  const requestedLead =
    requestedLeadRes.data && !requestedLeadRes.error
      ? (requestedLeadRes.data as CalculatorLeadOption)
      : null;

  const baseLeads = (leadsRes.data ?? []) as CalculatorLeadOption[];
  const leadOptions =
    requestedLead && !baseLeads.some((l) => l.id === requestedLead.id)
      ? [requestedLead, ...baseLeads]
      : baseLeads;

  const surveysForRequestedLead = (requestedSurveysRes.data ??
    []) as PrefillSurveySource[];
  const baseSurveys = (surveysRes.data ?? []) as PrefillSurveySource[];
  const seenSurveyIds = new Set(baseSurveys.map((s) => s.id));
  const surveyOptions = [...baseSurveys];
  for (const s of surveysForRequestedLead) {
    if (!seenSurveyIds.has(s.id)) {
      surveyOptions.push(s);
    }
  }

  return {
    leadOptions,
    surveyOptions,
    requestedLead,
    surveysForRequestedLead,
    requestedLeadNotFound: normalizedLeadId !== null && requestedLead === null,
  };
}
