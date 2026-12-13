import "server-only";

import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireAnyActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import type { CompanyRole } from "@/lib/permissions/roles";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  resolveCompanyBankDetails,
  resolveCompanyBusinessProfile,
  resolveCompanyQuotationDefaults,
  type CompanyBankDetailsView,
  type CompanyBusinessProfileView,
  type CompanyQuotationDefaultsView,
} from "@/schemas/quotationSettings";
import type { Tables } from "@/types/database";

function isSchemaMissingError(message: string | undefined): boolean {
  if (!message) {
    return false;
  }
  const normalized = message.toLowerCase();
  return (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache") ||
    normalized.includes("relation")
  );
}

export const QUOTATION_SETTINGS_VIEW_PERMISSIONS = [
  "company:manage_settings",
  "finance:read",
  "quotations:read_all",
  "quotations:read_assigned",
] as const;

export function canViewQuotationSettings(role: CompanyRole): boolean {
  return hasAnyPermission(role, QUOTATION_SETTINGS_VIEW_PERMISSIONS);
}

export function canManageQuotationSettings(role: CompanyRole): boolean {
  return hasPermission(role, "company:manage_settings");
}

/**
 * Only Owners, Company Admins, and Finance roles are authorized to view
 * confidential company PAN and bank account credentials.
 */
export function canViewCompanyBankDetails(role: CompanyRole): boolean {
  return hasAnyPermission(role, ["company:manage_settings", "finance:read"]);
}

export interface CompanyQuotationSettingsData {
  businessProfile: CompanyBusinessProfileView;
  /**
   * Confidential PAN and bank details. Strictly `null` whenever caller lacks
   * `company:manage_settings` or `finance:read`, or when not yet configured.
   */
  bankDetails: CompanyBankDetailsView | null;
  quotationDefaults: CompanyQuotationDefaultsView;
  canConfigure: boolean;
  canViewBankDetails: boolean;
  migrationPending: boolean;
}

/**
 * Loads active company business profile, optional confidential banking profile,
 * and quotation defaults strictly scoped to `context.companyId`.
 * Never queries or returns bank/PAN credentials for unauthorized roles.
 */
export async function getCompanyQuotationSettings(
  context: WorkspaceAuthorizationContext
): Promise<CompanyQuotationSettingsData> {
  requireAnyActiveWorkspacePermission(
    context,
    QUOTATION_SETTINGS_VIEW_PERMISSIONS
  );

  const canConfigure = canManageQuotationSettings(context.role);
  const canViewBankDetails = canViewCompanyBankDetails(context.role);

  const supabase = await createSupabaseServerClient();
  const [companyRes, settingsRes, businessRes, financialRes] = await Promise.all([
    supabase
      .from("companies")
      .select("id, logo_url, primary_color")
      .eq("id", context.companyId)
      .maybeSingle(),
    supabase
      .from("company_settings")
      .select("quotation_defaults")
      .eq("company_id", context.companyId)
      .maybeSingle(),
    supabase
      .from("company_business_profiles")
      .select("*")
      .eq("company_id", context.companyId)
      .maybeSingle(),
    canViewBankDetails
      ? supabase
          .from("company_financial_profiles")
          .select("*")
          .eq("company_id", context.companyId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (companyRes.error || !companyRes.data) {
    throw new AuthorizationError(
      "Active company workspace could not be verified."
    );
  }

  const migrationPending =
    isSchemaMissingError(businessRes.error?.message) ||
    isSchemaMissingError(financialRes.error?.message);

  const businessRow = !businessRes.error
    ? (businessRes.data as Tables<"company_business_profiles"> | null)
    : null;

  const financialRow =
    canViewBankDetails && !financialRes.error
      ? (financialRes.data as Tables<"company_financial_profiles"> | null)
      : null;

  const businessProfile = resolveCompanyBusinessProfile(businessRow, {
    logoUrl: companyRes.data.logo_url ?? null,
    primaryColor: companyRes.data.primary_color ?? null,
  });

  const bankDetails = canViewBankDetails
    ? resolveCompanyBankDetails(financialRow)
    : null;

  const quotationDefaults = resolveCompanyQuotationDefaults(
    settingsRes.error ? null : settingsRes.data?.quotation_defaults
  );

  return {
    businessProfile,
    bankDetails,
    quotationDefaults,
    canConfigure,
    canViewBankDetails,
    migrationPending,
  };
}
