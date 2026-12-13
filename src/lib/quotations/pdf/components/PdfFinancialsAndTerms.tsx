import { Text, View } from "@react-pdf/renderer";
import {
  formatQuotationCurrency,
  formatQuotationTaxMode,
} from "@/lib/quotations/presentation";
import {
  breakLongPdfTokens,
  type QuotationPdfStyles,
} from "@/lib/quotations/pdf/components/styles";
import type { OfficialQuotationPdfSnapshot } from "@/lib/quotations/pdf/snapshot";

interface PdfFinancialsAndTermsProps {
  snapshot: OfficialQuotationPdfSnapshot;
  styles: QuotationPdfStyles;
}

export function PdfFinancialsAndTerms({
  snapshot,
  styles,
}: PdfFinancialsAndTermsProps) {
  const { financials, subsidy, paymentMilestones, company } = snapshot;

  return (
    <View>
      <View style={styles.summaryGrid} wrap={false}>
        <View style={styles.summaryCard}>
          <Text style={styles.sectionLabel}>
            Financial &amp; GST Summary ({formatQuotationTaxMode(financials.taxMode)})
          </Text>
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Gross Subtotal</Text>
            <Text style={styles.kvVal}>
              {formatQuotationCurrency(financials.subtotalInr)}
            </Text>
          </View>
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Discount</Text>
            <Text style={styles.kvVal}>
              {financials.discountInr > 0
                ? `- ${formatQuotationCurrency(financials.discountInr)}`
                : "₹0"}
            </Text>
          </View>
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Taxable Invoice Value</Text>
            <Text style={styles.kvVal}>
              {formatQuotationCurrency(financials.taxableAmountInr)}
            </Text>
          </View>
          {financials.taxMode === "intra_state_cgst_sgst" ? (
            <>
              <View style={styles.kvLine}>
                <Text style={styles.kvKey}>CGST</Text>
                <Text style={styles.kvVal}>
                  {formatQuotationCurrency(financials.cgstInr)}
                </Text>
              </View>
              <View style={styles.kvLine}>
                <Text style={styles.kvKey}>SGST</Text>
                <Text style={styles.kvVal}>
                  {formatQuotationCurrency(financials.sgstInr)}
                </Text>
              </View>
            </>
          ) : (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>IGST</Text>
              <Text style={styles.kvVal}>
                {formatQuotationCurrency(financials.igstInr)}
              </Text>
            </View>
          )}
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Total GST</Text>
            <Text style={styles.kvVal}>
              {formatQuotationCurrency(financials.totalTaxInr)}
            </Text>
          </View>

          <View style={styles.grandTotalRow}>
            <Text style={styles.grandTotalLabel}>Grand Total (EPC Invoice)</Text>
            <Text style={styles.grandTotalValue}>
              {formatQuotationCurrency(financials.grandTotalInr)}
            </Text>
          </View>

          <View style={[styles.kvLine, { marginTop: 5 }]}>
            <Text style={styles.kvKey}>Advance Payable</Text>
            <Text style={styles.kvVal}>
              {formatQuotationCurrency(financials.advanceAmountInr)}
            </Text>
          </View>
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Balance on Milestones</Text>
            <Text style={styles.kvVal}>
              {formatQuotationCurrency(financials.balanceAmountInr)}
            </Text>
          </View>
        </View>

        <View style={styles.summaryCard}>
          <Text style={styles.sectionLabel}>
            Payment Milestones ({paymentMilestones.length})
          </Text>
          {paymentMilestones.length === 0 ? (
            <Text style={styles.mutedSmall}>
              No separate milestone schedule specified; refer to advance terms and commercial conditions below.
            </Text>
          ) : (
            paymentMilestones.map((m, idx) => (
              <View key={`ms-${idx}`} style={styles.kvLine}>
                <Text style={styles.kvKey}>
                  {breakLongPdfTokens(m.label)} ({m.percentage}%)
                </Text>
                <Text style={styles.kvVal}>
                  {formatQuotationCurrency(m.amountInr)}
                </Text>
              </View>
            ))
          )}
        </View>
      </View>

      {snapshot.segment === "residential" ? (
        subsidy.indicativeSubsidyInr > 0 ? (
          <View style={styles.subsidyBox} wrap={false}>
            <Text style={styles.subsidyTitle}>
              {subsidy.schemeName ?? "Indicative Residential Subsidy Benefit"} (Separate from Taxable EPC Invoice)
            </Text>
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>EPC Invoice Value (Payable to EPC)</Text>
              <Text style={styles.kvVal}>
                {formatQuotationCurrency(subsidy.epcInvoiceTotalInr)}
              </Text>
            </View>
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Indicative Government Subsidy</Text>
              <Text style={styles.kvVal}>
                - {formatQuotationCurrency(subsidy.indicativeSubsidyInr)}
              </Text>
            </View>
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Indicative Net Customer Outlay</Text>
              <Text style={styles.kvVal}>
                {formatQuotationCurrency(subsidy.indicativeNetCustomerOutlayInr)}
              </Text>
            </View>
            <Text style={styles.disclaimerText}>
              Status:{" "}
              {subsidy.eligibilityConfirmed
                ? "Eligibility checked against customer inputs (approval remains with DISCOM / MNRE portal)."
                : "Eligibility not yet confirmed."}{" "}
              {subsidy.disclaimer}
            </Text>
          </View>
        ) : null
      ) : (
        <View style={styles.notesBlock} wrap={false}>
          <Text style={styles.mutedSmall}>
            Commercial / Industrial Segment: PM Surya Ghar residential subsidy is ₹0 (not applicable).
          </Text>
        </View>
      )}

      {snapshot.customerNotes ? (
        <View style={styles.notesBlock} wrap={false}>
          <Text style={styles.sectionLabel}>Customer Notes &amp; Exclusions</Text>
          <Text style={styles.bodyParagraph}>
            {breakLongPdfTokens(snapshot.customerNotes)}
          </Text>
        </View>
      ) : null}

      {snapshot.termsAndConditions ? (
        <View style={styles.notesBlock}>
          <Text style={styles.sectionLabel}>Terms &amp; Conditions</Text>
          <Text style={styles.bodyParagraph}>
            {breakLongPdfTokens(snapshot.termsAndConditions)}
          </Text>
        </View>
      ) : null}

      <View style={styles.signatoryRow} wrap={false}>
        <View style={{ flex: 1 }}>
          <Text style={styles.mutedSmall}>
            Prepared on immutable snapshot ({snapshot.quotationNumber}, Rev{" "}
            {snapshot.revisionNumber}).
          </Text>
          <Text style={styles.disclaimerText}>
            Subject to statutory tax revisions, DISCOM technical feasibility, and site execution conditions.
          </Text>
        </View>

        <View style={styles.signatoryBox}>
          <View style={styles.signatoryLine} />
          <Text style={styles.cellMainBold}>
            {company.signatoryName ?? `For ${company.legalName}`}
          </Text>
          <Text style={styles.mutedSmall}>
            {company.signatoryDesignation ?? "Authorized Signatory"}
          </Text>
        </View>
      </View>
    </View>
  );
}
