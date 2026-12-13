import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/auth/LoginForm";
import { AuthShell } from "@/components/layout/AuthShell";
import { mapAuthQueryNotice } from "@/lib/auth/errors";
import {
  DEFAULT_AUTHENTICATED_PATH,
  sanitizeRedirectPath,
} from "@/lib/auth/redirect";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isPublicSupabaseConfigured } from "@/lib/env/public";

export const metadata: Metadata = {
  title: "Sign in | SWAFFY SOLAR OS",
  description: "Sign in to your SWAFFY SOLAR OS account.",
};

interface LoginPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LoginPage({ searchParams }: LoginPageProps) {
  const params = await searchParams;
  const nextRaw = typeof params.next === "string" ? params.next : undefined;
  const errorRaw = typeof params.error === "string" ? params.error : undefined;
  const signedOutRaw =
    typeof params.signedOut === "string" ? params.signedOut : undefined;

  const safeNextPath = sanitizeRedirectPath(
    nextRaw,
    DEFAULT_AUTHENTICATED_PATH
  );

  const user = await getAuthenticatedUser();
  if (user) {
    redirect(safeNextPath);
  }

  const initialNotice = mapAuthQueryNotice({
    error: errorRaw,
    signedOut: signedOutRaw,
  });

  return (
    <AuthShell
      title="Sign in"
      subtitle="Enter your work credentials to access SWAFFY SOLAR OS."
      footer={
        <span>
          New to SWAFFY SOLAR OS?{" "}
            <Link
              href="/signup"
              className="font-semibold text-[#164E33] underline decoration-[#164E33]/35 underline-offset-4 hover:text-[#14532D] hover:decoration-[#14532D]"
            >
              Create an account
            </Link>
        </span>
      }
    >
      <LoginForm
        nextPath={safeNextPath}
        supabaseConfigured={isPublicSupabaseConfigured()}
        initialNotice={initialNotice}
      />
    </AuthShell>
  );
}
