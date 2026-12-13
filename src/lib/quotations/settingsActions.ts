"use server";

import { revalidatePath } from "next/cache";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  companyBusinessProfileSchema,
  quotationDefaultsSchema,
  resolveCompanyQuotationDefaults,
  serializeQuotationDefaultsJson,
  type CompanyBusinessProfileInput,
  type QuotationDefaultsInput,
} from "@/schemas/quotationSettings";

export type QuotationSettingsActionResult =
  | { status: "ok"; message: string }
  | {
      status: "validation_error";
      message: string;
      fieldErrors: Record<string, string>;
    }
  | { status: "error"; message: string };

function zodIssuesToFieldErrors(
  issues: Array<{ path: PropertyKey[]; message: string }>
): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

function mapQuotationSettingsDbError(message: string | undefined): string {
  if (!message) {
    return "Could not save quotation settings right now. Please try again.";
  }

  const normalized = message.toLowerCase();
  if (
    normalized.includes("permission denied") ||
    normalized.includes("row-level security") ||
    normalized.includes("only company owners and admins")
  ) {
    return "Only company owners and admins can update quotation and business settings.";
  }
  if (normalized.includes("company_business_profiles_gstin_chk")) {
    return "GSTIN must match valid 15-character Indian GSTIN format.";
  }
  if (normalized.includes("company_financial_profiles_pan_chk")) {
    return "PAN must match valid 10-character Indian PAN format.";
  }
  if (normalized.includes("company_financial_profiles_ifsc_chk")) {
    return "IFSC code must match valid 11-character Indian IFSC format.";
  }
  if (normalized.includes("company_financial_profiles_bank_group_chk")) {
    return "Complete all required bank fields (account holder, bank name, account number, IFSC) or leave all bank fields blank.";
  }
  if (normalized.includes("companies_logo_url_valid_chk")) {
    return "Logo URL must be an HTTPS URL or valid workspace media path.";
  }
  if (normalized.includes("companies_primary_color_chk")) {
    return "Primary brand color must be a 6-digit hex color.";
  }
  if (normalized.includes("does not exist") || normalized.includes("schema cache")) {
    return "Quotation settings tables or RPCs are not deployed yet. Apply migration 0011 first.";
  }

  return "Could not save quotation settings right now. Please try again.";
}

async function getAuthenticatedSettingsContext() {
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
    authContext: moduleContext.authContext,
    businessType: moduleContext.workspace.company.businessType,
  } as const;
}

/**
 * Updates the active company's legal/business profile, branding (`logo_url`,
 * `primary_color`), and confidential PAN/bank profile atomically.
 * Strictly requires active membership and `company:manage_settings`.
 */
export async function saveCompanyBusinessProfileAction(
  rawInput: CompanyBusinessProfileInput
): Promise<QuotationSettingsActionResult> {
  const parsed = companyBusinessProfileSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review highlighted company business profile fields.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedSettingsContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "company:manage_settings");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Only company owners and admins can update company business settings.",
    };
  }

  const d = parsed.data;
  const { data: savedCompanyId, error: rpcError } = await supabase.rpc(
    "save_company_quotation_profile",
    {
      p_company_id: authContext.companyId,
      p_legal_name: d.legalName,
      p_gstin: d.gstin,
      p_pan: d.pan,
      p_registered_address: d.registeredAddress,
      p_city: d.city,
      p_state: d.state,
      p_pin_code: d.pinCode,
      p_contact_email: d.contactEmail,
      p_contact_phone: d.contactPhone,
      p_signatory_name: d.signatoryName,
      p_signatory_designation: d.signatoryDesignation,
      p_bank_account_holder_name: d.bankAccountHolderName,
      p_bank_name: d.bankName,
      p_bank_account_number: d.bankAccountNumber,
      p_bank_ifsc_code: d.bankIfscCode,
      p_bank_branch: d.bankBranch,
      p_logo_url: d.logoUrl,
      p_primary_color: d.primaryColor,
    }
  );

  if (rpcError || !savedCompanyId) {
    return {
      status: "error",
      message: mapQuotationSettingsDbError(rpcError?.message),
    };
  }

  revalidatePath("/settings/quotations");
  revalidatePath("/workspace");
  return {
    status: "ok",
    message: "Company business and banking profile saved.",
  };
}

/**
 * Updates `company_settings.quotation_defaults` strictly scoped to the active
 * company and `company:manage_settings`, without touching unrelated JSONB fields.
 */
export async function saveQuotationDefaultsAction(
  rawInput: QuotationDefaultsInput
): Promise<QuotationSettingsActionResult> {
  const parsed = quotationDefaultsSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review highlighted quotation default settings.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await getAuthenticatedSettingsContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext, businessType } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "company:manage_settings");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "Only company owners and admins can update quotation defaults.",
    };
  }

  const { data: currentRow, error: readError } = await supabase
    .from("company_settings")
    .select("id, quotation_defaults")
    .eq("company_id", authContext.companyId)
    .maybeSingle();

  if (readError || !currentRow) {
    return {
      status: "error",
      message: readError
        ? mapQuotationSettingsDbError(readError.message)
        : "Company settings record was not found.",
    };
  }

  const allowedSegments = resolveAvailableSegments(businessType);
  const existingDefaults = resolveCompanyQuotationDefaults(
    currentRow.quotation_defaults
  );

  // Preserve segment-specific configuration for segments disabled at workspace level
  // so changing company businessType later does not silently discard saved templates.
  const merged = {
    ...parsed.data,
    residentialTermsAndConditions: allowedSegments.includes("residential")
      ? parsed.data.residentialTermsAndConditions
      : existingDefaults.residentialTermsAndConditions,
    residentialPaymentMilestones: allowedSegments.includes("residential")
      ? parsed.data.residentialPaymentMilestones
      : existingDefaults.residentialPaymentMilestones,
    commercialTermsAndConditions: allowedSegments.includes("commercial")
      ? parsed.data.commercialTermsAndConditions
      : existingDefaults.commercialTermsAndConditions,
    commercialPaymentMilestones: allowedSegments.includes("commercial")
      ? parsed.data.commercialPaymentMilestones
      : existingDefaults.commercialPaymentMilestones,
  };

  const { data: updated, error: updateError } = await supabase
    .from("company_settings")
    .update({
      quotation_defaults: serializeQuotationDefaultsJson(merged),
    })
    .eq("company_id", authContext.companyId)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return {
      status: "error",
      message: mapQuotationSettingsDbError(updateError.message),
    };
  }

  if (!updated) {
    return {
      status: "error",
      message: "Company settings record could not be updated.",
    };
  }

  revalidatePath("/settings/quotations");
  return {
    status: "ok",
    message: "Company quotation defaults saved.",
  };
}
