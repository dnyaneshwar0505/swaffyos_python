import { describe, expect, it, vi, afterEach } from "vitest";
import { cn } from "@/lib/utils/cn";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("foundation utilities and environment configuration", () => {
  it("joins valid class names cleanly", () => {
    expect(cn("px-4", false, null, undefined, "py-2")).toBe("px-4 py-2");
  });

  it("allows running locally without Supabase credentials configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");

    const { isPublicSupabaseConfigured, getPublicSupabaseEnv, publicEnv } =
      await import("@/lib/env/public");

    expect(publicEnv.NEXT_PUBLIC_APP_URL).toBe("http://localhost:3000");
    expect(isPublicSupabaseConfigured()).toBe(false);
    expect(() => getPublicSupabaseEnv()).toThrow(
      /Supabase public credentials are not configured/i
    );
  });

  it("returns validated Supabase public credentials when provided", async () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-placeholder-key");

    const { isPublicSupabaseConfigured, getPublicSupabaseEnv } = await import(
      "@/lib/env/public"
    );

    expect(isPublicSupabaseConfigured()).toBe(true);
    expect(getPublicSupabaseEnv()).toEqual({
      url: "https://example.supabase.co",
      anonKey: "anon-placeholder-key",
    });
  });
});
