import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { QuotationSettingsClient } from "@/components/settings/QuotationSettingsClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission } from "@/lib/permissions";
import { ROLE_DEFINITIONS } from "@/lib/permissions/roles";
import {
  canViewQuotationSettings,
  getCompanyQuotationSettings,
} from "@/lib/quotations/settingsQueries";

export const metadata: Metadata = {
  title: "Quotation & Business Settings | SWAFFY SOLAR OS",
  description:
    "Configure company legal identity, banking details, and default quotation terms.",
};

export default async function QuotationSettingsPage() {
  const user = await requireAuthenticatedUser("/settings/quotations");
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
  const roleLabel =
    ROLE_DEFINITIONS[workspace.membership.role]?.label ??
    workspace.membership.role;

  if (!canViewQuotationSettings(authContext.role)) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="settings">
        <div className="space-y-4">
          <Alert tone="info" title="Quotation settings access restricted">
            Your role ({roleLabel}) does not include permissions to view or
            configure company business profile or quotation settings. Contact a
            company owner or admin for access.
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

  const settingsData = await getCompanyQuotationSettings(authContext);
  const availableSegments = resolveAvailableSegments(
    workspace.company.businessType
  );
  const canViewCalculatorSettings = hasAnyPermission(authContext.role, [
    "calculator:use",
    "calculator:configure",
  ]);

  return (
    <WorkspaceShell workspace={workspace} activeNav="settings">
      {settingsData.migrationPending ? (
        <Alert tone="warning" className="mb-6" title="Database update pending">
          Company business and financial profile tables require database
          migration 0011 to be applied before saving legal or banking details.
        </Alert>
      ) : null}

      <QuotationSettingsClient
        companyName={workspace.company.name}
        roleLabel={roleLabel}
        availableSegments={availableSegments}
        canViewCalculatorSettings={canViewCalculatorSettings}
        canConfigure={settingsData.canConfigure}
        canViewBankDetails={settingsData.canViewBankDetails}
        businessProfile={settingsData.businessProfile}
        bankDetails={settingsData.bankDetails}
        quotationDefaults={settingsData.quotationDefaults}
      />
    </WorkspaceShell>
  );
}
