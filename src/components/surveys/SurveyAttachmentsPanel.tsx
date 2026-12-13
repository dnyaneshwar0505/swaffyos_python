"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import {
  addSurveyAttachmentAction,
  deleteSurveyAttachmentAction,
} from "@/lib/leads/actions";
import {
  ATTACHMENT_KINDS,
  formatAttachmentKind,
} from "@/schemas/leads";
import type { SurveyAttachmentKind, Tables } from "@/types/database";

interface SurveyAttachmentsPanelProps {
  surveyId: string;
  leadId: string;
  attachments: Tables<"site_survey_attachments">[];
  canAddAttachments: boolean;
  isCompanyAdmin: boolean;
  currentUserId: string;
}

export function SurveyAttachmentsPanel({
  surveyId,
  leadId,
  attachments,
  canAddAttachments,
  isCompanyAdmin,
  currentUserId,
}: SurveyAttachmentsPanelProps) {
  const router = useRouter();
  const [showForm, setShowForm] = useState(false);
  const [attachmentKind, setAttachmentKind] =
    useState<SurveyAttachmentKind>("site_photo");
  const [title, setTitle] = useState("");
  const [fileUrl, setFileUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  async function handleAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setIsSaving(true);

    try {
      const result = await addSurveyAttachmentAction({
        surveyId,
        leadId,
        attachmentKind,
        title,
        fileUrl,
        notes,
      });

      if (result.status !== "ok") {
        setError(result.message);
        setIsSaving(false);
        return;
      }

      setTitle("");
      setFileUrl("");
      setNotes("");
      setShowForm(false);
      setIsSaving(false);
      router.refresh();
    } catch {
      setError("Could not attach file reference. Please try again.");
      setIsSaving(false);
    }
  }

  async function handleDelete(attachmentId: string) {
    setError(null);
    const result = await deleteSurveyAttachmentAction(attachmentId, leadId);
    if (result.status !== "ok") {
      setError(result.message);
      return;
    }
    router.refresh();
  }

  return (
    <div className="mt-4 border-t border-slate-200 pt-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-500">
          Site Photos &amp; Documents ({attachments.length})
        </p>
        {canAddAttachments ? (
          <button
            type="button"
            onClick={() => setShowForm((prev) => !prev)}
            className="text-xs font-medium text-slate-800 underline decoration-slate-300 underline-offset-4 hover:text-slate-950"
          >
            {showForm ? "Cancel" : "+ Add photo or document link"}
          </button>
        ) : null}
      </div>

      {error ? (
        <Alert tone="error" className="mt-3">
          {error}
        </Alert>
      ) : null}

      {attachments.length > 0 ? (
        <ul className="mt-3 divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/60">
          {attachments.map((att) => {
            const isExternalHttps = att.file_url.startsWith("https://");
            return (
              <li
                key={att.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="rounded bg-white px-1.5 py-0.5 text-[11px] font-medium text-slate-600 border border-slate-200">
                      {formatAttachmentKind(att.attachment_kind)}
                    </span>
                    {isExternalHttps ? (
                      <a
                        href={att.file_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="truncate font-medium text-slate-900 underline decoration-slate-300 underline-offset-2 hover:decoration-slate-900"
                      >
                        {att.title}
                      </a>
                    ) : (
                      <span className="truncate font-medium text-slate-900">
                        {att.title}
                      </span>
                    )}
                  </div>
                  {att.notes ? (
                    <p className="mt-0.5 text-slate-500">{att.notes}</p>
                  ) : null}
                </div>

                {isCompanyAdmin ||
                (canAddAttachments && att.uploaded_by === currentUserId) ? (
                  <button
                    type="button"
                    onClick={() => void handleDelete(att.id)}
                    className="text-[11px] font-medium text-rose-700 hover:underline"
                  >
                    Remove
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-slate-500">
          No site photographs or documents linked yet.
        </p>
      )}

      {showForm ? (
        <form
          onSubmit={handleAdd}
          className="mt-3 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3.5"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <Select
              id={`att-kind-${surveyId}`}
              name="attachmentKind"
              label="Document type"
              value={attachmentKind}
              disabled={isSaving}
              onChange={(e) =>
                setAttachmentKind(e.target.value as SurveyAttachmentKind)
              }
            >
              {ATTACHMENT_KINDS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>

            <Input
              id={`att-title-${surveyId}`}
              name="title"
              label="Title"
              placeholder="South-facing roof photo"
              required
              value={title}
              disabled={isSaving}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <Input
            id={`att-url-${surveyId}`}
            name="fileUrl"
            label="Secure HTTPS URL or storage path"
            placeholder="https://..."
            required
            value={fileUrl}
            disabled={isSaving}
            onChange={(e) => setFileUrl(e.target.value)}
          />

          <Input
            id={`att-notes-${surveyId}`}
            name="notes"
            label="Note"
            hint="Optional"
            placeholder="Captured from water tank corner"
            value={notes}
            disabled={isSaving}
            onChange={(e) => setNotes(e.target.value)}
          />

          <div className="flex justify-end">
            <Button
              type="submit"
              size="sm"
              isLoading={isSaving}
              loadingText="Saving..."
            >
              Save attachment
            </Button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
