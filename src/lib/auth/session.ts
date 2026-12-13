import "server-only";

import type { User } from "@supabase/supabase-js";
import { redirect } from "next/navigation";
import { isPublicSupabaseConfigured } from "@/lib/env/public";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  DEFAULT_AUTHENTICATED_PATH,
  buildLoginRedirectUrl,
} from "@/lib/auth/redirect";

export interface AuthenticatedUserView {
  id: string;
  email: string;
  fullName: string;
  emailConfirmedAt: string | null;
}

/**
 * Verifies the active Supabase session against Supabase Auth on the server.
 * Never queries unverified application tables or trusts unverified cookie claims.
 */
export async function getAuthenticatedUser(): Promise<User | null> {
  if (!isPublicSupabaseConfigured()) {
    return null;
  }

  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();

    if (error || !user) {
      return null;
    }

    return user;
  } catch {
    return null;
  }
}

export async function requireAuthenticatedUser(
  currentPath: string = DEFAULT_AUTHENTICATED_PATH
): Promise<User> {
  const user = await getAuthenticatedUser();
  if (!user) {
    redirect(buildLoginRedirectUrl(currentPath));
  }
  return user;
}

export function formatAuthenticatedUser(user: User): AuthenticatedUserView {
  const metadata = user.user_metadata as Record<string, unknown> | undefined;
  const rawName =
    typeof metadata?.full_name === "string"
      ? metadata.full_name.trim()
      : typeof metadata?.name === "string"
        ? metadata.name.trim()
        : "";

  const email = user.email ?? "Signed-in user";
  const fallbackName = email.includes("@") ? email.split("@")[0] ?? email : email;

  return {
    id: user.id,
    email,
    fullName: rawName || fallbackName,
    emailConfirmedAt: user.email_confirmed_at ?? null,
  };
}
