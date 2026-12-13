"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
  createQuotationShareLinkAction,
  revokeQuotationShareLinkAction,
} from "@/lib/quotations/actions";
import {
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import type {
  QuotationCustomerResponseView,
  QuotationShareLinkView,
} from "@/lib/quotations/sharing";
import { formatDisplayDate, formatDisplayDateTime } from "@/lib/utils/dates";
import type { QuotationCustomerResponseType, QuotationStatus } from "@/types/database";

interface QuotationSharePanelProps {
  quotationId: string;
  quotationStatus: QuotationStatus;
  isLatestRevision: boolean;
  hasCurrentPdf: boolean;
  canSend: boolean;
  shareLinks: QuotationShareLinkView[];
  customerResponses: QuotationCustomerResponseView[];
}

function isShareLinkActive(link: QuotationShareLinkView, nowMs: number): boolean {
  if (link.revokedAt) return false;
  const expiresMs = Date.parse(link.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

function getResponseBadgeMeta(type: QuotationCustomerResponseType): {
  label: string;
  classes: string;
} {
  switch (type) {
    case "accepted":
      return {
        label: "Accepted",
        classes: "border-emerald-200 bg-emerald-50 text-emerald-800",
      };
    case "rejected":
      return {
        label: "Declined",
        classes: "border-rose-200 bg-rose-50 text-rose-800",
      };
    case "change_requested":
      return {
        label: "Changes Requested",
        classes: "border-amber-200 bg-amber-50 text-amber-800",
      };
  }
}

export function QuotationSharePanel({
  quotationId,
  quotationStatus,
  isLatestRevision,
  hasCurrentPdf,
  canSend,
  shareLinks,
  customerResponses,
}: QuotationSharePanelProps) {
  const router = useRouter();
  const [label, setLabel] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("14");
  const [allowPdfDownload, setAllowPdfDownload] = useState(true);
  const [allowCustomerResponse, setAllowCustomerResponse] = useState(true);
  const [revokeReason, setRevokeReason] = useState("");
  const [showRevokeConfirm, setShowRevokeConfirm] = useState(false);

  const [busyAction, setBusyAction] = useState<"create" | "rotate" | "revoke" | null>(
    null
  );
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error";
    message: string;
  } | null>(null);
  const [newlyIssuedToken, setNewlyIssuedToken] = useState<{
    shareLinkId: string;
    token: string;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const createTokenRef = useRef<StableSubmissionTokenState | null>(null);
  const revokeTokenRef = useRef<StableSubmissionTokenState | null>(null);

  const [nowMs] = useState<number>(Date.now);
  const activeLink =
    shareLinks.find((link) => isShareLinkActive(link, nowMs)) ?? null;
  const historicalLinks = shareLinks.filter((link) => link.id !== activeLink?.id);

  const canMintOrRotate =
    canSend && quotationStatus === "sent" && isLatestRevision;

  const mintedRelativeUrl = newlyIssuedToken
    ? `/proposal/${encodeURIComponent(newlyIssuedToken.token)}`
    : null;

  async function handleMintOrRotate(replaceExisting: boolean) {
    if (busyAction || !canMintOrRotate) return;

    const daysParsed = Number.parseInt(expiresInDays.trim(), 10);
    if (!Number.isInteger(daysParsed) || daysParsed < 1 || daysParsed > 90) {
      setFeedback({
        tone: "error",
        message: "Validity window must be between 1 and 90 days.",
      });
      return;
    }

    setBusyAction(replaceExisting ? "rotate" : "create");
    setFeedback(null);
    setCopied(false);

    const payloadFingerprint = JSON.stringify({
      quotationId,
      replaceExisting,
      activeLinkId: activeLink?.id ?? null,
      label: label.trim() || null,
      daysParsed,
      allowPdfDownload,
      allowCustomerResponse,
    });
    const stable = resolveStableSubmissionToken(
      createTokenRef.current,
      payloadFingerprint
    );
    createTokenRef.current = stable;

    try {
      const res = await createQuotationShareLinkAction({
        quotationId,
        label: label.trim() || null,
        expiresInDays: daysParsed,
        allowPdfDownload,
        allowCustomerResponse,
        replaceExisting,
        submissionToken: stable.token,
      });

      if (res.status === "ok") {
        createTokenRef.current = null;
        if (res.shareToken && res.shareLink) {
          setNewlyIssuedToken({
            shareLinkId: res.shareLink.id,
            token: res.shareToken,
          });
        }
        setLabel("");
        setShowRevokeConfirm(false);
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to create customer proposal link. Please retry.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevokeActiveLink() {
    if (busyAction || !activeLink || !canSend) return;
    setBusyAction("revoke");
    setFeedback(null);

    const stable = resolveStableSubmissionToken(
      revokeTokenRef.current,
      JSON.stringify({
        quotationId,
        shareLinkId: activeLink.id,
        revocationReason: revokeReason.trim() || null,
      })
    );
    revokeTokenRef.current = stable;

    try {
      const res = await revokeQuotationShareLinkAction({
        quotationId,
        shareLinkId: activeLink.id,
        revocationReason: revokeReason.trim() || null,
        submissionToken: stable.token,
      });

      if (res.status === "ok") {
        revokeTokenRef.current = null;
        if (newlyIssuedToken?.shareLinkId === activeLink.id) {
          setNewlyIssuedToken(null);
        }
        setRevokeReason("");
        setShowRevokeConfirm(false);
        setFeedback({ tone: "success", message: res.message });
        router.refresh();
      } else {
        setFeedback({ tone: "error", message: res.message });
      }
    } catch {
      setFeedback({
        tone: "error",
        message: "Failed to revoke customer share link. Please retry.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCopyUrl() {
    if (!mintedRelativeUrl) return;
    const fullUrl =
      typeof window !== "undefined"
        ? `${window.location.origin}${mintedRelativeUrl}`
        : mintedRelativeUrl;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopied(true);
    } catch {
      setFeedback({
        tone: "error",
        message: "Clipboard access blocked by browser. Please copy the link manually.",
      });
    }
  }

  return (
    <section className="rounded-xl border border-slate-200 bg-white p-5">
      <div className="flex items-start justify-between gap-2 border-b border-slate-200 pb-2">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Customer Proposal Sharing
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Secure one-time token links with online approval & PDF access.
          </p>
        </div>
        {activeLink ? (
          <span className="inline-flex shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
            Active link
          </span>
        ) : null}
      </div>

      {feedback ? (
        <div className="mt-3">
          <Alert tone={feedback.tone}>{feedback.message}</Alert>
        </div>
      ) : null}

      {mintedRelativeUrl ? (
        <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs">
          <p className="font-semibold text-amber-900">
            Copy Customer Proposal Link (Shown Once)
          </p>
          <p className="mt-1 text-amber-800">
            Save and share this link now. Only its cryptographic hash is stored on the server.
          </p>
          <div className="mt-2 flex items-center gap-2">
            <input
              type="text"
              readOnly
              value={
                typeof window !== "undefined"
                  ? `${window.location.origin}${mintedRelativeUrl}`
                  : mintedRelativeUrl
              }
              aria-label="Generated customer proposal link"
              className="w-full rounded-md border border-amber-300 bg-white px-2.5 py-1.5 font-mono text-[11px] text-slate-800 focus:outline-none"
            />
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={handleCopyUrl}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      ) : null}

      {!isLatestRevision ? (
        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
          This revision is superseded. Customer sharing is only available on the latest active revision.
        </div>
      ) : quotationStatus !== "sent" && !activeLink ? (
        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
          {quotationStatus === "draft" || quotationStatus === "in_review"
            ? "Approve and mark this quotation as Sent before creating a customer proposal share link."
            : quotationStatus === "approved"
              ? "Mark this approved quotation as Sent to create and send a customer proposal link."
              : `This quotation is ${quotationStatus}. New customer links can no longer be created.`}
        </div>
      ) : null}

      {activeLink ? (
        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="font-medium text-slate-900">
                {activeLink.label || "Customer Proposal Link"}
              </p>
              <p className="mt-0.5 font-mono text-[11px] text-slate-600">
                Token ending in ...{activeLink.tokenHint}
              </p>
            </div>
            <span className="shrink-0 text-[11px] text-slate-500">
              Expires {formatDisplayDate(activeLink.expiresAt)}
            </span>
          </div>

          <div className="mt-2.5 grid grid-cols-2 gap-2 border-t border-slate-200 pt-2 text-[11px] text-slate-600">
            <div>
              <span className="text-slate-400">Views:</span>{" "}
              <span className="font-medium text-slate-800">{activeLink.viewCount}</span>
              {activeLink.lastViewedAt
                ? ` (${formatDisplayDate(activeLink.lastViewedAt)})`
                : ""}
            </div>
            <div>
              <span className="text-slate-400">PDF downloads:</span>{" "}
              <span className="font-medium text-slate-800">
                {activeLink.downloadCount}
              </span>
            </div>
            <div>
              PDF download:{" "}
              <span className="font-medium text-slate-800">
                {activeLink.allowPdfDownload ? "Allowed" : "Disabled"}
              </span>
            </div>
            <div>
              Online response:{" "}
              <span className="font-medium text-slate-800">
                {activeLink.allowCustomerResponse ? "Enabled" : "View-only"}
              </span>
            </div>
          </div>

          {canSend ? (
            <div className="mt-3 space-y-2 border-t border-slate-200 pt-2.5">
              {canMintOrRotate ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={busyAction !== null}
                    onClick={() => handleMintOrRotate(true)}
                  >
                    {busyAction === "rotate" ? "Rotating..." : "Rotate New Link"}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={busyAction !== null}
                    onClick={() => setShowRevokeConfirm((prev) => !prev)}
                  >
                    Revoke Link
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  disabled={busyAction !== null}
                  onClick={() => setShowRevokeConfirm((prev) => !prev)}
                >
                  Revoke Link
                </Button>
              )}

              {showRevokeConfirm ? (
                <div className="rounded-md border border-rose-200 bg-white p-2.5">
                  <Input
                    id="share-link-revoke-reason"
                    label="Revocation reason (optional)"
                    value={revokeReason}
                    onChange={(e) => setRevokeReason(e.target.value)}
                    placeholder="e.g. Updated commercial terms"
                    maxLength={240}
                    className="h-8 text-xs"
                  />
                  <div className="mt-2 flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busyAction !== null}
                      onClick={handleRevokeActiveLink}
                    >
                      {busyAction === "revoke" ? "Revoking..." : "Confirm Revoke"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={busyAction !== null}
                      onClick={() => setShowRevokeConfirm(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {!activeLink && canMintOrRotate ? (
        <div className="mt-3 space-y-2.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
          <Input
            id="share-link-label"
            label="Link label (optional)"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g. Customer Primary Link"
            maxLength={120}
            className="h-8 bg-white text-xs"
          />

          <div className="grid grid-cols-2 gap-2">
            <Input
              id="share-link-days"
              label="Expires in (days)"
              type="number"
              min={1}
              max={90}
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              className="h-8 bg-white text-xs"
            />
            <div className="flex flex-col justify-end gap-1 pb-0.5">
              <label className="flex items-center gap-1.5 text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={allowPdfDownload}
                  onChange={(e) => setAllowPdfDownload(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-amber-600"
                />
                Allow PDF download
              </label>
              <label className="flex items-center gap-1.5 text-[11px] text-slate-700">
                <input
                  type="checkbox"
                  checked={allowCustomerResponse}
                  onChange={(e) => setAllowCustomerResponse(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-slate-300 text-amber-600"
                />
                Allow online response
              </label>
            </div>
          </div>

          {allowPdfDownload && !hasCurrentPdf ? (
            <p className="text-[11px] text-amber-800">
              No official PDF is generated yet. Generate one above so customers can download the PDF directly from their proposal page.
            </p>
          ) : null}

          <Button
            type="button"
            size="sm"
            disabled={busyAction !== null}
            onClick={() => handleMintOrRotate(false)}
          >
            {busyAction === "create"
              ? "Creating link..."
              : "Create Customer Share Link"}
          </Button>
        </div>
      ) : null}

      {/* Recorded Customer Responses */}
      <div className="mt-4 border-t border-slate-200 pt-3">
        <h3 className="text-xs font-semibold text-slate-800">
          Customer Responses ({customerResponses.length})
        </h3>
        {customerResponses.length === 0 ? (
          <p className="mt-1.5 text-xs text-slate-500">
            No customer responses recorded yet.
          </p>
        ) : (
          <ul className="mt-2 space-y-2 text-xs">
            {customerResponses.map((resp) => {
              const badge = getResponseBadgeMeta(resp.responseType);
              return (
                <li
                  key={resp.id}
                  className="rounded-lg border border-slate-200 bg-slate-50 p-2.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.classes}`}
                    >
                      {badge.label}
                    </span>
                    <span className="text-[11px] text-slate-500">
                      {formatDisplayDateTime(resp.createdAt)}
                    </span>
                  </div>
                  <p className="mt-1.5 font-medium text-slate-900">
                    {resp.responderName}
                  </p>
                  {resp.responderEmail || resp.responderPhone ? (
                    <p className="text-[11px] text-slate-600">
                      {[resp.responderEmail, resp.responderPhone]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  ) : null}
                  {resp.comment ? (
                    <p className="mt-1.5 whitespace-pre-wrap rounded border border-slate-200 bg-white p-2 text-[11px] text-slate-700">
                      {resp.comment}
                    </p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Previous Share Links */}
      {historicalLinks.length > 0 ? (
        <div className="mt-4 border-t border-slate-200 pt-3">
          <h3 className="text-xs font-semibold text-slate-800">
            Previous Share Links ({historicalLinks.length})
          </h3>
          <ul className="mt-2 space-y-1.5 text-[11px] text-slate-600">
            {historicalLinks.slice(0, 5).map((link) => (
              <li
                key={link.id}
                className="flex items-center justify-between gap-2 rounded border border-slate-200 bg-slate-50 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <span className="font-mono text-slate-700">
                    ...{link.tokenHint}
                  </span>{" "}
                  <span>
                    · {link.revokedAt ? "Revoked" : "Expired"} · {link.viewCount} views
                  </span>
                </div>
                <span className="shrink-0 text-slate-500">
                  {formatDisplayDate(link.revokedAt ?? link.expiresAt)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
