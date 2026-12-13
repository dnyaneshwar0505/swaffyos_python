import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { QuotationBuilderClient } from "@/components/quotations/QuotationBuilderClient";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { getQuotationBuilderBootstrap } from "@/lib/quotations/queries";

export const metadata: Metadata = {
  title: "New Quotation | SWAFFY SOLAR OS",
  description:
    "Create a residential or commercial solar proposal from CRM leads, site surveys, calculations, and company catalogue items.",
};

interface NewQuotationPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function NewQuotationPage({
  searchParams,
}: NewQuotationPageProps) {
  const user = await requireAuthenticatedUser("/quotations/new");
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
  const canDraft = hasPermission(authContext.role, "quotations:draft");

  if (!canDraft) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="quotations">
        <div className="space-y-4">
          <Alert tone="info" title="Quotation creation restricted">
            Your role ({workspace.membership.role}) cannot create draft
            quotations. Only roles with{" "}
            <code className="font-mono text-xs">quotations:draft</code> can
            author proposals.
          </Alert>
          <Link
            href="/quotations"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to quotations
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const params = await searchParams;
  const leadId = typeof params.leadId === "string" ? params.leadId : null;
  const surveyId = typeof params.surveyId === "string" ? params.surveyId : null;
  const calculationId =
    typeof params.calculationId === "string" ? params.calculationId : null;

  const bootstrap = await getQuotationBuilderBootstrap(authContext, {
    leadId,
    surveyId,
    calculationId,
  });

  return (
    <WorkspaceShell workspace={workspace} activeNav="quotations">
      <div className="mb-6 flex flex-col gap-3 border-b border-slate-200 pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2 text-xs text-slate-500">
            <Link href="/quotations" className="hover:text-slate-900">
              Quotations
            </Link>
            <span>/</span>
            <span>New Draft</span>
          </div>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Create Solar Quotation
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Link a customer lead, site survey, calculation assessment, and company products. Totals are authoritatively computed on the server.
          </p>
        </div>
        <Link
          href="/quotations"
          className={buttonClasses({ variant: "secondary", size: "sm" })}
        >
          Back to Quotations
        </Link>
      </div>

      {bootstrap.migrationPending ? (
        <Alert
          tone="warning"
          title="Quotations database migration pending"
        >
          Quotation creation requires migrations{" "}
          <code className="font-mono text-xs">
            20261209000012_quotations_core.sql
          </code>{" "}
          and{" "}
          <code className="font-mono text-xs">
            20261210000013_quotation_atomic_write_functions.sql
          </code>{" "}
          to be deployed in Supabase.
        </Alert>
      ) : bootstrap.leads.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
          <h2 className="text-base font-semibold text-slate-900">
            Create a customer lead first
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">
            Every quotation must be linked to an active company lead so customer contact details and CRM activity stay synchronized.
          </p>
          <div className="mt-5 flex justify-center gap-3">
            <Link
              href="/leads/new"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Create Lead
            </Link>
            <Link
              href="/quotations"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Back to Quotations
            </Link>
          </div>
        </div>
      ) : (
        <QuotationBuilderClient bootstrap={bootstrap} />
      )}
    </WorkspaceShell>
  );
}
