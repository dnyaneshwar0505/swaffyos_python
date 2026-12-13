import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { SolarCalculatorWorkspace } from "@/components/calculator/SolarCalculatorWorkspace";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { buildCalculatorPrefillFromCrm } from "@/lib/calculator/prefill";
import {
  getCalculatorCrmContext,
  getCompanyCalculatorDefaults,
} from "@/lib/calculator/queries";
import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";

export const metadata: Metadata = {
  title: "Solar Calculator | SWAFFY SOLAR OS",
  description:
    "Residential and commercial solar system sizing, generation, subsidy, and savings calculator.",
};

interface CalculatorPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function CalculatorPage({
  searchParams,
}: CalculatorPageProps) {
  const user = await requireAuthenticatedUser("/calculator");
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
  const canUseCalculator = hasPermission(authContext.role, "calculator:use");
  const canConfigureDefaults = hasPermission(
    authContext.role,
    "calculator:configure"
  );

  if (!canUseCalculator) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="calculator">
        <div className="space-y-4">
          <Alert tone="info" title="Solar Calculator access restricted">
            Your role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">calculator:use</code>{" "}
            permissions. Contact your company owner or admin if you need access.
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

  const params = await searchParams;
  const requestedSegment =
    typeof params.segment === "string" ? params.segment : undefined;
  const requestedLeadId =
    typeof params.leadId === "string" ? params.leadId : undefined;

  const [{ defaults, hasCustomDefaults }, crmContext] = await Promise.all([
    getCompanyCalculatorDefaults(authContext),
    getCalculatorCrmContext(authContext, requestedLeadId),
  ]);

  const availableSegments = resolveAvailableSegments(
    workspace.company.businessType
  );
  const prefill = buildCalculatorPrefillFromCrm({
    companyBusinessType: workspace.company.businessType,
    requestedSegment,
    lead: crmContext.requestedLead,
    surveysForLead: crmContext.surveysForRequestedLead,
    residentialDefaults: defaults.residential,
    commercialDefaults: defaults.commercial,
  });

  return (
    <WorkspaceShell workspace={workspace} activeNav="calculator">
      <SolarCalculatorWorkspace
        availableSegments={availableSegments}
        initialSegment={prefill.resolvedSegment}
        companyDefaults={defaults}
        hasCustomDefaults={hasCustomDefaults}
        canConfigureDefaults={canConfigureDefaults}
        prefill={prefill}
        requestedLeadNotFound={crmContext.requestedLeadNotFound}
        leadOptions={crmContext.leadOptions}
        surveyOptions={crmContext.surveyOptions}
      />
    </WorkspaceShell>
  );
}
