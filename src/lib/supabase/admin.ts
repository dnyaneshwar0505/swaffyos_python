import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getServerSupabaseAdminEnv } from "@/lib/env/server";
import type { Database } from "@/types/database";

/**
 * Creates a privileged Supabase client using the server-only service-role key.
 *
 * SECURITY WARNING:
 * This client bypasses PostgreSQL Row Level Security (RLS).
 * Never expose it to client components, and only invoke it inside trusted
 * server-side services after verifying authorization.
 */
export function createSupabaseAdminClient(): SupabaseClient<Database> {
  const { url, serviceRoleKey } = getServerSupabaseAdminEnv();

  return createClient<Database>(url, serviceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}
