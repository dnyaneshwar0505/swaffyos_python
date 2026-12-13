import "server-only";
import { z } from "zod";
import { publicEnv } from "./public";

const emptyToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;

const serverEnvSchema = z.object({
  SUPABASE_SERVICE_ROLE_KEY: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "SUPABASE_SERVICE_ROLE_KEY cannot be empty").optional()
  ),
  PUBLIC_IP_HASH_SECRET: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .min(32, "PUBLIC_IP_HASH_SECRET must be at least 32 characters long")
      .optional()
  ),
  DATABASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().min(1, "DATABASE_URL cannot be empty").optional()
  ),
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

function readServerEnv(): ServerEnv {
  const parsed = serverEnvSchema.safeParse({
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    PUBLIC_IP_HASH_SECRET: process.env.PUBLIC_IP_HASH_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
  });

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid server environment configuration: ${issues}`);
  }

  return parsed.data;
}

export function isAdminSupabaseConfigured(): boolean {
  const serverEnv = readServerEnv();
  return Boolean(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL && serverEnv.SUPABASE_SERVICE_ROLE_KEY
  );
}

export function isPublicProposalSharingConfigured(): boolean {
  const serverEnv = readServerEnv();
  return Boolean(
    publicEnv.NEXT_PUBLIC_SUPABASE_URL &&
      serverEnv.SUPABASE_SERVICE_ROLE_KEY &&
      serverEnv.PUBLIC_IP_HASH_SECRET
  );
}

export function getPublicIpHashSecret(): string {
  const serverEnv = readServerEnv();
  if (!serverEnv.PUBLIC_IP_HASH_SECRET) {
    throw new Error(
      "PUBLIC_IP_HASH_SECRET is not configured. Set a dedicated high-entropy server secret (at least 32 characters) for public proposal IP hashing."
    );
  }
  return serverEnv.PUBLIC_IP_HASH_SECRET;
}

export function getServerSupabaseAdminEnv(): { url: string; serviceRoleKey: string } {
  const serverEnv = readServerEnv();
  if (!publicEnv.NEXT_PUBLIC_SUPABASE_URL || !serverEnv.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      "Supabase admin credentials are not configured. Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server."
    );
  }

  return {
    url: publicEnv.NEXT_PUBLIC_SUPABASE_URL,
    serviceRoleKey: serverEnv.SUPABASE_SERVICE_ROLE_KEY,
  };
}
