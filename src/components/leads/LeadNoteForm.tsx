"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import { addLeadNoteAndFollowUpAction } from "@/lib/leads/actions";
import { toDatetimeLocalValue } from "@/lib/utils/dates";
import { LEAD_STATUSES } from "@/schemas/leads";
import type { LeadStatus } from "@/types/database";

interface LeadNoteFormProps {
  leadId: string;
  currentStatus: LeadStatus;
  currentFollowUpAt: string | null;
  canUpdateStatus: boolean;
}

export function LeadNoteForm({
  leadId,
  currentStatus,
  currentFollowUpAt,
  canUpdateStatus,
}: LeadNoteFormProps) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [followUpAt, setFollowUpAt] = useState(
    toDatetimeLocalValue(currentFollowUpAt)
  );
  const [status, setStatus] = useState<LeadStatus>(currentStatus);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSuccess(null);

    if (!note.trim()) {
      setError("Enter a follow-up note or call summary.");
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await addLeadNoteAndFollowUpAction({
        leadId,
        note,
        followUpAt,
        status: canUpdateStatus ? status : undefined,
      });

      if (result.status !== "ok") {
        setError(result.message);
        setIsSubmitting(false);
        return;
      }

      setNote("");
      setSuccess("Follow-up activity recorded.");
      setIsSubmitting(false);
      router.refresh();
    } catch {
      setError("Unable to save note right now. Please try again.");
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-3.5">
      {error ? <Alert tone="error">{error}</Alert> : null}
      {success ? <Alert tone="success">{success}</Alert> : null}

      <Textarea
        id="quick-lead-note"
        name="note"
        label="Log call or follow-up note"
        placeholder="Spoke with customer about rooftop area and electricity bill..."
        rows={3}
        value={note}
        disabled={isSubmitting}
        onChange={(e) => setNote(e.target.value)}
      />

      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          id="quick-lead-followup"
          name="followUpAt"
          type="datetime-local"
          label="Next follow-up"
          value={followUpAt}
          disabled={isSubmitting || !canUpdateStatus}
          onChange={(e) => setFollowUpAt(e.target.value)}
        />

        {canUpdateStatus ? (
          <Select
            id="quick-lead-status"
            name="status"
            label="Update status"
            value={status}
            disabled={isSubmitting}
            onChange={(e) => setStatus(e.target.value as LeadStatus)}
          >
            {LEAD_STATUSES.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        ) : null}
      </div>

      <Button
        type="submit"
        size="sm"
        fullWidth
        isLoading={isSubmitting}
        loadingText="Saving activity..."
      >
        Save note &amp; update
      </Button>
    </form>
  );
}
