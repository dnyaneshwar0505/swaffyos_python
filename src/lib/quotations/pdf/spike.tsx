import "server-only";
import {
  Document,
  Page,
  StyleSheet,
  Text,
  View,
  renderToBuffer,
} from "@react-pdf/renderer";
import {
  PDF_FONT_FAMILY,
  ensureQuotationPdfFontsRegistered,
} from "@/lib/quotations/pdf/fonts";

const styles = StyleSheet.create({
  page: {
    fontFamily: PDF_FONT_FAMILY,
    fontSize: 11,
    padding: 36,
    color: "#0f172a",
  },
  title: {
    fontSize: 14,
    fontWeight: "bold",
    marginBottom: 8,
  },
  row: {
    marginTop: 4,
  },
});

/**
 * Minimal isolated Node.js rendering spike validating Next.js 16 / React 19
 * compatibility and local Noto Sans ₹ glyph rendering via `@react-pdf/renderer`.
 */
export async function renderPdfSpikeBuffer(
  sampleAmountLabel = "₹1,25,000.00"
): Promise<Buffer> {
  ensureQuotationPdfFontsRegistered();

  const doc = (
    <Document title="SWAFFY SOLAR OS PDF Spike">
      <Page size="A4" style={styles.page}>
        <View>
          <Text style={styles.title}>SWAFFY SOLAR OS — PDF Render Spike</Text>
          <Text style={styles.row}>Regular weight sample: {sampleAmountLabel}</Text>
          <Text style={[styles.row, { fontWeight: "bold" }]}>
            Bold weight sample: {sampleAmountLabel}
          </Text>
        </View>
      </Page>
    </Document>
  );

  return renderToBuffer(doc);
}
