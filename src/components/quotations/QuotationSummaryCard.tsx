import {
  formatQuotationCurrency,
  formatQuotationSegment,
  formatQuotationTaxMode,
  type PreviewMilestoneRow,
} from "@/lib/quotations/presentation";
import type { ConfidentialQuotationMarginSummary } from "@/lib/quotations/queries";
import type { QuotationSegment, QuotationTaxMode, Tables } from "@/types/database";

interface QuotationSummaryCardProps {
  segment: QuotationSegment;
  taxMode: QuotationTaxMode;
  subtotalInr: number;
  discountInr: number;
  taxableAmountInr: number;
  cgstInr: number;
  sgstInr: number;
  igstInr: number;
  totalTaxInr: number;
  grandTotalInr: number;
  advanceAmountInr: number;
  balanceAmountInr: number;
  indicativeSubsidyInr: number;
  subsidyEligibilityConfirmed?: boolean;
  milestones: PreviewMilestoneRow[];
  isPreviewOnly?: boolean;
  hasCalculationError?: boolean;
  errorMessage?: string | null;
  confidentialMarginSummary?: ConfidentialQuotationMarginSummary | null;
  canViewCost?: boolean;
  paymentInstructions?: Tables<"quotation_payment_instructions"> | null;
  canViewPaymentInstructions?: boolean;
  quotationStatus?: Tables<"quotations">["status"];
}

export function QuotationSummaryCard({
  segment,
  taxMode,
  subtotalInr,
  discountInr,
  taxableAmountInr,
  cgstInr,
  sgstInr,
  igstInr,
  totalTaxInr,
  grandTotalInr,
  advanceAmountInr,
  balanceAmountInr,
  indicativeSubsidyInr,
  subsidyEligibilityConfirmed = false,
  milestones,
  isPreviewOnly = false,
  hasCalculationError = false,
  errorMessage = null,
  confidentialMarginSummary = null,
  canViewCost = false,
  paymentInstructions = null,
  canViewPaymentInstructions = false,
  quotationStatus = "draft",
}: QuotationSummaryCardProps) {
  const showSubsidy = segment === "residential" && indicativeSubsidyInr > 0;
  const netOutlayAfterSubsidy = Math.max(0, grandTotalInr - indicativeSubsidyInr);

  return (
    <div className="space-y-4">
      <section
        aria-label="Financial summary"
        className="rounded-xl border border-slate-200 bg-white p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              {isPreviewOnly ? "Proposal Totals Preview" : "Authoritative Financial Summary"}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {formatQuotationSegment(segment)} · {formatQuotationTaxMode(taxMode)}
            </p>
          </div>
          {isPreviewOnly ? (
            <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900">
              Preview only
            </span>
          ) : null}
        </div>

        {isPreviewOnly ? (
          <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900">
            Client-side preview using catalogue defaults. Final unit prices, discounts, GST splits, and invoice totals are recalculated and persisted server-side when saved.
          </p>
        ) : null}

        {hasCalculationError ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-900 space-y-1"
          >
            <p className="font-semibold">
              Preview unavailable — invalid input detected
            </p>
            <p>{errorMessage ?? "Fix highlighted item or charge inputs to preview quotation totals."}</p>
            <p className="text-[11px] text-rose-800">
              Totals are paused until all line items and charges contain valid numbers.
            </p>
          </div>
        ) : (
          <>
            <dl className="mt-4 space-y-2.5 text-sm">
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-600">Gross Subtotal</dt>
            <dd className="font-medium text-slate-900 tabular-nums">
              {formatQuotationCurrency(subtotalInr)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-600">Discount</dt>
            <dd className="font-medium text-slate-700 tabular-nums">
              {discountInr > 0 ? `- ${formatQuotationCurrency(discountInr)}` : "₹0"}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2">
            <dt className="text-slate-700 font-medium">Taxable Invoice Value</dt>
            <dd className="font-semibold text-slate-900 tabular-nums">
              {formatQuotationCurrency(taxableAmountInr)}
            </dd>
          </div>

          {taxMode === "intra_state_cgst_sgst" ? (
            <>
              <div className="flex items-center justify-between gap-2 text-xs">
                <dt className="text-slate-500">CGST</dt>
                <dd className="text-slate-700 tabular-nums">
                  {formatQuotationCurrency(cgstInr)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2 text-xs">
                <dt className="text-slate-500">SGST</dt>
                <dd className="text-slate-700 tabular-nums">
                  {formatQuotationCurrency(sgstInr)}
                </dd>
              </div>
            </>
          ) : (
            <div className="flex items-center justify-between gap-2 text-xs">
              <dt className="text-slate-500">IGST</dt>
              <dd className="text-slate-700 tabular-nums">
                {formatQuotationCurrency(igstInr)}
              </dd>
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <dt className="text-slate-600">Total GST</dt>
            <dd className="font-medium text-slate-900 tabular-nums">
              {formatQuotationCurrency(totalTaxInr)}
            </dd>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-slate-200 pt-3">
            <dt className="text-base font-semibold text-slate-900">
              Grand Total (EPC Invoice)
            </dt>
            <dd className="text-lg font-bold text-slate-900 tabular-nums">
              {formatQuotationCurrency(grandTotalInr)}
            </dd>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-slate-100 pt-2 text-xs">
            <dt className="text-slate-600">Advance Payable</dt>
            <dd className="font-medium text-slate-900 tabular-nums">
              {formatQuotationCurrency(advanceAmountInr)}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs">
            <dt className="text-slate-600">Remaining Balance</dt>
            <dd className="font-medium text-slate-900 tabular-nums">
              {formatQuotationCurrency(balanceAmountInr)}
            </dd>
          </div>
        </dl>

        {showSubsidy ? (
          <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-950">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold">
                Indicative PM Surya Ghar Subsidy
              </span>
              <span className="font-semibold tabular-nums">
                {formatQuotationCurrency(indicativeSubsidyInr)}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-emerald-200/80 pt-1.5">
              <span>Net Outlay After Indicative Subsidy</span>
              <span className="font-bold tabular-nums">
                {formatQuotationCurrency(netOutlayAfterSubsidy)}
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-emerald-900/90">
              Shown separately for customer reference. Government subsidy is credited per MNRE/DISCOM guidelines ({subsidyEligibilityConfirmed ? "eligibility reviewed" : "eligibility not confirmed"}) and does not reduce the taxable EPC invoice total.
            </p>
          </div>
        ) : segment === "commercial" ? (
          <p className="mt-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            Commercial / Industrial segment: PM Surya Ghar residential subsidy is ₹0 (not applicable).
          </p>
        ) : null}

        {milestones.length > 0 ? (
          <div className="mt-4 border-t border-slate-200 pt-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">
              Payment Milestones
            </h3>
            <ul className="mt-2 space-y-1.5 text-xs">
              {milestones.map((m, idx) => (
                <li
                  key={`${m.label}-${idx}`}
                  className="flex items-center justify-between gap-2 text-slate-700"
                >
                  <span className="truncate">
                    {m.label}{" "}
                    <span className="text-slate-500">({m.percentage}%)</span>
                  </span>
                  <span className="font-medium text-slate-900 tabular-nums">
                    {formatQuotationCurrency(m.amountInr)}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
          </>
        )}
      </section>

      {canViewCost && confidentialMarginSummary !== null ? (
        <section
          aria-label="Confidential margin summary"
          className="rounded-xl border border-amber-200 bg-amber-50/40 p-5"
        >
          <div className="flex items-center justify-between gap-2 border-b border-amber-200/80 pb-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Confidential Margin Analysis
            </h2>
            <span className="rounded bg-amber-100 px-2 py-0.5 text-[11px] font-medium text-amber-900">
              Cost-authorized only
            </span>
          </div>
          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Taxable Selling Value</dt>
              <dd className="font-medium text-slate-900 tabular-nums">
                {formatQuotationCurrency(confidentialMarginSummary.totalTaxableSellingInr)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Estimated Purchase Cost</dt>
              <dd className="font-medium text-slate-900 tabular-nums">
                {formatQuotationCurrency(confidentialMarginSummary.totalPurchaseCostInr)}
              </dd>
            </div>
            <div className="flex justify-between gap-2 border-t border-amber-200/70 pt-2">
              <dt className="font-medium text-slate-800">Gross Profit</dt>
              <dd
                className={
                  confidentialMarginSummary.grossProfitInr < 0
                    ? "font-semibold text-rose-700 tabular-nums"
                    : "font-semibold text-emerald-700 tabular-nums"
                }
              >
                {formatQuotationCurrency(confidentialMarginSummary.grossProfitInr)}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Gross Margin</dt>
              <dd className="font-medium text-slate-900 tabular-nums">
                {confidentialMarginSummary.grossMarginPct !== null
                  ? `${confidentialMarginSummary.grossMarginPct.toFixed(2)}%`
                  : "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-slate-600">Markup</dt>
              <dd className="font-medium text-slate-900 tabular-nums">
                {confidentialMarginSummary.markupPct !== null
                  ? `${confidentialMarginSummary.markupPct.toFixed(2)}%`
                  : "—"}
              </dd>
            </div>
          </dl>
          {confidentialMarginSummary.uncostedProductItemCount > 0 ||
          confidentialMarginSummary.customLineItemCount > 0 ? (
            <p className="mt-2.5 text-[11px] text-slate-600">
              Note:{" "}
              {confidentialMarginSummary.uncostedProductItemCount > 0
                ? `${confidentialMarginSummary.uncostedProductItemCount} product item(s) lack purchase cost. `
                : ""}
              {confidentialMarginSummary.customLineItemCount > 0
                ? `${confidentialMarginSummary.customLineItemCount} custom item(s) and custom charges have zero recorded purchase cost.`
                : ""}
            </p>
          ) : null}
        </section>
      ) : null}

      {canViewPaymentInstructions && quotationStatus !== "draft" ? (
        <section
          aria-label="Payment instructions snapshot"
          className="rounded-xl border border-slate-200 bg-white p-5"
        >
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 pb-2">
            <h2 className="text-sm font-semibold text-slate-900">
              Payment Instructions Snapshot
            </h2>
            <span className="rounded bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
              Finance / Admin only
            </span>
          </div>
          {paymentInstructions ? (
            <dl className="mt-3 space-y-1.5 text-xs">
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Account Holder</dt>
                <dd className="text-right font-medium text-slate-900">
                  {paymentInstructions.bank_account_holder_name}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Bank</dt>
                <dd className="text-right text-slate-900">
                  {paymentInstructions.bank_name}
                  {paymentInstructions.bank_branch
                    ? ` (${paymentInstructions.bank_branch})`
                    : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">Account Number</dt>
                <dd className="text-right font-mono text-slate-900">
                  {paymentInstructions.bank_account_number}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-slate-500">IFSC Code</dt>
                <dd className="text-right font-mono text-slate-900">
                  {paymentInstructions.bank_ifsc_code}
                </dd>
              </div>
              {paymentInstructions.payment_instructions_note ? (
                <p className="pt-1 text-slate-600">
                  {paymentInstructions.payment_instructions_note}
                </p>
              ) : null}
            </dl>
          ) : (
            <p className="mt-2.5 text-xs text-slate-600">
              No bank payment instructions snapshot recorded on this quotation. Configure company banking details under Settings → Quotations before approval if customer-facing payment instructions are needed.
            </p>
          )}
        </section>
      ) : null}
    </div>
  );
}
