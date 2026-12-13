import "server-only";

import { resolveAvailableSegments } from "@/lib/calculator/workspaceHelpers";
import {
  buildWorkspaceSetupChecklist,
  computeExecutiveLeadMetrics,
  computeExecutiveProjectMetrics,
  computeExecutiveQuotationMetrics,
  type ExecutiveLeadMetrics,
  type ExecutiveProjectMetrics,
  type ExecutiveQuotationMetrics,
  type SetupReadinessItem,
} from "@/lib/dashboard/metrics";
import {
  listActiveCompanyTeamMembers,
  type LeadWithAssignee,
  type SurveyWithLead,
} from "@/lib/leads/queries";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import { getCompanyQuotationSettings } from "@/lib/quotations/settingsQueries";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import type { ActiveWorkspaceSummary } from "@/lib/workspace/queries";
import { computeQuotationSettingsReadiness } from "@/schemas/quotationSettings";
import type {
  ProjectStatus,
  QuotationStatus,
  SiteSurveyStatus,
} from "@/types/database";

export interface AttentionLeadItem {
  id: string;
  customerName: string;
  status: string;
  followUpAt: string | null;
  city: string | null;
  reason: "follow_up_due" | "new_lead";
}

export interface RecentQuotationSummaryItem {
  id: string;
  quotationNumber: string;
  title: string;
  customerName: string;
  status: QuotationStatus;
  grandTotalInr: number;
  createdAt: string;
}

export type DashboardQuotationSectionState =
  | { status: "forbidden" }
  | { status: "migration_pending" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      metrics: ExecutiveQuotationMetrics;
      recentQuotations: RecentQuotationSummaryItem[];
      actionableQuotations: Array<{
        id: string;
        quotationNumber: string;
        customerName: string;
        status: QuotationStatus;
        grandTotalInr: number;
      }>;
    };

export interface DashboardProjectSummaryItem {
  id: string;
  projectNumber: string;
  projectName: string;
  customerName: string;
  status: ProjectStatus;
  currentStageLabel: string;
  progressPct: number;
  systemCapacityKw: number | null;
}

export type DashboardProjectSectionState =
  | { status: "forbidden" }
  | { status: "migration_pending" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      metrics: ExecutiveProjectMetrics;
      recentProjects: DashboardProjectSummaryItem[];
    };

export interface WorkspaceExecutiveDashboardData {
  leadsAndSurveys: {
    canReadLeads: boolean;
    canReadSurveys: boolean;
    migrationPending: boolean;
    errorMessage: string | null;
    metrics: ExecutiveLeadMetrics;
    recentLeads: LeadWithAssignee[];
    upcomingSurveys: SurveyWithLead[];
    attentionLeads: AttentionLeadItem[];
  };
  quotations: DashboardQuotationSectionState;
  projects: DashboardProjectSectionState;
  setupChecklist: {
    visible: boolean;
    items: SetupReadinessItem[];
    completedCount: number;
  };
  quickActions: {
    canCreateLead: boolean;
    canScheduleSurvey: boolean;
    canUseCalculator: boolean;
    canDraftQuotation: boolean;
    canConfigureSettings: boolean;
  };
}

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

/**
 * Loads real, strictly tenant-scoped executive metrics and operational queues
 * using RLS-enforced Supabase SSR queries. Never uses `service_role` or
 * exposes confidential PAN/bank status to unauthorized roles.
 */
export async function getWorkspaceExecutiveDashboard(params: {
  workspace: ActiveWorkspaceSummary;
  authContext: WorkspaceAuthorizationContext;
}): Promise<WorkspaceExecutiveDashboardData> {
  const { workspace, authContext } = params;
  const role = authContext.role;

  const canReadLeads = hasAnyPermission(role, [
    "leads:read_all",
    "leads:read_assigned",
  ]);
  const canReadSurveys = hasAnyPermission(role, [
    "surveys:read_all",
    "surveys:read_assigned",
  ]);
  const canReadQuotations = hasAnyPermission(role, [
    "quotations:read_all",
    "quotations:read_assigned",
  ]);
  const canReadProjects = hasAnyPermission(role, [
    "projects:read_all",
    "projects:read_assigned",
  ]);
  const canConfigureSettings = hasPermission(role, "company:manage_settings");

  const supabase = await createSupabaseServerClient();

  const [
    leadsRes,
    surveysRes,
    teamMembers,
    quotationsRes,
    projectsRes,
    settingsData,
  ] = await Promise.all([
      canReadLeads
        ? supabase
            .from("leads")
            .select("*")
            .eq("company_id", authContext.companyId)
            .order("created_at", { ascending: false })
        : Promise.resolve({ data: null, error: null }),
      canReadSurveys
        ? supabase
            .from("site_surveys")
            .select("*")
            .eq("company_id", authContext.companyId)
            .order("scheduled_for", { ascending: true, nullsFirst: false })
        : Promise.resolve({ data: null, error: null }),
      canReadLeads || canReadSurveys
        ? listActiveCompanyTeamMembers(authContext.companyId)
        : Promise.resolve([]),
      canReadQuotations
        ? supabase
            .from("quotations")
            .select(
              "id, quotation_number, title, customer_name, status, grand_total_inr, is_latest_revision, created_at"
            )
            .eq("company_id", authContext.companyId)
            .eq("is_latest_revision", true)
            .order("created_at", { ascending: false })
        : Promise.resolve({ data: null, error: null }),
      canReadProjects
        ? supabase
            .from("projects")
            .select(
              "id, project_number, project_name, customer_name, status, current_stage_label, progress_pct, system_capacity_kw, created_at"
            )
            .eq("company_id", authContext.companyId)
            .order("created_at", { ascending: false })
        : Promise.resolve({ data: null, error: null }),
      canConfigureSettings
        ? getCompanyQuotationSettings(authContext).catch(() => null)
        : Promise.resolve(null),
    ]);

  // 1. Leads & Site Surveys
  const rawLeadSurveyError =
    leadsRes.error?.message || surveysRes.error?.message || "";
  const leadsMigrationPending = isSchemaMissingError(rawLeadSurveyError);
  const leadsErrorMessage =
    rawLeadSurveyError && !leadsMigrationPending
      ? "Unable to load leads and site survey data right now."
      : null;

  const leads = !leadsRes.error ? (leadsRes.data ?? []) : [];
  const surveys = !surveysRes.error ? (surveysRes.data ?? []) : [];
  const memberNameMap = new Map(
    teamMembers.map((member) => [member.userId, member.fullName])
  );
  const leadMap = new Map(leads.map((lead) => [lead.id, lead]));

  const surveyStatsByLead = new Map<
    string,
    { count: number; latestStatus: SiteSurveyStatus }
  >();
  for (const survey of surveys) {
    const existing = surveyStatsByLead.get(survey.lead_id);
    if (!existing) {
      surveyStatsByLead.set(survey.lead_id, {
        count: 1,
        latestStatus: survey.status,
      });
    } else {
      existing.count += 1;
    }
  }

  const recentLeads: LeadWithAssignee[] = leads.slice(0, 5).map((lead) => {
    const stats = surveyStatsByLead.get(lead.id);
    return {
      ...lead,
      assignedName: lead.assigned_to
        ? (memberNameMap.get(lead.assigned_to) ?? "Assigned member")
        : null,
      createdByName: memberNameMap.get(lead.created_by) ?? null,
      surveyCount: stats?.count ?? 0,
      latestSurveyStatus: stats?.latestStatus ?? null,
    };
  });

  const upcomingSurveys: SurveyWithLead[] = surveys
    .filter((s) => s.status === "scheduled" || s.status === "in_progress")
    .slice(0, 5)
    .map((survey) => {
      const lead = leadMap.get(survey.lead_id);
      return {
        ...survey,
        customerName: lead?.customer_name ?? "Solar Lead",
        customerPhone: lead?.phone ?? "",
        requirementType: lead?.requirement_type ?? "residential",
        surveyorName: survey.surveyor_user_id
          ? (memberNameMap.get(survey.surveyor_user_id) ?? "Assigned surveyor")
          : null,
      };
    });

  const endOfTodayMs = new Date().setHours(23, 59, 59, 999);
  const attentionLeads: AttentionLeadItem[] = leads
    .filter((lead) => lead.status !== "won" && lead.status !== "lost")
    .reduce<AttentionLeadItem[]>((acc, lead) => {
      const followUpMs = lead.follow_up_at
        ? new Date(lead.follow_up_at).getTime()
        : Number.NaN;
      if (!Number.isNaN(followUpMs) && followUpMs <= endOfTodayMs) {
        acc.push({
          id: lead.id,
          customerName: lead.customer_name,
          status: lead.status,
          followUpAt: lead.follow_up_at,
          city: lead.city,
          reason: "follow_up_due",
        });
      } else if (lead.status === "new") {
        acc.push({
          id: lead.id,
          customerName: lead.customer_name,
          status: lead.status,
          followUpAt: lead.follow_up_at,
          city: lead.city,
          reason: "new_lead",
        });
      }
      return acc;
    }, [])
    .sort((a, b) => (a.reason === b.reason ? 0 : a.reason === "follow_up_due" ? -1 : 1))
    .slice(0, 5);

  const leadMetrics = computeExecutiveLeadMetrics(leads, surveys);

  // 2. Quotations summary (gracefully degrades when 0012–0014 are undeployed)
  let quotationsState: DashboardQuotationSectionState;
  if (!canReadQuotations) {
    quotationsState = { status: "forbidden" };
  } else if (quotationsRes.error) {
    if (isSchemaMissingError(quotationsRes.error.message)) {
      quotationsState = { status: "migration_pending" };
    } else {
      quotationsState = {
        status: "error",
        message: "Unable to load quotation summary right now.",
      };
    }
  } else {
    const qRows = (quotationsRes.data ?? []) as Array<{
      id: string;
      quotation_number: string;
      title: string;
      customer_name: string;
      status: QuotationStatus;
      grand_total_inr: number;
      is_latest_revision: boolean;
      created_at: string;
    }>;

    const qMetrics = computeExecutiveQuotationMetrics(qRows);
    const recentQuotations: RecentQuotationSummaryItem[] = qRows
      .slice(0, 5)
      .map((row) => ({
        id: row.id,
        quotationNumber: row.quotation_number,
        title: row.title,
        customerName: row.customer_name,
        status: row.status,
        grandTotalInr: row.grand_total_inr,
        createdAt: row.created_at,
      }));

    const actionableQuotations = qRows
      .filter(
        (row) => row.status === "in_review" || row.status === "approved"
      )
      .slice(0, 4)
      .map((row) => ({
        id: row.id,
        quotationNumber: row.quotation_number,
        customerName: row.customer_name,
        status: row.status,
        grandTotalInr: row.grand_total_inr,
      }));

    quotationsState = {
      status: "ready",
      metrics: qMetrics,
      recentQuotations,
      actionableQuotations,
    };
  }

  // 2b. EPC Projects summary (strictly separate from accepted quotations;
  // gracefully degrades when 0015 is undeployed)
  let projectsState: DashboardProjectSectionState;
  if (!canReadProjects) {
    projectsState = { status: "forbidden" };
  } else if (projectsRes.error) {
    if (isSchemaMissingError(projectsRes.error.message)) {
      projectsState = { status: "migration_pending" };
    } else {
      projectsState = {
        status: "error",
        message: "Unable to load EPC project metrics right now.",
      };
    }
  } else {
    const pRows = (projectsRes.data ?? []) as Array<{
      id: string;
      project_number: string;
      project_name: string;
      customer_name: string;
      status: ProjectStatus;
      current_stage_label: string;
      progress_pct: number;
      system_capacity_kw: number | null;
      created_at: string;
    }>;

    projectsState = {
      status: "ready",
      metrics: computeExecutiveProjectMetrics(pRows),
      recentProjects: pRows.slice(0, 4).map((row) => ({
        id: row.id,
        projectNumber: row.project_number,
        projectName: row.project_name,
        customerName: row.customer_name,
        status: row.status,
        currentStageLabel: row.current_stage_label,
        progressPct: Number(row.progress_pct),
        systemCapacityKw: row.system_capacity_kw,
      })),
    };
  }

  // 3. Setup readiness (only for roles authorized to manage company settings)
  let setupItems: SetupReadinessItem[] = [];
  if (canConfigureSettings) {
    const availableSegments = resolveAvailableSegments(
      workspace.company.businessType
    );
    const readiness = settingsData
      ? computeQuotationSettingsReadiness({
          businessProfile: settingsData.businessProfile,
          bankDetails: settingsData.bankDetails,
          quotationDefaults: settingsData.quotationDefaults,
          canViewBankDetails: settingsData.canViewBankDetails,
          availableSegments,
        })
      : null;

    setupItems = buildWorkspaceSetupChecklist({
      logoUrl: workspace.company.logoUrl ?? settingsData?.businessProfile.logoUrl,
      readiness,
      canViewBankDetails: settingsData?.canViewBankDetails ?? false,
      settingsMigrationPending: settingsData?.migrationPending ?? true,
    });
  }

  return {
    leadsAndSurveys: {
      canReadLeads,
      canReadSurveys,
      migrationPending: leadsMigrationPending,
      errorMessage: leadsErrorMessage,
      metrics: leadMetrics,
      recentLeads,
      upcomingSurveys,
      attentionLeads,
    },
    quotations: quotationsState,
    projects: projectsState,
    setupChecklist: {
      visible: canConfigureSettings && setupItems.some((item) => !item.completed),
      items: setupItems,
      completedCount: setupItems.filter((item) => item.completed).length,
    },
    quickActions: {
      canCreateLead: hasPermission(role, "leads:create"),
      canScheduleSurvey: hasPermission(role, "surveys:submit"),
      canUseCalculator: hasPermission(role, "calculator:use"),
      canDraftQuotation: hasPermission(role, "quotations:draft"),
      canConfigureSettings,
    },
  };
}
