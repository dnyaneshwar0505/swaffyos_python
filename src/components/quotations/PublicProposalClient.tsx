"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Textarea } from "@/components/ui/Textarea";
import {
  formatQuantityValue,
  formatQuotationChargeCategory,
  formatQuotationCurrency,
  formatQuotationSegment,
  formatQuotationTaxMode,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/quotations/presentation";
import type { PublicProposalActiveView } from "@/lib/quotations/publicProposal";
import { formatDisplayDate, formatDisplayDateTime } from "@/lib/utils/dates";
import type { QuotationCustomerResponseType } from "@/types/database";

interface PublicProposalClientProps {
  token: string;
  proposal: PublicProposalActiveView;
}

function deriveCompanyMonogram(legalName: string): string {
  const words = legalName.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "SS";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

export function PublicProposalClient({
  token,
  proposal,
}: PublicProposalClientProps) {
  const router = useRouter();
  const {
    snapshot,
    snapshotHash,
    allowPdfDownload,
    pdfAvailable,
    canRespond,
    expiresAt,
    quotationStatus,
    latestResponse,
  } = proposal;

  const {
    company,
    customer,
    system,
    lineItems,
    customCharges,
    financials,
    subsidy,
    paymentMilestones,
  } = snapshot;

  const [selectedAction, setSelectedAction] =
    useState<QuotationCustomerResponseType>("accepted");
  const [responderName, setResponderName] = useState(
    customer.contactPerson ?? customer.name
  );
  const [responderEmail, setResponderEmail] = useState(customer.email ?? "");
  const [responderPhone, setResponderPhone] = useState(customer.phone ?? "");
  const [confirmationText, setConfirmationText] = useState(
    `I confirm acceptance of quotation ${snapshot.quotationNumber}.`
  );
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitResult, setSubmitResult] = useState<{
    tone: "success" | "error";
    message: string;
    recordedResponseType?: QuotationCustomerResponseType;
    recordedAt?: string;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);

  const companyLocation = [company.city, company.state, company.pinCode]
    .filter(Boolean)
    .join(", ");
  const customerAddressLine = [customer.address, customer.city, customer.state]
    .filter(Boolean)
    .join(", ");

  async function handleSubmitResponse(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !canRespond) return;

    setBusy(true);
    setFieldErrors({});
    setSubmitResult(null);

    const stable = resolveStableSubmissionToken(
      tokenRef.current,
      JSON.stringify({
        snapshotHash,
        selectedAction,
        responderName,
        responderEmail,
        responderPhone,
        confirmationText,
        comment,
      })
    );
    tokenRef.current = stable;

    try {
      const response = await fetch(
        `/api/public/proposals/${encodeURIComponent(token)}/respond`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            responseType: selectedAction,
            responderName,
            responderEmail: responderEmail.trim() || null,
            responderPhone: responderPhone.trim() || null,
            confirmationText:
              selectedAction === "accepted" ? confirmationText : null,
            comment: comment.trim() || null,
            snapshotHash,
            submissionToken: stable.token,
          }),
        }
      );

      const data = (await response.json().catch(() => ({}))) as {
        status?: string;
        responseType?: QuotationCustomerResponseType;
        recordedAt?: string;
        message?: string;
        error?: string;
        fieldErrors?: Record<string, string>;
      };

      if (response.ok && data.status === "ok") {
        tokenRef.current = null;
        setSubmitResult({
          tone: "success",
          message:
            data.message ?? "Your response has been recorded successfully.",
          recordedResponseType: data.responseType ?? selectedAction,
          recordedAt: data.recordedAt,
        });
        if (selectedAction === "change_requested") {
          setComment("");
        }
        router.refresh();
      } else {
        if (data.fieldErrors) {
          setFieldErrors(data.fieldErrors);
        }
        setSubmitResult({
          tone: "error",
          message:
            data.error ?? "Could not record your response. Please retry.",
        });
      }
    } catch {
      setSubmitResult({
        tone: "error",
        message: "Network error while submitting your response. Please retry.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Top accent bar */}
      <div
        className="h-1.5 w-full"
        style={{ backgroundColor: company.primaryColor || "#B45309" }}
      />

      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 lg:px-8 space-y-6">
        {/* Header Branding Card */}
        <header className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-xs">
          <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex items-start gap-4">
              {company.logoUrl && company.logoUrl.startsWith("https://") ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={company.logoUrl}
                  alt={`${company.legalName} logo`}
                  referrerPolicy="no-referrer"
                  className="h-14 w-14 shrink-0 rounded-xl border border-slate-200 object-contain bg-white p-1"
                />
              ) : (
                <div
                  className="flex h-14 w-14 shrink-0 items-center justify-center rounded-xl text-base font-bold text-white"
                  style={{
                    backgroundColor: company.primaryColor || "#B45309",
                  }}
                >
                  {deriveCompanyMonogram(company.legalName)}
                </div>
              )}

              <div className="space-y-1">
                <h1 className="text-lg sm:text-xl font-bold text-slate-900">
                  {company.legalName}
                </h1>
                {company.gstin ? (
                  <p className="font-mono text-xs text-slate-600">
                    GSTIN: {company.gstin}
                  </p>
                ) : null}
                {company.registeredAddress ? (
                  <p className="text-xs text-slate-600">
                    {company.registeredAddress}
                  </p>
                ) : null}
                {companyLocation ? (
                  <p className="text-xs text-slate-500">{companyLocation}</p>
                ) : null}
                {company.contactPhone || company.contactEmail ? (
                  <p className="text-xs text-slate-600">
                    {[company.contactPhone, company.contactEmail]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                ) : null}
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 sm:min-w-[230px] space-y-1.5 text-xs">
              <p
                className="text-[11px] font-semibold uppercase tracking-wide"
                style={{ color: company.primaryColor || "#B45309" }}
              >
                {formatQuotationSegment(snapshot.segment)} Solar Proposal
              </p>
              <p className="text-base font-bold text-slate-900">
                {snapshot.quotationNumber}
              </p>
              <div className="flex justify-between gap-4 text-slate-600">
                <span>Revision</span>
                <span className="font-medium text-slate-900">
                  R{snapshot.revisionNumber}
                </span>
              </div>
              <div className="flex justify-between gap-4 text-slate-600">
                <span>Issued</span>
                <span className="font-medium text-slate-900">
                  {snapshot.issueDate
                    ? formatDisplayDate(snapshot.issueDate)
                    : "—"}
                </span>
              </div>
              <div className="flex justify-between gap-4 text-slate-600">
                <span>Valid Until</span>
                <span className="font-medium text-slate-900">
                  {snapshot.validUntil
                    ? formatDisplayDate(snapshot.validUntil)
                    : "—"}
                </span>
              </div>
            </div>
          </div>

          {/* Outcome banner & PDF actions */}
          <div className="mt-5 flex flex-col gap-3 border-t border-slate-200 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                {snapshot.title}
              </h2>
              {expiresAt ? (
                <p className="text-xs text-slate-500">
                  Proposal link active until {formatDisplayDateTime(expiresAt)}
                </p>
              ) : null}
            </div>

            {allowPdfDownload && pdfAvailable ? (
              <div className="flex flex-wrap gap-2">
                <a
                  href={`/api/public/proposals/${encodeURIComponent(token)}/pdf`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonClasses({ variant: "secondary", size: "sm" })}
                >
                  View Official PDF
                </a>
                <a
                  href={`/api/public/proposals/${encodeURIComponent(token)}/pdf?download=1`}
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Download Official PDF
                </a>
              </div>
            ) : null}
          </div>
        </header>

        {/* Recorded outcome banner when already accepted / rejected */}
        {quotationStatus === "accepted" ? (
          <Alert tone="success" title="Proposal Accepted">
            {latestResponse
              ? `Accepted by ${latestResponse.responderName} on ${formatDisplayDateTime(latestResponse.createdAt)}.`
              : "This solar proposal has been marked as accepted."}
          </Alert>
        ) : quotationStatus === "rejected" ? (
          <Alert tone="warning" title="Proposal Declined">
            {latestResponse
              ? `Declined by ${latestResponse.responderName} on ${formatDisplayDateTime(latestResponse.createdAt)}.`
              : "This solar proposal has been declined."}
            {latestResponse?.comment ? ` Note: "${latestResponse.comment}"` : ""}
          </Alert>
        ) : latestResponse?.responseType === "change_requested" ? (
          <Alert tone="info" title="Change Request Sent">
            Requested by {latestResponse.responderName} on{" "}
            {formatDisplayDateTime(latestResponse.createdAt)}
            {latestResponse.comment ? `: "${latestResponse.comment}"` : "."}
          </Alert>
        ) : null}

        {/* Customer & System Summary */}
        <section className="grid gap-5 md:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-1.5 text-sm">
            <h3 className="border-b border-slate-200 pb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Prepared For
            </h3>
            <p className="pt-1 font-semibold text-slate-900">{customer.name}</p>
            {customer.commercialBusinessName ? (
              <p className="text-xs text-slate-700">
                Business: {customer.commercialBusinessName}
              </p>
            ) : null}
            {customer.contactPerson ? (
              <p className="text-xs text-slate-700">
                Attn: {customer.contactPerson}
              </p>
            ) : null}
            {customerAddressLine ? (
              <p className="text-xs text-slate-600">{customerAddressLine}</p>
            ) : null}
            {customer.phone || customer.email ? (
              <p className="text-xs text-slate-600">
                {[customer.phone, customer.email].filter(Boolean).join(" · ")}
              </p>
            ) : null}
            {customer.gstin ? (
              <p className="font-mono text-xs text-slate-600">
                GSTIN: {customer.gstin}
              </p>
            ) : null}
          </div>

          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-2 text-xs">
            <h3 className="border-b border-slate-200 pb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Solar System &amp; Site Summary
            </h3>
            <dl className="space-y-1.5 pt-1">
              <div className="flex justify-between gap-3">
                <dt className="text-slate-500">Proposed Capacity</dt>
                <dd className="font-semibold text-slate-900">
                  {system.systemCapacityKw !== null
                    ? `${formatQuantityValue(system.systemCapacityKw)} kW`
                    : "—"}
                </dd>
              </div>
              {system.panelSummary ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Solar Modules</dt>
                  <dd className="text-right font-medium text-slate-900">
                    {system.panelSummary}
                  </dd>
                </div>
              ) : null}
              {system.inverterSummary ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Inverter</dt>
                  <dd className="text-right font-medium text-slate-900">
                    {system.inverterSummary}
                  </dd>
                </div>
              ) : null}
              {system.estimatedMonthlyGenerationKwh !== null ||
              system.estimatedAnnualGenerationKwh !== null ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Est. Generation*</dt>
                  <dd className="text-right font-medium text-slate-900">
                    {system.estimatedMonthlyGenerationKwh !== null
                      ? `${formatQuantityValue(system.estimatedMonthlyGenerationKwh)} kWh/mo`
                      : "—"}
                    {system.estimatedAnnualGenerationKwh !== null
                      ? ` · ${formatQuantityValue(system.estimatedAnnualGenerationKwh)} kWh/yr`
                      : ""}
                  </dd>
                </div>
              ) : null}
              {system.siteAddress ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Site Address</dt>
                  <dd className="text-right font-medium text-slate-900">
                    {system.siteAddress}
                  </dd>
                </div>
              ) : null}
              {system.discomName || system.sanctionedLoadKw !== null ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Utility / Load</dt>
                  <dd className="text-right font-medium text-slate-900">
                    {[
                      system.discomName,
                      system.sanctionedLoadKw !== null
                        ? `${formatQuantityValue(system.sanctionedLoadKw)} kW`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </dd>
                </div>
              ) : null}
              {system.indicativeAnnualSavingsInr !== null ||
              system.indicativePaybackYears !== null ? (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500">Indicative Savings*</dt>
                  <dd className="text-right font-medium text-emerald-800">
                    {[
                      system.indicativeAnnualSavingsInr !== null
                        ? `${formatQuotationCurrency(system.indicativeAnnualSavingsInr)}/yr`
                        : null,
                      system.indicativePaybackYears !== null
                        ? `~${formatQuantityValue(system.indicativePaybackYears)} yr payback`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </dd>
                </div>
              ) : null}
            </dl>
            <p className="pt-1 text-[11px] text-slate-500">
              *Generation and savings are indicative engineering estimates subject to irradiance, shading, and tariff conditions.
            </p>
          </div>
        </section>

        {/* Line Items */}
        {lineItems.length > 0 ? (
          <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Equipment &amp; Bill of Materials ({lineItems.length})
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">#</th>
                    <th className="px-4 py-2.5 text-left font-semibold">
                      Item &amp; Specifications
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">Qty</th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      Rate
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      Disc
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      GST
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lineItems.map((item, idx) => (
                    <tr key={`li-${idx}`}>
                      <td className="px-4 py-3 text-slate-500">{idx + 1}</td>
                      <td className="px-4 py-3">
                        <p className="font-semibold text-slate-900">
                          {item.productName}
                        </p>
                        {item.brand || item.modelNumber || item.sku ? (
                          <p className="text-[11px] text-slate-500">
                            {[
                              item.brand,
                              item.modelNumber
                                ? `Model: ${item.modelNumber}`
                                : null,
                              item.sku ? `SKU: ${item.sku}` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        ) : null}
                        {item.description ? (
                          <p className="mt-0.5 text-[11px] text-slate-600">
                            {item.description}
                          </p>
                        ) : null}
                        {item.specificationHighlights.length > 0 ? (
                          <p className="mt-0.5 text-[11px] text-slate-500">
                            {item.specificationHighlights
                              .map((s) => `${s.key}: ${s.value}`)
                              .join(" | ")}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {formatQuantityValue(item.quantity)} {item.unitOfMeasure}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {formatQuotationCurrency(item.unitSellingPriceInr)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {item.discountPct > 0 ? `${item.discountPct}%` : "—"}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {item.taxRatePct}%
                        <div className="text-[11px] text-slate-500">
                          {formatQuotationCurrency(item.taxAmountInr)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {formatQuotationCurrency(item.lineTotalInr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {/* Custom Charges */}
        {customCharges.length > 0 ? (
          <section className="rounded-xl border border-slate-200 bg-white overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-900">
                Installation, BOS &amp; Service Charges ({customCharges.length})
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-200 text-xs">
                <thead className="bg-slate-50 text-slate-600">
                  <tr>
                    <th className="px-4 py-2.5 text-left font-semibold">#</th>
                    <th className="px-4 py-2.5 text-left font-semibold">
                      Service Description
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">Qty</th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      Rate
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      GST
                    </th>
                    <th className="px-4 py-2.5 text-right font-semibold">
                      Total
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {customCharges.map((charge, idx) => (
                    <tr key={`cc-${idx}`}>
                      <td className="px-4 py-3 text-slate-500">{idx + 1}</td>
                      <td className="px-4 py-3">
                        <p className="font-semibold text-slate-900">
                          {charge.name}
                        </p>
                        <p className="text-[11px] text-slate-500">
                          {formatQuotationChargeCategory(charge.chargeCategory)}
                        </p>
                        {charge.description ? (
                          <p className="mt-0.5 text-[11px] text-slate-600">
                            {charge.description}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {formatQuantityValue(charge.quantity)} {charge.unit}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {formatQuotationCurrency(charge.unitPriceInr)}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums whitespace-nowrap">
                        {charge.taxRatePct}%
                        <div className="text-[11px] text-slate-500">
                          {formatQuotationCurrency(charge.taxAmountInr)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                        {formatQuotationCurrency(charge.totalInr)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        ) : null}

        {/* Financial Summary & Milestones */}
        <section className="grid gap-5 md:grid-cols-2">
          <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-2 text-xs">
            <h3 className="border-b border-slate-200 pb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
              Investment &amp; GST Summary ({formatQuotationTaxMode(financials.taxMode)})
            </h3>
            <dl className="space-y-1.5 pt-1">
              <div className="flex justify-between gap-3">
                <dt className="text-slate-600">Gross Subtotal</dt>
                <dd className="font-medium tabular-nums">
                  {formatQuotationCurrency(financials.subtotalInr)}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-600">Discount</dt>
                <dd className="font-medium tabular-nums">
                  {financials.discountInr > 0
                    ? `- ${formatQuotationCurrency(financials.discountInr)}`
                    : "₹0"}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-600">Taxable Invoice Value</dt>
                <dd className="font-medium tabular-nums">
                  {formatQuotationCurrency(financials.taxableAmountInr)}
                </dd>
              </div>
              {financials.taxMode === "intra_state_cgst_sgst" ? (
                <>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-600">CGST</dt>
                    <dd className="font-medium tabular-nums">
                      {formatQuotationCurrency(financials.cgstInr)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-600">SGST</dt>
                    <dd className="font-medium tabular-nums">
                      {formatQuotationCurrency(financials.sgstInr)}
                    </dd>
                  </div>
                </>
              ) : (
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-600">IGST</dt>
                  <dd className="font-medium tabular-nums">
                    {formatQuotationCurrency(financials.igstInr)}
                  </dd>
                </div>
              )}
              <div className="flex justify-between gap-3 border-t border-slate-200 pt-2 text-sm font-bold text-slate-900">
                <dt>Grand Total (EPC Invoice)</dt>
                <dd className="tabular-nums">
                  {formatQuotationCurrency(financials.grandTotalInr)}
                </dd>
              </div>
              <div className="flex justify-between gap-3 pt-1">
                <dt className="text-slate-600">Advance Payable</dt>
                <dd className="font-medium tabular-nums">
                  {formatQuotationCurrency(financials.advanceAmountInr)}
                </dd>
              </div>
              <div className="flex justify-between gap-3">
                <dt className="text-slate-600">Balance on Milestones</dt>
                <dd className="font-medium tabular-nums">
                  {formatQuotationCurrency(financials.balanceAmountInr)}
                </dd>
              </div>
            </dl>
          </div>

          <div className="space-y-4">
            <div className="rounded-xl border border-slate-200 bg-white p-5 space-y-2 text-xs">
              <h3 className="border-b border-slate-200 pb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
                Payment Milestones ({paymentMilestones.length})
              </h3>
              {paymentMilestones.length === 0 ? (
                <p className="pt-1 text-slate-600">
                  No separate milestone schedule configured; refer to advance and terms below.
                </p>
              ) : (
                <dl className="space-y-1.5 pt-1">
                  {paymentMilestones.map((m, idx) => (
                    <div key={`ms-${idx}`} className="flex justify-between gap-3">
                      <dt className="text-slate-600">
                        {m.label} ({m.percentage}%)
                      </dt>
                      <dd className="font-medium text-slate-900 tabular-nums">
                        {formatQuotationCurrency(m.amountInr)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>

            {snapshot.segment === "residential" ? (
              subsidy.indicativeSubsidyInr > 0 ? (
                <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-1.5 text-xs">
                  <p className="font-semibold text-emerald-950">
                    {subsidy.schemeName ?? "Indicative Residential Subsidy"} (Separate from EPC Invoice)
                  </p>
                  <div className="flex justify-between">
                    <span className="text-emerald-900">EPC Invoice Value</span>
                    <span className="font-medium tabular-nums">
                      {formatQuotationCurrency(subsidy.epcInvoiceTotalInr)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-emerald-900">Indicative Govt. Subsidy</span>
                    <span className="font-medium tabular-nums">
                      - {formatQuotationCurrency(subsidy.indicativeSubsidyInr)}
                    </span>
                  </div>
                  <div className="flex justify-between border-t border-emerald-200 pt-1.5 font-bold text-emerald-950">
                    <span>Indicative Net Outlay</span>
                    <span className="tabular-nums">
                      {formatQuotationCurrency(subsidy.indicativeNetCustomerOutlayInr)}
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-900">
                    {subsidy.disclaimer}
                  </p>
                </div>
              ) : null
            ) : (
              <div className="rounded-xl border border-slate-200 bg-white p-4 text-xs text-slate-600">
                Commercial / Industrial Segment: PM Surya Ghar residential subsidy is ₹0 (not applicable).
              </div>
            )}
          </div>
        </section>

        {/* Notes & Terms */}
        {snapshot.customerNotes || snapshot.termsAndConditions ? (
          <section className="rounded-xl border border-slate-200 bg-white p-5 space-y-3 text-xs">
            {snapshot.customerNotes ? (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Notes &amp; Exclusions
                </h3>
                <p className="mt-1 whitespace-pre-line text-slate-700">
                  {snapshot.customerNotes}
                </p>
              </div>
            ) : null}
            {snapshot.termsAndConditions ? (
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                  Terms &amp; Conditions
                </h3>
                <p className="mt-1 whitespace-pre-line leading-relaxed text-slate-700">
                  {snapshot.termsAndConditions}
                </p>
              </div>
            ) : null}
          </section>
        ) : null}

        {/* Customer Response Form */}
        {canRespond ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-xs space-y-4">
            <div className="border-b border-slate-200 pb-3">
              <h3 className="text-base font-semibold text-slate-900">
                Respond to This Proposal
              </h3>
              <p className="text-xs text-slate-600">
                Accept the proposal directly, request revisions, or decline with feedback.
              </p>
            </div>

            {submitResult ? (
              <Alert tone={submitResult.tone}>{submitResult.message}</Alert>
            ) : null}

            <div className="grid gap-2 sm:grid-cols-3">
              {(
                [
                  {
                    value: "accepted",
                    label: "Accept Proposal",
                    desc: "Confirm acceptance of scope and investment.",
                  },
                  {
                    value: "change_requested",
                    label: "Request Changes",
                    desc: "Ask the team to revise equipment or terms.",
                  },
                  {
                    value: "rejected",
                    label: "Decline Proposal",
                    desc: "Decline this proposal revision with notes.",
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => {
                    setSelectedAction(opt.value);
                    setFieldErrors({});
                    setSubmitResult(null);
                  }}
                  className={`rounded-xl border p-3 text-left transition ${
                    selectedAction === opt.value
                      ? "border-amber-600 bg-amber-50/70 ring-1 ring-amber-600"
                      : "border-slate-200 bg-white hover:bg-slate-50"
                  }`}
                >
                  <p className="text-xs font-semibold text-slate-900">
                    {opt.label}
                  </p>
                  <p className="mt-0.5 text-[11px] text-slate-600">
                    {opt.desc}
                  </p>
                </button>
              ))}
            </div>

            <form onSubmit={handleSubmitResponse} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <Input
                  id="public-responder-name"
                  label="Your Full Name"
                  required
                  value={responderName}
                  error={fieldErrors.responderName}
                  onChange={(e) => setResponderName(e.target.value)}
                />
                <Input
                  id="public-responder-email"
                  label="Email (optional)"
                  type="email"
                  value={responderEmail}
                  error={fieldErrors.responderEmail}
                  onChange={(e) => setResponderEmail(e.target.value)}
                />
                <Input
                  id="public-responder-phone"
                  label="Phone (optional)"
                  value={responderPhone}
                  error={fieldErrors.responderPhone}
                  onChange={(e) => setResponderPhone(e.target.value)}
                />
              </div>

              {selectedAction === "accepted" ? (
                <Input
                  id="public-confirmation-text"
                  label="Acceptance Confirmation Statement"
                  required
                  value={confirmationText}
                  error={fieldErrors.confirmationText}
                  onChange={(e) => setConfirmationText(e.target.value)}
                />
              ) : null}

              <Textarea
                id="public-response-comment"
                label={
                  selectedAction === "accepted"
                    ? "Optional Note for Project Team"
                    : selectedAction === "change_requested"
                      ? "Requested Changes (required)"
                      : "Reason for Declining (required)"
                }
                rows={3}
                required={selectedAction !== "accepted"}
                value={comment}
                error={fieldErrors.comment}
                onChange={(e) => setComment(e.target.value)}
                placeholder={
                  selectedAction === "change_requested"
                    ? "Describe what you would like updated (e.g., inverter brand, capacity, or payment schedule)..."
                    : selectedAction === "rejected"
                      ? "Share a brief reason..."
                      : "Any scheduling preference or message for the solar team..."
                }
              />

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-[11px] text-slate-500">
                  Authorized signatory: {company.signatoryName ?? company.legalName}
                  {company.signatoryDesignation
                    ? ` (${company.signatoryDesignation})`
                    : ""}
                </p>
                <Button type="submit" variant="primary" disabled={busy}>
                  {busy
                    ? "Submitting..."
                    : selectedAction === "accepted"
                      ? "Confirm Acceptance"
                      : selectedAction === "change_requested"
                        ? "Send Change Request"
                        : "Submit Decision"}
                </Button>
              </div>
            </form>
          </section>
        ) : null}

        <footer className="pb-6 text-center text-[11px] text-slate-500">
          {snapshot.footerText ? `${snapshot.footerText} · ` : ""}
          {snapshot.quotationNumber} (Rev {snapshot.revisionNumber}) ·{" "}
          {company.legalName}
        </footer>
      </main>
    </div>
  );
}
