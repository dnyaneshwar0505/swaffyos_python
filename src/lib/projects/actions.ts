"use server";

import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import { getActiveModuleContext } from "@/lib/leads/queries";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import {
  authorizeQuotationConversion,
  authorizeStageTransition,
  type StageProgressInput,
} from "@/lib/projects/engine";
import { mapProjectDbError } from "@/lib/projects/errors";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  assignProjectMemberSchema,
  convertQuotationToProjectSchema,
  removeProjectMemberSchema,
  transitionProjectStageSchema,
  updateProjectDetailsSchema,
  type AssignProjectMemberInput,
  type ConvertQuotationToProjectInput,
  type RemoveProjectMemberInput,
  type TransitionProjectStageInput,
  type UpdateProjectDetailsInput,
} from "@/schemas/projects";
import type { Database, Tables } from "@/types/database";

export type ProjectActionResult =
  | {
      status: "ok";
      projectId?: string;
      projectNumber?: string;
      alreadyApplied?: boolean;
      message: string;
    }
  | {
      status: "validation_error";
      message: string;
      fieldErrors: Record<string, string>;
    }
  | { status: "error"; message: string };

export interface ProjectActionDeps {
  authContext?: WorkspaceAuthorizationContext;
  supabase?: SupabaseClient<Database>;
}

function zodIssuesToFieldErrors(
  issues: Array<{ path: PropertyKey[]; message: string }>
): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

async function resolveProjectActionContext(deps?: ProjectActionDeps): Promise<
  | {
      ok: true;
      authContext: WorkspaceAuthorizationContext;
      supabase: SupabaseClient<Database>;
    }
  | { ok: false; error: string }
> {
  if (deps?.authContext && deps?.supabase) {
    return { ok: true, authContext: deps.authContext, supabase: deps.supabase };
  }

  const supabase = deps?.supabase ?? (await createSupabaseServerClient());
  if (deps?.authContext) {
    return { ok: true, authContext: deps.authContext, supabase };
  }

  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();
  if (authError || !user) {
    return { ok: false, error: "Your session has expired. Please sign in again." };
  }

  const ctx = await getActiveModuleContext(user);
  if (ctx.status !== "ready") {
    return {
      ok: false,
      error: "Active company workspace membership is required.",
    };
  }

  return { ok: true, authContext: ctx.authContext, supabase };
}

function safeRevalidateProjectPaths(projectId?: string, quotationId?: string) {
  try {
    revalidatePath("/workspace");
    revalidatePath("/projects");
    revalidatePath("/leads");
    revalidatePath("/quotations");
    if (projectId) {
      revalidatePath(`/projects/${projectId}`);
    }
    if (quotationId) {
      revalidatePath(`/quotations/${quotationId}`);
    }
  } catch {
    // No Next.js static store inside unit tests.
  }
}

/**
 * Atomically converts an accepted, latest-revision quotation into a solar project
 * via `public.convert_quotation_to_project_atomic`. Only company owners and
 * company admins may convert quotations.
 */
export async function convertQuotationToProjectAction(
  rawInput: ConvertQuotationToProjectInput,
  deps?: ProjectActionDeps
): Promise<ProjectActionResult> {
  const parsed = convertQuotationToProjectSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review project conversion details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveProjectActionContext(deps);
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { authContext, supabase } = ctx;

  try {
    requireActiveWorkspacePermission(authContext, "projects:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "You do not have permission to convert quotations into projects.",
    };
  }

  const d = parsed.data;

  // Pre-check quotation eligibility inside caller's tenant scope before RPC.
  const { data: quoteRow, error: quoteErr } = await supabase
    .from("quotations")
    .select("id, company_id, status, is_latest_revision, converted_project_id")
    .eq("company_id", authContext.companyId)
    .eq("id", d.quotationId)
    .maybeSingle();

  if (quoteErr) {
    return {
      status: "error",
      message: mapProjectDbError(quoteErr.message, quoteErr.code),
    };
  }

  if (!quoteRow) {
    return {
      status: "error",
      message:
        "Quotation was not found in your active workspace or you do not have access.",
    };
  }

  const authz = authorizeQuotationConversion({
    actorRole: authContext.role,
    quotationStatus: quoteRow.status,
    isLatestRevision: quoteRow.is_latest_revision,
    convertedProjectId: quoteRow.converted_project_id,
  });

  if (!authz.ok) {
    // Allow an owner/admin's idempotent retry after a lost response to reach
    // `convert_quotation_to_project_atomic`, where PostgreSQL verifies
    // actor, quotation, and payload fingerprint cleanly.
    const canCheckConversionRetry =
      Boolean(d.submissionToken) &&
      (authContext.role === "owner" || authContext.role === "company_admin") &&
      quoteRow.status === "converted" &&
      quoteRow.is_latest_revision;

    if (!canCheckConversionRetry || !d.submissionToken) {
      return { status: "error", message: authz.error };
    }

    const { data: idempRow } = await supabase
      .from("quotation_action_idempotency")
      .select("actor_user_id, action_name, quotation_id")
      .eq("company_id", authContext.companyId)
      .eq("submission_token", d.submissionToken)
      .maybeSingle();

    if (
      !idempRow ||
      idempRow.actor_user_id !== authContext.userId ||
      idempRow.action_name !== "convert_to_project" ||
      idempRow.quotation_id !== d.quotationId
    ) {
      return { status: "error", message: authz.error };
    }
  }

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "convert_quotation_to_project_atomic",
    {
      p_company_id: authContext.companyId,
      p_quotation_id: d.quotationId,
      p_project_name: d.projectName ?? null,
      p_assigned_pm_user_id: d.assignedPmUserId ?? null,
      p_target_start_date: d.targetStartDate ?? null,
      p_expected_completion_date: d.expectedCompletionDate ?? null,
      p_notes: d.notes ?? null,
      p_submission_token: d.submissionToken ?? null,
    }
  );

  if (rpcError || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: mapProjectDbError(rpcError?.message, rpcError?.code),
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  const projectId =
    typeof payload.project_id === "string" ? payload.project_id : undefined;
  const projectNumber =
    typeof payload.project_number === "string"
      ? payload.project_number
      : undefined;

  safeRevalidateProjectPaths(projectId, d.quotationId);

  return {
    status: "ok",
    projectId,
    projectNumber,
    alreadyApplied: Boolean(payload.already_applied),
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : `Project ${projectNumber ?? ""} created.`.trim(),
  };
}

/**
 * Transitions an EPC execution stage via `transition_project_stage_atomic`,
 * enforcing sequential dependencies, blocker reasons, immutable stage history,
 * and server-derived project completion progress.
 */
export async function transitionProjectStageAction(
  rawInput: TransitionProjectStageInput,
  deps?: ProjectActionDeps
): Promise<ProjectActionResult> {
  const parsed = transitionProjectStageSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review stage update details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveProjectActionContext(deps);
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { authContext, supabase } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "projects:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "You do not have permission to update project execution stages.",
    };
  }

  const d = parsed.data;

  const [projectRes, stagesRes] = await Promise.all([
    supabase
      .from("projects")
      .select("id, company_id, status")
      .eq("company_id", authContext.companyId)
      .eq("id", d.projectId)
      .maybeSingle(),
    supabase
      .from("project_stages")
      .select(
        "id, stage_order, stage_key, stage_label, status, is_terminal, is_mandatory"
      )
      .eq("company_id", authContext.companyId)
      .eq("project_id", d.projectId)
      .order("stage_order", { ascending: true }),
  ]);

  if (projectRes.error) {
    return {
      status: "error",
      message: mapProjectDbError(projectRes.error.message, projectRes.error.code),
    };
  }

  if (!projectRes.data) {
    return {
      status: "error",
      message:
        "Project was not found in your active workspace or you do not have access.",
    };
  }

  if (stagesRes.error) {
    return {
      status: "error",
      message: mapProjectDbError(stagesRes.error.message, stagesRes.error.code),
    };
  }

  const stageRows = (stagesRes.data ?? []) as Array<
    Pick<
      Tables<"project_stages">,
      | "id"
      | "stage_order"
      | "stage_key"
      | "stage_label"
      | "status"
      | "is_terminal"
      | "is_mandatory"
    >
  >;

  const mappedStages: Array<StageProgressInput & { id: string }> = stageRows.map(
    (s) => ({
      id: s.id,
      stageOrder: s.stage_order,
      stageKey: s.stage_key,
      stageLabel: s.stage_label,
      status: s.status,
      isTerminal: s.is_terminal,
      isMandatory: s.is_mandatory ?? true,
    })
  );

  const targetStage = mappedStages.find((s) => s.id === d.stageId);
  if (!targetStage) {
    return {
      status: "error",
      message: "Project execution stage was not found.",
    };
  }

  const authz = authorizeStageTransition({
    actorRole: authContext.role,
    projectStatus: projectRes.data.status,
    stage: targetStage,
    targetStatus: d.targetStatus,
    allStages: mappedStages,
    blockerReason: d.blockerReason ?? null,
  });

  if (!authz.ok) {
    return { status: "error", message: authz.error };
  }

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "transition_project_stage_atomic",
    {
      p_company_id: authContext.companyId,
      p_project_id: d.projectId,
      p_stage_id: d.stageId,
      p_target_status: d.targetStatus,
      p_responsible_user_id: d.responsibleUserId ?? null,
      p_update_responsible: d.updateResponsible,
      p_target_due_date: d.targetDueDate ?? null,
      p_update_due_date: d.updateDueDate,
      p_blocker_reason: d.blockerReason ?? null,
      p_notes: d.notes ?? null,
      p_submission_token: d.submissionToken ?? null,
    }
  );

  if (rpcError || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: mapProjectDbError(rpcError?.message, rpcError?.code),
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  safeRevalidateProjectPaths(d.projectId);

  return {
    status: "ok",
    projectId: d.projectId,
    projectNumber:
      typeof payload.project_number === "string"
        ? payload.project_number
        : undefined,
    alreadyApplied: Boolean(payload.already_applied),
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : "Execution stage updated.",
  };
}

/**
 * Updates project metadata, schedule dates, operational status (`active` /
 * `on_hold` / `cancelled`), and (for owners/admins) primary project manager.
 */
export async function updateProjectDetailsAction(
  rawInput: UpdateProjectDetailsInput,
  deps?: ProjectActionDeps
): Promise<ProjectActionResult> {
  const parsed = updateProjectDetailsSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review project details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveProjectActionContext(deps);
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { authContext, supabase } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "projects:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "You do not have permission to update projects.",
    };
  }

  const d = parsed.data;

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "update_project_details_atomic",
    {
      p_company_id: authContext.companyId,
      p_project_id: d.projectId,
      p_project_name: d.projectName,
      p_status: d.status,
      p_assigned_pm_user_id: d.assignedPmUserId ?? null,
      p_target_start_date: d.targetStartDate ?? null,
      p_expected_completion_date: d.expectedCompletionDate ?? null,
      p_site_address: d.siteAddress ?? null,
      p_notes: d.notes ?? null,
      p_submission_token: d.submissionToken ?? null,
    }
  );

  if (rpcError || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: mapProjectDbError(rpcError?.message, rpcError?.code),
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  safeRevalidateProjectPaths(d.projectId);

  return {
    status: "ok",
    projectId: d.projectId,
    projectNumber:
      typeof payload.project_number === "string"
        ? payload.project_number
        : undefined,
    alreadyApplied: Boolean(payload.already_applied),
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : "Project details updated.",
  };
}

/**
 * Assigns an active company employee to a project team via `assign_project_member_atomic`.
 */
export async function assignProjectTeamMemberAction(
  rawInput: AssignProjectMemberInput,
  deps?: ProjectActionDeps
): Promise<ProjectActionResult> {
  const parsed = assignProjectMemberSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ?? "Review team assignment details.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveProjectActionContext(deps);
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { authContext, supabase } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "projects:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "You do not have permission to assign project team members.",
    };
  }

  const d = parsed.data;
  if (
    d.assignmentRole === "project_manager" &&
    authContext.role !== "owner" &&
    authContext.role !== "company_admin"
  ) {
    return {
      status: "error",
      message:
        "Only company owners and company admins can assign the project manager team role.",
    };
  }

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "assign_project_member_atomic",
    {
      p_company_id: authContext.companyId,
      p_project_id: d.projectId,
      p_user_id: d.userId,
      p_assignment_role: d.assignmentRole,
      p_submission_token: d.submissionToken ?? null,
    }
  );

  if (rpcError || !rpcRaw || typeof rpcRaw !== "object" || Array.isArray(rpcRaw)) {
    return {
      status: "error",
      message: mapProjectDbError(rpcError?.message, rpcError?.code),
    };
  }

  const payload = rpcRaw as Record<string, unknown>;
  safeRevalidateProjectPaths(d.projectId);

  return {
    status: "ok",
    projectId: d.projectId,
    alreadyApplied: Boolean(payload.already_applied),
    message:
      typeof payload.response_message === "string"
        ? payload.response_message
        : "Team member assigned.",
  };
}

/**
 * Removes a secondary team member from a project via `remove_project_member_atomic`.
 */
export async function removeProjectTeamMemberAction(
  rawInput: RemoveProjectMemberInput,
  deps?: ProjectActionDeps
): Promise<ProjectActionResult> {
  const parsed = removeProjectMemberSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message: parsed.error.issues[0]?.message ?? "Invalid team member request.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveProjectActionContext(deps);
  if (!ctx.ok) {
    return { status: "error", message: ctx.error };
  }

  const { authContext, supabase } = ctx;
  try {
    requireActiveWorkspacePermission(authContext, "projects:manage");
  } catch (err) {
    return {
      status: "error",
      message:
        err instanceof AuthorizationError
          ? err.message
          : "You do not have permission to modify project team members.",
    };
  }

  const d = parsed.data;
  const { error: rpcError } = await supabase.rpc(
    "remove_project_member_atomic",
    {
      p_company_id: authContext.companyId,
      p_project_id: d.projectId,
      p_user_id: d.userId,
    }
  );

  if (rpcError) {
    return {
      status: "error",
      message: mapProjectDbError(rpcError.message, rpcError.code),
    };
  }

  safeRevalidateProjectPaths(d.projectId);

  return {
    status: "ok",
    projectId: d.projectId,
    message: "Team member removed from project.",
  };
}
