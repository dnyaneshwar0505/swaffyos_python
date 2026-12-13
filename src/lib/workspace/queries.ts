import "server-only";

import type { User } from "@supabase/supabase-js";
import { formatAuthenticatedUser } from "@/lib/auth/session";
import { isPublicSupabaseConfigured } from "@/lib/env/public";
import type { BusinessType, CompanyRole } from "@/lib/permissions/roles";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  extractBusinessContactDetails,
  type BusinessContactDetails,
} from "@/lib/workspace/config";

export interface UserProfileSummary {
  id: string;
  fullName: string;
  email: string;
  phone: string | null;
  emailConfirmedAt: string | null;
}

export interface ActiveWorkspaceSummary {
  company: {
    id: string;
    name: string;
    slug: string;
    businessType: BusinessType;
    logoUrl?: string | null;
    primaryColor: string | null;
    createdAt: string;
  };
  membership: {
    role: CompanyRole;
    joinedAt: string | null;
  };
  settings: {
    currencyCode: string;
    timezone: string;
    contact: BusinessContactDetails;
  };
  profile: UserProfileSummary;
}

export type WorkspaceBootstrapState =
  | { status: "ready"; workspace: ActiveWorkspaceSummary }
  | { status: "needs_onboarding"; profile: UserProfileSummary }
  | { status: "error"; profile: UserProfileSummary; message: string };

/**
 * Loads the authenticated user's profile and active company workspace through
 * RLS-enforced Supabase SSR queries.
 */
export async function getWorkspaceBootstrapState(
  user: User
): Promise<WorkspaceBootstrapState> {
  const authFallback = formatAuthenticatedUser(user);
  const fallbackProfile: UserProfileSummary = {
    id: authFallback.id,
    fullName: authFallback.fullName,
    email: authFallback.email,
    phone: null,
    emailConfirmedAt: authFallback.emailConfirmedAt,
  };

  if (!isPublicSupabaseConfigured()) {
    return {
      status: "error",
      profile: fallbackProfile,
      message: "Supabase public environment credentials are not configured.",
    };
  }

  try {
    const supabase = await createSupabaseServerClient();

    const [{ data: profileRow }, { data: membershipRow, error: membershipError }] =
      await Promise.all([
        supabase
          .from("profiles")
          .select("full_name, email, phone")
          .eq("id", user.id)
          .maybeSingle(),
        supabase
          .from("company_memberships")
          .select("company_id, role, status, joined_at")
          .eq("user_id", user.id)
          .eq("status", "active")
          .order("created_at", { ascending: true })
          .limit(1)
          .maybeSingle(),
      ]);

    const profile: UserProfileSummary = {
      id: user.id,
      fullName: profileRow?.full_name?.trim() || authFallback.fullName,
      email: profileRow?.email?.trim() || authFallback.email,
      phone: profileRow?.phone?.trim() || null,
      emailConfirmedAt: authFallback.emailConfirmedAt,
    };

    if (membershipError) {
      return {
        status: "error",
        profile,
        message: "Unable to verify your workspace membership right now.",
      };
    }

    if (!membershipRow) {
      return {
        status: "needs_onboarding",
        profile,
      };
    }

    const [
      { data: companyRow, error: companyError },
      { data: settingsRow, error: settingsError },
    ] = await Promise.all([
      supabase
        .from("companies")
        .select("id, name, slug, business_type, logo_url, primary_color, created_at")
        .eq("id", membershipRow.company_id)
        .single(),
      supabase
        .from("company_settings")
        .select("currency_code, timezone, business_config")
        .eq("company_id", membershipRow.company_id)
        .maybeSingle(),
    ]);

    if (companyError || !companyRow) {
      return {
        status: "error",
        profile,
        message: "Unable to load your company workspace details.",
      };
    }

    if (settingsError) {
      return {
        status: "error",
        profile,
        message: "Unable to load your company settings.",
      };
    }

    return {
      status: "ready",
      workspace: {
        company: {
          id: companyRow.id,
          name: companyRow.name,
          slug: companyRow.slug,
          businessType: companyRow.business_type,
          logoUrl: companyRow.logo_url ?? null,
          primaryColor: companyRow.primary_color,
          createdAt: companyRow.created_at,
        },
        membership: {
          role: membershipRow.role,
          joinedAt: membershipRow.joined_at,
        },
        settings: {
          currencyCode: settingsRow?.currency_code ?? "INR",
          timezone: settingsRow?.timezone ?? "Asia/Kolkata",
          contact: extractBusinessContactDetails(settingsRow?.business_config),
        },
        profile,
      },
    };
  } catch {
    return {
      status: "error",
      profile: fallbackProfile,
      message: "Unexpected error while loading workspace state.",
    };
  }
}
