import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { ProjectStatusBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission } from "@/lib/permissions";
import { formatProjectStatus } from "@/lib/projects/presentation";
import { listCompanyProjects } from "@/lib/projects/queries";
import { formatQuotationSegment } from "@/lib/quotations/presentation";
import { formatDisplayDate } from "@/lib/utils/dates";
import { PROJECT_SEGMENTS, PROJECT_STATUSES } from "@/schemas/projects";
import type { ProjectStatus } from "@/types/database";

export const metadata: Metadata = {
  title: "Projects | SWAFFY SOLAR OS",
  description:
    "Track active solar EPC installations, execution stages, teams, and commissioning milestones.",
};

interface ProjectsPageProps {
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
  return qs ? `/projects?${qs}` : "/projects";
}

export default async function ProjectsPage({ searchParams }: ProjectsPageProps) {
  const user = await requireAuthenticatedUser("/projects");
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
  const canReadProjects = hasAnyPermission(authContext.role, [
    "projects:read_all",
    "projects:read_assigned",
  ]);

  if (!canReadProjects) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="projects">
        <div className="space-y-4">
          <Alert tone="info" title="Project access restricted">
            Your workspace role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">projects:read_all</code> or{" "}
            <code className="font-mono text-xs">projects:read_assigned</code>{" "}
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
  const status: ProjectStatus | "all" = (
    PROJECT_STATUSES as readonly string[]
  ).includes(rawStatus)
    ? (rawStatus as ProjectStatus)
    : "all";
  const rawSegment = typeof params.segment === "string" ? params.segment : "all";
  const segment: "residential" | "commercial" | "all" = (
    PROJECT_SEGMENTS as readonly string[]
  ).includes(rawSegment)
    ? (rawSegment as "residential" | "commercial")
    : "all";
  const rawPage =
    typeof params.page === "string" ? Number.parseInt(params.page, 10) : 1;
  const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;

  const result = await listCompanyProjects(authContext, {
    query: query || null,
    status,
    segment,
    page,
    pageSize: 20,
  });

  const hasFilters = Boolean(query || status !== "all" || segment !== "all");
  const canReadQuotations = hasAnyPermission(authContext.role, [
    "quotations:read_all",
    "quotations:read_assigned",
  ]);

  return (
    <WorkspaceShell workspace={workspace} activeNav="projects">
      <div className="space-y-6">
        <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="swaffy-kicker">Execution &amp; EPC</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#1A1D1B]">
              Projects
            </h1>
            <p className="mt-1 text-sm text-[#6B706B]">
              Track converted solar installations from contract handover through DISCOM net metering and commissioning.
            </p>
          </div>
          {canReadQuotations ? (
            <Link
              href="/quotations?status=accepted"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              View Accepted Quotations
            </Link>
          ) : null}
        </header>

        <form
          method="get"
          action="/projects"
          className="swaffy-surface grid gap-3 p-4 sm:grid-cols-4 sm:items-end"
        >
          <Input
            id="projects-search"
            name="q"
            label="Search"
            defaultValue={query}
            placeholder="Project #, customer, city..."
            className="sm:col-span-2"
          />
          <Select
            id="projects-status-filter"
            name="status"
            label="Status"
            defaultValue={status}
          >
            <option value="all">All statuses</option>
            {PROJECT_STATUSES.map((st) => (
              <option key={st} value={st}>
                {formatProjectStatus(st)}
              </option>
            ))}
          </Select>
          <Select
            id="projects-segment-filter"
            name="segment"
            label="Segment"
            defaultValue={segment}
          >
            <option value="all">All segments</option>
            {PROJECT_SEGMENTS.map((seg) => (
              <option key={seg} value={seg}>
                {formatQuotationSegment(seg)}
              </option>
            ))}
          </Select>
          <div className="flex flex-wrap items-center gap-2 sm:col-span-4">
            <button
              type="submit"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Apply Filters
            </button>
            {hasFilters ? (
              <Link
                href="/projects"
                className={buttonClasses({ variant: "ghost", size: "sm" })}
              >
                Clear
              </Link>
            ) : null}
            <span className="ml-auto text-xs text-[#6B706B] tabular-nums">
              {result.totalCount}{" "}
              {result.totalCount === 1 ? "project" : "projects"}
            </span>
          </div>
        </form>

        {result.migrationPending ? (
          <Alert tone="info" title="Projects module setup pending deployment">
            The database migration for EPC projects is staged locally and not yet deployed to this database environment.
          </Alert>
        ) : result.errorMessage ? (
          <div className="space-y-3">
            <Alert tone="error">{result.errorMessage}</Alert>
            {hasFilters ? (
              <Link
                href="/projects"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Reset Search &amp; Filters
              </Link>
            ) : null}
          </div>
        ) : result.items.length === 0 ? (
          <div className="swaffy-surface border-dashed px-6 py-12 text-center">
            <h2 className="text-base font-semibold text-[#1A1D1B]">
              {hasFilters
                ? "No projects match these filters"
                : "No EPC projects created yet"}
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-sm text-[#6B706B]">
              {hasFilters
                ? "Try clearing your search term or switching the status and segment filters."
                : result.capabilities.canConvertFromQuotation
                  ? "Projects are created by converting an accepted quotation so all customer, technical, and financial baselines stay locked to the contract."
                  : "Projects appear here once an owner or company admin converts an accepted quotation and assigns you."}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {hasFilters ? (
                <Link
                  href="/projects"
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  Clear Filters
                </Link>
              ) : null}
              {canReadQuotations ? (
                <Link
                  href="/quotations?status=accepted"
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Review Accepted Quotations
                </Link>
              ) : null}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="swaffy-surface overflow-x-auto">
              <table className="min-w-full divide-y divide-[#E4E0D6] text-left text-sm">
                <thead className="bg-[#F5F2EB] text-xs font-semibold uppercase tracking-wide text-[#6B706B]">
                  <tr>
                    <th className="px-4 py-3">Project</th>
                    <th className="px-4 py-3">Customer &amp; Site</th>
                    <th className="px-4 py-3">Current Stage</th>
                    <th className="px-4 py-3">Progress</th>
                    <th className="px-4 py-3">Project Manager</th>
                    <th className="px-4 py-3">Target Completion</th>
                    <th className="px-4 py-3 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E0D6] bg-white">
                  {result.items.map((item) => {
                    const roundedPct = Math.max(
                      0,
                      Math.min(100, Math.round(item.progressPct))
                    );
                    return (
                      <tr
                        key={item.id}
                        className="transition hover:bg-[#FAF9F5]"
                      >
                        <td className="px-4 py-3.5 align-top">
                          <Link
                            href={`/projects/${item.id}`}
                            className="font-semibold text-[#164E33] hover:underline"
                          >
                            {item.projectNumber}
                          </Link>
                          <p className="mt-0.5 max-w-xs truncate font-medium text-[#1A1D1B]">
                            {item.projectName}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[#6B706B]">
                            <span className="rounded bg-[#F5F2EB] px-1.5 py-0.5 font-medium text-[#353A36]">
                              {formatQuotationSegment(item.segment)}
                            </span>
                            {item.systemCapacityKw !== null ? (
                              <span className="tabular-nums">
                                {item.systemCapacityKw} kW
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <p className="font-medium text-[#1A1D1B]">
                            {item.customerName}
                          </p>
                          <p className="mt-0.5 text-xs text-[#6B706B]">
                            {[item.city, item.state].filter(Boolean).join(", ") ||
                              "Location not specified"}
                          </p>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <p className="font-medium text-[#1A1D1B]">
                            {item.currentStageLabel}
                          </p>
                          <p className="mt-0.5 text-xs text-[#6B706B] tabular-nums">
                            {item.completedStagesCount}/{item.totalStagesCount} stages done
                          </p>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="w-32 space-y-1">
                            <div className="flex items-center justify-between text-xs font-medium text-[#1A1D1B] tabular-nums">
                              <span>{roundedPct}%</span>
                            </div>
                            <div className="h-2 w-full overflow-hidden rounded-full bg-[#ECE8DE]">
                              <div
                                className="h-full rounded-full bg-[#164E33] transition-all"
                                style={{ width: `${roundedPct}%` }}
                              />
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top text-xs text-[#353A36]">
                          {item.assignedPmName ?? (
                            <span className="text-[#6B706B]">Unassigned</span>
                          )}
                        </td>
                        <td className="px-4 py-3.5 align-top text-xs text-[#353A36] tabular-nums">
                          {item.expectedCompletionDate
                            ? formatDisplayDate(item.expectedCompletionDate)
                            : "Not set"}
                        </td>
                        <td className="px-4 py-3.5 align-top text-right">
                          <ProjectStatusBadge status={item.status} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {result.totalPages > 1 ? (
              <div className="flex items-center justify-between text-xs text-[#6B706B]">
                <span>
                  Page {result.page} of {result.totalPages}
                </span>
                <div className="flex items-center gap-2">
                  {result.page > 1 ? (
                    <Link
                      href={buildFilterUrl({
                        q: query,
                        status,
                        segment,
                        page: result.page - 1,
                      })}
                      className={buttonClasses({ variant: "secondary", size: "sm" })}
                    >
                      Previous
                    </Link>
                  ) : null}
                  {result.page < result.totalPages ? (
                    <Link
                      href={buildFilterUrl({
                        q: query,
                        status,
                        segment,
                        page: result.page + 1,
                      })}
                      className={buttonClasses({ variant: "secondary", size: "sm" })}
                    >
                      Next
                    </Link>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </WorkspaceShell>
  );
}
