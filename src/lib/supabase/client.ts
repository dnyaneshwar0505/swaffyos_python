import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getPublicSupabaseEnv } from "@/lib/env/public";
import type { Database } from "@/types/database";

/**
 * Creates a browser-side Supabase client using the public anon key.
 * Row Level Security (RLS) is always enforced for this client.
 */
export function createSupabaseBrowserClient(): SupabaseClient<Database> {
  const { url, anonKey } = getPublicSupabaseEnv();
  return createBrowserClient<Database>(url, anonKey);
}
