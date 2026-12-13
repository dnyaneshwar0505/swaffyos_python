import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { SurveysClientWorkspace } from "@/components/surveys/SurveysClientWorkspace";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext, listCompanySurveys } from "@/lib/leads/queries";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { SURVEY_STATUSES } from "@/schemas/leads";
import type { SiteSurveyStatus } from "@/types/database";

export const metadata: Metadata = {
  title: "Site Surveys | SWAFFY SOLAR OS",
  description: "Schedule and track solar rooftop & commercial site surveys.",
};

interface SurveysPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function SurveysPage({ searchParams }: SurveysPageProps) {
  const user = await requireAuthenticatedUser("/surveys");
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
  const canReadSurveys = hasAnyPermission(authContext.role, [
    "surveys:read_all",
    "surveys:read_assigned",
  ]);
  const canCreateSurveys = hasPermission(authContext.role, "surveys:submit");
  const canApproveSurveys = hasPermission(authContext.role, "surveys:approve");
  const isCompanyAdmin =
    authContext.role === "owner" || authContext.role === "company_admin";

  const params = await searchParams;
  const query = typeof params.q === "string" ? params.q : "";
  const status = (
    typeof params.status === "string" ? params.status : "all"
  ) as SiteSurveyStatus | "all";
  const surveyorId =
    typeof params.surveyor === "string" ? params.surveyor : "all";

  const data = canReadSurveys
    ? await listCompanySurveys(authContext, { query, status, surveyorId })
    : {
        surveys: [],
        leadsForSelect: [],
        teamMembers: [],
        migrationPending: false,
      };

  const hasActiveFilters = Boolean(
    query || status !== "all" || surveyorId !== "all"
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="surveys">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Field Engineering
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Site Surveys
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            Coordinate field visits, roof measurements, DISCOM connection checks,
            and sanctioned load details.
          </p>
        </div>

        <Link
          href="/leads"
          className={buttonClasses({ variant: "secondary", size: "sm" })}
        >
          View leads
        </Link>
      </div>

      {!canReadSurveys ? (
        <Alert tone="info" title="Restricted section" className="mt-6">
          Your role ({workspace.membership.role}) does not include site survey
          permissions.
        </Alert>
      ) : data.migrationPending ? (
        <Alert
          tone="warning"
          title="Migration 0008 deployment required"
          className="mt-6"
        >
          Apply{" "}
          <code className="font-mono text-xs">
            supabase/migrations/20261208000008_leads_and_site_surveys.sql
          </code>{" "}
          to Supabase before scheduling or updating site surveys.
        </Alert>
      ) : (
        <div className="mt-6 space-y-5">
          <form
            method="GET"
            action="/surveys"
            className="rounded-xl border border-slate-200 bg-white p-4"
          >
            <div className="grid gap-3 sm:grid-cols-4">
              <div className="sm:col-span-2">
                <label
                  htmlFor="surveys-search"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Search
                </label>
                <input
                  id="surveys-search"
                  name="q"
                  type="search"
                  defaultValue={query}
                  placeholder="Customer, site address, DISCOM..."
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="surveys-filter-status"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Status
                </label>
                <select
                  id="surveys-filter-status"
                  name="status"
                  defaultValue={status}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All statuses</option>
                  {SURVEY_STATUSES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="surveys-filter-surveyor"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Surveyor
                </label>
                <select
                  id="surveys-filter-surveyor"
                  name="surveyor"
                  defaultValue={surveyorId}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All surveyors</option>
                  <option value="unassigned">Unassigned</option>
                  {data.teamMembers.map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.fullName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="mt-3 flex justify-end gap-2 border-t border-slate-100 pt-3">
              {hasActiveFilters ? (
                <Link
                  href="/surveys"
                  className={buttonClasses({ variant: "ghost", size: "sm" })}
                >
                  Clear filters
                </Link>
              ) : null}
              <button
                type="submit"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Apply filters
              </button>
            </div>
          </form>

          <SurveysClientWorkspace
            surveys={data.surveys}
            leadsForSelect={data.leadsForSelect}
            teamMembers={data.teamMembers}
            canCreateSurveys={canCreateSurveys}
            canSubmitSurveys={canCreateSurveys}
            canApproveSurveys={canApproveSurveys}
            isCompanyAdmin={isCompanyAdmin}
            currentUserId={user.id}
          />
        </div>
      )}
    </WorkspaceShell>
  );
}
