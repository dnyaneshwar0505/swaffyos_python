import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { QuotationStatusBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission } from "@/lib/permissions";
import {
  formatQuotationCurrency,
  formatQuotationSegment,
  formatQuotationStatus,
} from "@/lib/quotations/presentation";
import { listCompanyQuotations } from "@/lib/quotations/queries";
import {
  QUOTATION_SEGMENTS,
  QUOTATION_STATUSES,
} from "@/schemas/quotations";
import { formatDisplayDate } from "@/lib/utils/dates";
import type { QuotationSegment, QuotationStatus } from "@/types/database";

export const metadata: Metadata = {
  title: "Quotations | SWAFFY SOLAR OS",
  description:
    "Manage residential and commercial solar quotations, reviews, revisions, and approvals.",
};

interface QuotationsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function buildFilterUrl(params: {
  q: string;
  status: string;
  segment: string;
  page: number;
}): string {
  const search = new URLSearchParams();
  if (params.q) search.set("q", params.q);
  if (params.status && params.status !== "all") search.set("status", params.status);
  if (params.segment && params.segment !== "all") search.set("segment", params.segment);
  if (params.page > 1) search.set("page", String(params.page));
  const qs = search.toString();
  return qs ? `/quotations?${qs}` : "/quotations";
}

export default async function QuotationsPage({ searchParams }: QuotationsPageProps) {
  const user = await requireAuthenticatedUser("/quotations");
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
            Your workspace role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">quotations:read_all</code> or{" "}
            <code className="font-mono text-xs">quotations:read_assigned</code>{" "}
            permissions.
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
  const query = typeof params.q === "string" ? params.q.trim() : "";
  const rawStatus = typeof params.status === "string" ? params.status : "all";
  const status: QuotationStatus | "all" = (
    QUOTATION_STATUSES as readonly string[]
  ).includes(rawStatus)
    ? (rawStatus as QuotationStatus)
    : "all";

  const rawSegment = typeof params.segment === "string" ? params.segment : "all";
  const segment: QuotationSegment | "all" = (
    QUOTATION_SEGMENTS as readonly string[]
  ).includes(rawSegment)
    ? (rawSegment as QuotationSegment)
    : "all";

  const parsedPage = Number.parseInt(
    typeof params.page === "string" ? params.page : "1",
    10
  );
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1;

  let loadError: string | null = null;
  let result = null;
  try {
    result = await listCompanyQuotations(authContext, {
      page,
      pageSize: 20,
      status,
      segment,
      query: query || null,
    });
  } catch (err) {
    loadError =
      err instanceof Error ? err.message : "Could not load quotations right now.";
  }

  const items = result?.items ?? [];
  const totalCount = result?.totalCount ?? 0;
  const totalPages = result?.totalPages ?? 0;
  const migrationPending = result?.migrationPending ?? false;
  const canDraft =
    result?.capabilities.canDraft ??
    hasAnyPermission(authContext.role, ["quotations:draft"]);
  const hasActiveFilters = Boolean(
    query || status !== "all" || segment !== "all"
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="quotations">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Quotations
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Create, review, approve, and revise residential and commercial solar proposals.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {hasAnyPermission(authContext.role, [
            "company:manage_settings",
            "finance:read",
          ]) ? (
            <Link
              href="/settings/quotations"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Quotation Settings
            </Link>
          ) : null}
          {canDraft ? (
            <Link
              href="/quotations/new"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Create Quotation
            </Link>
          ) : null}
        </div>
      </div>

      {migrationPending ? (
        <Alert
          tone="warning"
          className="mt-5"
          title="Quotations database migration pending"
        >
          Quotations tables ({" "}
          <code className="font-mono text-xs">
            20261209000012_quotations_core.sql
          </code>{" "}
          and{" "}
          <code className="font-mono text-xs">
            20261210000013_quotation_atomic_write_functions.sql
          </code>
          ) are not yet deployed in the connected Supabase database.
        </Alert>
      ) : null}

      {loadError ? (
        <Alert tone="error" className="mt-5" title="Unable to load quotations">
          {loadError}
        </Alert>
      ) : null}

      <section
        aria-label="Quotation filters"
        className="mt-5 rounded-xl border border-slate-200 bg-white p-4"
      >
        <form
          method="get"
          action="/quotations"
          className="grid gap-3 md:grid-cols-4 lg:grid-cols-5"
        >
          <div className="md:col-span-2">
            <label
              htmlFor="quotations-search"
              className="mb-1 block text-xs font-medium text-slate-600"
            >
              Search number, title, or customer
            </label>
            <input
              id="quotations-search"
              name="q"
              type="search"
              defaultValue={query}
              placeholder="e.g. QT-2026, Sharma, 5 kW Rooftop..."
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-amber-600 focus:ring-2 focus:ring-amber-600/20 focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="quotations-status-filter"
              className="mb-1 block text-xs font-medium text-slate-600"
            >
              Status
            </label>
            <select
              id="quotations-status-filter"
              name="status"
              defaultValue={status}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-amber-600 focus:ring-2 focus:ring-amber-600/20 focus:outline-none"
            >
              <option value="all">All statuses</option>
              {QUOTATION_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {formatQuotationStatus(s)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="quotations-segment-filter"
              className="mb-1 block text-xs font-medium text-slate-600"
            >
              Segment
            </label>
            <select
              id="quotations-segment-filter"
              name="segment"
              defaultValue={segment}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-amber-600 focus:ring-2 focus:ring-amber-600/20 focus:outline-none"
            >
              <option value="all">All segments</option>
              {QUOTATION_SEGMENTS.map((seg) => (
                <option key={seg} value={seg}>
                  {formatQuotationSegment(seg)}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-end gap-2">
            <button
              type="submit"
              className={buttonClasses({
                variant: "primary",
                size: "md",
                className: "flex-1",
              })}
            >
              Apply
            </button>
            {hasActiveFilters ? (
              <Link
                href="/quotations"
                className={buttonClasses({ variant: "secondary", size: "md" })}
              >
                Clear
              </Link>
            ) : null}
          </div>
        </form>
      </section>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span>
          Showing{" "}
          <span className="font-semibold text-slate-900">{items.length}</span>{" "}
          of{" "}
          <span className="font-semibold text-slate-900">{totalCount}</span>{" "}
          quotation{totalCount === 1 ? "" : "s"}
        </span>
        {totalPages > 1 ? (
          <span>
            Page {result?.page ?? 1} of {totalPages}
          </span>
        ) : null}
      </div>

      {!migrationPending && !loadError && items.length === 0 ? (
        <section className="mt-4 rounded-xl border border-dashed border-slate-300 bg-white px-6 py-12 text-center">
          <h2 className="text-base font-semibold text-slate-900">
            {hasActiveFilters
              ? "No quotations match these filters"
              : "No quotations created yet"}
          </h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-slate-600">
            {hasActiveFilters
              ? "Try clearing search terms or switching status and segment filters."
              : "Build your first residential or commercial solar quotation from an existing CRM lead, site survey, and saved calculation."}
          </p>
          <div className="mt-5 flex justify-center gap-3">
            {hasActiveFilters ? (
              <Link
                href="/quotations"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Reset filters
              </Link>
            ) : null}
            {canDraft ? (
              <Link
                href="/quotations/new"
                className={buttonClasses({ variant: "primary", size: "sm" })}
              >
                Create Quotation
              </Link>
            ) : null}
          </div>
        </section>
      ) : null}

      {items.length > 0 ? (
        <>
          <div className="mt-4 overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="hidden overflow-x-auto md:block">
              <table className="min-w-full divide-y divide-slate-200 text-left text-sm">
                <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-600">
                  <tr>
                    <th className="px-4 py-3">Quotation</th>
                    <th className="px-4 py-3">Customer</th>
                    <th className="px-4 py-3">Segment</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Total</th>
                    <th className="px-4 py-3">Dates</th>
                    <th className="px-4 py-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {items.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            href={`/quotations/${item.id}`}
                            className="font-semibold text-slate-900 hover:text-amber-700 hover:underline"
                          >
                            {item.quotationNumber}
                          </Link>
                          {item.revisionNumber > 1 ? (
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-700">
                              Rev {item.revisionNumber}
                            </span>
                          ) : null}
                          {!item.isLatestRevision ? (
                            <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[11px] text-stone-600">
                              Superseded
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 text-xs font-medium text-slate-700">
                          {item.title}
                        </p>
                        {item.systemCapacityKw !== null ? (
                          <p className="mt-0.5 text-xs text-slate-500">
                            {item.systemCapacityKw} kW system
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 align-top">
                        <p className="font-medium text-slate-900">
                          {item.customerName}
                        </p>
                        {item.leadId ? (
                          <Link
                            href={`/leads/${item.leadId}`}
                            className="mt-0.5 inline-block text-xs text-amber-800 hover:underline"
                          >
                            View lead →
                          </Link>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 align-top">
                        <span className="rounded-md bg-slate-100 px-2 py-1 text-xs font-medium text-slate-700">
                          {formatQuotationSegment(item.segment)}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 align-top">
                        <QuotationStatusBadge status={item.status} />
                      </td>
                      <td className="px-4 py-3.5 text-right align-top">
                        <p className="font-semibold text-slate-900 tabular-nums">
                          {formatQuotationCurrency(item.grandTotalInr)}
                        </p>
                        {item.segment === "residential" &&
                        item.indicativeSubsidyInr > 0 ? (
                          <p className="mt-0.5 text-[11px] text-emerald-700 tabular-nums">
                            Est. subsidy{" "}
                            {formatQuotationCurrency(item.indicativeSubsidyInr)}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 align-top text-xs text-slate-600">
                        <p>Created {formatDisplayDate(item.createdAt)}</p>
                        <p className="mt-0.5 text-slate-500">
                          {item.validUntil
                            ? `Valid until ${formatDisplayDate(item.validUntil)}`
                            : "No expiry date"}
                        </p>
                      </td>
                      <td className="px-4 py-3.5 text-right align-top">
                        <Link
                          href={`/quotations/${item.id}`}
                          className={buttonClasses({
                            variant: "secondary",
                            size: "sm",
                          })}
                        >
                          Open
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <ul className="divide-y divide-slate-200 md:hidden">
              {items.map((item) => (
                <li key={item.id} className="space-y-2 p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <Link
                        href={`/quotations/${item.id}`}
                        className="text-sm font-semibold text-slate-900 hover:text-amber-700"
                      >
                        {item.quotationNumber}
                      </Link>
                      <p className="text-xs font-medium text-slate-700">
                        {item.title}
                      </p>
                    </div>
                    <QuotationStatusBadge status={item.status} />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      {item.customerName} · {formatQuotationSegment(item.segment)}
                    </span>
                    <span className="text-sm font-semibold text-slate-900 tabular-nums">
                      {formatQuotationCurrency(item.grandTotalInr)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-1 text-xs text-slate-500">
                    <span>
                      Created {formatDisplayDate(item.createdAt)}
                      {item.validUntil
                        ? ` · Valid ${formatDisplayDate(item.validUntil)}`
                        : ""}
                    </span>
                    <Link
                      href={`/quotations/${item.id}`}
                      className={buttonClasses({
                        variant: "secondary",
                        size: "sm",
                      })}
                    >
                      Open
                    </Link>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {totalPages > 1 ? (
            <div className="mt-4 flex items-center justify-between gap-3">
              <div>
                {page > 1 ? (
                  <Link
                    href={buildFilterUrl({
                      q: query,
                      status,
                      segment,
                      page: page - 1,
                    })}
                    className={buttonClasses({ variant: "secondary", size: "sm" })}
                  >
                    Previous
                  </Link>
                ) : null}
              </div>
              <div>
                {page < totalPages ? (
                  <Link
                    href={buildFilterUrl({
                      q: query,
                      status,
                      segment,
                      page: page + 1,
                    })}
                    className={buttonClasses({ variant: "secondary", size: "sm" })}
                  >
                    Next
                  </Link>
                ) : null}
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </WorkspaceShell>
  );
}
