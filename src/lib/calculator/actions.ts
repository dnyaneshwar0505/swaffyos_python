"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import {
  calculateCommercialSolar,
  calculateResidentialSolar,
  formatINR,
} from "@/lib/calculator/engine";
import { getCompanyCalculatorDefaults } from "@/lib/calculator/queries";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  buildSystemCalculatorDefaultsPayload,
  commercialDefaultsSchema,
  companyCalculatorDefaultsSchema,
  detectCustomCalculatorDefaultSegments,
  residentialDefaultsSchema,
  saveSolarCalculationSchema,
  updateSegmentCalculatorDefaultsSchema,
  type CompanyCalculatorDefaultsInput,
} from "@/schemas/calculator";
import type { Json } from "@/types/database";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type CalculatorActionResult =
  | { status: "ok"; id?: string; leadId?: string | null; message: string }
  | { status: "error"; message: string };

function mapCalculatorDbError(message: string | undefined): string {
  if (!message) {
    return "Operation could not be completed. Please try again.";
  }

  const normalized = message.toLowerCase();
  if (
    normalized.includes("permission denied") ||
    normalized.includes("row-level security")
  ) {
    return "You do not have permission to perform this action in your active workspace.";
  }
  if (normalized.includes("does not belong to")) {
    return "The linked lead or site survey does not match this company workspace.";
  }
  if (
    normalized.includes("foreign key constraint") ||
    normalized.includes("violates foreign key") ||
    normalized.includes("23503")
  ) {
    return "This solar calculation is referenced by existing quotations and cannot be deleted.";
  }
  if (normalized.includes("does not exist") || normalized.includes("schema cache")) {
    return "Solar calculator database tables are not deployed yet. Apply migration 0009 first.";
  }

  return "Could not save calculation data right now. Please try again.";
}

async function getAuthenticatedCalculatorContext() {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { ok: false, error: "Your session expired. Please sign in again." } as const;
  }

  const moduleContext = await getActiveModuleContext(user);
  if (moduleContext.status !== "ready") {
    return {
      ok: false,
      error: "Active company workspace membership is required.",
    } as const;
  }

  return {
    ok: true,
    supabase,
    user,
    authContext: moduleContext.authContext,
    businessType: moduleContext.workspace.company.businessType,
  } as const;
}

/**
 * Computes and persists a solar calculation snapshot under the caller's
 * verified `company_id` and `calculator:use` permission.
 */
export async function saveSolarCalculationAction(
  rawInput: unknown
): Promise<CalculatorActionResult> {
  const parsed = saveSolarCalculationSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Invalid solar calculation inputs provided.",
    };
  }

  const ctx = await getAuthenticatedCalculatorContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext, businessType } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "calculator:use");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied for calculator usage.",
    };
  }

  const { leadId, surveyId, title, submissionToken, calculationInput } =
    parsed.data;

  const allowedSegments = resolveAvailableSegments(businessType);
  if (!allowedSegments.includes(calculationInput.segment)) {
    return {
      status: "error",
      message: `Your company workspace is configured for ${businessType} solar only.`,
    };
  }

  let resolvedLeadId: string | null = leadId ?? null;

  if (resolvedLeadId) {
    const { data: leadRow, error: leadError } = await supabase
      .from("leads")
      .select("id")
      .eq("company_id", authContext.companyId)
      .eq("id", resolvedLeadId)
      .maybeSingle();

    if (leadError || !leadRow) {
      return {
        status: "error",
        message: "Selected lead was not found in your active workspace.",
      };
    }
  }

  if (surveyId) {
    const { data: surveyRow, error: surveyError } = await supabase
      .from("site_surveys")
      .select("id, lead_id")
      .eq("company_id", authContext.companyId)
      .eq("id", surveyId)
      .maybeSingle();

    if (surveyError || !surveyRow) {
      return {
        status: "error",
        message: "Selected site survey was not found in your active workspace.",
      };
    }

    if (resolvedLeadId && surveyRow.lead_id !== resolvedLeadId) {
      return {
        status: "error",
        message: "Selected site survey does not belong to the chosen lead.",
      };
    }

    resolvedLeadId = surveyRow.lead_id;
  }

  if (submissionToken && resolvedLeadId) {
    const { data: existingActivity } = await supabase
      .from("lead_activities")
      .select("metadata")
      .eq("company_id", authContext.companyId)
      .eq("lead_id", resolvedLeadId)
      .eq("metadata->>submission_token", submissionToken)
      .limit(1)
      .maybeSingle();

    if (existingActivity) {
      const meta =
        existingActivity.metadata &&
        typeof existingActivity.metadata === "object" &&
        !Array.isArray(existingActivity.metadata)
          ? (existingActivity.metadata as Record<string, unknown>)
          : null;
      const existingCalcId =
        meta && typeof meta.calculation_id === "string"
          ? meta.calculation_id
          : undefined;

      return {
        status: "ok",
        id: existingCalcId,
        leadId: resolvedLeadId,
        message: "Solar calculation already saved.",
      };
    }
  }

  const { defaults } = await getCompanyCalculatorDefaults(authContext);

  // Always compute outputs server-side so stored snapshots cannot be tampered with.
  const assessment =
    calculationInput.segment === "commercial"
      ? calculateCommercialSolar(calculationInput, defaults.commercial)
      : calculateResidentialSolar(calculationInput, defaults.residential);

  const outputsSnapshot = {
    consumption: assessment.consumption,
    sizing: assessment.sizing,
    generation: assessment.generation,
    financials: assessment.financials,
    environment: assessment.environment,
    warnings: assessment.warnings,
  };

  const { data: inserted, error: insertError } = await supabase
    .from("solar_calculations")
    .insert({
      company_id: authContext.companyId,
      lead_id: resolvedLeadId,
      survey_id: surveyId ?? null,
      segment: calculationInput.segment,
      title: title ?? null,
      inputs: calculationInput as unknown as Json,
      assumptions: assessment.assumptions as unknown as Json,
      outputs: outputsSnapshot as unknown as Json,
      created_by: user.id,
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    return {
      status: "error",
      message: mapCalculatorDbError(insertError?.message),
    };
  }

  if (resolvedLeadId) {
    const kWLabel = assessment.sizing.recommendedSystemKw.toFixed(1);
    const titlePart = title ? ` (${title})` : "";
    const summary = `Solar calculation saved: ${kWLabel} kW ${calculationInput.segment} assessment${titlePart}.`;
    const details = [
      `Est. generation: ${Math.round(
        assessment.generation.annualGenerationYear1Kwh
      ).toLocaleString("en-IN")} kWh/yr`,
      `Net investment: ${formatINR(assessment.financials.netCostInr)}`,
      `Year 1 savings: ${formatINR(assessment.financials.year1AnnualSavingsInr)}/yr`,
    ].join(" · ");

    await supabase.from("lead_activities").insert({
      company_id: authContext.companyId,
      lead_id: resolvedLeadId,
      activity_type: "note_added",
      summary,
      details,
      metadata: {
        calculation_id: inserted.id,
        survey_id: surveyId ?? null,
        segment: calculationInput.segment,
        recommended_system_kw: assessment.sizing.recommendedSystemKw,
        submission_token: submissionToken ?? null,
      } as Json,
      actor_user_id: user.id,
    });

    revalidatePath(`/leads/${resolvedLeadId}`);
  }
  revalidatePath("/calculator");
  revalidatePath("/workspace");

  return {
    status: "ok",
    id: inserted.id,
    leadId: resolvedLeadId,
    message: "Solar calculation saved.",
  };
}

/**
 * Deletes a saved solar calculation permitted under RLS (admin or creator).
 */
export async function deleteSolarCalculationAction(
  calculationId: string
): Promise<CalculatorActionResult> {
  if (!UUID_PATTERN.test(calculationId.trim())) {
    return { status: "error", message: "Invalid solar calculation ID." };
  }

  const ctx = await getAuthenticatedCalculatorContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "calculator:use");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Permission denied.",
    };
  }

  const { data: deleted, error } = await supabase
    .from("solar_calculations")
    .delete()
    .eq("company_id", authContext.companyId)
    .eq("id", calculationId.trim())
    .select("id, lead_id")
    .maybeSingle();

  if (error) {
    return {
      status: "error",
      message: mapCalculatorDbError(error.message),
    };
  }

  if (!deleted) {
    return {
      status: "error",
      message:
        "You do not have permission to delete this calculation, or it no longer exists.",
    };
  }

  if (deleted.lead_id) {
    revalidatePath(`/leads/${deleted.lead_id}`);
  }
  revalidatePath("/calculator");
  revalidatePath("/workspace");
  return {
    status: "ok",
    id: deleted.id,
    leadId: deleted.lead_id,
    message: "Solar calculation deleted.",
  };
}

/**
 * Updates company-wide calculator defaults in `company_settings.calculator_defaults`.
 * Strictly restricted to active `owner` and `company_admin` roles (`calculator:configure`).
 */
export async function updateCompanyCalculatorDefaultsAction(
  rawInput: CompanyCalculatorDefaultsInput
): Promise<CalculatorActionResult> {
  const parsed = companyCalculatorDefaultsSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Invalid calculator configuration values.",
    };
  }

  const ctx = await getAuthenticatedCalculatorContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "calculator:configure");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Only company owners and admins can update calculator defaults.",
    };
  }

  const { data: updated, error } = await supabase
    .from("company_settings")
    .update({
      calculator_defaults: parsed.data as unknown as Json,
    })
    .eq("company_id", authContext.companyId)
    .select("id")
    .maybeSingle();

  if (error) {
    return {
      status: "error",
      message: mapCalculatorDbError(error.message),
    };
  }

  if (!updated) {
    return {
      status: "error",
      message: "Company settings record could not be updated.",
    };
  }

  revalidatePath("/calculator");
  revalidatePath("/settings/calculator");
  revalidatePath("/workspace");
  return { status: "ok", message: "Company calculator defaults updated." };
}

function mergeExistingDefaultsForUpdate(
  existingRaw: Json | null | undefined
): CompanyCalculatorDefaultsInput {
  const system = buildSystemCalculatorDefaultsPayload();
  if (
    !existingRaw ||
    typeof existingRaw !== "object" ||
    Array.isArray(existingRaw)
  ) {
    return system;
  }

  const record = existingRaw as Record<string, unknown>;
  const resParsed = residentialDefaultsSchema.safeParse(record.residential);
  const comParsed = commercialDefaultsSchema.safeParse(record.commercial);

  return {
    residential: resParsed.success
      ? {
          ...resParsed.data,
          subsidy: {
            ...system.residential.subsidy,
            ...resParsed.data.subsidy,
          },
        }
      : system.residential,
    commercial: comParsed.success ? comParsed.data : system.commercial,
  };
}

/**
 * Updates either the `residential` or `commercial` section of
 * `company_settings.calculator_defaults` independently without overwriting the
 * sibling segment's saved settings. Restricted to `owner` and `company_admin`.
 */
export async function updateSegmentCalculatorDefaultsAction(
  rawInput: unknown
): Promise<CalculatorActionResult> {
  const parsed = updateSegmentCalculatorDefaultsSchema.safeParse(rawInput);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      status: "error",
      message:
        firstIssue?.message ?? "Invalid calculator configuration values.",
    };
  }

  const ctx = await getAuthenticatedCalculatorContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext, businessType } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "calculator:configure");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Only company owners and admins can update calculator defaults.",
    };
  }

  const allowedSegments = resolveAvailableSegments(businessType);
  if (!allowedSegments.includes(parsed.data.segment)) {
    return {
      status: "error",
      message: `Your company workspace is configured for ${businessType} solar only.`,
    };
  }

  const { data: currentRow, error: readError } = await supabase
    .from("company_settings")
    .select("id, calculator_defaults")
    .eq("company_id", authContext.companyId)
    .maybeSingle();

  if (readError || !currentRow) {
    return {
      status: "error",
      message: readError
        ? mapCalculatorDbError(readError.message)
        : "Company settings record was not found.",
    };
  }

  const merged = mergeExistingDefaultsForUpdate(currentRow.calculator_defaults);
  const system = buildSystemCalculatorDefaultsPayload();

  if (parsed.data.segment === "residential") {
    merged.residential = {
      ...parsed.data.defaults,
      subsidy: {
        ...system.residential.subsidy,
        ...parsed.data.defaults.subsidy,
      },
    };
  } else {
    merged.commercial = parsed.data.defaults;
  }

  const { data: updated, error: updateError } = await supabase
    .from("company_settings")
    .update({
      calculator_defaults: merged as unknown as Json,
    })
    .eq("company_id", authContext.companyId)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return {
      status: "error",
      message: mapCalculatorDbError(updateError.message),
    };
  }

  if (!updated) {
    return {
      status: "error",
      message: "Company settings record could not be updated.",
    };
  }

  revalidatePath("/calculator");
  revalidatePath("/settings/calculator");
  revalidatePath("/workspace");
  return {
    status: "ok",
    message:
      parsed.data.segment === "residential"
        ? "Residential calculator defaults saved."
        : "Commercial calculator defaults saved.",
  };
}

const resetScopeSchema = z.enum(["residential", "commercial", "all"]);

/**
 * Resets `company_settings.calculator_defaults` (all or one segment) back to
 * system defaults without altering historical saved calculations or sibling
 * segment customizations. Restricted to `owner` and `company_admin`.
 */
export async function resetCompanyCalculatorDefaultsAction(
  rawScope: unknown
): Promise<CalculatorActionResult> {
  const parsedScope = resetScopeSchema.safeParse(rawScope);
  if (!parsedScope.success) {
    return { status: "error", message: "Invalid reset target." };
  }

  const scope = parsedScope.data;

  const ctx = await getAuthenticatedCalculatorContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext, businessType } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "calculator:configure");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Only company owners and admins can reset calculator defaults.",
    };
  }

  if (scope !== "all") {
    const allowedSegments = resolveAvailableSegments(businessType);
    if (!allowedSegments.includes(scope)) {
      return {
        status: "error",
        message: `Your company workspace is configured for ${businessType} solar only.`,
      };
    }
  }

  let nextPayload: Json | null = null;

  if (scope !== "all") {
    const { data: currentRow, error: readError } = await supabase
      .from("company_settings")
      .select("id, calculator_defaults")
      .eq("company_id", authContext.companyId)
      .maybeSingle();

    if (readError || !currentRow) {
      return {
        status: "error",
        message: readError
          ? mapCalculatorDbError(readError.message)
          : "Company settings record was not found.",
      };
    }

    const flags = detectCustomCalculatorDefaultSegments(
      currentRow.calculator_defaults
    );
    const keepSibling =
      (scope === "residential" && flags.hasCustomCommercial) ||
      (scope === "commercial" && flags.hasCustomResidential);

    if (keepSibling) {
      const merged = mergeExistingDefaultsForUpdate(
        currentRow.calculator_defaults
      );
      const system = buildSystemCalculatorDefaultsPayload();
      if (scope === "residential") {
        merged.residential = system.residential;
      } else {
        merged.commercial = system.commercial;
      }
      nextPayload = merged as unknown as Json;
    }
  }

  const { data: updated, error: updateError } = await supabase
    .from("company_settings")
    .update({
      calculator_defaults: nextPayload,
    })
    .eq("company_id", authContext.companyId)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return {
      status: "error",
      message: mapCalculatorDbError(updateError.message),
    };
  }

  if (!updated) {
    return {
      status: "error",
      message: "Company settings record could not be updated.",
    };
  }

  revalidatePath("/calculator");
  revalidatePath("/settings/calculator");
  revalidatePath("/workspace");
  return {
    status: "ok",
    message:
      scope === "residential"
        ? "Residential defaults reset to system fallback values."
        : scope === "commercial"
          ? "Commercial defaults reset to system fallback values."
          : "Calculator defaults reset to system fallback values.",
  };
}
