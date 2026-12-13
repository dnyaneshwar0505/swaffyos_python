import "server-only";

import type { User } from "@supabase/supabase-js";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { listCompanySolarCalculations } from "@/lib/calculator/queries";
import {
  parseSavedCalculationRow,
  type SavedCalculationView,
} from "@/lib/calculator/snapshot";
import type { WorkspaceAuthorizationContext } from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  computeLeadsDashboardMetrics,
  type LeadsDashboardMetrics,
} from "@/lib/leads/metrics";
import {
  listQuotationsForLead,
  type QuotationListItemView,
} from "@/lib/quotations/queries";
import { getWorkspaceBootstrapState, type ActiveWorkspaceSummary } from "@/lib/workspace/queries";
import type {
  LeadRequirementType,
  LeadSource,
  LeadStatus,
  SiteSurveyStatus,
  Tables,
} from "@/types/database";

export interface TeamMemberOption {
  userId: string;
  fullName: string;
  email: string;
  role: string;
}

export interface LeadListFilters {
  query?: string;
  status?: LeadStatus | "all";
  requirement?: LeadRequirementType | "all";
  source?: LeadSource | "all";
  assignedTo?: string | "all";
  dueOnly?: boolean;
}

export interface LeadWithAssignee extends Tables<"leads"> {
  assignedName: string | null;
  createdByName: string | null;
  surveyCount: number;
  latestSurveyStatus: SiteSurveyStatus | null;
}

export interface SurveyWithLead extends Tables<"site_surveys"> {
  customerName: string;
  customerPhone: string;
  requirementType: LeadRequirementType;
  surveyorName: string | null;
}

export interface LeadDetailData {
  lead: Tables<"leads">;
  activities: Array<
    Tables<"lead_activities"> & { actorName: string | null }
  >;
  surveys: Array<
    Tables<"site_surveys"> & {
      surveyorName: string | null;
      attachments: Tables<"site_survey_attachments">[];
    }
  >;
  solarCalculations: SavedCalculationView[];
  quotations: QuotationListItemView[];
  teamMembers: TeamMemberOption[];
  capabilities: {
    canEditLead: boolean;
    canAssignLead: boolean;
    canCreateSurveys: boolean;
    canSubmitSurveys: boolean;
    canApproveSurveys: boolean;
    canManageAttachments: boolean;
    canUseCalculator: boolean;
    canReadQuotations: boolean;
    canDraftQuotations: boolean;
    isCompanyAdmin: boolean;
  };
}

export type CompanyModuleContextResult =
  | { status: "needs_onboarding" }
  | { status: "error"; message: string }
  | {
      status: "ready";
      workspace: ActiveWorkspaceSummary;
      authContext: WorkspaceAuthorizationContext;
    };

export async function getActiveModuleContext(
  user: User
): Promise<CompanyModuleContextResult> {
  const bootstrap = await getWorkspaceBootstrapState(user);
  if (bootstrap.status === "needs_onboarding") {
    return { status: "needs_onboarding" };
  }
  if (bootstrap.status === "error") {
    return { status: "error", message: bootstrap.message };
  }

  return {
    status: "ready",
    workspace: bootstrap.workspace,
    authContext: {
      userId: user.id,
      companyId: bootstrap.workspace.company.id,
      role: bootstrap.workspace.membership.role,
      status: "active",
    },
  };
}

export async function listActiveCompanyTeamMembers(
  companyId: string
): Promise<TeamMemberOption[]> {
  const supabase = await createSupabaseServerClient();
  const { data: memberships, error: membershipError } = await supabase
    .from("company_memberships")
    .select("user_id, role")
    .eq("company_id", companyId)
    .eq("status", "active");

  if (membershipError || !memberships || memberships.length === 0) {
    return [];
  }

  const userIds = memberships.map((item) => item.user_id);
  const { data: profiles } = await supabase
    .from("profiles")
    .select("id, full_name, email")
    .in("id", userIds);

  const profileMap = new Map(
    (profiles ?? []).map((p) => [
      p.id,
      {
        fullName: p.full_name?.trim() || p.email?.split("@")[0] || "Team member",
        email: p.email ?? "",
      },
    ])
  );

  return memberships.map((member) => {
    const profile = profileMap.get(member.user_id);
    return {
      userId: member.user_id,
      fullName: profile?.fullName ?? "Team member",
      email: profile?.email ?? "",
      role: member.role,
    };
  });
}

export async function getCompanyPipelineOverview(
  context: WorkspaceAuthorizationContext
): Promise<{
  metrics: LeadsDashboardMetrics;
  recentLeads: LeadWithAssignee[];
  upcomingSurveys: SurveyWithLead[];
  migrationPending: boolean;
}> {
  const emptyMetrics = computeLeadsDashboardMetrics([], []);
  const canReadLeads = hasAnyPermission(context.role, [
    "leads:read_all",
    "leads:read_assigned",
  ]);
  const canReadSurveys = hasAnyPermission(context.role, [
    "surveys:read_all",
    "surveys:read_assigned",
  ]);

  if (!canReadLeads && !canReadSurveys) {
    return {
      metrics: emptyMetrics,
      recentLeads: [],
      upcomingSurveys: [],
      migrationPending: false,
    };
  }

  const supabase = await createSupabaseServerClient();

  const [leadsRes, surveysRes, teamMembers] = await Promise.all([
    canReadLeads
      ? supabase
          .from("leads")
          .select("*")
          .eq("company_id", context.companyId)
          .order("created_at", { ascending: false })
      : Promise.resolve({ data: [], error: null }),
    canReadSurveys
      ? supabase
          .from("site_surveys")
          .select("*")
          .eq("company_id", context.companyId)
          .order("scheduled_for", { ascending: true, nullsFirst: false })
      : Promise.resolve({ data: [], error: null }),
    listActiveCompanyTeamMembers(context.companyId),
  ]);

  const rawError = leadsRes.error?.message || surveysRes.error?.message || "";
  if (
    rawError.toLowerCase().includes("does not exist") ||
    rawError.toLowerCase().includes("schema cache")
  ) {
    return {
      metrics: emptyMetrics,
      recentLeads: [],
      upcomingSurveys: [],
      migrationPending: true,
    };
  }

  const leads = leadsRes.data ?? [];
  const surveys = surveysRes.data ?? [];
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

  return {
    metrics: computeLeadsDashboardMetrics(leads, surveys),
    recentLeads,
    upcomingSurveys,
    migrationPending: false,
  };
}

export async function listCompanyLeads(
  context: WorkspaceAuthorizationContext,
  filters: LeadListFilters = {}
): Promise<{
  leads: LeadWithAssignee[];
  teamMembers: TeamMemberOption[];
  metrics: LeadsDashboardMetrics;
  migrationPending: boolean;
}> {
  const canRead = hasAnyPermission(context.role, [
    "leads:read_all",
    "leads:read_assigned",
    "surveys:read_all",
    "surveys:read_assigned",
  ]);
  if (!canRead) {
    return {
      leads: [],
      teamMembers: [],
      metrics: computeLeadsDashboardMetrics([], []),
      migrationPending: false,
    };
  }

  const supabase = await createSupabaseServerClient();

  const [leadsRes, surveysRes, teamMembers] = await Promise.all([
    supabase
      .from("leads")
      .select("*")
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false }),
    supabase
      .from("site_surveys")
      .select("lead_id, status")
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false }),
    listActiveCompanyTeamMembers(context.companyId),
  ]);

  const rawError = leadsRes.error?.message || surveysRes.error?.message || "";
  if (
    rawError.toLowerCase().includes("does not exist") ||
    rawError.toLowerCase().includes("schema cache")
  ) {
    return {
      leads: [],
      teamMembers: [],
      metrics: computeLeadsDashboardMetrics([], []),
      migrationPending: true,
    };
  }

  const allLeads = leadsRes.data ?? [];
  const allSurveys = surveysRes.data ?? [];
  const metrics = computeLeadsDashboardMetrics(allLeads, allSurveys);

  const memberMap = new Map(
    teamMembers.map((member) => [member.userId, member.fullName])
  );
  const surveyStats = new Map<
    string,
    { count: number; latestStatus: SiteSurveyStatus }
  >();
  for (const s of allSurveys) {
    const existing = surveyStats.get(s.lead_id);
    if (!existing) {
      surveyStats.set(s.lead_id, { count: 1, latestStatus: s.status });
    } else {
      existing.count += 1;
    }
  }

  const endOfToday = new Date();
  endOfToday.setHours(23, 59, 59, 999);
  const cutoffMs = endOfToday.getTime();
  const normalizedQuery = filters.query?.trim().toLowerCase() ?? "";

  const filtered = allLeads.filter((lead) => {
    if (filters.status && filters.status !== "all" && lead.status !== filters.status) {
      return false;
    }
    if (
      filters.requirement &&
      filters.requirement !== "all" &&
      lead.requirement_type !== filters.requirement
    ) {
      return false;
    }
    if (
      filters.source &&
      filters.source !== "all" &&
      lead.lead_source !== filters.source
    ) {
      return false;
    }
    if (filters.assignedTo && filters.assignedTo !== "all") {
      if (filters.assignedTo === "unassigned") {
        if (lead.assigned_to !== null) {
          return false;
        }
      } else if (lead.assigned_to !== filters.assignedTo) {
        return false;
      }
    }
    if (filters.dueOnly) {
      if (!lead.follow_up_at || lead.status === "won" || lead.status === "lost") {
        return false;
      }
      const ms = new Date(lead.follow_up_at).getTime();
      if (Number.isNaN(ms) || ms > cutoffMs) {
        return false;
      }
    }
    if (normalizedQuery) {
      const haystack = [
        lead.customer_name,
        lead.phone,
        lead.email ?? "",
        lead.city ?? "",
        lead.state ?? "",
        lead.commercial_business_name ?? "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(normalizedQuery)) {
        return false;
      }
    }
    return true;
  });

  const mapped: LeadWithAssignee[] = filtered.map((lead) => {
    const stats = surveyStats.get(lead.id);
    return {
      ...lead,
      assignedName: lead.assigned_to
        ? (memberMap.get(lead.assigned_to) ?? "Assigned member")
        : null,
      createdByName: memberMap.get(lead.created_by) ?? null,
      surveyCount: stats?.count ?? 0,
      latestSurveyStatus: stats?.latestStatus ?? null,
    };
  });

  return {
    leads: mapped,
    teamMembers,
    metrics,
    migrationPending: false,
  };
}

export async function getCompanyLeadDetail(
  context: WorkspaceAuthorizationContext,
  leadId: string
): Promise<LeadDetailData | null> {
  const canRead = hasAnyPermission(context.role, [
    "leads:read_all",
    "leads:read_assigned",
    "surveys:read_all",
    "surveys:read_assigned",
  ]);
  if (!canRead) {
    return null;
  }

  const supabase = await createSupabaseServerClient();

  const canUseCalculator = hasPermission(context.role, "calculator:use");
  const canReadQuotations = hasAnyPermission(context.role, [
    "quotations:read_all",
    "quotations:read_assigned",
  ]);
  const canDraftQuotations = hasPermission(context.role, "quotations:draft");

  const [
    leadRes,
    activitiesRes,
    surveysRes,
    attachmentsRes,
    teamMembers,
    calculationsRes,
    quotations,
  ] = await Promise.all([
    supabase
      .from("leads")
      .select("*")
      .eq("company_id", context.companyId)
      .eq("id", leadId)
      .maybeSingle(),
    supabase
      .from("lead_activities")
      .select("*")
      .eq("company_id", context.companyId)
      .eq("lead_id", leadId)
      .order("created_at", { ascending: false }),
    supabase
      .from("site_surveys")
      .select("*")
      .eq("company_id", context.companyId)
      .eq("lead_id", leadId)
      .order("created_at", { ascending: false }),
    supabase
      .from("site_survey_attachments")
      .select("*")
      .eq("company_id", context.companyId)
      .eq("lead_id", leadId)
      .order("created_at", { ascending: false }),
    listActiveCompanyTeamMembers(context.companyId),
    canUseCalculator
      ? listCompanySolarCalculations(context, { leadId })
      : Promise.resolve({ calculations: [], migrationPending: false }),
    canReadQuotations
      ? listQuotationsForLead(context, leadId).catch(() => [] as QuotationListItemView[])
      : Promise.resolve([] as QuotationListItemView[]),
  ]);

  if (leadRes.error || !leadRes.data) {
    return null;
  }

  const lead = leadRes.data;
  const memberMap = new Map(
    teamMembers.map((member) => [member.userId, member.fullName])
  );

  const attachmentsBySurvey = new Map<
    string,
    Tables<"site_survey_attachments">[]
  >();
  for (const att of attachmentsRes.data ?? []) {
    const list = attachmentsBySurvey.get(att.survey_id) ?? [];
    list.push(att);
    attachmentsBySurvey.set(att.survey_id, list);
  }

  const canEditLead =
    hasPermission(context.role, "leads:update_all") ||
    (hasPermission(context.role, "leads:update_assigned") &&
      (lead.assigned_to === context.userId || lead.created_by === context.userId));

  const canCreateSurveys = hasPermission(context.role, "surveys:submit");
  const canApproveSurveys = hasPermission(context.role, "surveys:approve");
  const canManageAttachments = hasAnyPermission(context.role, [
    "surveys:submit",
    "surveys:approve",
  ]);
  const isCompanyAdmin =
    context.role === "owner" || context.role === "company_admin";

  const solarCalculations = calculationsRes.calculations.map((calc) =>
    parseSavedCalculationRow(calc, {
      createdByName: memberMap.get(calc.created_by) ?? "Team member",
      canDelete:
        canUseCalculator && (isCompanyAdmin || calc.created_by === context.userId),
    })
  );

  return {
    lead,
    activities: (activitiesRes.data ?? []).map((act) => ({
      ...act,
      actorName: act.actor_user_id
        ? (memberMap.get(act.actor_user_id) ?? "Team member")
        : "System",
    })),
    surveys: (surveysRes.data ?? []).map((survey) => ({
      ...survey,
      surveyorName: survey.surveyor_user_id
        ? (memberMap.get(survey.surveyor_user_id) ?? "Assigned surveyor")
        : null,
      attachments: attachmentsBySurvey.get(survey.id) ?? [],
    })),
    solarCalculations,
    quotations,
    teamMembers,
    capabilities: {
      canEditLead,
      canAssignLead: hasPermission(context.role, "leads:assign"),
      canCreateSurveys,
      canSubmitSurveys: canCreateSurveys,
      canApproveSurveys,
      canManageAttachments,
      canUseCalculator,
      canReadQuotations,
      canDraftQuotations,
      isCompanyAdmin,
    },
  };
}

export async function listCompanySurveys(
  context: WorkspaceAuthorizationContext,
  filters: {
    status?: SiteSurveyStatus | "all";
    surveyorId?: string | "all";
    query?: string;
  } = {}
): Promise<{
  surveys: SurveyWithLead[];
  leadsForSelect: Array<
    Pick<
      Tables<"leads">,
      "id" | "customer_name" | "phone" | "address" | "city" | "state" | "requirement_type"
    >
  >;
  teamMembers: TeamMemberOption[];
  migrationPending: boolean;
}> {
  const canReadSurveys = hasAnyPermission(context.role, [
    "surveys:read_all",
    "surveys:read_assigned",
  ]);
  if (!canReadSurveys) {
    return {
      surveys: [],
      leadsForSelect: [],
      teamMembers: [],
      migrationPending: false,
    };
  }

  const supabase = await createSupabaseServerClient();

  const [surveysRes, leadsRes, teamMembers] = await Promise.all([
    supabase
      .from("site_surveys")
      .select("*")
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false }),
    supabase
      .from("leads")
      .select("id, customer_name, phone, address, city, state, requirement_type")
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false }),
    listActiveCompanyTeamMembers(context.companyId),
  ]);

  const rawError = surveysRes.error?.message || leadsRes.error?.message || "";
  if (
    rawError.toLowerCase().includes("does not exist") ||
    rawError.toLowerCase().includes("schema cache")
  ) {
    return {
      surveys: [],
      leadsForSelect: [],
      teamMembers: [],
      migrationPending: true,
    };
  }

  const leads = leadsRes.data ?? [];
  const leadMap = new Map(leads.map((l) => [l.id, l]));
  const memberMap = new Map(
    teamMembers.map((member) => [member.userId, member.fullName])
  );
  const normalizedQuery = filters.query?.trim().toLowerCase() ?? "";

  const mapped: SurveyWithLead[] = (surveysRes.data ?? [])
    .filter((survey) => {
      if (
        filters.status &&
        filters.status !== "all" &&
        survey.status !== filters.status
      ) {
        return false;
      }
      if (filters.surveyorId && filters.surveyorId !== "all") {
        if (filters.surveyorId === "unassigned") {
          if (survey.surveyor_user_id !== null) {
            return false;
          }
        } else if (survey.surveyor_user_id !== filters.surveyorId) {
          return false;
        }
      }
      if (normalizedQuery) {
        const lead = leadMap.get(survey.lead_id);
        const haystack = [
          survey.site_address,
          survey.discom_name ?? "",
          lead?.customer_name ?? "",
          lead?.phone ?? "",
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(normalizedQuery)) {
          return false;
        }
      }
      return true;
    })
    .map((survey) => {
      const lead = leadMap.get(survey.lead_id);
      return {
        ...survey,
        customerName: lead?.customer_name ?? "Solar Lead",
        customerPhone: lead?.phone ?? "",
        requirementType: lead?.requirement_type ?? "residential",
        surveyorName: survey.surveyor_user_id
          ? (memberMap.get(survey.surveyor_user_id) ?? "Assigned surveyor")
          : null,
      };
    });

  return {
    surveys: mapped,
    leadsForSelect: leads,
    teamMembers,
    migrationPending: false,
  };
}
