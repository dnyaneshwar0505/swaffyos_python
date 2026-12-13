import type { LeadStatus, SiteSurveyStatus } from "@/types/database";

export interface LeadsDashboardMetrics {
  totalLeads: number;
  newLeads: number;
  qualifiedLeads: number;
  surveysScheduled: number;
  followUpsDue: number;
  wonLeads: number;
  lostLeads: number;
  conversionRatePct: number;
}

export interface LeadMetricInput {
  status: LeadStatus;
  follow_up_at: string | null;
}

export interface SurveyMetricInput {
  status: SiteSurveyStatus;
}

/**
 * Computes real company pipeline KPIs strictly from queried database rows.
 * Never fabricates numbers; returns clean zeros when no records exist.
 */
export function computeLeadsDashboardMetrics(
  leads: readonly LeadMetricInput[],
  surveys: readonly SurveyMetricInput[],
  referenceNow: Date = new Date()
): LeadsDashboardMetrics {
  const totalLeads = leads.length;
  let newLeads = 0;
  let qualifiedLeads = 0;
  let followUpsDue = 0;
  let wonLeads = 0;
  let lostLeads = 0;

  const endOfDay = new Date(referenceNow);
  endOfDay.setHours(23, 59, 59, 999);
  const cutoffMs = endOfDay.getTime();

  for (const lead of leads) {
    if (lead.status === "new") {
      newLeads += 1;
    } else if (lead.status === "qualified") {
      qualifiedLeads += 1;
    } else if (lead.status === "won") {
      wonLeads += 1;
    } else if (lead.status === "lost") {
      lostLeads += 1;
    }

    if (
      lead.follow_up_at &&
      lead.status !== "won" &&
      lead.status !== "lost"
    ) {
      const followUpMs = new Date(lead.follow_up_at).getTime();
      if (!Number.isNaN(followUpMs) && followUpMs <= cutoffMs) {
        followUpsDue += 1;
      }
    }
  }

  const surveysScheduled = surveys.filter(
    (survey) =>
      survey.status === "scheduled" || survey.status === "in_progress"
  ).length;

  const conversionRatePct =
    totalLeads > 0 ? Math.round((wonLeads / totalLeads) * 1000) / 10 : 0;

  return {
    totalLeads,
    newLeads,
    qualifiedLeads,
    surveysScheduled,
    followUpsDue,
    wonLeads,
    lostLeads,
    conversionRatePct,
  };
}
