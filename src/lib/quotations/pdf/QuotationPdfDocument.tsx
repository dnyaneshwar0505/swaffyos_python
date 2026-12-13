import { Document, Page, Text, View } from "@react-pdf/renderer";
import { PdfCustomerAndSystemSection } from "@/lib/quotations/pdf/components/PdfCustomerAndSystemSection";
import { PdfFinancialsAndTerms } from "@/lib/quotations/pdf/components/PdfFinancialsAndTerms";
import { PdfHeader } from "@/lib/quotations/pdf/components/PdfHeader";
import { PdfItemsTables } from "@/lib/quotations/pdf/components/PdfItemsTables";
import { createPdfStyles } from "@/lib/quotations/pdf/components/styles";
import type { OfficialQuotationPdfSnapshot } from "@/lib/quotations/pdf/snapshot";

export interface QuotationPdfDocumentProps {
  snapshot: OfficialQuotationPdfSnapshot;
  logoDataUri: string | null;
}

export function QuotationPdfDocument({
  snapshot,
  logoDataUri,
}: QuotationPdfDocumentProps) {
  const styles = createPdfStyles(snapshot.company.primaryColor);

  return (
    <Document
      title={`${snapshot.quotationNumber} — ${snapshot.title}`}
      author={snapshot.company.legalName}
      subject={`Solar Proposal for ${snapshot.customer.name}`}
      creator="Swaffy Solar OS"
    >
      <Page size="A4" style={styles.page}>
        <PdfHeader
          snapshot={snapshot}
          logoDataUri={logoDataUri}
          styles={styles}
        />

        <PdfCustomerAndSystemSection snapshot={snapshot} styles={styles} />

        <PdfItemsTables
          lineItems={snapshot.lineItems}
          customCharges={snapshot.customCharges}
          styles={styles}
        />

        <PdfFinancialsAndTerms snapshot={snapshot} styles={styles} />

        <View style={styles.pageFooter} fixed>
          <Text style={styles.footerLeft}>
            {snapshot.footerText
              ? `${snapshot.footerText} · `
              : ""}
            {snapshot.quotationNumber} (Rev {snapshot.revisionNumber}) ·{" "}
            {snapshot.company.legalName}
          </Text>
          <Text
            style={styles.footerRight}
            render={({ pageNumber, totalPages }) =>
              `Page ${pageNumber} of ${totalPages}`
            }
          />
        </View>
      </Page>
    </Document>
  );
}
