import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SignupForm } from "@/components/auth/SignupForm";
import { AuthShell } from "@/components/layout/AuthShell";
import { DEFAULT_AUTHENTICATED_PATH } from "@/lib/auth/redirect";
import { getAuthenticatedUser } from "@/lib/auth/session";
import { isPublicSupabaseConfigured } from "@/lib/env/public";

export const metadata: Metadata = {
  title: "Create account | SWAFFY SOLAR OS",
  description: "Create your SWAFFY SOLAR OS account.",
};

export default async function SignupPage() {
  const user = await getAuthenticatedUser();
  if (user) {
    redirect(DEFAULT_AUTHENTICATED_PATH);
  }

  return (
    <AuthShell
      title="Create your account"
      subtitle="Start with your personal SWAFFY SOLAR OS account."
      footer={
        <span>
          Already have an account?{" "}
          <Link
            href="/login"
            className="font-semibold text-[#164E33] underline decoration-[#164E33]/35 underline-offset-4 hover:text-[#14532D] hover:decoration-[#14532D]"
          >
            Sign in
          </Link>
        </span>
      }
    >
      <SignupForm supabaseConfigured={isPublicSupabaseConfigured()} />
    </AuthShell>
  );
}
