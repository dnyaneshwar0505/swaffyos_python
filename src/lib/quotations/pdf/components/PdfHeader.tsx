import { Image, Text, View } from "@react-pdf/renderer";
import { formatQuotationSegment } from "@/lib/quotations/presentation";
import { formatDisplayDate } from "@/lib/utils/dates";
import {
  breakLongPdfTokens,
  type QuotationPdfStyles,
} from "@/lib/quotations/pdf/components/styles";
import type { OfficialQuotationPdfSnapshot } from "@/lib/quotations/pdf/snapshot";

interface PdfHeaderProps {
  snapshot: OfficialQuotationPdfSnapshot;
  logoDataUri: string | null;
  styles: QuotationPdfStyles;
}

function deriveCompanyInitials(legalName: string): string {
  const words = legalName.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "SS";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

export function PdfHeader({ snapshot, logoDataUri, styles }: PdfHeaderProps) {
  const { company } = snapshot;
  const locationParts = [company.city, company.state, company.pinCode]
    .filter(Boolean)
    .join(", ");

  const isVoided =
    snapshot.documentState === "expired" ||
    snapshot.documentState === "rejected";

  return (
    <View style={styles.headerWrapper}>
      <View style={styles.headerTopRow}>
        <View style={styles.brandBlock}>
          {logoDataUri ? (
            // eslint-disable-next-line jsx-a11y/alt-text
            <Image src={logoDataUri} style={styles.logoImage} />
          ) : (
            <View style={styles.monogramBox}>
              <Text style={styles.monogramText}>
                {deriveCompanyInitials(company.legalName)}
              </Text>
            </View>
          )}

          <View style={styles.companyMeta}>
            <Text style={styles.companyName}>
              {breakLongPdfTokens(company.legalName)}
            </Text>
            {company.gstin ? (
              <Text style={styles.mutedSmall}>GSTIN: {company.gstin}</Text>
            ) : null}
            {company.registeredAddress ? (
              <Text style={styles.mutedSmall}>
                {breakLongPdfTokens(company.registeredAddress)}
              </Text>
            ) : null}
            {locationParts ? (
              <Text style={styles.mutedSmall}>{locationParts}</Text>
            ) : null}
            {company.contactPhone || company.contactEmail ? (
              <Text style={styles.mutedSmall}>
                {[company.contactPhone, company.contactEmail]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </View>
        </View>

        <View style={styles.quoteMetaBox}>
          <Text style={styles.docTitle}>
            {formatQuotationSegment(snapshot.segment).toUpperCase()} SOLAR PROPOSAL
          </Text>
          <Text style={styles.quoteNumber}>{snapshot.quotationNumber}</Text>
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Revision</Text>
            <Text style={styles.metaValue}>R{snapshot.revisionNumber}</Text>
          </View>
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Issue Date</Text>
            <Text style={styles.metaValue}>
              {snapshot.issueDate
                ? formatDisplayDate(snapshot.issueDate)
                : snapshot.documentState === "approved_pre_issue"
                  ? "Approved (Pending Send)"
                  : "Not Issued"}
            </Text>
          </View>
          <View style={styles.metaRow}>
            <Text style={styles.metaLabel}>Valid Until</Text>
            <Text style={styles.metaValue}>
              {snapshot.validUntil ? formatDisplayDate(snapshot.validUntil) : "—"}
            </Text>
          </View>
        </View>
      </View>

      {snapshot.documentState === "approved_pre_issue" ? (
        <View style={styles.statusBanner}>
          <Text style={styles.statusBannerText}>
            APPROVED PRE-ISSUE COPY — Official issue date will be stamped once marked Sent to customer.
          </Text>
        </View>
      ) : snapshot.documentState === "accepted" ||
        snapshot.documentState === "converted" ? (
        <View style={[styles.statusBanner, styles.statusBannerSuccess]}>
          <Text
            style={[styles.statusBannerText, styles.statusBannerSuccessText]}
          >
            {snapshot.documentState === "converted"
              ? "CONVERTED QUOTATION RECORD — Accepted proposal converted to project execution."
              : "ACCEPTED QUOTATION — Customer acceptance recorded for this proposal revision."}
          </Text>
        </View>
      ) : isVoided ? (
        <View style={[styles.statusBanner, styles.statusBannerDanger]}>
          <Text
            style={[styles.statusBannerText, styles.statusBannerDangerText]}
          >
            {snapshot.documentState === "expired"
              ? "EXPIRED QUOTATION RECORD — Retained for historical audit reference only."
              : "REJECTED QUOTATION RECORD — Retained for historical audit reference only."}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
