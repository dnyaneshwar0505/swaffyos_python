import Link from "next/link";
import { buttonClasses } from "@/components/ui/Button";
import { QuotationStatusBadge } from "@/components/ui/StatusBadge";
import {
  formatQuotationCurrency,
  formatQuotationSegment,
} from "@/lib/quotations/presentation";
import type { QuotationListItemView } from "@/lib/quotations/queries";
import { formatDisplayDate } from "@/lib/utils/dates";

interface LeadQuotationsSectionProps {
  quotations: QuotationListItemView[];
  createQuotationHref: string;
  canDraftQuotations: boolean;
  canReadProjects?: boolean;
}

export function LeadQuotationsSection({
  quotations,
  createQuotationHref,
  canDraftQuotations,
  canReadProjects = false,
}: LeadQuotationsSectionProps) {
  return (
    <section
      aria-label="Quotations"
      className="rounded-xl border border-slate-200 bg-white p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-3">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Quotations ({quotations.length})
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Commercial &amp; residential proposals linked to this lead.
          </p>
        </div>
        {canDraftQuotations ? (
          <Link
            href={createQuotationHref}
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Create Quotation
          </Link>
        ) : null}
      </div>

      {quotations.length === 0 ? (
        <div className="mt-4 rounded-lg border border-dashed border-slate-200 bg-slate-50 px-4 py-5 text-center">
          <p className="text-sm text-slate-700">
            No quotations created for this lead yet.
          </p>
          {canDraftQuotations ? (
            <div className="mt-3">
              <Link
                href={createQuotationHref}
                className={buttonClasses({ variant: "primary", size: "sm" })}
              >
                Create Draft Quotation
              </Link>
            </div>
          ) : null}
        </div>
      ) : (
        <ul className="mt-4 space-y-3">
          {quotations.map((quote) => (
            <li
              key={quote.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-4 py-3 transition hover:border-slate-300"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Link
                    href={`/quotations/${quote.id}`}
                    className="text-sm font-semibold text-slate-900 hover:text-amber-700 hover:underline"
                  >
                    {quote.quotationNumber}
                  </Link>
                  <QuotationStatusBadge status={quote.status} />
                  <span className="rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                    {formatQuotationSegment(quote.segment)}
                  </span>
                  {!quote.isLatestRevision ? (
                    <span className="rounded bg-stone-100 px-2 py-0.5 text-xs text-stone-600">
                      Superseded
                    </span>
                  ) : null}
                </div>
                <p className="truncate text-sm text-slate-700">{quote.title}</p>
                <p className="text-xs text-slate-500">
                  {quote.systemCapacityKw !== null
                    ? `${quote.systemCapacityKw} kW · `
                    : ""}
                  Created {formatDisplayDate(quote.createdAt)}
                  {quote.validUntil
                    ? ` · Valid until ${formatDisplayDate(quote.validUntil)}`
                    : ""}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <div className="text-right">
                  <p className="text-sm font-semibold text-slate-900 tabular-nums">
                    {formatQuotationCurrency(quote.grandTotalInr)}
                  </p>
                  {quote.indicativeSubsidyInr > 0 ? (
                    <p className="text-xs text-emerald-700 tabular-nums">
                      Est. subsidy {formatQuotationCurrency(quote.indicativeSubsidyInr)}
                    </p>
                  ) : null}
                </div>
                <div className="flex items-center gap-2">
                  {quote.convertedProjectId && canReadProjects ? (
                    <Link
                      href={`/projects/${quote.convertedProjectId}`}
                      className={buttonClasses({ variant: "primary", size: "sm" })}
                    >
                      Open Project
                    </Link>
                  ) : null}
                  <Link
                    href={`/quotations/${quote.id}`}
                    className={buttonClasses({ variant: "secondary", size: "sm" })}
                  >
                    Open
                  </Link>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
