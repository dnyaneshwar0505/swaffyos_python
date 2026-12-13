"use server";

import { revalidatePath } from "next/cache";
import { isPublicSupabaseConfigured } from "@/lib/env/public";
import { DEFAULT_AUTHENTICATED_PATH } from "@/lib/auth/redirect";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  mapOnboardingRpcError,
  onboardingSchema,
  type OnboardingInput,
} from "@/schemas/onboarding";

export type CreateCompanyWorkspaceResult =
  | {
      status: "created" | "already_exists";
      companyId: string;
      redirectTo: string;
    }
  | {
      status: "validation_error";
      fieldErrors: Partial<Record<keyof OnboardingInput, string>>;
      message: string;
    }
  | {
      status: "error";
      message: string;
    };

/**
 * Atomically provisions the authenticated user's company workspace via the
 * secure `public.create_company_workspace()` RPC, preventing duplicate creation
 * and never accepting client-supplied owner IDs or roles.
 */
export async function createCompanyWorkspaceAction(
  rawInput: OnboardingInput
): Promise<CreateCompanyWorkspaceResult> {
  const parsed = onboardingSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please review the highlighted fields and try again.",
    };
  }

  if (!isPublicSupabaseConfigured()) {
    return {
      status: "error",
      message: "Supabase environment configuration is missing.",
    };
  }

  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      status: "error",
      message: "Your session has expired. Please sign in again.",
    };
  }

  // Prevent accidental duplicate workspace creation on refresh or double submit.
  const { data: existingMembership, error: membershipLookupError } =
    await supabase
      .from("company_memberships")
      .select("company_id")
      .eq("user_id", user.id)
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .limit(1)
      .maybeSingle();

  if (membershipLookupError) {
    return {
      status: "error",
      message: "Unable to verify existing workspace status. Please try again.",
    };
  }

  if (existingMembership) {
    revalidatePath("/");
    revalidatePath("/onboarding");
    revalidatePath("/workspace");
    return {
      status: "already_exists",
      companyId: existingMembership.company_id,
      redirectTo: DEFAULT_AUTHENTICATED_PATH,
    };
  }

  const data = parsed.data;
  const { data: companyId, error: rpcError } = await supabase.rpc(
    "create_company_workspace",
    {
      p_name: data.companyName,
      p_business_type: data.businessType,
      p_slug: data.companySlug || null,
      p_primary_color: null,
    }
  );

  if (rpcError || !companyId) {
    return {
      status: "error",
      message: mapOnboardingRpcError(rpcError?.message),
    };
  }

  // Persist optional profile & company contact details under strict RLS policies.
  await Promise.allSettled([
    supabase
      .from("profiles")
      .update({
        full_name: data.fullName,
        phone: data.ownerPhone || null,
      })
      .eq("id", user.id),
    supabase
      .from("company_settings")
      .update({
        business_config: {
          default_segment:
            data.businessType === "commercial" ? "commercial" : "residential",
          contact_email: data.contactEmail,
          contact_phone: data.contactPhone,
          city: data.city || null,
          state: data.state || null,
        },
      })
      .eq("company_id", companyId),
  ]);

  revalidatePath("/");
  revalidatePath("/onboarding");
  revalidatePath("/workspace");

  return {
    status: "created",
    companyId,
    redirectTo: DEFAULT_AUTHENTICATED_PATH,
  };
}
