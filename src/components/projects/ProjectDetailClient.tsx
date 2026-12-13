"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import {
  ProjectStageStatusBadge,
  ProjectStatusBadge,
} from "@/components/ui/StatusBadge";
import { Textarea } from "@/components/ui/Textarea";
import {
  assignProjectTeamMemberAction,
  removeProjectTeamMemberAction,
  transitionProjectStageAction,
  updateProjectDetailsAction,
} from "@/lib/projects/actions";
import {
  formatProjectAssignmentRole,
  formatProjectStageStatus,
  formatProjectStatus,
  getAllowedNextStageStatuses,
} from "@/lib/projects/presentation";
import type {
  ProjectDetailData,
  ProjectStageView,
} from "@/lib/projects/queries";
import {
  formatQuotationCurrency,
  formatQuotationSegment,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import { formatDisplayDate, formatDisplayDateTime } from "@/lib/utils/dates";
import {
  PROJECT_ASSIGNMENT_ROLES,
  PROJECT_EDITABLE_STATUSES,
  transitionProjectStageSchema,
  updateProjectDetailsSchema,
} from "@/schemas/projects";
import type { ProjectAssignmentRole, ProjectStageStatus } from "@/types/database";

interface ProjectDetailClientProps {
  detail: ProjectDetailData;
}

export function ProjectDetailClient({ detail }: ProjectDetailClientProps) {
  const router = useRouter();
  const {
    project,
    assignedPmName,
    stages,
    team,
    history,
    sourceQuotation,
    companyTeamMembers,
    pmCandidates,
    capabilities,
  } = detail;

  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);

  // Stage transition inline editor state
  const [activeStageId, setActiveStageId] = useState<string | null>(null);
  const [stageTargetStatus, setStageTargetStatus] =
    useState<ProjectStageStatus>("in_progress");
  const [stageResponsibleId, setStageResponsibleId] = useState<string>("");
  const [stageDueDate, setStageDueDate] = useState<string>("");
  const [stageBlockerReason, setStageBlockerReason] = useState<string>("");
  const [stageNotes, setStageNotes] = useState<string>("");
  const [stageBusy, setStageBusy] = useState(false);
  const [stageFieldErrors, setStageFieldErrors] = useState<
    Record<string, string>
  >({});
  const stageTokenRef = useRef<StableSubmissionTokenState | null>(null);

  // Project details editor state
  const [editingDetails, setEditingDetails] = useState(false);
  const [detailName, setDetailName] = useState(project.project_name);
  const [detailStatus, setDetailStatus] = useState<
    (typeof PROJECT_EDITABLE_STATUSES)[number]
  >(
    project.status === "on_hold" || project.status === "cancelled"
      ? project.status
      : "active"
  );
  const [detailPmId, setDetailPmId] = useState(
    project.assigned_pm_user_id ?? ""
  );
  const [detailTargetStart, setDetailTargetStart] = useState(
    project.target_start_date ?? ""
  );
  const [detailExpectedCompletion, setDetailExpectedCompletion] = useState(
    project.expected_completion_date ?? ""
  );
  const [detailSiteAddress, setDetailSiteAddress] = useState(
    project.site_address ?? ""
  );
  const [detailNotes, setDetailNotes] = useState(project.notes ?? "");
  const [detailBusy, setDetailBusy] = useState(false);
  const [detailFieldErrors, setDetailFieldErrors] = useState<
    Record<string, string>
  >({});
  const detailTokenRef = useRef<StableSubmissionTokenState | null>(null);

  // Team assignment state
  const [memberUserId, setMemberUserId] = useState("");
  const [memberRole, setMemberRole] =
    useState<ProjectAssignmentRole>("site_engineer");
  const [memberBusy, setMemberBusy] = useState(false);
  const memberTokenRef = useRef<StableSubmissionTokenState | null>(null);

  const canEditDetails =
    capabilities.canManage &&
    project.status !== "completed" &&
    project.status !== "cancelled";

  const roundedProgress = Math.max(
    0,
    Math.min(100, Math.round(Number(project.progress_pct)))
  );

  function openStageEditor(
    stage: ProjectStageView,
    allowedNext: ProjectStageStatus[]
  ) {
    if (activeStageId === stage.id) {
      setActiveStageId(null);
      return;
    }
    setActiveStageId(stage.id);
    setStageTargetStatus(allowedNext[0] ?? stage.status);
    setStageResponsibleId(stage.responsibleUserId ?? "");
    setStageDueDate(stage.targetDueDate ?? "");
    setStageBlockerReason(stage.blockerReason ?? "");
    setStageNotes(stage.notes ?? "");
    setStageFieldErrors({});
    stageTokenRef.current = null;
    setFeedback(null);
  }

  async function handleStageSubmit(
    e: React.FormEvent,
    stage: ProjectStageView
  ) {
    e.preventDefault();
    if (stageBusy) return;
    setFeedback(null);
    setStageFieldErrors({});

    const basePayload = {
      projectId: project.id,
      stageId: stage.id,
      targetStatus: stageTargetStatus,
      responsibleUserId: stageResponsibleId || null,
      updateResponsible: true,
      targetDueDate: stageDueDate || null,
      updateDueDate: true,
      blockerReason: stageBlockerReason.trim() || null,
      notes: stageNotes.trim() || null,
    };

    const parsed = transitionProjectStageSchema.safeParse(basePayload);
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      setStageFieldErrors(nextErrors);
      setFeedback({
        tone: "error",
        message:
          parsed.error.issues[0]?.message ??
          "Please fix the highlighted stage fields.",
      });
      return;
    }

    const stable = resolveStableSubmissionToken(
      stageTokenRef.current,
      JSON.stringify(basePayload)
    );
    stageTokenRef.current = stable;

    setStageBusy(true);
    try {
      const res = await transitionProjectStageAction({
        ...basePayload,
        submissionToken: stable.token,
      });

      if (res.status === "ok") {
        stageTokenRef.current = null;
        setActiveStageId(null);
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else if (res.status === "validation_error") {
        setStageFieldErrors(res.fieldErrors);
        setFeedback({ tone: "error", message: res.message });
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to update project stage. Please retry.",
      });
    } finally {
      setStageBusy(false);
    }
  }

  async function handleDetailsSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (detailBusy || !canEditDetails) return;
    setFeedback(null);
    setDetailFieldErrors({});

    const basePayload = {
      projectId: project.id,
      projectName: detailName,
      status: detailStatus,
      assignedPmUserId: capabilities.canAssignPm
        ? detailPmId || null
        : project.assigned_pm_user_id,
      targetStartDate: detailTargetStart || null,
      expectedCompletionDate: detailExpectedCompletion || null,
      siteAddress: detailSiteAddress.trim() || null,
      notes: detailNotes.trim() || null,
    };

    const parsed = updateProjectDetailsSchema.safeParse(basePayload);
    if (!parsed.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) nextErrors[key] = issue.message;
      }
      setDetailFieldErrors(nextErrors);
      setFeedback({
        tone: "error",
        message:
          parsed.error.issues[0]?.message ??
          "Please fix the highlighted project details.",
      });
      return;
    }

    const stable = resolveStableSubmissionToken(
      detailTokenRef.current,
      JSON.stringify(basePayload)
    );
    detailTokenRef.current = stable;

    setDetailBusy(true);
    try {
      const res = await updateProjectDetailsAction({
        ...basePayload,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        detailTokenRef.current = null;
        setEditingDetails(false);
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else if (res.status === "validation_error") {
        setDetailFieldErrors(res.fieldErrors);
        setFeedback({ tone: "error", message: res.message });
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to save project details.",
      });
    } finally {
      setDetailBusy(false);
    }
  }

  async function handleAssignMember(e: React.FormEvent) {
    e.preventDefault();
    if (memberBusy || !canEditDetails || !memberUserId) return;
    setFeedback(null);
    const stable = resolveStableSubmissionToken(
      memberTokenRef.current,
      JSON.stringify({ projectId: project.id, memberUserId, memberRole })
    );
    memberTokenRef.current = stable;
    setMemberBusy(true);
    try {
      const res = await assignProjectTeamMemberAction({
        projectId: project.id,
        userId: memberUserId,
        assignmentRole: memberRole,
        submissionToken: stable.token,
      });
      if (res.status === "ok") {
        memberTokenRef.current = null;
        setMemberUserId("");
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to assign project team member.",
      });
    } finally {
      setMemberBusy(false);
    }
  }

  async function handleRemoveMember(targetUserId: string) {
    if (memberBusy || !canEditDetails) return;
    setFeedback(null);
    setMemberBusy(true);
    try {
      const res = await removeProjectTeamMemberAction({
        projectId: project.id,
        userId: targetUserId,
      });
      if (res.status === "ok") {
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to remove team member.",
      });
    } finally {
      setMemberBusy(false);
    }
  }

  const availableRolesForAssignment = capabilities.canAssignPm
    ? PROJECT_ASSIGNMENT_ROLES
    : PROJECT_ASSIGNMENT_ROLES.filter((role) => role !== "project_manager");

  return (
    <div className="space-y-6">
      {/* Header */}
      <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#6B706B]">
            <Link href="/projects" className="hover:text-[#1A1D1B]">
              Projects
            </Link>
            <span>/</span>
            <span className="font-medium text-[#353A36]">
              {project.project_number}
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-[#1A1D1B]">
              {project.project_name}
            </h1>
            <ProjectStatusBadge status={project.status} />
            <span className="rounded-full border border-[#E4E0D6] bg-white px-2.5 py-0.5 text-xs font-medium text-[#353A36]">
              {formatQuotationSegment(project.segment)}
            </span>
            {project.system_capacity_kw !== null ? (
              <span className="rounded-full border border-[#E4E0D6] bg-[#F5F2EB] px-2.5 py-0.5 text-xs font-medium text-[#1A1D1B] tabular-nums">
                {project.system_capacity_kw} kW
              </span>
            ) : null}
          </div>

          <p className="mt-1.5 text-xs text-[#6B706B]">
            {project.customer_name}
            {project.city || project.state
              ? ` · ${[project.city, project.state].filter(Boolean).join(", ")}`
              : ""}
            {assignedPmName ? ` · PM: ${assignedPmName}` : " · PM: Unassigned"}
            {project.expected_completion_date
              ? ` · Target completion ${formatDisplayDate(project.expected_completion_date)}`
              : ""}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {capabilities.canViewQuotationValue && sourceQuotation ? (
            <Link
              href={`/quotations/${sourceQuotation.id}`}
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Quotation {sourceQuotation.quotationNumber}
            </Link>
          ) : null}
          {capabilities.canViewLeadLink && project.lead_id ? (
            <Link
              href={`/leads/${project.lead_id}`}
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              View Lead
            </Link>
          ) : null}
          {canEditDetails ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => {
                setEditingDetails((prev) => !prev);
                setDetailFieldErrors({});
                setFeedback(null);
              }}
            >
              {editingDetails ? "Close Details Editor" : "Edit Project Details"}
            </Button>
          ) : null}
        </div>
      </header>

      {feedback ? (
        <Alert tone={feedback.tone}>{feedback.message}</Alert>
      ) : null}

      {/* Progress Banner */}
      <section
        aria-label="Project progress overview"
        className="swaffy-surface p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="swaffy-kicker">Execution Progress</p>
            <p className="mt-1 text-base font-semibold text-[#1A1D1B]">
              Current stage: {project.current_stage_label}
            </p>
          </div>
          <div className="text-right tabular-nums">
            <p className="text-2xl font-semibold text-[#164E33]">
              {roundedProgress}%
            </p>
            <p className="text-xs text-[#6B706B]">
              {project.completed_stages_count} of {project.total_stages_count}{" "}
              stages completed
            </p>
          </div>
        </div>
        <div className="mt-3 h-2.5 w-full overflow-hidden rounded-full bg-[#ECE8DE]">
          <div
            className="h-full rounded-full bg-[#164E33] transition-all"
            style={{ width: `${roundedProgress}%` }}
          />
        </div>
      </section>

      {/* Edit Project Details Form */}
      {canEditDetails && editingDetails ? (
        <form
          onSubmit={handleDetailsSubmit}
          className="swaffy-surface space-y-4 border-[#164E33]/35 p-5"
        >
          <h2 className="border-b border-[#E4E0D6] pb-2 text-sm font-semibold text-[#1A1D1B]">
            Update Project Schedule &amp; Details
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="project-detail-name"
              label="Project Name *"
              value={detailName}
              onChange={(e) => setDetailName(e.target.value)}
              error={detailFieldErrors.projectName}
              required
            />
            <Select
              id="project-detail-status"
              label="Project Status *"
              value={detailStatus}
              onChange={(e) =>
                setDetailStatus(
                  e.target.value as (typeof PROJECT_EDITABLE_STATUSES)[number]
                )
              }
              error={detailFieldErrors.status}
            >
              {PROJECT_EDITABLE_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {formatProjectStatus(st)}
                </option>
              ))}
            </Select>
            <Select
              id="project-detail-pm"
              label="Project Manager"
              value={detailPmId}
              disabled={!capabilities.canAssignPm}
              onChange={(e) => setDetailPmId(e.target.value)}
              hint={
                capabilities.canAssignPm
                  ? "Owner or company admin can assign or reassign the PM."
                  : "Only an owner or company admin can reassign the primary PM."
              }
              error={detailFieldErrors.assignedPmUserId}
            >
              <option value="">Unassigned</option>
              {pmCandidates.map((m) => (
                <option key={m.userId} value={m.userId}>
                  {m.fullName} ({m.role.replace("_", " ")})
                </option>
              ))}
            </Select>
            <div className="grid gap-3 sm:grid-cols-2">
              <Input
                id="project-detail-start"
                type="date"
                label="Target Start"
                value={detailTargetStart}
                onChange={(e) => setDetailTargetStart(e.target.value)}
                error={detailFieldErrors.targetStartDate}
              />
              <Input
                id="project-detail-completion"
                type="date"
                label="Expected Completion"
                value={detailExpectedCompletion}
                onChange={(e) => setDetailExpectedCompletion(e.target.value)}
                error={detailFieldErrors.expectedCompletionDate}
              />
            </div>
            <Input
              id="project-detail-address"
              label="Site Address"
              value={detailSiteAddress}
              onChange={(e) => setDetailSiteAddress(e.target.value)}
              error={detailFieldErrors.siteAddress}
              className="sm:col-span-2"
            />
            <Textarea
              id="project-detail-notes"
              rows={2}
              label="Execution Notes"
              value={detailNotes}
              onChange={(e) => setDetailNotes(e.target.value)}
              error={detailFieldErrors.notes}
              className="sm:col-span-2"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={detailBusy}
            >
              {detailBusy ? "Saving..." : "Save Project Details"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={detailBusy}
              onClick={() => setEditingDetails(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Main Column: Stages & Stage History */}
        <div className="space-y-6 lg:col-span-2">
          <section aria-label="EPC workflow stages" className="swaffy-surface p-5">
            <div className="flex items-center justify-between border-b border-[#E4E0D6] pb-3">
              <div>
                <h2 className="text-sm font-semibold text-[#1A1D1B]">
                  EPC Execution Stages ({stages.length})
                </h2>
                <p className="mt-0.5 text-xs text-[#6B706B]">
                  Sequential milestones enforced server-side from handover to commissioning sign-off.
                </p>
              </div>
            </div>

            <ol className="mt-4 space-y-3">
              {stages.map((stage) => {
                const hasIncompletePriorStage = stages.some(
                  (prior) =>
                    prior.stageOrder < stage.stageOrder &&
                    prior.status !== "completed" &&
                    prior.status !== "skipped"
                );
                const allowedNext = getAllowedNextStageStatuses({
                  currentStatus: stage.status,
                  isTerminal: stage.isTerminal,
                  isMandatory: stage.isMandatory,
                  hasIncompletePriorStage,
                  projectStatus: project.status,
                });
                const canUpdateStage =
                  capabilities.canManage && allowedNext.length > 0;
                const isEditingThis = activeStageId === stage.id;

                return (
                  <li
                    key={stage.id}
                    className="rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-[#164E33]/10 text-xs font-semibold text-[#164E33] tabular-nums">
                            {stage.stageOrder}
                          </span>
                          <h3 className="text-sm font-semibold text-[#1A1D1B]">
                            {stage.stageLabel}
                          </h3>
                          <ProjectStageStatusBadge status={stage.status} />
                          {stage.isTerminal ? (
                            <span className="rounded bg-[#F5F2EB] px-1.5 py-0.5 text-[11px] font-medium text-[#6B706B]">
                              Final milestone
                            </span>
                          ) : !stage.isMandatory ? (
                            <span className="rounded bg-[#F5F2EB] px-1.5 py-0.5 text-[11px] font-medium text-[#6B706B]">
                              Optional
                            </span>
                          ) : null}
                        </div>
                        {stage.description ? (
                          <p className="text-xs text-[#6B706B]">
                            {stage.description}
                          </p>
                        ) : null}
                        <p className="text-xs text-[#353A36]">
                          Assignee:{" "}
                          <span className="font-medium">
                            {stage.responsibleName ?? "Unassigned"}
                          </span>
                          {stage.targetDueDate
                            ? ` · Due ${formatDisplayDate(stage.targetDueDate)}`
                            : ""}
                          {stage.completedAt
                            ? ` · Completed ${formatDisplayDateTime(stage.completedAt)}`
                            : ""}
                        </p>
                      </div>

                      {canUpdateStage ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => openStageEditor(stage, allowedNext)}
                        >
                          {isEditingThis ? "Close" : "Update Stage"}
                        </Button>
                      ) : null}
                    </div>

                    {stage.blockerReason ? (
                      <div className="mt-2.5 rounded-md border border-amber-300 bg-[#FEF6E6] px-3 py-2 text-xs text-[#8A4B08]">
                        <span className="font-semibold">Blocker / Delay reason:</span>{" "}
                        {stage.blockerReason}
                      </div>
                    ) : null}

                    {stage.notes ? (
                      <p className="mt-2 text-xs text-[#353A36] whitespace-pre-wrap">
                        Note: {stage.notes}
                      </p>
                    ) : null}

                    {isEditingThis ? (
                      <form
                        onSubmit={(e) => handleStageSubmit(e, stage)}
                        className="mt-4 space-y-3 rounded-lg border border-[#E4E0D6] bg-white p-4"
                      >
                        <div className="grid gap-3 sm:grid-cols-3">
                          <Select
                            id={`stage-status-${stage.id}`}
                            label="Next Status *"
                            value={stageTargetStatus}
                            onChange={(e) =>
                              setStageTargetStatus(
                                e.target.value as ProjectStageStatus
                              )
                            }
                            error={stageFieldErrors.targetStatus}
                          >
                            {allowedNext.map((st) => (
                              <option key={st} value={st}>
                                {formatProjectStageStatus(st)}
                              </option>
                            ))}
                          </Select>
                          <Select
                            id={`stage-responsible-${stage.id}`}
                            label="Responsible Person"
                            value={stageResponsibleId}
                            onChange={(e) =>
                              setStageResponsibleId(e.target.value)
                            }
                          >
                            <option value="">Unassigned</option>
                            {companyTeamMembers.map((member) => (
                              <option key={member.userId} value={member.userId}>
                                {member.fullName}
                              </option>
                            ))}
                          </Select>
                          <Input
                            id={`stage-due-${stage.id}`}
                            type="date"
                            label="Target Due Date"
                            value={stageDueDate}
                            onChange={(e) => setStageDueDate(e.target.value)}
                          />
                        </div>

                        {stageTargetStatus === "blocked" ||
                        stageTargetStatus === "delayed" ? (
                          <Textarea
                            id={`stage-blocker-${stage.id}`}
                            rows={2}
                            label="Blocker / Delay Reason *"
                            value={stageBlockerReason}
                            onChange={(e) =>
                              setStageBlockerReason(e.target.value)
                            }
                            error={stageFieldErrors.blockerReason}
                            placeholder="Explain why this stage is blocked or delayed (at least 5 characters)..."
                            required
                          />
                        ) : null}

                        <Textarea
                          id={`stage-notes-${stage.id}`}
                          rows={2}
                          label="Stage Notes (Optional)"
                          value={stageNotes}
                          onChange={(e) => setStageNotes(e.target.value)}
                        />

                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="submit"
                            variant="primary"
                            size="sm"
                            disabled={stageBusy}
                          >
                            {stageBusy ? "Saving..." : "Confirm Stage Update"}
                          </Button>
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            disabled={stageBusy}
                            onClick={() => setActiveStageId(null)}
                          >
                            Cancel
                          </Button>
                        </div>
                      </form>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </section>

          <section
            aria-label="Stage transition history"
            className="swaffy-surface p-5"
          >
            <h2 className="border-b border-[#E4E0D6] pb-2 text-sm font-semibold text-[#1A1D1B]">
              Stage Transition History ({history.length})
            </h2>
            {history.length === 0 ? (
              <p className="mt-3 text-xs text-[#6B706B]">
                No stage changes recorded yet.
              </p>
            ) : (
              <ol className="mt-4 space-y-3">
                {history.map((entry) => (
                  <li
                    key={entry.id}
                    className="border-l-2 border-[#D97706] pl-3 text-xs"
                  >
                    <p className="font-semibold text-[#1A1D1B]">
                      {entry.stageLabel}:{" "}
                      {entry.fromStatus
                        ? `${formatProjectStageStatus(entry.fromStatus)} → `
                        : ""}
                      {formatProjectStageStatus(entry.toStatus)}
                    </p>
                    {entry.reason ? (
                      <p className="mt-0.5 text-[#8A4B08]">
                        Reason: {entry.reason}
                      </p>
                    ) : null}
                    {entry.notes ? (
                      <p className="mt-0.5 text-[#353A36] whitespace-pre-wrap">
                        {entry.notes}
                      </p>
                    ) : null}
                    <p className="mt-0.5 text-[11px] text-[#6B706B]">
                      {entry.changedByName} ·{" "}
                      {formatDisplayDateTime(entry.createdAt)}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>

        {/* Sidebar */}
        <aside className="space-y-6">
          {/* Site & Schedule Summary */}
          <section
            aria-label="Site and contract context"
            className="swaffy-surface p-5"
          >
            <h2 className="border-b border-[#E4E0D6] pb-2 text-sm font-semibold text-[#1A1D1B]">
              Site &amp; Contract Baseline
            </h2>
            <dl className="mt-3 space-y-2.5 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-[#6B706B]">Customer</dt>
                <dd className="text-right font-medium text-[#1A1D1B]">
                  {project.customer_name}
                </dd>
              </div>
              {project.customer_phone ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Phone</dt>
                  <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                    {project.customer_phone}
                  </dd>
                </div>
              ) : null}
              {project.customer_email ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Email</dt>
                  <dd className="text-right font-medium text-[#1A1D1B]">
                    {project.customer_email}
                  </dd>
                </div>
              ) : null}
              <div className="flex justify-between gap-2">
                <dt className="text-[#6B706B]">System Size</dt>
                <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                  {project.system_capacity_kw !== null
                    ? `${project.system_capacity_kw} kW`
                    : "Not set"}
                </dd>
              </div>
              {project.sanctioned_load_kw !== null ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Sanctioned Load</dt>
                  <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                    {project.sanctioned_load_kw} kW
                  </dd>
                </div>
              ) : null}
              {project.roof_type ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Roof Type</dt>
                  <dd className="text-right font-medium capitalize text-[#1A1D1B]">
                    {project.roof_type.replace("_", " ")}
                  </dd>
                </div>
              ) : null}
              <div className="flex justify-between gap-2">
                <dt className="text-[#6B706B]">Target Start</dt>
                <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                  {project.target_start_date
                    ? formatDisplayDate(project.target_start_date)
                    : "Not set"}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-[#6B706B]">Expected Completion</dt>
                <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                  {project.expected_completion_date
                    ? formatDisplayDate(project.expected_completion_date)
                    : "Not set"}
                </dd>
              </div>
              {project.actual_start_date ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Actual Start</dt>
                  <dd className="text-right font-medium text-[#1A1D1B] tabular-nums">
                    {formatDisplayDate(project.actual_start_date)}
                  </dd>
                </div>
              ) : null}
              {project.actual_completion_date ? (
                <div className="flex justify-between gap-2">
                  <dt className="text-[#6B706B]">Actual Completion</dt>
                  <dd className="text-right font-medium text-[#164E33] tabular-nums">
                    {formatDisplayDate(project.actual_completion_date)}
                  </dd>
                </div>
              ) : null}
            </dl>

            {project.site_address ? (
              <div className="mt-3 border-t border-[#E4E0D6] pt-3 text-xs">
                <p className="text-[#6B706B]">Site Address</p>
                <p className="mt-1 font-medium text-[#1A1D1B]">
                  {project.site_address}
                </p>
              </div>
            ) : null}

            {capabilities.canViewQuotationValue && sourceQuotation ? (
              <div className="mt-3 border-t border-[#E4E0D6] pt-3 text-xs">
                <p className="text-[#6B706B]">Accepted Quotation Value</p>
                <p className="mt-1 text-base font-semibold text-[#1A1D1B] tabular-nums">
                  {formatQuotationCurrency(sourceQuotation.grandTotalInr)}
                </p>
                {sourceQuotation.indicativeSubsidyInr > 0 ? (
                  <p className="mt-0.5 text-[11px] text-[#164E33] tabular-nums">
                    Est. subsidy:{" "}
                    {formatQuotationCurrency(
                      sourceQuotation.indicativeSubsidyInr
                    )}
                  </p>
                ) : null}
              </div>
            ) : null}

            {project.notes ? (
              <div className="mt-3 border-t border-[#E4E0D6] pt-3 text-xs">
                <p className="text-[#6B706B]">Project Notes</p>
                <p className="mt-1 whitespace-pre-wrap text-[#353A36]">
                  {project.notes}
                </p>
              </div>
            ) : null}
          </section>

          {/* Assigned Team */}
          <section
            aria-label="Project team members"
            className="swaffy-surface p-5"
          >
            <h2 className="border-b border-[#E4E0D6] pb-2 text-sm font-semibold text-[#1A1D1B]">
              Project Team ({team.length})
            </h2>

            {team.length === 0 ? (
              <p className="mt-3 text-xs text-[#6B706B]">
                No execution team members assigned yet.
              </p>
            ) : (
              <ul className="mt-3 space-y-2.5">
                {team.map((member) => (
                  <li
                    key={member.id}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-medium text-[#1A1D1B]">
                        {member.fullName}
                      </p>
                      <p className="text-[11px] text-[#6B706B]">
                        {formatProjectAssignmentRole(member.assignmentRole)}
                        {member.workspaceRole
                          ? ` · ${member.workspaceRole.replace("_", " ")}`
                          : ""}
                      </p>
                    </div>
                    {canEditDetails &&
                    (member.assignmentRole !== "project_manager" ||
                      capabilities.canAssignPm) ? (
                      <button
                        type="button"
                        disabled={memberBusy}
                        onClick={() => handleRemoveMember(member.userId)}
                        className="text-[11px] font-medium text-[#881337] hover:underline disabled:opacity-50"
                      >
                        Remove
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}

            {canEditDetails ? (
              <form
                onSubmit={handleAssignMember}
                className="mt-4 space-y-2.5 border-t border-[#E4E0D6] pt-3"
              >
                <Select
                  id="assign-member-user"
                  label="Assign Team Member"
                  value={memberUserId}
                  onChange={(e) => setMemberUserId(e.target.value)}
                >
                  <option value="">Select member...</option>
                  {companyTeamMembers.map((member) => (
                    <option key={member.userId} value={member.userId}>
                      {member.fullName} ({member.role.replace("_", " ")})
                    </option>
                  ))}
                </Select>
                <Select
                  id="assign-member-role"
                  label="Project Role"
                  value={memberRole}
                  onChange={(e) =>
                    setMemberRole(e.target.value as ProjectAssignmentRole)
                  }
                >
                  {availableRolesForAssignment.map((role) => (
                    <option key={role} value={role}>
                      {formatProjectAssignmentRole(role)}
                    </option>
                  ))}
                </Select>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  disabled={memberBusy || !memberUserId}
                  className="w-full"
                >
                  {memberBusy ? "Updating..." : "Assign to Project"}
                </Button>
              </form>
            ) : null}
          </section>
        </aside>
      </div>
    </div>
  );
}
