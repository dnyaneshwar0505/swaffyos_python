"use server";

import { revalidatePath } from "next/cache";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { getZodFieldErrors } from "@/schemas/auth";
import {
  formatLeadStatus,
  formatSurveyStatus,
  leadFormSchema,
  leadNoteSchema,
  siteSurveyFormSchema,
  surveyAttachmentSchema,
  type LeadFormRawInput,
  type SiteSurveyFormRawInput,
} from "@/schemas/leads";
import { mapLeadModuleDbError } from "@/lib/leads/errors";
import { getActiveModuleContext } from "@/lib/leads/queries";
import type { LeadActivityType, LeadStatus, SiteSurveyStatus } from "@/types/database";

export type ActionResult<TField extends string = string> =
  | { status: "ok"; id?: string; message?: string }
  | {
      status: "validation_error";
      fieldErrors: Partial<Record<TField, string>>;
      message: string;
    }
  | { status: "error"; message: string };

async function getAuthenticatedActionContext(): Promise<
  | { ok: false; error: string }
  | {
      ok: true;
      supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
      user: NonNullable<
        Awaited<
          ReturnType<
            Awaited<ReturnType<typeof createSupabaseServerClient>>["auth"]["getUser"]
          >
        >["data"]["user"]
      >;
      authContext: NonNullable<
        Extract<
          Awaited<ReturnType<typeof getActiveModuleContext>>,
          { status: "ready" }
        >["authContext"]
      >;
    }
> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    return { ok: false, error: "Your session expired. Please sign in again." };
  }

  const moduleContext = await getActiveModuleContext(user);
  if (moduleContext.status !== "ready") {
    return {
      ok: false,
      error: "Active company workspace membership is required.",
    };
  }

  return {
    ok: true,
    supabase,
    user,
    authContext: moduleContext.authContext,
  };
}

async function ensureActiveCompanyMember(
  companyId: string,
  targetUserId: string | null
): Promise<boolean> {
  if (!targetUserId) {
    return true;
  }

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("company_memberships")
    .select("user_id")
    .eq("company_id", companyId)
    .eq("user_id", targetUserId)
    .eq("status", "active")
    .maybeSingle();

  return Boolean(data);
}

function revalidateLeadAndSurveyPaths(leadId?: string) {
  revalidatePath("/workspace");
  revalidatePath("/leads");
  revalidatePath("/surveys");
  if (leadId) {
    revalidatePath(`/leads/${leadId}`);
  }
}

export async function createLeadAction(
  rawInput: LeadFormRawInput
): Promise<ActionResult<keyof LeadFormRawInput>> {
  const parsed = leadFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please review the highlighted lead details.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  if (!hasPermission(authContext.role, "leads:create")) {
    return {
      status: "error",
      message: "Your role does not permit creating leads.",
    };
  }

  const data = parsed.data;
  const canAssignOthers = hasPermission(authContext.role, "leads:assign");
  const assignedTo = canAssignOthers
    ? data.assignedTo
    : data.assignedTo === user.id
      ? user.id
      : user.id;

  if (assignedTo && !(await ensureActiveCompanyMember(authContext.companyId, assignedTo))) {
    return {
      status: "error",
      message: "Selected assignee is not an active member of this company.",
    };
  }

  const isCommercial = data.requirementType === "commercial";

  const { data: insertedLead, error: insertError } = await supabase
    .from("leads")
    .insert({
      company_id: authContext.companyId,
      customer_name: data.customerName,
      phone: data.phone,
      email: data.email,
      city: data.city || null,
      state: data.state || null,
      address: data.address || null,
      customer_type: data.customerType,
      requirement_type: data.requirementType,
      monthly_bill_inr: data.monthlyBillInr,
      monthly_consumption_kwh: data.monthlyConsumptionKwh,
      expected_capacity_kw: data.expectedCapacityKw,
      commercial_business_name: isCommercial
        ? data.commercialBusinessName || null
        : null,
      gst_number: isCommercial ? data.gstNumber || null : null,
      roof_ownership: isCommercial ? null : data.roofOwnership,
      lead_source: data.leadSource,
      status: data.status,
      assigned_to: assignedTo,
      created_by: user.id,
      follow_up_at: data.followUpAt,
      notes: data.notes || null,
      lost_reason: data.status === "lost" ? data.lostReason || null : null,
    })
    .select("id")
    .single();

  if (insertError || !insertedLead) {
    return {
      status: "error",
      message: mapLeadModuleDbError(insertError?.message),
    };
  }

  await supabase.from("lead_activities").insert({
    company_id: authContext.companyId,
    lead_id: insertedLead.id,
    actor_user_id: user.id,
    activity_type: "lead_created",
    summary: `Lead created with status ${formatLeadStatus(data.status)}`,
    details: data.notes || null,
  });

  revalidateLeadAndSurveyPaths(insertedLead.id);
  return { status: "ok", id: insertedLead.id, message: "Lead created." };
}

export async function updateLeadAction(
  leadId: string,
  rawInput: LeadFormRawInput
): Promise<ActionResult<keyof LeadFormRawInput>> {
  const parsed = leadFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please review the highlighted lead details.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  const canUpdateAll = hasPermission(authContext.role, "leads:update_all");
  const canUpdateAssigned = hasPermission(authContext.role, "leads:update_assigned");
  if (!canUpdateAll && !canUpdateAssigned) {
    return {
      status: "error",
      message: "Your role does not permit updating leads.",
    };
  }

  const { data: existingLead, error: existingError } = await supabase
    .from("leads")
    .select("id, status, assigned_to, follow_up_at, created_by")
    .eq("company_id", authContext.companyId)
    .eq("id", leadId)
    .maybeSingle();

  if (existingError || !existingLead) {
    return {
      status: "error",
      message: "Lead not found in your active workspace.",
    };
  }

  if (
    !canUpdateAll &&
    existingLead.assigned_to !== user.id &&
    existingLead.created_by !== user.id
  ) {
    return {
      status: "error",
      message: "You can only update leads assigned to or created by you.",
    };
  }

  const data = parsed.data;
  const canAssign = hasPermission(authContext.role, "leads:assign");
  const nextAssignedTo = canAssign ? data.assignedTo : existingLead.assigned_to;

  if (
    nextAssignedTo &&
    !(await ensureActiveCompanyMember(authContext.companyId, nextAssignedTo))
  ) {
    return {
      status: "error",
      message: "Selected assignee is not an active member of this company.",
    };
  }

  const isCommercial = data.requirementType === "commercial";

  const { data: updatedLead, error: updateError } = await supabase
    .from("leads")
    .update({
      customer_name: data.customerName,
      phone: data.phone,
      email: data.email,
      city: data.city || null,
      state: data.state || null,
      address: data.address || null,
      customer_type: data.customerType,
      requirement_type: data.requirementType,
      monthly_bill_inr: data.monthlyBillInr,
      monthly_consumption_kwh: data.monthlyConsumptionKwh,
      expected_capacity_kw: data.expectedCapacityKw,
      commercial_business_name: isCommercial
        ? data.commercialBusinessName || null
        : null,
      gst_number: isCommercial ? data.gstNumber || null : null,
      roof_ownership: data.roofOwnership,
      lead_source: data.leadSource,
      status: data.status,
      assigned_to: nextAssignedTo,
      follow_up_at: data.followUpAt,
      notes: data.notes || null,
      lost_reason: data.status === "lost" ? data.lostReason || null : null,
    })
    .eq("company_id", authContext.companyId)
    .eq("id", leadId)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return {
      status: "error",
      message: mapLeadModuleDbError(updateError.message),
    };
  }

  if (!updatedLead) {
    return {
      status: "error",
      message: "You do not have permission to update this lead, or it no longer exists.",
    };
  }

  const activities: Array<{
    company_id: string;
    lead_id: string;
    actor_user_id: string;
    activity_type: LeadActivityType;
    summary: string;
  }> = [];

  if (existingLead.status !== data.status) {
    activities.push({
      company_id: authContext.companyId,
      lead_id: leadId,
      actor_user_id: user.id,
      activity_type: "status_changed",
      summary: `Status changed from ${formatLeadStatus(existingLead.status)} to ${formatLeadStatus(data.status)}`,
    });
  }

  if (existingLead.assigned_to !== nextAssignedTo) {
    activities.push({
      company_id: authContext.companyId,
      lead_id: leadId,
      actor_user_id: user.id,
      activity_type: "assigned",
      summary: nextAssignedTo
        ? "Lead assigned to a team member"
        : "Lead assignment cleared",
    });
  }

  if (existingLead.follow_up_at !== data.followUpAt && data.followUpAt) {
    activities.push({
      company_id: authContext.companyId,
      lead_id: leadId,
      actor_user_id: user.id,
      activity_type: "follow_up_scheduled",
      summary: "Follow-up date updated",
    });
  }

  if (activities.length === 0) {
    activities.push({
      company_id: authContext.companyId,
      lead_id: leadId,
      actor_user_id: user.id,
      activity_type: "lead_updated",
      summary: "Lead details updated",
    });
  }

  await supabase.from("lead_activities").insert(activities);

  revalidateLeadAndSurveyPaths(leadId);
  return { status: "ok", id: leadId, message: "Lead updated." };
}

export async function addLeadNoteAndFollowUpAction(input: {
  leadId: string;
  note: string;
  followUpAt: string;
  status?: LeadStatus;
}): Promise<ActionResult<"note" | "followUpAt" | "status">> {
  const parsed = leadNoteSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please enter a valid note or follow-up update.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  if (
    !hasAnyPermission(authContext.role, [
      "leads:update_all",
      "leads:update_assigned",
      "surveys:submit",
    ])
  ) {
    return {
      status: "error",
      message: "You do not have permission to update this lead.",
    };
  }

  const data = parsed.data;
  const { data: existingLead } = await supabase
    .from("leads")
    .select("id, status")
    .eq("company_id", authContext.companyId)
    .eq("id", data.leadId)
    .maybeSingle();

  if (!existingLead) {
    return { status: "error", message: "Lead not found." };
  }

  if (
    data.followUpAt !== undefined ||
    (data.status && data.status !== existingLead.status)
  ) {
    const canUpdateLead = hasAnyPermission(authContext.role, [
      "leads:update_all",
      "leads:update_assigned",
    ]);
    if (canUpdateLead) {
      const updatePayload: { follow_up_at?: string | null; status?: LeadStatus } = {
        follow_up_at: data.followUpAt,
      };
      if (data.status) {
        updatePayload.status = data.status;
      }
      const { error: updateError } = await supabase
        .from("leads")
        .update(updatePayload)
        .eq("company_id", authContext.companyId)
        .eq("id", data.leadId);

      if (updateError) {
        return {
          status: "error",
          message: mapLeadModuleDbError(updateError.message),
        };
      }
    }
  }

  const { error: activityError } = await supabase.from("lead_activities").insert({
    company_id: authContext.companyId,
    lead_id: data.leadId,
    actor_user_id: user.id,
    activity_type: "note_added",
    summary:
      hasAnyPermission(authContext.role, ["leads:update_all", "leads:update_assigned"]) &&
      data.status &&
      data.status !== existingLead.status
        ? `Note added · Status updated to ${formatLeadStatus(data.status)}`
        : "Follow-up note added",
    details: data.note,
  });

  if (activityError) {
    return {
      status: "error",
      message: mapLeadModuleDbError(activityError.message),
    };
  }

  revalidateLeadAndSurveyPaths(data.leadId);
  return { status: "ok", message: "Activity recorded." };
}

export async function createSiteSurveyAction(
  rawInput: SiteSurveyFormRawInput
): Promise<ActionResult<keyof SiteSurveyFormRawInput>> {
  const parsed = siteSurveyFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please review the site survey details.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  if (!hasPermission(authContext.role, "surveys:submit")) {
    return {
      status: "error",
      message: "Your role does not permit scheduling or submitting site surveys.",
    };
  }

  const data = parsed.data;
  if (data.status === "approved" && !hasPermission(authContext.role, "surveys:approve")) {
    return {
      status: "error",
      message: "Only owners, company admins, or project managers can approve site surveys.",
    };
  }

  const isAdmin =
    authContext.role === "owner" || authContext.role === "company_admin";
  if (!isAdmin && data.surveyorUserId && data.surveyorUserId !== user.id) {
    return {
      status: "error",
      message: "Surveyors can only assign site surveys to themselves.",
    };
  }

  if (
    data.surveyorUserId &&
    !(await ensureActiveCompanyMember(authContext.companyId, data.surveyorUserId))
  ) {
    return {
      status: "error",
      message: "Assigned surveyor must be an active member of this company.",
    };
  }

  const { data: parentLead, error: leadLookupError } = await supabase
    .from("leads")
    .select("id, status")
    .eq("company_id", authContext.companyId)
    .eq("id", data.leadId)
    .maybeSingle();

  if (leadLookupError || !parentLead) {
    return {
      status: "error",
      message: "Lead not found in your active company workspace.",
    };
  }

  const { data: survey, error: insertError } = await supabase
    .from("site_surveys")
    .insert({
      company_id: authContext.companyId,
      lead_id: data.leadId,
      status: data.status,
      scheduled_for: data.scheduledFor,
      surveyor_user_id: data.surveyorUserId,
      created_by: user.id,
      site_address: data.siteAddress,
      roof_type: data.roofType,
      available_roof_area_sqft: data.availableRoofAreaSqft,
      shading_assessment: data.shadingAssessment,
      electricity_connection_type: data.electricityConnectionType,
      discom_name: data.discomName || null,
      sanctioned_load_kw: data.sanctionedLoadKw,
      recommended_capacity_kw: data.recommendedCapacityKw,
      survey_notes: data.surveyNotes || null,
    })
    .select("id")
    .single();

  if (insertError || !survey) {
    return {
      status: "error",
      message: mapLeadModuleDbError(insertError?.message),
    };
  }

  // Synchronize lead pipeline status automatically when appropriate
  const shouldAdvanceToScheduled =
    data.status === "scheduled" &&
    ["new", "contacted", "qualified"].includes(parentLead.status);
  const shouldAdvanceToCompleted =
    (data.status === "completed" || data.status === "approved") &&
    ["new", "contacted", "qualified", "survey_scheduled"].includes(
      parentLead.status
    );

  if (
    (shouldAdvanceToCompleted || shouldAdvanceToScheduled) &&
    hasAnyPermission(authContext.role, ["leads:update_all", "leads:update_assigned"])
  ) {
    await supabase
      .from("leads")
      .update({
        status: shouldAdvanceToCompleted
          ? "survey_completed"
          : "survey_scheduled",
      })
      .eq("company_id", authContext.companyId)
      .eq("id", data.leadId);
  }

  await supabase.from("lead_activities").insert({
    company_id: authContext.companyId,
    lead_id: data.leadId,
    actor_user_id: user.id,
    activity_type:
      data.status === "completed" || data.status === "approved"
        ? "survey_completed"
        : "survey_scheduled",
    summary: `Site survey ${formatSurveyStatus(data.status).toLowerCase()}`,
    details: data.surveyNotes || data.siteAddress,
  });

  revalidateLeadAndSurveyPaths(data.leadId);
  return { status: "ok", id: survey.id, message: "Site survey saved." };
}

export async function updateSiteSurveyAction(
  surveyId: string,
  rawInput: SiteSurveyFormRawInput
): Promise<ActionResult<keyof SiteSurveyFormRawInput>> {
  const parsed = siteSurveyFormSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please review the site survey details.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  if (!hasAnyPermission(authContext.role, ["surveys:submit", "surveys:approve"])) {
    return {
      status: "error",
      message: "Your role does not permit updating site surveys.",
    };
  }

  const data = parsed.data;
  if (data.status === "approved" && !hasPermission(authContext.role, "surveys:approve")) {
    return {
      status: "error",
      message: "Only admins, owners, or project managers can mark a survey as approved.",
    };
  }

  const canAssignOtherSurveyors =
    authContext.role === "owner" ||
    authContext.role === "company_admin" ||
    authContext.role === "project_manager";

  if (
    !canAssignOtherSurveyors &&
    data.surveyorUserId &&
    data.surveyorUserId !== user.id
  ) {
    return {
      status: "error",
      message: "Surveyors cannot reassign surveys to other team members.",
    };
  }

  if (
    data.surveyorUserId &&
    !(await ensureActiveCompanyMember(authContext.companyId, data.surveyorUserId))
  ) {
    return {
      status: "error",
      message: "Assigned surveyor must be an active member of this company.",
    };
  }

  const { data: existingSurvey, error: existingError } = await supabase
    .from("site_surveys")
    .select("id, lead_id, status")
    .eq("company_id", authContext.companyId)
    .eq("id", surveyId)
    .maybeSingle();

  if (existingError || !existingSurvey) {
    return { status: "error", message: "Site survey not found." };
  }

  const { data: updatedSurvey, error: updateError } = await supabase
    .from("site_surveys")
    .update({
      status: data.status,
      scheduled_for: data.scheduledFor,
      surveyor_user_id: data.surveyorUserId,
      site_address: data.siteAddress,
      roof_type: data.roofType,
      available_roof_area_sqft: data.availableRoofAreaSqft,
      shading_assessment: data.shadingAssessment,
      electricity_connection_type: data.electricityConnectionType,
      discom_name: data.discomName || null,
      sanctioned_load_kw: data.sanctionedLoadKw,
      recommended_capacity_kw: data.recommendedCapacityKw,
      survey_notes: data.surveyNotes || null,
    })
    .eq("company_id", authContext.companyId)
    .eq("id", surveyId)
    .select("id")
    .maybeSingle();

  if (updateError) {
    return {
      status: "error",
      message: mapLeadModuleDbError(updateError.message),
    };
  }

  if (!updatedSurvey) {
    return {
      status: "error",
      message:
        "You do not have permission to update this site survey, or it no longer exists.",
    };
  }

  if (
    (data.status === "completed" || data.status === "approved") &&
    hasAnyPermission(authContext.role, ["leads:update_all", "leads:update_assigned"])
  ) {
    const { data: leadRow } = await supabase
      .from("leads")
      .select("status")
      .eq("company_id", authContext.companyId)
      .eq("id", existingSurvey.lead_id)
      .maybeSingle();

    if (
      leadRow &&
      ["new", "contacted", "qualified", "survey_scheduled"].includes(
        leadRow.status
      )
    ) {
      await supabase
        .from("leads")
        .update({ status: "survey_completed" })
        .eq("company_id", authContext.companyId)
        .eq("id", existingSurvey.lead_id);
    }
  }

  const nextStatus: SiteSurveyStatus = data.status;
  await supabase.from("lead_activities").insert({
    company_id: authContext.companyId,
    lead_id: existingSurvey.lead_id,
    actor_user_id: user.id,
    activity_type:
      nextStatus === "completed" || nextStatus === "approved"
        ? "survey_completed"
        : "survey_updated",
    summary:
      existingSurvey.status !== nextStatus
        ? `Survey status updated to ${formatSurveyStatus(nextStatus)}`
        : "Site survey details updated",
    details: data.surveyNotes || null,
  });

  revalidateLeadAndSurveyPaths(existingSurvey.lead_id);
  return { status: "ok", id: surveyId, message: "Site survey updated." };
}

export async function addSurveyAttachmentAction(input: {
  surveyId: string;
  leadId: string;
  attachmentKind:
    | "site_photo"
    | "electricity_bill"
    | "roof_layout"
    | "document"
    | "other";
  title: string;
  fileUrl: string;
  notes: string;
}): Promise<
  ActionResult<"attachmentKind" | "title" | "fileUrl" | "notes">
> {
  const parsed = surveyAttachmentSchema.safeParse(input);
  if (!parsed.success) {
    return {
      status: "validation_error",
      fieldErrors: getZodFieldErrors(parsed.error),
      message: "Please check the attachment details.",
    };
  }

  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, user, authContext } = ctx;
  if (
    !hasAnyPermission(authContext.role, [
      "surveys:submit",
      "surveys:approve",
    ])
  ) {
    return {
      status: "error",
      message: "Your role does not permit adding survey attachments.",
    };
  }

  const data = parsed.data;
  const { error: insertError } = await supabase
    .from("site_survey_attachments")
    .insert({
      company_id: authContext.companyId,
      survey_id: data.surveyId,
      lead_id: data.leadId,
      attachment_kind: data.attachmentKind,
      title: data.title,
      file_url: data.fileUrl,
      notes: data.notes || null,
      uploaded_by: user.id,
    });

  if (insertError) {
    return {
      status: "error",
      message: mapLeadModuleDbError(insertError.message),
    };
  }

  revalidateLeadAndSurveyPaths(data.leadId);
  return { status: "ok", message: "Attachment linked to site survey." };
}

export async function deleteSurveyAttachmentAction(
  attachmentId: string,
  leadId: string
): Promise<ActionResult> {
  const ctx = await getAuthenticatedActionContext();
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { supabase, authContext } = ctx;
  if (
    !hasAnyPermission(authContext.role, ["surveys:submit", "surveys:approve"])
  ) {
    return {
      status: "error",
      message: "Your role does not permit removing survey attachments.",
    };
  }

  const { data: deletedAttachment, error } = await supabase
    .from("site_survey_attachments")
    .delete()
    .eq("company_id", authContext.companyId)
    .eq("id", attachmentId)
    .select("id")
    .maybeSingle();

  if (error) {
    return { status: "error", message: mapLeadModuleDbError(error.message) };
  }

  if (!deletedAttachment) {
    return {
      status: "error",
      message:
        "You can only remove attachments you uploaded unless you are a company admin.",
    };
  }

  revalidateLeadAndSurveyPaths(leadId);
  return { status: "ok", message: "Attachment removed." };
}
