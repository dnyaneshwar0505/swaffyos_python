"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { QuotationDraftChildrenPanels } from "@/components/quotations/QuotationDraftChildrenPanels";
import { QuotationPdfPanel } from "@/components/quotations/QuotationPdfPanel";
import { QuotationSharePanel } from "@/components/quotations/QuotationSharePanel";
import { QuotationSummaryCard } from "@/components/quotations/QuotationSummaryCard";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { QuotationStatusBadge } from "@/components/ui/StatusBadge";
import { Textarea } from "@/components/ui/Textarea";
import { convertQuotationToProjectAction } from "@/lib/projects/actions";
import { authorizeQuotationConversion } from "@/lib/projects/engine";
import { hasAnyPermission } from "@/lib/permissions";
import { COMPANY_ROLES, type CompanyRole } from "@/lib/permissions/roles";
import type { TeamMemberOption } from "@/lib/leads/queries";
import {
  approveQuotationAction,
  createQuotationRevisionAction,
  deleteDraftQuotationAction,
  expireQuotationAction,
  markQuotationSentAction,
  recordQuotationAcceptedAction,
  recordQuotationRejectedAction,
  returnQuotationToDraftAction,
  submitQuotationForReviewAction,
  updateDraftQuotationHeaderAction,
} from "@/lib/quotations/actions";
import {
  applySegmentChangeToDraftHeader,
  buildDraftHeaderUpdatePayload,
  createDraftHeaderEditState,
  extractRevisionDisplaySummary,
  extractSubsidyEligibilityConfirmed,
  formatQuantityValue,
  formatQuotationCurrency,
  formatQuotationSegment,
  formatQuotationTaxMode,
  getAvailableQuotationTransitions,
  parsePaymentMilestonesSnapshot,
  resolveStableSubmissionToken,
  type DraftHeaderFormState,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import type {
  QuotationBuilderBootstrapData,
  QuotationDetailData,
} from "@/lib/quotations/queries";
import {
  QUOTATION_TAX_MODES,
  updateDraftQuotationHeaderSchema,
} from "@/schemas/quotations";
import { formatDisplayDate, formatDisplayDateTime } from "@/lib/utils/dates";
import type { QuotationSegment, QuotationTaxMode } from "@/types/database";

interface QuotationDetailClientProps {
  detail: QuotationDetailData;
  actorRole: QuotationBuilderBootstrapData["teamMembers"][number]["role"] | string;
  actorUserId: string;
  builderBootstrap: QuotationBuilderBootstrapData | null;
  conversionTeamMembers?: TeamMemberOption[];
}

type PendingModalAction =
  | "submit_review"
  | "return_draft"
  | "approve"
  | "mark_sent"
  | "record_accepted"
  | "record_rejected"
  | "expire"
  | "create_revision"
  | "convert_project"
  | "delete_draft";

export function QuotationDetailClient({
  detail,
  actorRole,
  actorUserId,
  builderBootstrap,
  conversionTeamMembers = [],
}: QuotationDetailClientProps) {
  const router = useRouter();
  const {
    quotation,
    lineItems,
    customCharges,
    revisions,
    activities,
    pdfDocuments,
    expectedPdfSnapshotHash,
    shareLinks,
    customerResponses,
    paymentInstructions,
    confidentialMarginSummary,
    createdByName,
    assignedName,
    canEditDraft,
    capabilities,
  } = detail;

  const transitions = getAvailableQuotationTransitions({
    status: quotation.status,
    isLatestRevision: quotation.is_latest_revision,
    actorRole: actorRole as never,
    createdBy: quotation.created_by,
    actorUserId,
    hasRevisionHistory: revisions.length > 0,
  });

  const typedActorRole: CompanyRole | null = (
    COMPANY_ROLES as readonly string[]
  ).includes(actorRole)
    ? (actorRole as CompanyRole)
    : null;

  const conversionDecision = typedActorRole
    ? authorizeQuotationConversion({
        actorRole: typedActorRole,
        quotationStatus: quotation.status,
        isLatestRevision: quotation.is_latest_revision,
        convertedProjectId: quotation.converted_project_id,
      })
    : ({ ok: false, error: "Unsupported role." } as const);
  const canReadProjects = typedActorRole
    ? hasAnyPermission(typedActorRole, [
        "projects:read_all",
        "projects:read_assigned",
      ])
    : false;
  const pmCandidateOptions = conversionTeamMembers.filter(
    (member) =>
      member.role === "owner" ||
      member.role === "company_admin" ||
      member.role === "project_manager"
  );

  const milestones = parsePaymentMilestonesSnapshot(
    quotation.payment_milestones_snapshot,
    quotation.grand_total_inr
  );

  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);
  const [pendingAction, setPendingAction] =
    useState<PendingModalAction | null>(null);
  const [actionNote, setActionNote] = useState("");
  const [conversionProjectName, setConversionProjectName] = useState(
    quotation.title
  );
  const [conversionPmUserId, setConversionPmUserId] = useState("");
  const [conversionTargetStartDate, setConversionTargetStartDate] =
    useState("");
  const [conversionExpectedDate, setConversionExpectedDate] = useState("");
  const [conversionNotes, setConversionNotes] = useState("");
  const [actionBusy, setActionBusy] = useState(false);
  const actionTokenRef = useRef<StableSubmissionTokenState | null>(null);

  // Header editing drawer state (draft only): automatically mirrors latest
  // quotation props while clean (!headerDirty), preserving active unsaved edits.
  const headerTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const [editingHeader, setEditingHeader] = useState(false);
  const [headerDirty, setHeaderDirty] = useState(false);
  const [headerBusy, setHeaderBusy] = useState(false);
  const [headerFieldErrors, setHeaderFieldErrors] = useState<
    Record<string, string>
  >({});
  const [headerDraftState, setHeaderDraftState] =
    useState<DraftHeaderFormState>(() =>
      createDraftHeaderEditState(quotation, capabilities.canViewInternalNotes)
    );

  const activeHeaderForm = headerDirty
    ? headerDraftState
    : createDraftHeaderEditState(quotation, capabilities.canViewInternalNotes);

  function updateHeaderForm(
    updater: (prev: DraftHeaderFormState) => DraftHeaderFormState
  ) {
    setHeaderDirty(true);
    setHeaderDraftState((prev) =>
      updater(
        headerDirty
          ? prev
          : createDraftHeaderEditState(
              quotation,
              capabilities.canViewInternalNotes
            )
      )
    );
  }

  function openConfirm(action: PendingModalAction) {
    setPendingAction(action);
    setActionNote("");
    if (action === "convert_project") {
      setConversionProjectName(
        quotation.title?.trim() || `${quotation.customer_name} Solar Project`
      );
      setConversionPmUserId("");
      setConversionTargetStartDate("");
      setConversionExpectedDate("");
      setConversionNotes("");
    }
    actionTokenRef.current = null;
    setFeedback(null);
  }

  async function handleConfirmAction() {
    if (!pendingAction || actionBusy) return;
    setActionBusy(true);
    setFeedback(null);
    const stable = resolveStableSubmissionToken(
      actionTokenRef.current,
      JSON.stringify({
        quotationId: quotation.id,
        pendingAction,
        actionNote,
        conversionProjectName,
        conversionPmUserId,
        conversionTargetStartDate,
        conversionExpectedDate,
        conversionNotes,
      })
    );
    actionTokenRef.current = stable;
    const token = stable.token;

    try {
      let res;
      switch (pendingAction) {
        case "submit_review":
          res = await submitQuotationForReviewAction({
            quotationId: quotation.id,
            internalReviewNotes: capabilities.canViewInternalNotes
              ? actionNote.trim() || null
              : null,
            submissionToken: token,
          });
          break;
        case "return_draft":
          res = await returnQuotationToDraftAction({
            quotationId: quotation.id,
            internalReviewNotes: capabilities.canViewInternalNotes
              ? actionNote.trim() || null
              : null,
            submissionToken: token,
          });
          break;
        case "approve":
          res = await approveQuotationAction({
            quotationId: quotation.id,
            internalReviewNotes: capabilities.canViewInternalNotes
              ? actionNote.trim() || null
              : null,
            submissionToken: token,
          });
          break;
        case "mark_sent":
          res = await markQuotationSentAction({
            quotationId: quotation.id,
            submissionToken: token,
          });
          break;
        case "record_accepted":
          res = await recordQuotationAcceptedAction({
            quotationId: quotation.id,
            submissionToken: token,
          });
          break;
        case "record_rejected":
          res = await recordQuotationRejectedAction({
            quotationId: quotation.id,
            rejectionReason: actionNote,
            submissionToken: token,
          });
          break;
        case "expire":
          res = await expireQuotationAction({
            quotationId: quotation.id,
            submissionToken: token,
          });
          break;
        case "create_revision":
          res = await createQuotationRevisionAction({
            quotationId: quotation.id,
            revisionReason: actionNote.trim() || null,
            submissionToken: token,
          });
          break;
        case "convert_project":
          res = await convertQuotationToProjectAction({
            quotationId: quotation.id,
            projectName: conversionProjectName,
            assignedPmUserId: conversionPmUserId || null,
            targetStartDate: conversionTargetStartDate || null,
            expectedCompletionDate: conversionExpectedDate || null,
            notes: conversionNotes.trim() || null,
            submissionToken: token,
          });
          break;
        case "delete_draft":
          res = await deleteDraftQuotationAction(quotation.id);
          break;
      }

      if (res.status === "ok") {
        actionTokenRef.current = null;
        setPendingAction(null);
        if (pendingAction === "delete_draft") {
          router.push("/quotations");
          router.refresh();
          return;
        }
        if (pendingAction === "convert_project" && "projectId" in res && res.projectId) {
          router.push(`/projects/${res.projectId}`);
          router.refresh();
          return;
        }
        if (pendingAction === "create_revision" && "id" in res && res.id) {
          router.push(`/quotations/${res.id}`);
          router.refresh();
          return;
        }
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
        return;
      }

      setFeedback({ tone: "error", message: res.message });
    } catch {
      setFeedback({
        tone: "error",
        message: "Action failed unexpectedly. Please retry.",
      });
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSaveDraftHeader(e: React.FormEvent) {
    e.preventDefault();
    if (headerBusy || !canEditDraft) return;
    setFeedback(null);
    setHeaderFieldErrors({});

    const basePayload = buildDraftHeaderUpdatePayload({
      quotation,
      form: activeHeaderForm,
      canApprove: capabilities.canApprove,
      canViewInternalNotes: capabilities.canViewInternalNotes,
      submissionToken: null,
    });
    const clientCheck = updateDraftQuotationHeaderSchema.safeParse(basePayload);
    if (!clientCheck.success) {
      const nextErrors: Record<string, string> = {};
      for (const issue of clientCheck.error.issues) {
        const key = issue.path.map(String).join(".") || "form";
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setHeaderFieldErrors(nextErrors);
      setFeedback({
        tone: "error",
        message:
          clientCheck.error.issues[0]?.message ??
          "Please fix the highlighted quotation fields.",
      });
      return;
    }

    const { submissionToken: _omitted, ...signatureBody } = basePayload;
    void _omitted;
    const stable = resolveStableSubmissionToken(
      headerTokenRef.current,
      JSON.stringify(signatureBody)
    );
    headerTokenRef.current = stable;

    setHeaderBusy(true);
    try {
      const res = await updateDraftQuotationHeaderAction({
        ...basePayload,
        submissionToken: stable.token,
      });

      if (res.status === "ok") {
        headerTokenRef.current = null;
        setHeaderDirty(false);
        setEditingHeader(false);
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else if (res.status === "validation_error") {
        setHeaderFieldErrors(res.fieldErrors);
        setFeedback({ tone: "error", message: res.message });
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to save draft header changes.",
      });
    } finally {
      setHeaderBusy(false);
    }
  }

  const leadSurveys =
    builderBootstrap?.surveys.filter((s) => s.leadId === quotation.lead_id) ??
    [];
  const leadCalcs =
    builderBootstrap?.calculations.filter(
      (c) => c.leadId === quotation.lead_id
    ) ?? [];
  const availableSegments = builderBootstrap?.availableSegments ?? [
    quotation.segment,
  ];

  return (
    <div className="space-y-6">
      {/* Header Bar */}
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <Link href="/quotations" className="hover:text-slate-900">
              Quotations
            </Link>
            <span>/</span>
            <span className="font-medium text-slate-700">
              {quotation.quotation_number}
            </span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              {quotation.quotation_number}
            </h1>
            <QuotationStatusBadge status={quotation.status} />
            <span className="rounded-full border border-slate-200 bg-white px-2.5 py-0.5 text-xs font-medium text-slate-700">
              {formatQuotationSegment(quotation.segment)}
            </span>
            {quotation.revision_number > 1 ? (
              <span className="rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                Revision {quotation.revision_number}
              </span>
            ) : null}
          </div>

          <p className="mt-1 text-sm font-medium text-slate-800">
            {quotation.title}
          </p>
          <p className="mt-1 text-xs text-slate-600">
            Created {formatDisplayDate(quotation.created_at)}
            {createdByName ? ` by ${createdByName}` : ""}
            {assignedName ? ` · Assigned to ${assignedName}` : ""}
            {quotation.valid_until
              ? ` · Valid until ${formatDisplayDate(quotation.valid_until)}`
              : ""}
          </p>
        </div>

        {/* Lifecycle Action Toolbar */}
        <div className="flex flex-wrap items-center gap-2">
          {canEditDraft ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                if (editingHeader) {
                  setEditingHeader(false);
                } else {
                  setHeaderDirty(false);
                  setHeaderFieldErrors({});
                  setEditingHeader(true);
                }
              }}
            >
              {editingHeader ? "Close Header Editor" : "Edit Header & Terms"}
            </Button>
          ) : null}
          {transitions.canSubmitForReview ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => openConfirm("submit_review")}
            >
              Submit for Review
            </Button>
          ) : null}
          {transitions.canApprove ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => openConfirm("approve")}
            >
              Approve
            </Button>
          ) : null}
          {transitions.canMarkSent ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => openConfirm("mark_sent")}
            >
              Mark as Sent
            </Button>
          ) : null}
          {transitions.canRecordAccepted ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => openConfirm("record_accepted")}
            >
              Mark Accepted
            </Button>
          ) : null}
          {transitions.canRecordRejected ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openConfirm("record_rejected")}
            >
              Mark Rejected
            </Button>
          ) : null}
          {transitions.canReturnToDraft ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openConfirm("return_draft")}
            >
              Return to Draft
            </Button>
          ) : null}
          {transitions.canExpire ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openConfirm("expire")}
            >
              Mark Expired
            </Button>
          ) : null}
          {transitions.canCreateRevision ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => openConfirm("create_revision")}
            >
              Create Revision
            </Button>
          ) : null}
          {conversionDecision.ok ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => openConfirm("convert_project")}
            >
              Convert to Project
            </Button>
          ) : null}
          {quotation.status === "converted" &&
          quotation.converted_project_id &&
          canReadProjects ? (
            <Link
              href={`/projects/${quotation.converted_project_id}`}
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Open Project →
            </Link>
          ) : null}
          {transitions.canDeleteDraft ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => openConfirm("delete_draft")}
            >
              Delete Draft
            </Button>
          ) : null}
        </div>
      </div>

      {!quotation.is_latest_revision ? (
        <Alert tone="warning" title="Historical superseded revision">
          This quotation has a newer revision and is preserved read-only for audit traceability.
        </Alert>
      ) : null}

      {quotation.status === "converted" && quotation.converted_project_id ? (
        <Alert tone="success" title="Converted to EPC project">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              This accepted quotation has been converted into a tracked solar EPC execution project.
            </span>
            {canReadProjects ? (
              <Link
                href={`/projects/${quotation.converted_project_id}`}
                className="font-semibold text-[#164E33] underline hover:text-[#14532D]"
              >
                Open Project →
              </Link>
            ) : null}
          </div>
        </Alert>
      ) : null}

      {quotation.status === "rejected" && quotation.rejection_reason ? (
        <Alert tone="error" title="Customer rejection recorded">
          {quotation.rejection_reason}
        </Alert>
      ) : null}

      {feedback ? (
        <Alert tone={feedback.tone}>{feedback.message}</Alert>
      ) : null}

      {/* Inline Confirmation Dialog */}
      {pendingAction ? (
        <section
          aria-label="Confirm quotation action"
          className="rounded-xl border border-amber-300 bg-amber-50/70 p-5 space-y-3"
        >
          <h2 className="text-sm font-semibold text-slate-900">
            {pendingAction === "submit_review" &&
              "Confirm: Submit Draft for Review"}
            {pendingAction === "approve" && "Confirm: Approve Quotation"}
            {pendingAction === "return_draft" && "Confirm: Return to Draft"}
            {pendingAction === "mark_sent" && "Confirm: Mark Quotation as Sent"}
            {pendingAction === "record_accepted" &&
              "Confirm: Mark Customer Accepted"}
            {pendingAction === "record_rejected" &&
              "Confirm: Record Customer Rejection"}
            {pendingAction === "expire" && "Confirm: Mark Quotation Expired"}
            {pendingAction === "create_revision" &&
              "Confirm: Create Next Draft Revision"}
            {pendingAction === "convert_project" &&
              "Confirm: Convert Accepted Quotation to Project"}
            {pendingAction === "delete_draft" &&
              "Confirm: Permanently Delete Draft"}
          </h2>

          <p className="text-xs text-slate-700">
            {pendingAction === "approve" &&
              "Approving locks line items and charges, freezes payment instructions snapshot (if configured), and re-validates all linked catalogue products."}
            {pendingAction === "submit_review" &&
              "Submitting moves this quotation to In Review and re-validates active catalogue products and pricing."}
            {pendingAction === "return_draft" &&
              "Returning to Draft re-opens line items and charges for editing."}
            {pendingAction === "mark_sent" &&
              "Marks the quotation as sent to the customer and records the sent timestamp."}
            {pendingAction === "record_accepted" &&
              "Records customer acceptance and logs a milestone on the lead timeline."}
            {pendingAction === "record_rejected" &&
              "Provide a clear rejection reason recorded on the quotation and lead timeline."}
            {pendingAction === "expire" &&
              "Marks this quotation as expired. You can create a new draft revision afterwards if needed."}
            {pendingAction === "create_revision" &&
              "Archives the current revision snapshot and creates a new editable Draft revision with incremented revision number."}
            {pendingAction === "convert_project" &&
              "Creates a linked EPC execution project with default installation stages, preserves all quotation financial snapshots, and marks this quotation as Converted."}
            {pendingAction === "delete_draft" &&
              "This unrevised draft quotation and its line items will be permanently removed."}
          </p>

          {pendingAction === "convert_project" ? (
            <div className="grid gap-3 pt-1 sm:grid-cols-2">
              <Input
                id="conversion-project-name"
                label="Project Name *"
                value={conversionProjectName}
                onChange={(e) => setConversionProjectName(e.target.value)}
                required
                className="sm:col-span-2"
              />
              <Select
                id="conversion-project-pm"
                label="Project Manager (Optional)"
                value={conversionPmUserId}
                onChange={(e) => setConversionPmUserId(e.target.value)}
              >
                <option value="">Unassigned (assign later)</option>
                {pmCandidateOptions.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.fullName} ({member.role.replace("_", " ")})
                  </option>
                ))}
              </Select>
              <Input
                id="conversion-target-start"
                type="date"
                label="Target Start Date (Optional)"
                value={conversionTargetStartDate}
                onChange={(e) => setConversionTargetStartDate(e.target.value)}
              />
              <Input
                id="conversion-expected-completion"
                type="date"
                label="Expected Completion Date (Optional)"
                value={conversionExpectedDate}
                onChange={(e) => setConversionExpectedDate(e.target.value)}
              />
              <Textarea
                id="conversion-project-notes"
                rows={2}
                label="Handover / Execution Notes (Optional)"
                value={conversionNotes}
                onChange={(e) => setConversionNotes(e.target.value)}
                className="sm:col-span-2"
              />
            </div>
          ) : null}

          {(pendingAction === "record_rejected" ||
            pendingAction === "create_revision" ||
            ((pendingAction === "submit_review" ||
              pendingAction === "approve" ||
              pendingAction === "return_draft") &&
              capabilities.canViewInternalNotes)) ? (
            <Textarea
              id="lifecycle-action-note"
              rows={2}
              label={
                pendingAction === "record_rejected"
                  ? "Rejection Reason *"
                  : pendingAction === "create_revision"
                    ? "Revision Reason (Optional)"
                    : "Internal Review Note (Optional)"
              }
              value={actionNote}
              onChange={(e) => setActionNote(e.target.value)}
            />
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={actionBusy}
              onClick={handleConfirmAction}
            >
              {actionBusy ? "Processing..." : "Confirm Action"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={actionBusy}
              onClick={() => setPendingAction(null)}
            >
              Cancel
            </Button>
          </div>
        </section>
      ) : null}

      {/* Draft Header Editor */}
      {canEditDraft && editingHeader ? (
        <form
          onSubmit={handleSaveDraftHeader}
          className="rounded-xl border border-slate-300 bg-white p-6 space-y-4"
        >
          <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
            Edit Draft Quotation Header
          </h2>
          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="edit-header-title"
              label="Quotation Title *"
              value={activeHeaderForm.title}
              error={headerFieldErrors.title}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, title: val }));
              }}
            />
            <Select
              id="edit-header-segment"
              label="Segment"
              value={activeHeaderForm.segment}
              error={headerFieldErrors.segment}
              onChange={(e) => {
                const nextSeg = e.target.value as QuotationSegment;
                updateHeaderForm((prev) =>
                  applySegmentChangeToDraftHeader(prev, nextSeg)
                );
              }}
            >
              {availableSegments.map((seg) => (
                <option key={seg} value={seg}>
                  {formatQuotationSegment(seg)}
                </option>
              ))}
            </Select>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <Select
              id="edit-header-tax-mode"
              label="GST Tax Mode"
              value={activeHeaderForm.taxMode}
              error={headerFieldErrors.taxMode}
              onChange={(e) => {
                const val = e.target.value as QuotationTaxMode;
                updateHeaderForm((prev) => ({ ...prev, taxMode: val }));
              }}
            >
              {QUOTATION_TAX_MODES.map((m) => (
                <option key={m} value={m}>
                  {formatQuotationTaxMode(m)}
                </option>
              ))}
            </Select>
            <Input
              id="edit-header-valid-until"
              type="date"
              label="Valid Until"
              value={activeHeaderForm.validUntil}
              error={headerFieldErrors.validUntil}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, validUntil: val }));
              }}
            />
            {capabilities.canApprove && builderBootstrap ? (
              <Select
                id="edit-header-assigned"
                label="Assigned Owner"
                value={activeHeaderForm.assignedTo}
                error={headerFieldErrors.assignedTo}
                onChange={(e) => {
                  const val = e.target.value;
                  updateHeaderForm((prev) => ({ ...prev, assignedTo: val }));
                }}
              >
                <option value="">Unassigned</option>
                {builderBootstrap.teamMembers.map((m) => (
                  <option key={m.userId} value={m.userId}>
                    {m.fullName}
                  </option>
                ))}
              </Select>
            ) : null}
          </div>
          {quotation.lead_id && builderBootstrap ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Select
                id="edit-header-survey"
                label="Linked Site Survey"
                value={activeHeaderForm.siteSurveyId}
                error={headerFieldErrors.siteSurveyId}
                onChange={(e) => {
                  const val = e.target.value;
                  updateHeaderForm((prev) => ({ ...prev, siteSurveyId: val }));
                }}
              >
                <option value="">None</option>
                {leadSurveys.map((s) => (
                  <option key={s.id} value={s.id}>
                    {(s.roofType ?? "roof").replace(/_/g, " ")} ({s.siteAddress.slice(0, 32)})
                  </option>
                ))}
              </Select>
              <Select
                id="edit-header-calc"
                label="Linked Solar Calculation"
                value={activeHeaderForm.solarCalculationId}
                error={headerFieldErrors.solarCalculationId}
                onChange={(e) => {
                  const val = e.target.value;
                  updateHeaderForm((prev) => ({
                    ...prev,
                    solarCalculationId: val,
                  }));
                }}
              >
                <option value="">None</option>
                {leadCalcs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.displayTitle}
                  </option>
                ))}
              </Select>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-3">
            <Input
              id="edit-header-cap"
              type="number"
              step="0.01"
              min="0"
              label="System Capacity (kW)"
              value={activeHeaderForm.systemCapacityKw}
              error={headerFieldErrors.systemCapacityKw}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, systemCapacityKw: val }));
              }}
            />
            <Input
              id="edit-header-monthly"
              type="number"
              step="0.01"
              min="0"
              label="Est. Monthly Gen (kWh)"
              value={activeHeaderForm.monthlyGenKwh}
              error={headerFieldErrors.estimatedMonthlyGenerationKwh}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, monthlyGenKwh: val }));
              }}
            />
            <Input
              id="edit-header-annual"
              type="number"
              step="0.01"
              min="0"
              label="Est. Annual Gen (kWh)"
              value={activeHeaderForm.annualGenKwh}
              error={headerFieldErrors.estimatedAnnualGenerationKwh}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, annualGenKwh: val }));
              }}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <Input
              id="edit-header-panel"
              label="Panel Summary"
              value={activeHeaderForm.panelSummary}
              error={headerFieldErrors.panelSummary}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, panelSummary: val }));
              }}
            />
            <Input
              id="edit-header-inverter"
              label="Inverter Summary"
              value={activeHeaderForm.inverterSummary}
              error={headerFieldErrors.inverterSummary}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({ ...prev, inverterSummary: val }));
              }}
            />
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            {activeHeaderForm.segment === "residential" ? (
              <div className="space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
                <Input
                  id="edit-header-subsidy"
                  type="number"
                  step="1"
                  min="0"
                  label="Indicative PM Surya Ghar Subsidy (₹)"
                  value={activeHeaderForm.indicativeSubsidyInr}
                  error={headerFieldErrors.indicativeSubsidyInr}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateHeaderForm((prev) => ({
                      ...prev,
                      indicativeSubsidyInr: val,
                    }));
                  }}
                />
                <label className="flex items-start gap-2 text-xs text-slate-700">
                  <input
                    id="edit-header-subsidy-confirmed"
                    type="checkbox"
                    checked={activeHeaderForm.subsidyEligibilityConfirmed}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      updateHeaderForm((prev) => ({
                        ...prev,
                        subsidyEligibilityConfirmed: checked,
                      }));
                    }}
                    className="mt-0.5 h-4 w-4 rounded border-slate-300 text-amber-600 focus:ring-amber-600"
                  />
                  <span>
                    Preliminary residential subsidy eligibility reviewed with customer
                  </span>
                </label>
              </div>
            ) : (
              <p className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
                Commercial quotations enforce PM Surya Ghar subsidy = ₹0.
              </p>
            )}
            <Input
              id="edit-header-advance"
              type="number"
              step="0.01"
              min="0"
              label="Custom Advance Override (₹)"
              value={activeHeaderForm.advanceInput}
              error={headerFieldErrors.advanceAmountInr}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({
                  ...prev,
                  advanceModified: true,
                  advanceInput: val,
                }));
              }}
              placeholder="Leave unchanged to keep current mode"
            />
          </div>

          <div className="space-y-2 rounded-lg border border-slate-200 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Payment Milestones (Must sum to 100% if configured)
              </span>
              <div className="flex gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    updateHeaderForm((prev) => ({
                      ...prev,
                      paymentMilestones: [
                        ...prev.paymentMilestones,
                        { label: "Milestone", percentage: "0" },
                      ],
                    }))
                  }
                >
                  + Add Milestone
                </Button>
                {activeHeaderForm.paymentMilestones.length > 0 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      updateHeaderForm((prev) => ({
                        ...prev,
                        paymentMilestones: [],
                      }))
                    }
                  >
                    Clear All
                  </Button>
                ) : null}
              </div>
            </div>
            {headerFieldErrors.paymentMilestones ? (
              <p className="text-xs text-rose-700" role="alert">
                {headerFieldErrors.paymentMilestones}
              </p>
            ) : null}
            {activeHeaderForm.paymentMilestones.map((m, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <input
                  type="text"
                  value={m.label}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateHeaderForm((prev) => ({
                      ...prev,
                      paymentMilestones: prev.paymentMilestones.map((row, i) =>
                        i === idx ? { ...row, label: val } : row
                      ),
                    }));
                  }}
                  placeholder="Milestone label"
                  className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-900 focus:border-amber-600 focus:outline-none"
                />
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="100"
                  value={m.percentage}
                  onChange={(e) => {
                    const val = e.target.value;
                    updateHeaderForm((prev) => ({
                      ...prev,
                      paymentMilestones: prev.paymentMilestones.map((row, i) =>
                        i === idx ? { ...row, percentage: val } : row
                      ),
                    }));
                  }}
                  className="w-24 rounded-lg border border-slate-300 px-3 py-1.5 text-right text-sm text-slate-900 focus:border-amber-600 focus:outline-none"
                />
                <span className="text-xs text-slate-500">%</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    updateHeaderForm((prev) => ({
                      ...prev,
                      paymentMilestones: prev.paymentMilestones.filter(
                        (_, i) => i !== idx
                      ),
                    }))
                  }
                >
                  Remove
                </Button>
              </div>
            ))}
          </div>

          <Textarea
            id="edit-header-notes"
            label="Customer Notes"
            rows={2}
            value={activeHeaderForm.customerNotes}
            error={headerFieldErrors.customerNotes}
            onChange={(e) => {
              const val = e.target.value;
              updateHeaderForm((prev) => ({ ...prev, customerNotes: val }));
            }}
          />
          <Textarea
            id="edit-header-terms"
            label="Terms & Conditions"
            rows={4}
            value={activeHeaderForm.termsAndConditions}
            error={headerFieldErrors.termsAndConditions}
            onChange={(e) => {
              const val = e.target.value;
              updateHeaderForm((prev) => ({ ...prev, termsAndConditions: val }));
            }}
          />
          <Input
            id="edit-header-footer"
            label="Footer Text"
            value={activeHeaderForm.footerText}
            error={headerFieldErrors.footerText}
            onChange={(e) => {
              const val = e.target.value;
              updateHeaderForm((prev) => ({ ...prev, footerText: val }));
            }}
          />
          {capabilities.canViewInternalNotes ? (
            <Textarea
              id="edit-header-internal-notes"
              label="Internal Review Notes"
              rows={2}
              value={activeHeaderForm.internalReviewNotes}
              error={headerFieldErrors.internalReviewNotes}
              onChange={(e) => {
                const val = e.target.value;
                updateHeaderForm((prev) => ({
                  ...prev,
                  internalReviewNotes: val,
                }));
              }}
            />
          ) : null}

          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setHeaderDirty(false);
                setHeaderFieldErrors({});
                setEditingHeader(false);
              }}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={headerBusy}
            >
              {headerBusy ? "Saving..." : "Save Draft Changes"}
            </Button>
          </div>
        </form>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-6">
          {/* Customer & System Context */}
          <section className="rounded-xl border border-slate-200 bg-white p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
              <h2 className="text-sm font-semibold text-slate-900">
                Customer &amp; System Snapshot
              </h2>
              {quotation.lead_id ? (
                <Link
                  href={`/leads/${quotation.lead_id}`}
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  Open Lead Profile
                </Link>
              ) : null}
            </div>

            <div className="mt-4 grid gap-6 sm:grid-cols-2 text-sm">
              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Customer Snapshot
                </h3>
                <p className="font-semibold text-slate-900">
                  {quotation.customer_name}
                </p>
                {quotation.customer_phone ? (
                  <p className="text-slate-700">{quotation.customer_phone}</p>
                ) : null}
                {quotation.customer_email ? (
                  <p className="text-slate-600">{quotation.customer_email}</p>
                ) : null}
                {quotation.customer_address ||
                quotation.customer_city ||
                quotation.customer_state ? (
                  <p className="text-slate-600">
                    {[
                      quotation.customer_address,
                      quotation.customer_city,
                      quotation.customer_state,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </p>
                ) : null}
                {quotation.customer_gstin ? (
                  <p className="font-mono text-xs text-slate-600">
                    GSTIN: {quotation.customer_gstin}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Technical Configuration
                </h3>
                <p className="text-slate-700">
                  System Size:{" "}
                  <span className="font-semibold text-slate-900">
                    {quotation.system_capacity_kw !== null
                      ? `${formatQuantityValue(quotation.system_capacity_kw)} kW`
                      : "Not specified"}
                  </span>
                </p>
                {quotation.panel_summary ? (
                  <p className="text-slate-600">Panels: {quotation.panel_summary}</p>
                ) : null}
                {quotation.inverter_summary ? (
                  <p className="text-slate-600">
                    Inverter: {quotation.inverter_summary}
                  </p>
                ) : null}
                {quotation.estimated_monthly_generation_kwh !== null ||
                quotation.estimated_annual_generation_kwh !== null ? (
                  <p className="text-slate-600">
                    Est. Generation:{" "}
                    {quotation.estimated_monthly_generation_kwh !== null
                      ? `${formatQuantityValue(quotation.estimated_monthly_generation_kwh)} kWh/mo`
                      : "—"}
                    {quotation.estimated_annual_generation_kwh !== null
                      ? ` · ${formatQuantityValue(quotation.estimated_annual_generation_kwh)} kWh/yr`
                      : ""}
                  </p>
                ) : null}
                {quotation.site_survey_id ? (
                  <p className="text-xs text-slate-500">
                    Site survey snapshot attached
                  </p>
                ) : null}
                {quotation.solar_calculation_id ? (
                  <p className="text-xs text-slate-500">
                    Solar calculation snapshot attached
                  </p>
                ) : null}
              </div>
            </div>
          </section>

          {/* Line Items & Custom Charges */}
          <QuotationDraftChildrenPanels
            quotationId={quotation.id}
            segment={quotation.segment}
            canEditDraft={canEditDraft}
            canApprove={capabilities.canApprove}
            products={builderBootstrap?.products ?? []}
            lineItems={lineItems}
            customCharges={customCharges}
            onMutated={(msg) => {
              setFeedback({ tone: "success", message: msg });
              router.refresh();
            }}
            onError={(msg) => {
              if (msg) setFeedback({ tone: "error", message: msg });
            }}
          />

          {/* Notes, Terms & Internal Review Notes */}
          <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            <h2 className="border-b border-slate-200 pb-3 text-sm font-semibold text-slate-900">
              Proposal Notes &amp; Terms
            </h2>

            {quotation.customer_notes ? (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Customer Notes
                </h3>
                <p className="mt-1 whitespace-pre-line text-sm text-slate-700">
                  {quotation.customer_notes}
                </p>
              </div>
            ) : null}

            {quotation.terms_and_conditions ? (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Terms &amp; Conditions
                </h3>
                <p className="mt-1 whitespace-pre-line text-xs leading-relaxed text-slate-700">
                  {quotation.terms_and_conditions}
                </p>
              </div>
            ) : null}

            {quotation.footer_text ? (
              <p className="border-t border-slate-100 pt-3 text-xs text-slate-500">
                {quotation.footer_text}
              </p>
            ) : null}

            {!quotation.customer_notes &&
            !quotation.terms_and_conditions &&
            !quotation.footer_text ? (
              <p className="text-xs text-slate-500">
                No customer notes or terms configured on this quotation.
              </p>
            ) : null}

            {capabilities.canViewInternalNotes &&
            quotation.internal_review_notes ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3.5">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-amber-900">
                  Internal Review Notes (Staff Only)
                </h3>
                <p className="mt-1 whitespace-pre-line text-xs text-amber-950">
                  {quotation.internal_review_notes}
                </p>
              </div>
            ) : null}
          </section>
        </div>

        {/* Right Column: Financials, Revisions, Activities */}
        <aside className="space-y-6">
          <QuotationSummaryCard
            segment={quotation.segment}
            taxMode={quotation.tax_mode}
            subtotalInr={quotation.subtotal_inr}
            discountInr={quotation.discount_inr}
            taxableAmountInr={quotation.taxable_amount_inr}
            cgstInr={quotation.cgst_inr}
            sgstInr={quotation.sgst_inr}
            igstInr={quotation.igst_inr}
            totalTaxInr={quotation.total_tax_inr}
            grandTotalInr={quotation.grand_total_inr}
            advanceAmountInr={quotation.advance_amount_inr}
            balanceAmountInr={quotation.balance_amount_inr}
            indicativeSubsidyInr={quotation.indicative_subsidy_inr}
            subsidyEligibilityConfirmed={extractSubsidyEligibilityConfirmed(
              quotation.subsidy_snapshot
            )}
            milestones={milestones}
            isPreviewOnly={false}
            confidentialMarginSummary={confidentialMarginSummary}
            canViewCost={capabilities.canViewCost}
            paymentInstructions={paymentInstructions}
            canViewPaymentInstructions={capabilities.canViewPaymentInstructions}
            quotationStatus={quotation.status}
          />

          <QuotationPdfPanel
            quotationId={quotation.id}
            quotationNumber={quotation.quotation_number}
            quotationStatus={quotation.status}
            revisionNumber={quotation.revision_number}
            issueDate={quotation.issue_date}
            canGeneratePdf={capabilities.canGeneratePdf}
            pdfDocuments={pdfDocuments}
            expectedPdfSnapshotHash={expectedPdfSnapshotHash}
          />

          <QuotationSharePanel
            quotationId={quotation.id}
            quotationStatus={quotation.status}
            isLatestRevision={quotation.is_latest_revision}
            hasCurrentPdf={pdfDocuments.some((d) => d.isCurrent)}
            canSend={capabilities.canSend}
            shareLinks={shareLinks}
            customerResponses={customerResponses}
          />

          {/* Revision History */}
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Revision History ({revisions.length})
            </h2>
            {revisions.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">
                Current quotation is Revision {quotation.revision_number} with no archived prior revisions.
              </p>
            ) : (
              <ul className="mt-3 space-y-2.5 text-xs">
                {revisions.map((rev) => {
                  const summary = extractRevisionDisplaySummary(
                    rev.quotation_snapshot
                  );
                  return (
                    <li
                      key={rev.id}
                      className="rounded-lg border border-slate-200 bg-slate-50 p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-slate-900">
                          Rev {rev.revision_number}
                        </span>
                        <span className="font-semibold text-slate-900 tabular-nums">
                          {summary.grandTotalInr !== null
                            ? formatQuotationCurrency(summary.grandTotalInr)
                            : "Archived"}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-500">
                        Archived {formatDisplayDateTime(rev.created_at)}
                        {summary.statusAtArchive
                          ? ` · ${summary.statusAtArchive}`
                          : ""}
                      </p>
                      {rev.revision_reason ? (
                        <p className="mt-1 text-slate-700">{rev.revision_reason}</p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Activity History */}
          <section className="rounded-xl border border-slate-200 bg-white p-5">
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Quotation Activity ({activities.length})
            </h2>
            {activities.length === 0 ? (
              <p className="mt-3 text-xs text-slate-500">
                Lifecycle activity will appear here as actions occur.
              </p>
            ) : (
              <ul className="mt-3 space-y-2.5 text-xs">
                {activities.map((act) => (
                  <li
                    key={act.id}
                    className="border-l-2 border-slate-200 pl-3 py-0.5"
                  >
                    <p className="text-slate-800">{act.description}</p>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      {act.actorName ?? "System"} ·{" "}
                      {formatDisplayDateTime(act.createdAt)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
