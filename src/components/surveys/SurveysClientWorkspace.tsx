"use client";

import { useState } from "react";
import Link from "next/link";
import {
  SiteSurveyForm,
  type LeadSelectOption,
} from "@/components/surveys/SiteSurveyForm";
import { Button } from "@/components/ui/Button";
import { SurveyStatusBadge } from "@/components/ui/StatusBadge";
import type { SurveyWithLead, TeamMemberOption } from "@/lib/leads/queries";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import {
  formatConnectionType,
  formatRequirementType,
  formatRoofType,
} from "@/schemas/leads";

interface SurveysClientWorkspaceProps {
  surveys: SurveyWithLead[];
  leadsForSelect: LeadSelectOption[];
  teamMembers: TeamMemberOption[];
  canCreateSurveys: boolean;
  canSubmitSurveys: boolean;
  canApproveSurveys: boolean;
  isCompanyAdmin: boolean;
  currentUserId: string;
}

export function SurveysClientWorkspace({
  surveys,
  leadsForSelect,
  teamMembers,
  canCreateSurveys,
  canSubmitSurveys,
  canApproveSurveys,
  isCompanyAdmin,
  currentUserId,
}: SurveysClientWorkspaceProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingSurveyId, setEditingSurveyId] = useState<string | null>(null);

  return (
    <div className="space-y-6">
      {canCreateSurveys ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-slate-500">
            Showing {surveys.length}{" "}
            {surveys.length === 1 ? "site survey" : "site surveys"}
          </p>

          <Button
            type="button"
            size="sm"
            variant={showCreateForm ? "secondary" : "primary"}
            disabled={leadsForSelect.length === 0 && !showCreateForm}
            onClick={() => setShowCreateForm((prev) => !prev)}
          >
            {showCreateForm ? "Close form" : "Schedule site survey"}
          </Button>
        </div>
      ) : null}

      {showCreateForm ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6">
          <h2 className="mb-4 border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
            Schedule New Site Survey
          </h2>
          <SiteSurveyForm
            mode="create"
            teamMembers={teamMembers}
            canApprove={canApproveSurveys}
            leadsForSelect={leadsForSelect}
            onSaved={() => setShowCreateForm(false)}
          />
        </div>
      ) : null}

      {surveys.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-semibold text-slate-900">
            No site surveys found
          </p>
          <p className="mt-1 text-xs text-slate-500">
            {leadsForSelect.length === 0
              ? "Add a solar lead first, then schedule a rooftop or ground-mount site survey."
              : "Schedule a site survey to assign a surveyor and record site specifications."}
          </p>
          <div className="mt-4 flex justify-center gap-3">
            {leadsForSelect.length === 0 ? (
              <Link
                href="/leads/new"
                className="inline-flex h-9 items-center rounded-lg bg-slate-900 px-3.5 text-xs font-medium text-white hover:bg-slate-800"
              >
                Add first lead
              </Link>
            ) : canCreateSurveys && !showCreateForm ? (
              <Button
                type="button"
                size="sm"
                onClick={() => setShowCreateForm(true)}
              >
                Schedule site survey
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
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
                className="rounded-xl border border-slate-200 bg-white p-5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/leads/${survey.lead_id}`}
                        className="text-sm font-semibold text-slate-900 hover:underline"
                      >
                        {survey.customerName}
                      </Link>
                      <SurveyStatusBadge status={survey.status} />
                      <span className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-600">
                        {formatRequirementType(survey.requirementType)}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600">
                      {survey.site_address}
                    </p>
                  </div>

                  <div className="flex items-center gap-2">
                    <Link
                      href={`/leads/${survey.lead_id}`}
                      className="inline-flex h-9 items-center rounded-lg border border-slate-300 bg-white px-3 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      Open lead
                    </Link>
                    {canEditThisSurvey ? (
                      <Button
                        type="button"
                        size="sm"
                        variant={isEditing ? "secondary" : "primary"}
                        onClick={() =>
                          setEditingSurveyId(isEditing ? null : survey.id)
                        }
                      >
                        {isEditing ? "Close" : "Update survey"}
                      </Button>
                    ) : null}
                  </div>
                </div>

                {isEditing ? (
                  <div className="mt-4 border-t border-slate-200 pt-4">
                    <SiteSurveyForm
                      mode="edit"
                      teamMembers={teamMembers}
                      canApprove={canApproveSurveys}
                      lockedLeadId={survey.lead_id}
                      initialSurvey={survey}
                      onSaved={() => setEditingSurveyId(null)}
                    />
                  </div>
                ) : (
                  <dl className="mt-4 grid gap-3 border-t border-slate-100 pt-3 text-xs sm:grid-cols-2 lg:grid-cols-5">
                    <div>
                      <dt className="text-slate-500">Scheduled</dt>
                      <dd className="mt-0.5 font-medium text-slate-900">
                        {formatDisplayDateTime(survey.scheduled_for)}
                      </dd>
                    </div>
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
                      <dt className="text-slate-500">Connection / Load</dt>
                      <dd className="mt-0.5 font-medium text-slate-900">
                        {formatConnectionType(
                          survey.electricity_connection_type
                        )}
                        {survey.sanctioned_load_kw !== null
                          ? ` · ${survey.sanctioned_load_kw} kW`
                          : ""}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">Recommended</dt>
                      <dd className="mt-0.5 font-medium text-slate-900">
                        {survey.recommended_capacity_kw !== null
                          ? `${survey.recommended_capacity_kw} kW`
                          : "Pending"}
                      </dd>
                    </div>
                  </dl>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
