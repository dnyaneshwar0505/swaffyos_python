import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { CalculatorDefaultsSettingsClient } from "@/components/settings/CalculatorDefaultsSettingsClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getCompanyCalculatorDefaults } from "@/lib/calculator/queries";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { ROLE_DEFINITIONS } from "@/lib/permissions/roles";
import { canViewQuotationSettings } from "@/lib/quotations/settingsQueries";

export const metadata: Metadata = {
  title: "Calculator Defaults Settings | SWAFFY SOLAR OS",
  description:
    "Configure company-wide residential and commercial solar calculation defaults.",
};

export default async function CalculatorDefaultsSettingsPage() {
  const user = await requireAuthenticatedUser("/settings/calculator");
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
  const canView = hasAnyPermission(authContext.role, [
    "calculator:configure",
    "calculator:use",
  ]);
  const canConfigure = hasPermission(authContext.role, "calculator:configure");
  const roleLabel =
    ROLE_DEFINITIONS[workspace.membership.role]?.label ??
    workspace.membership.role;

  if (!canView) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="settings">
        <div className="space-y-4">
          <Alert tone="info" title="Calculator settings access restricted">
            Your role ({roleLabel}) does not include permissions to view or
            configure solar calculator defaults. Contact a company owner or admin
            for access.
          </Alert>
          <Link
            href="/workspace"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to dashboard
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const {
    defaults,
    hasCustomResidentialDefaults,
    hasCustomCommercialDefaults,
    migrationPending,
  } = await getCompanyCalculatorDefaults(authContext);

  const availableSegments = resolveAvailableSegments(
    workspace.company.businessType
  );
  const showQuotationSettingsTab = canViewQuotationSettings(authContext.role);

  return (
    <WorkspaceShell workspace={workspace} activeNav="settings">
      {showQuotationSettingsTab ? (
        <nav
          aria-label="Settings sections"
          className="mb-6 flex flex-wrap items-center gap-2"
        >
          <Link
            href="/settings/calculator"
            aria-current="page"
            className="rounded-lg bg-[#164E33] px-3 py-1.5 text-xs font-medium text-white shadow-2xs"
          >
            Solar Calculator Defaults
          </Link>
          <Link
            href="/settings/quotations"
            className="rounded-lg border border-[#E4E0D6] bg-white px-3 py-1.5 text-xs font-medium text-[#353A36] hover:bg-[#F5F2EB] hover:text-[#1A1D1B]"
          >
            Quotation &amp; Business Settings
          </Link>
        </nav>
      ) : null}

      {migrationPending ? (
        <Alert tone="warning" className="mb-6" title="Database update pending">
          Company calculator defaults require database migration 0009 to be
          applied before saving custom values.
        </Alert>
      ) : null}

      <CalculatorDefaultsSettingsClient
        availableSegments={availableSegments}
        companyName={workspace.company.name}
        initialDefaults={defaults}
        hasCustomResidentialDefaults={hasCustomResidentialDefaults}
        hasCustomCommercialDefaults={hasCustomCommercialDefaults}
        canConfigure={canConfigure}
        roleLabel={roleLabel}
      />
    </WorkspaceShell>
  );
}
