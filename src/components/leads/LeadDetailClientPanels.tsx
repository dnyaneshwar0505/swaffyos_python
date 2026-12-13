"use client";

import { useState } from "react";
import { LeadForm } from "@/components/leads/LeadForm";
import { SiteSurveyForm } from "@/components/surveys/SiteSurveyForm";
import { SurveyAttachmentsPanel } from "@/components/surveys/SurveyAttachmentsPanel";
import { Button } from "@/components/ui/Button";
import { SurveyStatusBadge } from "@/components/ui/StatusBadge";
import type { TeamMemberOption } from "@/lib/leads/queries";
import type { BusinessType } from "@/lib/permissions/roles";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import {
  formatConnectionType,
  formatRoofType,
  formatShadingAssessment,
} from "@/schemas/leads";
import type { Tables } from "@/types/database";

interface SurveyWithAttachments extends Tables<"site_surveys"> {
  surveyorName: string | null;
  attachments: Tables<"site_survey_attachments">[];
}

interface LeadEditToggleProps {
  companyBusinessType: BusinessType;
  teamMembers: TeamMemberOption[];
  canAssign: boolean;
  currentUserId: string;
  lead: Tables<"leads">;
}

export function LeadEditPanel({
  companyBusinessType,
  teamMembers,
  canAssign,
  currentUserId,
  lead,
}: LeadEditToggleProps) {
  const [isEditing, setIsEditing] = useState(false);

  if (!isEditing) {
    return (
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => setIsEditing(true)}
      >
        Edit lead
      </Button>
    );
  }

  return (
    <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6">
      <div className="mb-4 flex items-center justify-between border-b border-slate-200 pb-3">
        <h2 className="text-sm font-semibold text-slate-900">
          Edit Lead Information
        </h2>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setIsEditing(false)}
        >
          Close
        </Button>
      </div>

      <LeadForm
        mode="edit"
        companyBusinessType={companyBusinessType}
        teamMembers={teamMembers}
        canAssign={canAssign}
        currentUserId={currentUserId}
        initialLead={lead}
        onSaved={() => setIsEditing(false)}
      />
    </div>
  );
}

interface LeadSurveysSectionProps {
  lead: Tables<"leads">;
  surveys: SurveyWithAttachments[];
  teamMembers: TeamMemberOption[];
  canCreateSurveys: boolean;
  canSubmitSurveys: boolean;
  canApproveSurveys: boolean;
  canManageAttachments: boolean;
  isCompanyAdmin: boolean;
  currentUserId: string;
}

export function LeadSurveysSection({
  lead,
  surveys,
  teamMembers,
  canCreateSurveys,
  canSubmitSurveys,
  canApproveSurveys,
  canManageAttachments,
  isCompanyAdmin,
  currentUserId,
}: LeadSurveysSectionProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingSurveyId, setEditingSurveyId] = useState<string | null>(null);

  const defaultSiteAddress = [lead.address, lead.city, lead.state]
    .filter(Boolean)
    .join(", ");

  return (
    <section
      aria-labelledby="lead-surveys-heading"
      className="rounded-xl border border-slate-200 bg-white p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2
            id="lead-surveys-heading"
            className="text-sm font-semibold text-slate-900"
          >
            Site Surveys ({surveys.length})
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Schedule technical visits, capture roof &amp; DISCOM data, and attach site files.
          </p>
        </div>

        {canCreateSurveys ? (
          <Button
            type="button"
            variant={showCreateForm ? "secondary" : "primary"}
            size="sm"
            onClick={() => setShowCreateForm((prev) => !prev)}
          >
            {showCreateForm ? "Cancel" : "Schedule site survey"}
          </Button>
        ) : null}
      </div>

      {showCreateForm ? (
        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
          <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-600">
            New Site Survey
          </p>
          <SiteSurveyForm
            mode="create"
            teamMembers={teamMembers}
            canApprove={canApproveSurveys}
            lockedLeadId={lead.id}
            defaultSiteAddress={defaultSiteAddress}
            onSaved={() => setShowCreateForm(false)}
          />
        </div>
      ) : null}

      {surveys.length === 0 && !showCreateForm ? (
        <div className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 p-6 text-center">
          <p className="text-sm font-medium text-slate-700">
            No site surveys scheduled yet
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Schedule a site survey to assess roof area, shading, and sanctioned load.
          </p>
        </div>
      ) : null}

      <div className="mt-4 space-y-4">
        {surveys.map((survey) => {
          const isEditing = editingSurveyId === survey.id;
          const canEditThisSurvey =
            isCompanyAdmin ||
            canApproveSurveys ||
            (canSubmitSurveys &&
              (survey.surveyor_user_id === currentUserId ||
                survey.created_by === currentUserId));

          return (
            <article
              key={survey.id}
              className="rounded-lg border border-slate-200 bg-white p-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <SurveyStatusBadge status={survey.status} />
                    <span className="text-xs text-slate-500">
                      {survey.scheduled_for
                        ? `Scheduled: ${formatDisplayDateTime(survey.scheduled_for)}`
                        : "Date not set"}
                    </span>
                    {survey.completed_at ? (
                      <span className="text-xs font-medium text-emerald-700">
                        · Completed {formatDisplayDateTime(survey.completed_at)}
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-1.5 text-sm font-medium text-slate-900">
                    {survey.site_address}
                  </p>
                </div>

                {canEditThisSurvey ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setEditingSurveyId(isEditing ? null : survey.id)
                    }
                  >
                    {isEditing ? "Close editor" : "Update survey"}
                  </Button>
                ) : null}
              </div>

              {isEditing ? (
                <div className="mt-4 border-t border-slate-200 pt-4">
                  <SiteSurveyForm
                    mode="edit"
                    teamMembers={teamMembers}
                    canApprove={canApproveSurveys}
                    lockedLeadId={lead.id}
                    initialSurvey={survey}
                    onSaved={() => setEditingSurveyId(null)}
                  />
                </div>
              ) : (
                <dl className="mt-4 grid gap-3 border-t border-slate-100 pt-3 text-xs sm:grid-cols-3">
                  <div>
                    <dt className="text-slate-500">Surveyor</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {survey.surveyorName ?? "Unassigned"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Roof &amp; Area</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {formatRoofType(survey.roof_type)}
                      {survey.available_roof_area_sqft !== null
                        ? ` · ${survey.available_roof_area_sqft} sq ft`
                        : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Shading</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {formatShadingAssessment(survey.shading_assessment)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Connection &amp; DISCOM</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {formatConnectionType(survey.electricity_connection_type)}
                      {survey.discom_name ? ` · ${survey.discom_name}` : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Sanctioned Load</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {survey.sanctioned_load_kw !== null
                        ? `${survey.sanctioned_load_kw} kW`
                        : "Not recorded"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Recommended Size</dt>
                    <dd className="mt-0.5 font-medium text-slate-900">
                      {survey.recommended_capacity_kw !== null
                        ? `${survey.recommended_capacity_kw} kW`
                        : "Pending"}
                    </dd>
                  </div>
                </dl>
              )}

              {survey.survey_notes && !isEditing ? (
                <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-xs leading-relaxed text-slate-700">
                  {survey.survey_notes}
                </p>
              ) : null}

              <SurveyAttachmentsPanel
                surveyId={survey.id}
                leadId={lead.id}
                attachments={survey.attachments}
                canAddAttachments={canManageAttachments}
                isCompanyAdmin={isCompanyAdmin}
                currentUserId={currentUserId}
              />
            </article>
          );
        })}
      </div>
    </section>
  );
}
