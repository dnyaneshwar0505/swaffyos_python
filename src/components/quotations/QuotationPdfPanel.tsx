"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { generateQuotationPdfAction } from "@/lib/quotations/actions";
import {
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import type { QuotationPdfDocumentView } from "@/lib/quotations/pdf/storage";
import { formatDisplayDate, formatDisplayDateTime } from "@/lib/utils/dates";
import type { QuotationStatus } from "@/types/database";

interface QuotationPdfPanelProps {
  quotationId: string;
  quotationNumber: string;
  quotationStatus: QuotationStatus;
  revisionNumber: number;
  issueDate: string | null;
  canGeneratePdf: boolean;
  pdfDocuments: QuotationPdfDocumentView[];
  expectedPdfSnapshotHash: string | null;
}

const ELIGIBLE_STATUSES: ReadonlySet<QuotationStatus> = new Set([
  "approved",
  "sent",
  "accepted",
  "rejected",
  "expired",
  "converted",
]);

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export function QuotationPdfPanel({
  quotationId,
  quotationNumber,
  quotationStatus,
  revisionNumber,
  issueDate,
  canGeneratePdf,
  pdfDocuments,
  expectedPdfSnapshotHash,
}: QuotationPdfPanelProps) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);
  const tokenRef = useRef<StableSubmissionTokenState | null>(null);

  const isEligible = ELIGIBLE_STATUSES.has(quotationStatus);
  const currentPdf = pdfDocuments.find((d) => d.isCurrent) ?? null;
  const historicalPdfs = pdfDocuments.filter((d) => !d.isCurrent);

  const isSnapshotOutdated = Boolean(
    currentPdf &&
      expectedPdfSnapshotHash &&
      currentPdf.snapshotHash !== expectedPdfSnapshotHash
  );

  const showGenerateAction =
    canGeneratePdf &&
    isEligible &&
    expectedPdfSnapshotHash !== null &&
    (!currentPdf || isSnapshotOutdated);

  async function handleGeneratePdf() {
    if (busy || !showGenerateAction) return;
    setBusy(true);
    setFeedback(null);

    const stable = resolveStableSubmissionToken(
      tokenRef.current,
      JSON.stringify({
        quotationId,
        expectedPdfSnapshotHash,
      })
    );
    tokenRef.current = stable;

    try {
      const res = await generateQuotationPdfAction({
        quotationId,
        submissionToken: stable.token,
      });

      if (res.status === "ok") {
        tokenRef.current = null;
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "PDF generation failed unexpectedly. Please retry.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label="Official quotation PDF"
      className="rounded-xl border border-slate-200 bg-white p-5 space-y-3.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Official Proposal PDF
          </h2>
          <p className="text-[11px] text-slate-500">
            {quotationNumber} · Rev {revisionNumber}
            {issueDate ? ` · Issued ${formatDisplayDate(issueDate)}` : ""}
          </p>
        </div>

        {!isEligible ? (
          <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
            Approval required
          </span>
        ) : currentPdf && !isSnapshotOutdated ? (
          <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-medium text-emerald-800">
            Up to date
          </span>
        ) : isSnapshotOutdated ? (
          <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800">
            Regeneration needed
          </span>
        ) : (
          <span className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-0.5 text-[11px] font-medium text-slate-700">
            Not generated
          </span>
        )}
      </div>

      {feedback ? (
        <Alert tone={feedback.tone}>{feedback.message}</Alert>
      ) : null}

      {!isEligible ? (
        <p className="text-xs text-slate-600">
          Official PDFs can only be generated after this quotation moves out of{" "}
          <span className="font-medium text-slate-800">Draft</span> /{" "}
          <span className="font-medium text-slate-800">In Review</span> and is
          approved.
        </p>
      ) : currentPdf ? (
        <div className="space-y-3">
          {isSnapshotOutdated ? (
            <Alert tone="warning" title="Quotation snapshot updated">
              A previous PDF was generated before the latest issue date or status
              update. Regenerate to issue an updated official PDF while preserving
              the historical record.
            </Alert>
          ) : null}

          <dl className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Generated</dt>
              <dd className="text-right font-medium text-slate-900">
                {formatDisplayDateTime(currentPdf.createdAt)}
              </dd>
            </div>
            {currentPdf.createdByName ? (
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Generated by</dt>
                <dd className="text-right text-slate-800">
                  {currentPdf.createdByName}
                </dd>
              </div>
            ) : null}
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">Revision / Size</dt>
              <dd className="text-right text-slate-800 tabular-nums">
                Rev {currentPdf.revisionNumber} ·{" "}
                {formatFileSize(currentPdf.fileSizeBytes)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-500">PDF SHA-256</dt>
              <dd className="text-right font-mono text-[11px] text-slate-700">
                {currentPdf.pdfSha256.slice(0, 12)}…
              </dd>
            </div>
          </dl>

          <div className="flex flex-wrap items-center gap-2">
            {isSnapshotOutdated ? (
              <a
                href={`/api/quotations/${quotationId}/pdf?documentId=${currentPdf.id}&download=1`}
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Download Previous Copy
              </a>
            ) : (
              <>
                <a
                  href={`/api/quotations/${quotationId}/pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  View PDF
                </a>
                <a
                  href={`/api/quotations/${quotationId}/pdf?download=1`}
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  Download PDF
                </a>
              </>
            )}
            {showGenerateAction ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={busy}
                onClick={handleGeneratePdf}
              >
                {busy ? "Generating PDF..." : "Regenerate Official PDF"}
              </Button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-slate-600">
            No official PDF has been generated yet for this approved snapshot.
          </p>
          {showGenerateAction ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={handleGeneratePdf}
            >
              {busy ? "Generating Official PDF..." : "Generate Official PDF"}
            </Button>
          ) : (
            <p className="text-[11px] text-slate-500">
              Only Owners, Company Admins, or Sales Managers can generate official
              quotation PDFs.
            </p>
          )}
        </div>
      )}

      {historicalPdfs.length > 0 ? (
        <div className="border-t border-slate-200 pt-3">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
            Historical PDF Copies ({historicalPdfs.length})
          </h3>
          <ul className="mt-2 space-y-1.5 text-xs">
            {historicalPdfs.map((doc) => (
              <li
                key={doc.id}
                className="flex items-center justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-2"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-800">
                    Rev {doc.revisionNumber} · {formatFileSize(doc.fileSizeBytes)}
                  </p>
                  <p className="truncate text-[11px] text-slate-500">
                    {formatDisplayDateTime(doc.createdAt)} ·{" "}
                    {doc.pdfSha256.slice(0, 8)}…
                  </p>
                </div>
                <a
                  href={`/api/quotations/${quotationId}/pdf?documentId=${doc.id}&download=1`}
                  className="shrink-0 text-xs font-medium text-amber-800 hover:text-amber-950 underline underline-offset-2"
                >
                  Download
                </a>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
