"use server";

import { redirect } from "next/navigation";
import { isPublicSupabaseConfigured } from "@/lib/env/public";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export async function signOutAction(): Promise<never> {
  if (isPublicSupabaseConfigured()) {
    const supabase = await createSupabaseServerClient();
    await supabase.auth.signOut();
  }

  redirect("/login?signedOut=1");
}
