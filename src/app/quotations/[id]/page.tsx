import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { QuotationDetailClient } from "@/components/quotations/QuotationDetailClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import {
  getActiveModuleContext,
  listActiveCompanyTeamMembers,
} from "@/lib/leads/queries";
import { hasAnyPermission } from "@/lib/permissions";
import { authorizeQuotationConversion } from "@/lib/projects/engine";
import {
  getQuotationBuilderBootstrap,
  getQuotationDetail,
} from "@/lib/quotations/queries";

export const metadata: Metadata = {
  title: "Quotation Detail | SWAFFY SOLAR OS",
  description:
    "Review quotation line items, custom charges, GST breakdown, approval workflow, and revision history.",
};

interface QuotationDetailPageProps {
  params: Promise<{ id: string }>;
}

export default async function QuotationDetailPage({
  params,
}: QuotationDetailPageProps) {
  const { id } = await params;
  const user = await requireAuthenticatedUser(`/quotations/${id}`);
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
  const canReadQuotations = hasAnyPermission(authContext.role, [
    "quotations:read_all",
    "quotations:read_assigned",
  ]);

  if (!canReadQuotations) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="quotations">
        <div className="space-y-4">
          <Alert tone="info" title="Quotation access restricted">
            Your role ({workspace.membership.role}) does not include permission
            to view quotations.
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

  const detail = await getQuotationDetail(authContext, id);
  if (!detail) {
    notFound();
  }

  const canConvertToProject = authorizeQuotationConversion({
    actorRole: authContext.role,
    quotationStatus: detail.quotation.status,
    isLatestRevision: detail.quotation.is_latest_revision,
    convertedProjectId: detail.quotation.converted_project_id,
  }).ok;

  const [builderBootstrap, conversionTeamMembers] = await Promise.all([
    detail.canEditDraft
      ? getQuotationBuilderBootstrap(authContext, {
          leadId: detail.quotation.lead_id,
        }).catch(() => null)
      : Promise.resolve(null),
    canConvertToProject
      ? listActiveCompanyTeamMembers(authContext.companyId).catch(() => [])
      : Promise.resolve([]),
  ]);

  return (
    <WorkspaceShell workspace={workspace} activeNav="quotations">
      <QuotationDetailClient
        detail={detail}
        actorRole={authContext.role}
        actorUserId={authContext.userId}
        builderBootstrap={builderBootstrap}
        conversionTeamMembers={conversionTeamMembers}
      />
    </WorkspaceShell>
  );
}
