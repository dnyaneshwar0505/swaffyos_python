import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { LeadForm } from "@/components/leads/LeadForm";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import {
  getActiveModuleContext,
  listActiveCompanyTeamMembers,
} from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";

export const metadata: Metadata = {
  title: "Add Lead | SWAFFY SOLAR OS",
  description: "Create a new residential or commercial solar lead.",
};

export default async function NewLeadPage() {
  const user = await requireAuthenticatedUser("/leads/new");
  const ctx = await getActiveModuleContext(user);

  if (ctx.status === "needs_onboarding") {
    redirect(ONBOARDING_PATH);
  }
  if (ctx.status === "error") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <Alert tone="error">{ctx.message}</Alert>
      </main>
    );
  }

  const { workspace, authContext } = ctx;
  const canCreate = hasPermission(authContext.role, "leads:create");
  const canAssign = hasPermission(authContext.role, "leads:assign");
  const teamMembers = canCreate
    ? await listActiveCompanyTeamMembers(authContext.companyId)
    : [];

  return (
    <WorkspaceShell workspace={workspace} activeNav="leads">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-5">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            New Inquiry
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Add Solar Lead
          </h1>
        </div>

        <Link
          href="/leads"
          className={buttonClasses({ variant: "secondary", size: "sm" })}
        >
          ← Back to leads
        </Link>
      </div>

      <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
        {!canCreate ? (
          <Alert tone="info" title="Permission required">
            Your role ({workspace.membership.role}) does not include permission to
            create leads.
          </Alert>
        ) : (
          <LeadForm
            mode="create"
            companyBusinessType={workspace.company.businessType}
            teamMembers={teamMembers}
            canAssign={canAssign}
            currentUserId={user.id}
          />
        )}
      </div>
    </WorkspaceShell>
  );
}
