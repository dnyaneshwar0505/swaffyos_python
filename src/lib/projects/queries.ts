import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { listActiveCompanyTeamMembers } from "@/lib/leads/queries";
import {
  requireAnyActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import {
  resolveProjectCapabilities,
  type ProjectCapabilities,
} from "@/lib/projects/presentation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { QUOTATION_UUID_PATTERN } from "@/schemas/quotations";
import { listProjectsFilterSchema } from "@/schemas/projects";
import type {
  Database,
  ProjectAssignmentRole,
  ProjectStageStatus,
  ProjectStatus,
  Tables,
} from "@/types/database";

const PROJECT_READ_PERMISSIONS = [
  "projects:read_all",
  "projects:read_assigned",
] as const;

const UNSAFE_OR_CHARS_PATTERN = /[(),.%_\\]/;

function isSchemaMissingError(message: string | undefined): boolean {
  if (!message) return false;
  const normalized = message.toLowerCase();
  return (
    normalized.includes("does not exist") ||
    normalized.includes("schema cache") ||
    normalized.includes("could not find the table") ||
    normalized.includes("relation")
  );
}

async function resolveDisplayNamesByIds(
  supabase: SupabaseClient<Database>,
  userIds: ReadonlyArray<string | null | undefined>
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(userIds.filter((id): id is string => Boolean(id && id.trim())))
  );
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const { data } = await supabase
    .from("profiles")
    .select("id, full_name, email")
    .in("id", uniqueIds);

  const map = new Map<string, string>();
  for (const row of data ?? []) {
    const label =
      row.full_name?.trim() || row.email?.split("@")[0] || "Team member";
    map.set(row.id, label);
  }
  return map;
}

export interface ProjectQueryDeps {
  supabase?: SupabaseClient<Database>;
}

export interface ProjectListItemView {
  id: string;
  companyId: string;
  projectNumber: string;
  projectName: string;
  sourceQuotationId: string;
  leadId: string | null;
  segment: "residential" | "commercial";
  customerName: string;
  systemCapacityKw: number | null;
  city: string | null;
  state: string | null;
  status: ProjectStatus;
  currentStageKey: string;
  currentStageLabel: string;
  completedStagesCount: number;
  totalStagesCount: number;
  progressPct: number;
  assignedPmUserId: string | null;
  assignedPmName: string | null;
  targetStartDate: string | null;
  expectedCompletionDate: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectStageView {
  id: string;
  stageOrder: number;
  stageKey: string;
  stageLabel: string;
  description: string | null;
  status: ProjectStageStatus;
  isTerminal: boolean;
  isMandatory: boolean;
  responsibleUserId: string | null;
  responsibleName: string | null;
  targetDueDate: string | null;
  startedAt: string | null;
  completedAt: string | null;
  completedByName: string | null;
  blockerReason: string | null;
  notes: string | null;
}

export interface ProjectTeamMemberView {
  id: string;
  userId: string;
  fullName: string;
  workspaceRole: string | null;
  assignmentRole: ProjectAssignmentRole;
  createdAt: string;
}

export interface ProjectSelectableMember {
  userId: string;
  fullName: string;
  role: string;
}

export interface ProjectStageHistoryView {
  id: string;
  stageKey: string;
  stageLabel: string;
  fromStatus: ProjectStageStatus | null;
  toStatus: ProjectStageStatus;
  fromResponsibleName: string | null;
  toResponsibleName: string | null;
  reason: string | null;
  notes: string | null;
  changedByName: string;
  createdAt: string;
}

export interface ProjectDetailData {
  project: Tables<"projects">;
  assignedPmName: string | null;
  stages: ProjectStageView[];
  team: ProjectTeamMemberView[];
  history: ProjectStageHistoryView[];
  sourceQuotation: {
    id: string;
    quotationNumber: string;
    grandTotalInr: number;
    indicativeSubsidyInr: number;
    currencyCode: string;
  } | null;
  companyTeamMembers: ProjectSelectableMember[];
  pmCandidates: ProjectSelectableMember[];
  capabilities: ProjectCapabilities;
}

export type ProjectDetailResult =
  | { status: "ready"; data: ProjectDetailData }
  | { status: "not_found" }
  | { status: "migration_pending" }
  | { status: "error"; message: string };

function toProjectListItemView(
  row: Tables<"projects">,
  nameMap: Map<string, string>
): ProjectListItemView {
  return {
    id: row.id,
    companyId: row.company_id,
    projectNumber: row.project_number,
    projectName: row.project_name,
    sourceQuotationId: row.source_quotation_id,
    leadId: row.lead_id,
    segment: row.segment,
    customerName: row.customer_name,
    systemCapacityKw: row.system_capacity_kw,
    city: row.city,
    state: row.state,
    status: row.status,
    currentStageKey: row.current_stage_key,
    currentStageLabel: row.current_stage_label,
    completedStagesCount: row.completed_stages_count,
    totalStagesCount: row.total_stages_count,
    progressPct: Number(row.progress_pct),
    assignedPmUserId: row.assigned_pm_user_id,
    assignedPmName: row.assigned_pm_user_id
      ? (nameMap.get(row.assigned_pm_user_id) ?? "Assigned PM")
      : null,
    targetStartDate: row.target_start_date,
    expectedCompletionDate: row.expected_completion_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Lists tenant-isolated projects authorized for the active workspace member.
 * Rejects malformed/metacharacter search queries cleanly without passing them
 * into PostgREST `.or()`.
 */
export async function listCompanyProjects(
  context: WorkspaceAuthorizationContext,
  rawFilters: Record<string, unknown> = {},
  deps?: ProjectQueryDeps
): Promise<{
  items: ProjectListItemView[];
  totalCount: number;
  totalPages: number;
  page: number;
  pageSize: number;
  migrationPending: boolean;
  errorMessage: string | null;
  capabilities: ProjectCapabilities;
}> {
  requireAnyActiveWorkspacePermission(context, PROJECT_READ_PERMISSIONS);
  const capabilities = resolveProjectCapabilities(context.role);

  const parsedFilters = listProjectsFilterSchema.safeParse(rawFilters);
  if (!parsedFilters.success) {
    return {
      items: [],
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: 20,
      migrationPending: false,
      errorMessage:
        parsedFilters.error.issues[0]?.message ??
        "Search or filter parameters are invalid.",
      capabilities,
    };
  }

  const filters = parsedFilters.data;
  if (filters.query && UNSAFE_OR_CHARS_PATTERN.test(filters.query)) {
    return {
      items: [],
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: filters.pageSize,
      migrationPending: false,
      errorMessage:
        "Search query cannot include commas, parentheses, periods, or wildcard characters.",
      capabilities,
    };
  }

  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  let dbQuery = supabase
    .from("projects")
    .select("*", { count: "exact" })
    .eq("company_id", context.companyId)
    .order("created_at", { ascending: false });

  if (filters.status !== "all") {
    dbQuery = dbQuery.eq("status", filters.status);
  }
  if (filters.segment !== "all") {
    dbQuery = dbQuery.eq("segment", filters.segment);
  }
  if (filters.query) {
    const cleanQuery = filters.query.trim();
    dbQuery = dbQuery.or(
      `project_number.ilike.%${cleanQuery}%,project_name.ilike.%${cleanQuery}%,customer_name.ilike.%${cleanQuery}%,city.ilike.%${cleanQuery}%`
    );
  }

  const from = (filters.page - 1) * filters.pageSize;
  const to = from + filters.pageSize - 1;
  dbQuery = dbQuery.range(from, to);

  const res = await dbQuery;

  if (res.error) {
    if (isSchemaMissingError(res.error.message)) {
      return {
        items: [],
        totalCount: 0,
        totalPages: 0,
        page: filters.page,
        pageSize: filters.pageSize,
        migrationPending: true,
        errorMessage: null,
        capabilities,
      };
    }
    return {
      items: [],
      totalCount: 0,
      totalPages: 0,
      page: filters.page,
      pageSize: filters.pageSize,
      migrationPending: false,
      errorMessage: "Unable to load company projects right now.",
      capabilities,
    };
  }

  const rows = (res.data ?? []) as Tables<"projects">[];
  const nameMap = await resolveDisplayNamesByIds(
    supabase,
    rows.map((row) => row.assigned_pm_user_id)
  );
  const totalCount = res.count ?? rows.length;

  return {
    items: rows.map((row) => toProjectListItemView(row, nameMap)),
    totalCount,
    totalPages: Math.max(1, Math.ceil(totalCount / filters.pageSize)),
    page: filters.page,
    pageSize: filters.pageSize,
    migrationPending: false,
    errorMessage: null,
    capabilities,
  };
}

/**
 * Loads full execution details, ordered EPC stages, immutable stage history,
 * minimized assigned team, and permitted quotation context for a single tenant
 * project, distinguishing not-found, pending-migration, and query failures.
 */
export async function getProjectDetail(
  context: WorkspaceAuthorizationContext,
  projectId: string,
  deps?: ProjectQueryDeps
): Promise<ProjectDetailResult> {
  requireAnyActiveWorkspacePermission(context, PROJECT_READ_PERMISSIONS);
  const capabilities = resolveProjectCapabilities(context.role);

  const cleanId = projectId.trim();
  if (!QUOTATION_UUID_PATTERN.test(cleanId)) {
    return { status: "not_found" };
  }

  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  const { data: projectRow, error: projectErr } = await supabase
    .from("projects")
    .select("*")
    .eq("company_id", context.companyId)
    .eq("id", cleanId)
    .maybeSingle();

  if (projectErr) {
    if (isSchemaMissingError(projectErr.message)) {
      return { status: "migration_pending" };
    }
    return {
      status: "error",
      message: "Unable to load project details right now.",
    };
  }

  if (!projectRow) {
    return { status: "not_found" };
  }

  const project = projectRow as Tables<"projects">;

  const [stagesRes, teamRes, historyRes, rawDirectory, quoteRes] =
    await Promise.all([
      supabase
        .from("project_stages")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("project_id", project.id)
        .order("stage_order", { ascending: true }),
      supabase
        .from("project_team_members")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("project_id", project.id)
        .order("created_at", { ascending: true }),
      supabase
        .from("project_stage_history")
        .select("*")
        .eq("company_id", context.companyId)
        .eq("project_id", project.id)
        .order("created_at", { ascending: false })
        .limit(50),
      capabilities.canManage
        ? listActiveCompanyTeamMembers(context.companyId).catch(() => [])
        : Promise.resolve([]),
      capabilities.canViewQuotationValue
        ? supabase
            .from("quotations")
            .select(
              "id, quotation_number, grand_total_inr, indicative_subsidy_inr, currency_code"
            )
            .eq("company_id", context.companyId)
            .eq("id", project.source_quotation_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);

  const childErr = stagesRes.error ?? teamRes.error ?? historyRes.error;
  if (childErr) {
    if (isSchemaMissingError(childErr.message)) {
      return { status: "migration_pending" };
    }
    return {
      status: "error",
      message: "Unable to load project execution stages and team details.",
    };
  }

  const stageRows = (stagesRes.data ?? []) as Tables<"project_stages">[];
  const teamRows = (teamRes.data ?? []) as Tables<"project_team_members">[];
  const historyRows = (historyRes.data ?? []) as Tables<"project_stage_history">[];

  const directoryById = new Map(rawDirectory.map((m) => [m.userId, m]));

  // For users without `projects:manage`, resolve ONLY display names for
  // existing assignees/actors without fetching or exposing the full directory.
  const referencedIds: Array<string | null | undefined> = [
    project.assigned_pm_user_id,
    ...stageRows.flatMap((s) => [s.responsible_user_id, s.completed_by]),
    ...teamRows.map((m) => m.user_id),
    ...historyRows.flatMap((h) => [
      h.from_responsible_user_id,
      h.to_responsible_user_id,
      h.changed_by,
    ]),
  ];
  const unresolvedIds = referencedIds.filter(
    (id): id is string => Boolean(id && !directoryById.has(id))
  );
  const resolvedProfileMap = await resolveDisplayNamesByIds(
    supabase,
    unresolvedIds
  );

  function resolveName(userId: string | null | undefined): string | null {
    if (!userId) return null;
    return (
      directoryById.get(userId)?.fullName ??
      resolvedProfileMap.get(userId) ??
      null
    );
  }

  const stages: ProjectStageView[] = stageRows.map((s) => ({
    id: s.id,
    stageOrder: s.stage_order,
    stageKey: s.stage_key,
    stageLabel: s.stage_label,
    description: s.description,
    status: s.status,
    isTerminal: s.is_terminal,
    isMandatory: s.is_mandatory ?? true,
    responsibleUserId: s.responsible_user_id,
    responsibleName: s.responsible_user_id
      ? (resolveName(s.responsible_user_id) ?? "Assigned employee")
      : null,
    targetDueDate: s.target_due_date,
    startedAt: s.started_at,
    completedAt: s.completed_at,
    completedByName: s.completed_by
      ? (resolveName(s.completed_by) ?? "Team member")
      : null,
    blockerReason: s.blocker_reason,
    notes: s.notes,
  }));

  const team: ProjectTeamMemberView[] = teamRows.map((m) => {
    const dirMember = capabilities.canManage
      ? directoryById.get(m.user_id)
      : undefined;
    return {
      id: m.id,
      userId: m.user_id,
      fullName: resolveName(m.user_id) ?? "Team member",
      workspaceRole: capabilities.canManage ? (dirMember?.role ?? null) : null,
      assignmentRole: m.assignment_role,
      createdAt: m.created_at,
    };
  });

  const history: ProjectStageHistoryView[] = historyRows.map((h) => ({
    id: h.id,
    stageKey: h.stage_key,
    stageLabel: h.stage_label,
    fromStatus: h.from_status,
    toStatus: h.to_status,
    fromResponsibleName: h.from_responsible_user_id
      ? (resolveName(h.from_responsible_user_id) ?? "Employee")
      : null,
    toResponsibleName: h.to_responsible_user_id
      ? (resolveName(h.to_responsible_user_id) ?? "Employee")
      : null,
    reason: h.reason,
    notes: h.notes,
    changedByName: resolveName(h.changed_by) ?? "Team member",
    createdAt: h.created_at,
  }));

  const sourceQuotation =
    capabilities.canViewQuotationValue && quoteRes.data
      ? {
          id: quoteRes.data.id,
          quotationNumber: quoteRes.data.quotation_number,
          grandTotalInr: Number(quoteRes.data.grand_total_inr),
          indicativeSubsidyInr: Number(quoteRes.data.indicative_subsidy_inr),
          currencyCode: quoteRes.data.currency_code,
        }
      : null;

  // Strip employee emails from RSC props; expose assignable candidates strictly to managers
  const companyTeamMembers: ProjectSelectableMember[] = capabilities.canManage
    ? rawDirectory
        .filter(
          (m) => capabilities.canAssignPm || m.role !== "project_manager"
        )
        .map((m) => ({
          userId: m.userId,
          fullName: m.fullName,
          role: m.role,
        }))
    : [];

  const pmCandidates: ProjectSelectableMember[] = capabilities.canAssignPm
    ? rawDirectory
        .filter((m) =>
          ["owner", "company_admin", "project_manager"].includes(m.role)
        )
        .map((m) => ({
          userId: m.userId,
          fullName: m.fullName,
          role: m.role,
        }))
    : [];

  return {
    status: "ready",
    data: {
      project,
      assignedPmName: project.assigned_pm_user_id
        ? (resolveName(project.assigned_pm_user_id) ?? "Assigned PM")
        : null,
      stages,
      team,
      history,
      sourceQuotation,
      companyTeamMembers,
      pmCandidates,
      capabilities,
    },
  };
}
