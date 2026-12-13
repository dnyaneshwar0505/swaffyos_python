import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import {
  LeadStatusBadge,
  ProjectStatusBadge,
  QuotationStatusBadge,
  SurveyStatusBadge,
} from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getWorkspaceExecutiveDashboard } from "@/lib/dashboard/queries";
import { ROLE_DEFINITIONS } from "@/lib/permissions/roles";
import { formatQuotationCurrency } from "@/lib/quotations/presentation";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import { formatWorkspaceSegmentBadge } from "@/lib/workspace/branding";
import { getWorkspaceBootstrapState } from "@/lib/workspace/queries";
import { formatRequirementType } from "@/schemas/leads";

export const metadata: Metadata = {
  title: "Dashboard | SWAFFY SOLAR OS",
  description:
    "Executive overview of solar leads, site surveys, proposals, and company readiness.",
};

export default async function WorkspacePage() {
  const user = await requireAuthenticatedUser("/workspace");
  const bootstrap = await getWorkspaceBootstrapState(user);

  if (bootstrap.status === "needs_onboarding") {
    redirect(ONBOARDING_PATH);
  }

  if (bootstrap.status === "error") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <Alert tone="error" title="Unable to load company workspace">
          {bootstrap.message}
        </Alert>
      </main>
    );
  }

  const { workspace } = bootstrap;
  const authContext = {
    userId: user.id,
    companyId: workspace.company.id,
    role: workspace.membership.role,
    status: "active" as const,
  };

  const dashboard = await getWorkspaceExecutiveDashboard({
    workspace,
    authContext,
  });

  const { leadsAndSurveys, quotations, projects, setupChecklist, quickActions } =
    dashboard;
  const { metrics, recentLeads, upcomingSurveys, attentionLeads } =
    leadsAndSurveys;
  const roleLabel =
    ROLE_DEFINITIONS[workspace.membership.role]?.label ??
    workspace.membership.role;
  const segmentBadge = formatWorkspaceSegmentBadge(
    workspace.company.businessType
  );

  const hasAnyQuickAction =
    quickActions.canCreateLead ||
    quickActions.canScheduleSurvey ||
    quickActions.canUseCalculator ||
    quickActions.canDraftQuotation;

  const hasAttentionItems =
    attentionLeads.length > 0 ||
    upcomingSurveys.length > 0 ||
    (quotations.status === "ready" && quotations.actionableQuotations.length > 0);

  return (
    <WorkspaceShell workspace={workspace} activeNav="workspace">
      {/* A. Executive Header + Permission-Gated Quick Actions */}
      <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-6 lg:flex-row lg:items-end lg:justify-between">
        <div className="space-y-1.5">
          <p className="swaffy-kicker">
            {segmentBadge} Executive Overview
          </p>
          <h1 className="text-2xl font-semibold tracking-tight text-[#1A1D1B] sm:text-[1.75rem]">
            Welcome back, {workspace.profile.fullName}
          </h1>
          <p className="text-sm text-[#6B706B]">
            <span className="font-medium text-[#1A1D1B]">
              {workspace.company.name}
            </span>{" "}
            · {roleLabel} · {workspace.settings.currencyCode} ·{" "}
            {workspace.settings.timezone}
          </p>
        </div>

        {hasAnyQuickAction ? (
          <div
            aria-label="Quick actions"
            className="flex flex-wrap items-center gap-2"
          >
            {quickActions.canUseCalculator ? (
              <Link
                href="/calculator"
                className={buttonClasses({ variant: "outline", size: "sm" })}
              >
                Open calculator
              </Link>
            ) : null}
            {quickActions.canScheduleSurvey ? (
              <Link
                href="/surveys"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Schedule survey
              </Link>
            ) : null}
            {quickActions.canDraftQuotation ? (
              <Link
                href="/quotations/new"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Create quotation
              </Link>
            ) : null}
            {quickActions.canCreateLead ? (
              <Link
                href="/leads/new"
                className={buttonClasses({ variant: "primary", size: "sm" })}
              >
                Add lead
              </Link>
            ) : null}
          </div>
        ) : null}
      </header>

      {leadsAndSurveys.migrationPending ? (
        <Alert
          tone="warning"
          title="Leads & Site Surveys tables not deployed yet"
          className="mt-6"
        >
          Apply{" "}
          <code className="font-mono text-xs">
            20261208000008_leads_and_site_surveys.sql
          </code>{" "}
          in Supabase to activate live lead and site survey tracking.
        </Alert>
      ) : null}

      {leadsAndSurveys.errorMessage ? (
        <Alert tone="error" title="Pipeline query error" className="mt-6">
          {leadsAndSurveys.errorMessage}
        </Alert>
      ) : null}

      {quotations.status === "error" ? (
        <Alert tone="error" title="Quotation summary unavailable" className="mt-4">
          {quotations.message}
        </Alert>
      ) : null}

      {/* B. Four Balanced KPI Summary Areas */}
      <section
        aria-label="Executive pipeline KPIs"
        className="mt-6 grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
      >
        {/* KPI 1: Active Leads */}
        <div className="swaffy-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
              Active Leads
            </p>
            <span className="h-2 w-2 rounded-full bg-[#164E33]" aria-hidden="true" />
          </div>
          {!leadsAndSurveys.canReadLeads ? (
            <p className="mt-3 text-xs text-[#6B706B]">
              Not visible for {roleLabel} role.
            </p>
          ) : (
            <>
              <div className="mt-3 flex items-baseline gap-2.5">
                <p className="text-3xl font-semibold tracking-tight text-[#1A1D1B] tabular-nums">
                  {metrics.activeLeads}
                </p>
                <span className="text-xs text-[#6B706B] tabular-nums">
                  of {metrics.totalLeads} total
                </span>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                <span className="tabular-nums">
                  {metrics.newLeads} new · {metrics.wonLeads} won ({metrics.conversionRatePct}%)
                </span>
                <Link
                  href="/leads"
                  className="font-medium text-[#164E33] hover:text-[#14532D]"
                >
                  Open →
                </Link>
              </div>
            </>
          )}
        </div>

        {/* KPI 2: Pending Site Surveys */}
        <div className="swaffy-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
              Pending Site Surveys
            </p>
            <span className="h-2 w-2 rounded-full bg-[#D97706]" aria-hidden="true" />
          </div>
          {!leadsAndSurveys.canReadSurveys ? (
            <p className="mt-3 text-xs text-[#6B706B]">
              Not visible for {roleLabel} role.
            </p>
          ) : (
            <>
              <div className="mt-3 flex items-baseline gap-2.5">
                <p className="text-3xl font-semibold tracking-tight text-[#1A1D1B] tabular-nums">
                  {metrics.surveysScheduled}
                </p>
                <span className="text-xs text-[#6B706B]">
                  scheduled / in progress
                </span>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                <span className="tabular-nums">
                  {metrics.followUpsDue} lead follow-ups due
                </span>
                <Link
                  href="/surveys?status=scheduled"
                  className="font-medium text-[#164E33] hover:text-[#14532D]"
                >
                  Schedule →
                </Link>
              </div>
            </>
          )}
        </div>

        {/* KPI 3: Open / Sent Quotations */}
        <div className="swaffy-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
              Open / Sent Quotations
            </p>
            <span className="h-2 w-2 rounded-full bg-[#D97706]" aria-hidden="true" />
          </div>
          {quotations.status === "forbidden" ? (
            <p className="mt-3 text-xs text-[#6B706B]">
              Not visible for {roleLabel} role.
            </p>
          ) : quotations.status === "migration_pending" ? (
            <>
              <p className="mt-3 text-sm font-semibold text-[#1A1D1B]">
                Pending database sync
              </p>
              <p className="mt-2 border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                Deploy quotation migrations 0012–0014 to display live proposal values.
              </p>
            </>
          ) : quotations.status === "error" ? (
            <p className="mt-3 text-xs text-rose-700">
              Could not load quotation metrics.
            </p>
          ) : (
            <>
              <div className="mt-3">
                <p className="text-2xl font-semibold tracking-tight text-[#1A1D1B] tabular-nums sm:text-[1.65rem]">
                  {quotations.metrics.openCount > 0
                    ? formatQuotationCurrency(quotations.metrics.openValueInr)
                    : "No open proposals"}
                </p>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                <span className="tabular-nums">
                  {quotations.metrics.sentCount} sent · {quotations.metrics.openCount} open
                </span>
                <Link
                  href="/quotations"
                  className="font-medium text-[#164E33] hover:text-[#14532D]"
                >
                  Review →
                </Link>
              </div>
            </>
          )}
        </div>

        {/* KPI 4: Accepted Quotations */}
        <div className="swaffy-surface flex flex-col justify-between p-5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
              Accepted Quotations
            </p>
            <span className="h-2 w-2 rounded-full bg-[#164E33]" aria-hidden="true" />
          </div>
          {quotations.status === "forbidden" ? (
            <p className="mt-3 text-xs text-[#6B706B]">
              Not visible for {roleLabel} role.
            </p>
          ) : quotations.status === "migration_pending" ? (
            <>
              <p className="mt-3 text-sm font-semibold text-[#1A1D1B]">
                Pending database sync
              </p>
              <p className="mt-2 border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                Deploy quotation migrations 0012–0014 to display accepted quotation totals.
              </p>
            </>
          ) : quotations.status === "error" ? (
            <p className="mt-3 text-xs text-rose-700">
              Could not load quotation metrics.
            </p>
          ) : (
            <>
              <div className="mt-3 flex items-baseline gap-2.5">
                <p className="text-3xl font-semibold tracking-tight text-[#164E33] tabular-nums">
                  {quotations.metrics.acceptedCount}
                </p>
                <span className="text-xs text-[#6B706B] tabular-nums">
                  {quotations.metrics.acceptedCount > 0
                    ? formatQuotationCurrency(quotations.metrics.acceptedValueInr)
                    : "accepted"}
                </span>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-[#E4E0D6] pt-3 text-xs text-[#6B706B]">
                <span>
                  {quotations.metrics.acceptedCount > 0
                    ? "Customer-accepted proposals"
                    : "No accepted quotations yet"}
                </span>
                <Link
                  href="/quotations?status=accepted"
                  className="font-medium text-[#164E33] hover:text-[#14532D]"
                >
                  View →
                </Link>
              </div>
            </>
          )}
        </div>
      </section>

      {/* B2. Active EPC Projects Overview (only shown when projects schema is deployed & permitted) */}
      {projects.status === "ready" ? (
        <section
          aria-label="Active EPC projects overview"
          className="swaffy-surface mt-6 p-5"
        >
          <div className="flex flex-col gap-3 border-b border-[#E4E0D6] pb-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="swaffy-kicker">Execution &amp; EPC</p>
              <h2 className="mt-0.5 text-sm font-semibold text-[#1A1D1B]">
                Active Projects ({projects.metrics.activeCount} active ·{" "}
                {projects.metrics.completedCount} completed)
              </h2>
              <p className="text-xs text-[#6B706B] tabular-nums">
                {projects.metrics.activeCapacityKw > 0
                  ? `${projects.metrics.activeCapacityKw} kW currently in execution`
                  : "Converted installations tracked separately from accepted quotations"}
                {projects.metrics.onHoldCount > 0
                  ? ` · ${projects.metrics.onHoldCount} on hold`
                  : ""}
              </p>
            </div>
            <Link
              href="/projects"
              className="text-xs font-medium text-[#164E33] hover:text-[#14532D]"
            >
              Open Projects Workspace →
            </Link>
          </div>

          {projects.recentProjects.length === 0 ? (
            <p className="pt-4 text-xs text-[#6B706B]">
              No EPC projects created yet. Convert an accepted quotation to begin stage tracking.
            </p>
          ) : (
            <ul className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {projects.recentProjects.map((project) => {
                const roundedPct = Math.max(
                  0,
                  Math.min(100, Math.round(project.progressPct))
                );
                return (
                  <li key={project.id}>
                    <Link
                      href={`/projects/${project.id}`}
                      className="flex h-full flex-col justify-between rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 transition hover:border-[#C8C2B4]"
                    >
                      <div>
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-[#164E33]">
                            {project.projectNumber}
                          </span>
                          <ProjectStatusBadge status={project.status} />
                        </div>
                        <p className="mt-1.5 truncate text-sm font-medium text-[#1A1D1B]">
                          {project.projectName}
                        </p>
                        <p className="mt-0.5 truncate text-xs text-[#6B706B]">
                          {project.customerName}
                          {project.systemCapacityKw !== null
                            ? ` · ${project.systemCapacityKw} kW`
                            : ""}
                        </p>
                      </div>
                      <div className="mt-3 space-y-1">
                        <div className="flex items-center justify-between text-[11px] text-[#353A36] tabular-nums">
                          <span className="truncate">{project.currentStageLabel}</span>
                          <span className="font-semibold">{roundedPct}%</span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#E4E0D6]">
                          <div
                            className="h-full rounded-full bg-[#164E33]"
                            style={{ width: `${roundedPct}%` }}
                          />
                        </div>
                      </div>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      ) : null}

      {/* C. Compact Company Setup Readiness Checklist (Authorized Admins Only) */}
      {setupChecklist.visible ? (
        <section
          aria-label="Company setup readiness"
          className="mt-6 rounded-xl border border-[#E4E0D6] bg-[#F5F2EB] p-4 sm:p-5"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-[#1A1D1B]">
                Workspace Setup Readiness ({setupChecklist.completedCount}/
                {setupChecklist.items.length} complete)
              </p>
              <p className="mt-0.5 text-xs text-[#6B706B]">
                Complete company branding and quotation settings before sending customer proposals.
              </p>
            </div>
            <Link
              href="/settings/quotations"
              className={buttonClasses({ variant: "outline", size: "sm" })}
            >
              Configure settings
            </Link>
          </div>

          <ul className="mt-3.5 grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {setupChecklist.items.map((item) => (
              <li key={item.id}>
                <Link
                  href={item.href}
                  className="flex h-full items-start gap-2.5 rounded-lg border border-[#E4E0D6] bg-white px-3 py-2.5 transition-colors hover:border-[#C8C2B4]"
                >
                  <span
                    aria-hidden="true"
                    className={
                      item.completed
                        ? "mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#164E33] text-[10px] font-bold text-white"
                        : "mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber-500 bg-[#FEF6E6] text-[10px] font-bold text-[#8A4B08]"
                    }
                  >
                    {item.completed ? "✓" : "!"}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-[#1A1D1B]">
                      {item.label}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-[#6B706B]">
                      {item.detail}
                    </span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* D. Operational Two-Column Overview */}
      {!leadsAndSurveys.migrationPending &&
      leadsAndSurveys.canReadLeads &&
      metrics.totalLeads === 0 &&
      (quotations.status !== "ready" || quotations.metrics.totalLatestCount === 0) &&
      (projects.status !== "ready" || projects.metrics.totalCount === 0) ? (
        <section className="mt-6 rounded-xl border border-dashed border-[#D4CFC3] bg-white p-8 text-center">
          <p className="swaffy-kicker">Getting Started</p>
          <h2 className="mt-1.5 text-lg font-semibold text-[#1A1D1B]">
            Start tracking solar projects in {workspace.company.name}
          </h2>
          <p className="mx-auto mt-1.5 max-w-lg text-sm text-[#6B706B]">
            Capture your first residential or commercial lead, run a solar
            generation &amp; ROI estimate, or configure your equipment catalogue.
          </p>
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            {quickActions.canCreateLead ? (
              <Link
                href="/leads/new"
                className={buttonClasses({ variant: "primary", size: "md" })}
              >
                Add first lead
              </Link>
            ) : null}
            {quickActions.canUseCalculator ? (
              <Link
                href="/calculator"
                className={buttonClasses({ variant: "outline", size: "md" })}
              >
                Open Solar Calculator
              </Link>
            ) : null}
          </div>
        </section>
      ) : (
        <div className="mt-6 grid gap-6 lg:grid-cols-12">
          {/* Left Column: Actions Requiring Attention */}
          <section
            aria-label="Actions requiring attention"
            className="swaffy-surface flex flex-col p-5 lg:col-span-6"
          >
            <div className="flex items-center justify-between border-b border-[#E4E0D6] pb-3.5">
              <div>
                <h2 className="text-sm font-semibold text-[#1A1D1B]">
                  Actions Requiring Attention
                </h2>
                <p className="text-xs text-[#6B706B]">
                  Due follow-ups, scheduled site visits, and pending proposals
                </p>
              </div>
              {metrics.followUpsDue > 0 ? (
                <Link
                  href="/leads?due=1"
                  className="rounded-md border border-amber-300 bg-[#FEF6E6] px-2 py-0.5 text-[11px] font-medium text-[#8A4B08] tabular-nums"
                >
                  {metrics.followUpsDue} due
                </Link>
              ) : null}
            </div>

            {!hasAttentionItems ? (
              <div className="flex flex-1 flex-col items-center justify-center py-10 text-center">
                <p className="text-sm font-medium text-[#1A1D1B]">
                  No urgent operational tasks pending
                </p>
                <p className="mt-1 text-xs text-[#6B706B]">
                  Follow-ups, scheduled surveys, and pending reviews will appear here.
                </p>
              </div>
            ) : (
              <div className="mt-3 space-y-4">
                {attentionLeads.length > 0 ? (
                  <div>
                    <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
                      Leads &amp; Follow-Ups
                    </p>
                    <ul className="divide-y divide-[#EFECE4]">
                      {attentionLeads.map((lead) => (
                        <li key={lead.id} className="py-2.5">
                          <Link
                            href={`/leads/${lead.id}`}
                            className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 -mx-2 hover:bg-[#FAF9F5]"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-[#1A1D1B]">
                                {lead.customerName}
                              </p>
                              <p className="mt-0.5 text-xs text-[#6B706B]">
                                {lead.reason === "follow_up_due"
                                  ? `Follow-up due${lead.followUpAt ? ` · ${formatDisplayDateTime(lead.followUpAt)}` : ""}`
                                  : "New inquiry awaiting qualification"}
                                {lead.city ? ` · ${lead.city}` : ""}
                              </p>
                            </div>
                            <LeadStatusBadge status={lead.status} />
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {upcomingSurveys.length > 0 ? (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
                        Scheduled Site Surveys
                      </p>
                      <Link
                        href="/surveys"
                        className="text-xs font-medium text-[#164E33] hover:text-[#14532D]"
                      >
                        All surveys →
                      </Link>
                    </div>
                    <ul className="divide-y divide-[#EFECE4]">
                      {upcomingSurveys.map((survey) => (
                        <li key={survey.id} className="py-2.5">
                          <Link
                            href={`/leads/${survey.lead_id}`}
                            className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 -mx-2 hover:bg-[#FAF9F5]"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-[#1A1D1B]">
                                {survey.customerName}
                              </p>
                              <p className="mt-0.5 truncate text-xs text-[#6B706B]">
                                {formatDisplayDateTime(survey.scheduled_for)}
                                {survey.surveyorName
                                  ? ` · ${survey.surveyorName}`
                                  : ""}
                              </p>
                            </div>
                            <SurveyStatusBadge status={survey.status} />
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {quotations.status === "ready" &&
                quotations.actionableQuotations.length > 0 ? (
                  <div>
                    <div className="mb-1.5 flex items-center justify-between">
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
                        Proposals Awaiting Review / Send
                      </p>
                      <Link
                        href="/quotations"
                        className="text-xs font-medium text-[#164E33] hover:text-[#14532D]"
                      >
                        All proposals →
                      </Link>
                    </div>
                    <ul className="divide-y divide-[#EFECE4]">
                      {quotations.actionableQuotations.map((q) => (
                        <li key={q.id} className="py-2.5">
                          <Link
                            href={`/quotations/${q.id}`}
                            className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 -mx-2 hover:bg-[#FAF9F5]"
                          >
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-[#1A1D1B]">
                                {q.quotationNumber} · {q.customerName}
                              </p>
                              <p className="mt-0.5 text-xs text-[#6B706B] tabular-nums">
                                {formatQuotationCurrency(q.grandTotalInr)}
                              </p>
                            </div>
                            <QuotationStatusBadge status={q.status} />
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            )}
          </section>

          {/* Right Column: Recent Leads & Recent Quotations */}
          <div className="space-y-6 lg:col-span-6">
            {leadsAndSurveys.canReadLeads ? (
              <section
                aria-label="Recent leads"
                className="swaffy-surface p-5"
              >
                <div className="flex items-center justify-between border-b border-[#E4E0D6] pb-3.5">
                  <h2 className="text-sm font-semibold text-[#1A1D1B]">
                    Recent Leads
                  </h2>
                  <Link
                    href="/leads"
                    className="text-xs font-medium text-[#164E33] hover:text-[#14532D]"
                  >
                    View all →
                  </Link>
                </div>

                {recentLeads.length === 0 ? (
                  <p className="py-6 text-xs text-[#6B706B]">
                    No leads recorded yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#EFECE4]">
                    {recentLeads.map((lead) => (
                      <li key={lead.id} className="py-2.5">
                        <Link
                          href={`/leads/${lead.id}`}
                          className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 -mx-2 hover:bg-[#FAF9F5]"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-[#1A1D1B]">
                              {lead.customer_name}
                            </p>
                            <p className="mt-0.5 text-xs text-[#6B706B]">
                              {formatRequirementType(lead.requirement_type)}
                              {lead.expected_capacity_kw !== null
                                ? ` · ${lead.expected_capacity_kw} kW`
                                : ""}
                              {lead.city ? ` · ${lead.city}` : ""}
                            </p>
                          </div>
                          <LeadStatusBadge status={lead.status} />
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ) : null}

            {quotations.status === "ready" ? (
              <section
                aria-label="Recent quotations"
                className="swaffy-surface p-5"
              >
                <div className="flex items-center justify-between border-b border-[#E4E0D6] pb-3.5">
                  <h2 className="text-sm font-semibold text-[#1A1D1B]">
                    Recent Quotations
                  </h2>
                  <Link
                    href="/quotations"
                    className="text-xs font-medium text-[#164E33] hover:text-[#14532D]"
                  >
                    View all →
                  </Link>
                </div>

                {quotations.recentQuotations.length === 0 ? (
                  <p className="py-6 text-xs text-[#6B706B]">
                    No quotations created yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-[#EFECE4]">
                    {quotations.recentQuotations.map((quote) => (
                      <li key={quote.id} className="py-2.5">
                        <Link
                          href={`/quotations/${quote.id}`}
                          className="flex items-center justify-between gap-3 rounded-lg px-2 py-1 -mx-2 hover:bg-[#FAF9F5]"
                        >
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-[#1A1D1B]">
                              {quote.quotationNumber} · {quote.customerName}
                            </p>
                            <p className="mt-0.5 truncate text-xs text-[#6B706B] tabular-nums">
                              {quote.title} ·{" "}
                              {formatQuotationCurrency(quote.grandTotalInr)}
                            </p>
                          </div>
                          <QuotationStatusBadge status={quote.status} />
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ) : null}
          </div>
        </div>
      )}
    </WorkspaceShell>
  );
}
