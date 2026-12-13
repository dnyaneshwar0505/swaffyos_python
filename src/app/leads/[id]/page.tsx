import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import {
  LeadEditPanel,
  LeadSurveysSection,
} from "@/components/leads/LeadDetailClientPanels";
import { LeadNoteForm } from "@/components/leads/LeadNoteForm";
import { LeadQuotationsSection } from "@/components/leads/LeadQuotationsSection";
import { LeadSolarAssessmentsSection } from "@/components/leads/LeadSolarAssessmentsSection";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { LeadStatusBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { hasAnyPermission } from "@/lib/permissions";
import { getActiveModuleContext, getCompanyLeadDetail } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { resolveLeadQuotationPrefillHref } from "@/lib/quotations/presentation";
import {
  formatDisplayDateTime,
  isFollowUpDue,
} from "@/lib/utils/dates";
import {
  formatCustomerType,
  formatLeadSource,
  formatRequirementType,
} from "@/schemas/leads";

export const metadata: Metadata = {
  title: "Lead Detail | SWAFFY SOLAR OS",
  description: "Lead details, site surveys, follow-ups, and activity history.",
};

interface LeadDetailPageProps {
  params: Promise<{ id: string }>;
}

export default async function LeadDetailPage({ params }: LeadDetailPageProps) {
  const { id } = await params;
  const user = await requireAuthenticatedUser(`/leads/${id}`);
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
  const detail = await getCompanyLeadDetail(authContext, id);

  if (!detail) {
    notFound();
  }

  const {
    lead,
    activities,
    surveys,
    solarCalculations,
    quotations,
    teamMembers,
    capabilities,
  } = detail;
  const assignee = teamMembers.find((m) => m.userId === lead.assigned_to);
  const due = isFollowUpDue(lead.follow_up_at, lead.status);
  const canApproveSurveys = hasPermission(authContext.role, "surveys:approve");
  const createQuotationHref = resolveLeadQuotationPrefillHref({
    leadId: lead.id,
    surveys,
    calculations: solarCalculations,
  });

  return (
    <WorkspaceShell workspace={workspace} activeNav="leads">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/leads"
              className="text-xs font-medium text-slate-500 hover:text-slate-900"
            >
              Leads
            </Link>
            <span className="text-xs text-slate-400">/</span>
            <span className="text-xs text-slate-500">Lead Profile</span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              {lead.customer_name}
            </h1>
            <LeadStatusBadge status={lead.status} />
            <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-700">
              {formatRequirementType(lead.requirement_type)}
            </span>
          </div>

          <p className="mt-1 text-xs text-slate-600">
            {lead.phone}
            {lead.email ? ` · ${lead.email}` : ""}
            {lead.city || lead.state
              ? ` · ${[lead.city, lead.state].filter(Boolean).join(", ")}`
              : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {capabilities.canDraftQuotations ? (
            <Link
              href={createQuotationHref}
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Create Quotation
            </Link>
          ) : null}
          {capabilities.canUseCalculator ? (
            <Link
              href={`/calculator?leadId=${lead.id}`}
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Open in Solar Calculator
            </Link>
          ) : null}
          {capabilities.canEditLead ? (
            <LeadEditPanel
              companyBusinessType={workspace.company.businessType}
              teamMembers={teamMembers}
              canAssign={capabilities.canAssignLead}
              currentUserId={user.id}
              lead={lead}
            />
          ) : null}
          <Link
            href="/leads"
            className={buttonClasses({ variant: "ghost", size: "sm" })}
          >
            All leads
          </Link>
        </div>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.45fr_1fr]">
        <div className="space-y-6">
          <section
            aria-label="Lead specifications"
            className="rounded-xl border border-slate-200 bg-white p-6"
          >
            <h2 className="border-b border-slate-200 pb-3 text-sm font-semibold text-slate-900">
              Requirement &amp; Profile Details
            </h2>

            <dl className="mt-4 grid gap-4 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-slate-500">Customer type</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {formatCustomerType(lead.customer_type)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Lead source</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {formatLeadSource(lead.lead_source)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Assigned to</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {assignee?.fullName ?? "Unassigned"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Monthly electricity bill</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {lead.monthly_bill_inr !== null
                    ? `₹${lead.monthly_bill_inr.toLocaleString("en-IN")}`
                    : "Not provided"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Monthly consumption</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {lead.monthly_consumption_kwh !== null
                    ? `${lead.monthly_consumption_kwh} kWh`
                    : "Not provided"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Expected solar capacity</dt>
                <dd className="mt-1 font-medium text-slate-900">
                  {lead.expected_capacity_kw !== null
                    ? `${lead.expected_capacity_kw} kW`
                    : "To be sized"}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Next follow-up</dt>
                <dd
                  className={
                    due
                      ? "mt-1 font-semibold text-amber-800"
                      : "mt-1 font-medium text-slate-900"
                  }
                >
                  {formatDisplayDateTime(lead.follow_up_at)}
                  {due ? " (Due)" : ""}
                </dd>
              </div>

              {lead.requirement_type === "commercial" ? (
                <>
                  <div>
                    <dt className="text-slate-500">Business / factory</dt>
                    <dd className="mt-1 font-medium text-slate-900">
                      {lead.commercial_business_name ?? "Not provided"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">GST number</dt>
                    <dd className="mt-1 font-medium text-slate-900">
                      {lead.gst_number ?? "Not provided"}
                    </dd>
                  </div>
                </>
              ) : (
                <div>
                  <dt className="text-slate-500">Roof ownership</dt>
                  <dd className="mt-1 font-medium capitalize text-slate-900">
                    {lead.roof_ownership ?? "Not specified"}
                  </dd>
                </div>
              )}
            </dl>

            {lead.address ? (
              <div className="mt-4 border-t border-slate-100 pt-3 text-xs">
                <p className="text-slate-500">Site address</p>
                <p className="mt-1 font-medium text-slate-900">
                  {lead.address}
                </p>
              </div>
            ) : null}

            {lead.notes ? (
              <div className="mt-4 border-t border-slate-100 pt-3 text-xs">
                <p className="text-slate-500">Notes</p>
                <p className="mt-1 whitespace-pre-wrap leading-relaxed text-slate-800">
                  {lead.notes}
                </p>
              </div>
            ) : null}

            {lead.status === "lost" && lead.lost_reason ? (
              <Alert tone="warning" className="mt-4" title="Lost reason">
                {lead.lost_reason}
              </Alert>
            ) : null}
          </section>

          <LeadSurveysSection
            lead={lead}
            surveys={surveys}
            teamMembers={teamMembers}
            canCreateSurveys={capabilities.canCreateSurveys}
            canSubmitSurveys={capabilities.canSubmitSurveys}
            canApproveSurveys={canApproveSurveys}
            canManageAttachments={capabilities.canManageAttachments}
            isCompanyAdmin={capabilities.isCompanyAdmin}
            currentUserId={user.id}
          />

          <LeadSolarAssessmentsSection
            leadId={lead.id}
            calculations={solarCalculations}
            canUseCalculator={capabilities.canUseCalculator}
          />

          {capabilities.canReadQuotations ? (
            <LeadQuotationsSection
              quotations={quotations}
              createQuotationHref={createQuotationHref}
              canDraftQuotations={capabilities.canDraftQuotations}
              canReadProjects={hasAnyPermission(authContext.role, [
                "projects:read_all",
                "projects:read_assigned",
              ])}
            />
          ) : null}
        </div>

        <aside className="space-y-6">
          {capabilities.canEditLead ? (
            <section
              aria-label="Follow-up update"
              className="rounded-xl border border-slate-200 bg-white p-5"
            >
              <h2 className="mb-3 border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
                Quick Follow-up &amp; Note
              </h2>
              <LeadNoteForm
                leadId={lead.id}
                currentStatus={lead.status}
                currentFollowUpAt={lead.follow_up_at}
                canUpdateStatus={capabilities.canEditLead}
              />
            </section>
          ) : null}

          <section
            aria-label="Lead activity history"
            className="rounded-xl border border-slate-200 bg-white p-5"
          >
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Activity History ({activities.length})
            </h2>

            {activities.length === 0 ? (
              <p className="py-4 text-xs text-slate-500">
                No activity recorded yet.
              </p>
            ) : (
              <ol className="mt-4 space-y-4">
                {activities.map((activity) => (
                  <li
                    key={activity.id}
                    className="relative border-l border-slate-200 pl-4"
                  >
                    <span
                      aria-hidden="true"
                      className="absolute -left-[4.5px] top-1.5 h-2 w-2 rounded-full bg-amber-500"
                    />
                    <p className="text-xs font-medium text-slate-900">
                      {activity.summary}
                    </p>
                    {activity.details ? (
                      <p className="mt-1 whitespace-pre-wrap text-xs text-slate-600">
                        {activity.details}
                      </p>
                    ) : null}
                    <p className="mt-1 text-[11px] text-slate-400">
                      {activity.actorName ?? "Team member"} ·{" "}
                      {formatDisplayDateTime(activity.created_at)}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </aside>
      </div>
    </WorkspaceShell>
  );
}
