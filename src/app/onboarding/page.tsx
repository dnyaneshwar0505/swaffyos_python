import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { OnboardingForm } from "@/components/onboarding/OnboardingForm";
import { Alert } from "@/components/ui/Alert";
import { BrandMark } from "@/components/ui/BrandMark";
import { Button } from "@/components/ui/Button";
import { signOutAction } from "@/lib/auth/actions";
import { DEFAULT_AUTHENTICATED_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getWorkspaceBootstrapState } from "@/lib/workspace/queries";

export const metadata: Metadata = {
  title: "Company Onboarding | SWAFFY SOLAR OS",
  description: "Set up your solar company workspace on SWAFFY SOLAR OS.",
};

export default async function OnboardingPage() {
  const user = await requireAuthenticatedUser("/onboarding");
  const bootstrap = await getWorkspaceBootstrapState(user);

  if (bootstrap.status === "ready") {
    redirect(DEFAULT_AUTHENTICATED_PATH);
  }

  const profile = bootstrap.profile;

  return (
    <div className="min-h-screen flex flex-col bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <BrandMark size="sm" />

          <div className="flex items-center gap-3">
            <span className="hidden text-xs text-slate-600 sm:inline">
              {profile.email}
            </span>
            <form action={signOutAction}>
              <Button type="submit" variant="secondary" size="sm">
                Sign out
              </Button>
            </form>
          </div>
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 sm:px-6 sm:py-12">
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Workspace Setup
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900 sm:text-3xl">
            Set up your solar company workspace
          </h1>
          <p className="text-sm text-slate-600">
            Tell us a few details about your solar business to initialize your
            company workspace.
          </p>
        </div>

        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:p-8">
          {bootstrap.status === "error" ? (
            <Alert tone="error" title="Unable to verify workspace status">
              {bootstrap.message}
            </Alert>
          ) : (
            <OnboardingForm
              defaultFullName={profile.fullName}
              defaultEmail={profile.email}
              defaultOwnerPhone={profile.phone ?? ""}
            />
          )}
        </div>
      </main>
    </div>
  );
}
