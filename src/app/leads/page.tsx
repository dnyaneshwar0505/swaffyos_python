import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { LeadStatusBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext, listCompanyLeads } from "@/lib/leads/queries";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import {
  formatDisplayDateTime,
  isFollowUpDue,
} from "@/lib/utils/dates";
import {
  LEAD_REQUIREMENT_TYPES,
  LEAD_SOURCES,
  LEAD_STATUSES,
  formatLeadSource,
  formatRequirementType,
} from "@/schemas/leads";
import type { LeadRequirementType, LeadSource, LeadStatus } from "@/types/database";

export const metadata: Metadata = {
  title: "Leads | SWAFFY SOLAR OS",
  description: "Manage residential and commercial solar leads.",
};

interface LeadsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function LeadsPage({ searchParams }: LeadsPageProps) {
  const user = await requireAuthenticatedUser("/leads");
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
  const canReadLeads = hasAnyPermission(authContext.role, [
    "leads:read_all",
    "leads:read_assigned",
  ]);
  const canCreateLeads = hasPermission(authContext.role, "leads:create");

  const params = await searchParams;
  const query = typeof params.q === "string" ? params.q : "";
  const status = (
    typeof params.status === "string" ? params.status : "all"
  ) as LeadStatus | "all";
  const requirement = (
    typeof params.requirement === "string" ? params.requirement : "all"
  ) as LeadRequirementType | "all";
  const source = (
    typeof params.source === "string" ? params.source : "all"
  ) as LeadSource | "all";
  const assignedTo =
    typeof params.assigned === "string" ? params.assigned : "all";
  const dueOnly = params.due === "1";

  const { leads, teamMembers, metrics, migrationPending } = canReadLeads
    ? await listCompanyLeads(authContext, {
        query,
        status,
        requirement,
        source,
        assignedTo,
        dueOnly,
      })
    : {
        leads: [],
        teamMembers: [],
        metrics: {
          totalLeads: 0,
          newLeads: 0,
          qualifiedLeads: 0,
          surveysScheduled: 0,
          followUpsDue: 0,
          wonLeads: 0,
          lostLeads: 0,
          conversionRatePct: 0,
        },
        migrationPending: false,
      };

  const hasActiveFilters = Boolean(
    query ||
      status !== "all" ||
      requirement !== "all" ||
      source !== "all" ||
      assignedTo !== "all" ||
      dueOnly
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="leads">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Sales Pipeline
          </p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-slate-900">
            Solar Leads
          </h1>
          <p className="mt-1 text-xs text-slate-500">
            {metrics.totalLeads} total · {metrics.newLeads} new ·{" "}
            {metrics.followUpsDue} follow-ups due · {metrics.wonLeads} won
          </p>
        </div>

        {canCreateLeads && !migrationPending ? (
          <Link
            href="/leads/new"
            className={buttonClasses({ variant: "primary", size: "md" })}
          >
            Add lead
          </Link>
        ) : null}
      </div>

      {!canReadLeads ? (
        <Alert tone="info" title="Restricted section" className="mt-6">
          Your role ({workspace.membership.role}) does not include lead pipeline
          permissions.
        </Alert>
      ) : migrationPending ? (
        <Alert
          tone="warning"
          title="Migration 0008 deployment required"
          className="mt-6"
        >
          Apply{" "}
          <code className="font-mono text-xs">
            supabase/migrations/20261208000008_leads_and_site_surveys.sql
          </code>{" "}
          to Supabase before creating or viewing leads.
        </Alert>
      ) : (
        <>
          <form
            method="GET"
            action="/leads"
            className="mt-6 rounded-xl border border-slate-200 bg-white p-4"
          >
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
              <div className="lg:col-span-2">
                <label
                  htmlFor="leads-search"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Search
                </label>
                <input
                  id="leads-search"
                  name="q"
                  type="search"
                  defaultValue={query}
                  placeholder="Name, phone, email, city..."
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div>
                <label
                  htmlFor="leads-filter-status"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Status
                </label>
                <select
                  id="leads-filter-status"
                  name="status"
                  defaultValue={status}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All statuses</option>
                  {LEAD_STATUSES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="leads-filter-requirement"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Segment
                </label>
                <select
                  id="leads-filter-requirement"
                  name="requirement"
                  defaultValue={requirement}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All segments</option>
                  {LEAD_REQUIREMENT_TYPES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="leads-filter-source"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Source
                </label>
                <select
                  id="leads-filter-source"
                  name="source"
                  defaultValue={source}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All sources</option>
                  {LEAD_SOURCES.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label
                  htmlFor="leads-filter-assigned"
                  className="mb-1 block text-xs font-medium text-slate-600"
                >
                  Assignee
                </label>
                <select
                  id="leads-filter-assigned"
                  name="assigned"
                  defaultValue={assignedTo}
                  className="h-9 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-slate-900 focus:border-slate-900 focus:outline-none"
                >
                  <option value="all">All team</option>
                  <option value="unassigned">Unassigned</option>
                  {teamMembers.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.fullName}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700">
                <input
                  type="checkbox"
                  name="due"
                  value="1"
                  defaultChecked={dueOnly}
                  className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                />
                Follow-ups due today or overdue
              </label>

              <div className="flex items-center gap-2">
                {hasActiveFilters ? (
                  <Link
                    href="/leads"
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
            </div>
          </form>

          {leads.length === 0 ? (
            <div className="mt-6 rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
              <p className="text-sm font-semibold text-slate-900">
                {hasActiveFilters
                  ? "No leads match your current filters"
                  : "No leads added yet"}
              </p>
              <p className="mt-1 text-xs text-slate-500">
                {hasActiveFilters
                  ? "Try clearing your search or status filter."
                  : "Add your first solar inquiry to start tracking follow-ups and surveys."}
              </p>
              <div className="mt-4 flex justify-center gap-3">
                {hasActiveFilters ? (
                  <Link
                    href="/leads"
                    className={buttonClasses({
                      variant: "secondary",
                      size: "sm",
                    })}
                  >
                    Reset filters
                  </Link>
                ) : canCreateLeads ? (
                  <Link
                    href="/leads/new"
                    className={buttonClasses({ variant: "primary", size: "sm" })}
                  >
                    Add first lead
                  </Link>
                ) : null}
              </div>
            </div>
          ) : (
            <>
              <div className="mt-6 hidden overflow-x-auto rounded-xl border border-slate-200 bg-white md:block">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium uppercase tracking-wider text-slate-500">
                      <th className="px-4 py-3">Customer</th>
                      <th className="px-4 py-3">Requirement</th>
                      <th className="px-4 py-3">Source</th>
                      <th className="px-4 py-3">Assignee</th>
                      <th className="px-4 py-3">Follow-up</th>
                      <th className="px-4 py-3">Status</th>
                      <th className="px-4 py-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {leads.map((lead) => {
                      const due = isFollowUpDue(lead.follow_up_at, lead.status);
                      return (
                        <tr
                          key={lead.id}
                          className="transition-colors hover:bg-slate-50/70"
                        >
                          <td className="px-4 py-3">
                            <Link
                              href={`/leads/${lead.id}`}
                              className="font-medium text-slate-900 hover:underline"
                            >
                              {lead.customer_name}
                            </Link>
                            <p className="mt-0.5 text-xs text-slate-500">
                              {lead.phone}
                              {lead.city ? ` · ${lead.city}` : ""}
                            </p>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">
                            <p className="font-medium text-slate-900">
                              {formatRequirementType(lead.requirement_type)}
                            </p>
                            <p className="mt-0.5 text-slate-500">
                              {lead.expected_capacity_kw !== null
                                ? `${lead.expected_capacity_kw} kW`
                                : "Size TBD"}
                              {lead.monthly_bill_inr !== null
                                ? ` · ₹${lead.monthly_bill_inr.toLocaleString("en-IN")}/mo`
                                : ""}
                            </p>
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-600">
                            {formatLeadSource(lead.lead_source)}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-700">
                            {lead.assignedName ?? "Unassigned"}
                          </td>
                          <td className="px-4 py-3 text-xs">
                            <span
                              className={
                                due
                                  ? "font-medium text-amber-800"
                                  : "text-slate-600"
                              }
                            >
                              {formatDisplayDateTime(lead.follow_up_at)}
                            </span>
                          </td>
                          <td className="px-4 py-3">
                            <LeadStatusBadge status={lead.status} />
                          </td>
                          <td className="px-4 py-3 text-right">
                            <Link
                              href={`/leads/${lead.id}`}
                              className="text-xs font-medium text-slate-800 hover:underline"
                            >
                              View →
                            </Link>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="mt-5 space-y-3 md:hidden">
                {leads.map((lead) => (
                  <Link
                    key={lead.id}
                    href={`/leads/${lead.id}`}
                    className="block rounded-xl border border-slate-200 bg-white p-4"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-slate-900">
                          {lead.customer_name}
                        </p>
                        <p className="mt-0.5 text-xs text-slate-500">
                          {lead.phone}
                          {lead.city ? ` · ${lead.city}` : ""}
                        </p>
                      </div>
                      <LeadStatusBadge status={lead.status} />
                    </div>
                    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-600">
                      <span>{formatRequirementType(lead.requirement_type)}</span>
                      {lead.expected_capacity_kw !== null ? (
                        <span>{lead.expected_capacity_kw} kW</span>
                      ) : null}
                      <span>{lead.assignedName ?? "Unassigned"}</span>
                    </div>
                  </Link>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </WorkspaceShell>
  );
}
