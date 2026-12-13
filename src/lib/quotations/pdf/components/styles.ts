import { StyleSheet } from "@react-pdf/renderer";
import { PDF_FONT_FAMILY } from "@/lib/quotations/pdf/fonts";

/**
 * Inserts safe break opportunities into unbroken tokens longer than 28 chars
 * (e.g. long part codes or URLs) so narrow PDF table cells never clip/overflow.
 */
export function breakLongPdfTokens(text: string): string {
  return text.replace(/\S{29,}/g, (token) =>
    token.replace(/(.{24})(?=.)/g, "$1 ")
  );
}

export function createPdfStyles(accentColor: string) {
  return StyleSheet.create({
    page: {
      fontFamily: PDF_FONT_FAMILY,
      fontSize: 9,
      color: "#0F172A",
      backgroundColor: "#FFFFFF",
      paddingTop: 34,
      paddingBottom: 54,
      paddingHorizontal: 32,
      lineHeight: 1.35,
    },
    headerWrapper: {
      borderBottomWidth: 1.5,
      borderBottomColor: accentColor,
      paddingBottom: 10,
      marginBottom: 12,
    },
    headerTopRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-start",
      gap: 12,
    },
    brandBlock: {
      flexDirection: "row",
      alignItems: "flex-start",
      gap: 10,
      flex: 1,
      minWidth: 0,
    },
    logoImage: {
      width: 42,
      height: 42,
      objectFit: "contain",
      borderRadius: 4,
      borderWidth: 0.75,
      borderColor: "#E2E8F0",
    },
    monogramBox: {
      width: 38,
      height: 38,
      borderRadius: 6,
      backgroundColor: accentColor,
      justifyContent: "center",
      alignItems: "center",
    },
    monogramText: {
      color: "#FFFFFF",
      fontSize: 13,
      fontWeight: "bold",
    },
    companyMeta: {
      flex: 1,
      minWidth: 0,
    },
    companyName: {
      fontSize: 13,
      fontWeight: "bold",
      color: "#0F172A",
      marginBottom: 2,
    },
    mutedSmall: {
      fontSize: 8,
      color: "#475569",
    },
    quoteMetaBox: {
      width: 190,
      backgroundColor: "#F8FAFC",
      borderWidth: 0.75,
      borderColor: "#CBD5E1",
      borderRadius: 5,
      padding: 8,
    },
    docTitle: {
      fontSize: 9,
      fontWeight: "bold",
      color: accentColor,
      letterSpacing: 0.5,
      marginBottom: 3,
    },
    quoteNumber: {
      fontSize: 11,
      fontWeight: "bold",
      color: "#0F172A",
      marginBottom: 3,
    },
    metaRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      marginTop: 1.5,
    },
    metaLabel: {
      fontSize: 7.5,
      color: "#64748B",
    },
    metaValue: {
      fontSize: 7.5,
      fontWeight: "bold",
      color: "#0F172A",
    },
    statusBanner: {
      marginTop: 8,
      paddingVertical: 4,
      paddingHorizontal: 8,
      borderRadius: 4,
      backgroundColor: "#FEF3C7",
      borderWidth: 0.75,
      borderColor: "#F59E0B",
    },
    statusBannerDanger: {
      backgroundColor: "#FEE2E2",
      borderColor: "#EF4444",
    },
    statusBannerSuccess: {
      backgroundColor: "#ECFDF5",
      borderColor: "#10B981",
    },
    statusBannerText: {
      fontSize: 8,
      fontWeight: "bold",
      color: "#78350F",
    },
    statusBannerDangerText: {
      color: "#991B1B",
    },
    statusBannerSuccessText: {
      color: "#065F46",
    },
    titleBar: {
      marginBottom: 10,
    },
    proposalTitle: {
      fontSize: 11,
      fontWeight: "bold",
      color: "#0F172A",
    },
    twoColRow: {
      flexDirection: "row",
      gap: 10,
      marginBottom: 12,
    },
    cardHalf: {
      flex: 1,
      minWidth: 0,
      borderWidth: 0.75,
      borderColor: "#E2E8F0",
      borderRadius: 5,
      padding: 9,
      backgroundColor: "#FFFFFF",
    },
    sectionLabel: {
      fontSize: 7.5,
      fontWeight: "bold",
      color: accentColor,
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: 4,
      borderBottomWidth: 0.5,
      borderBottomColor: "#E2E8F0",
      paddingBottom: 3,
    },
    cardHeadline: {
      fontSize: 10,
      fontWeight: "bold",
      color: "#0F172A",
      marginBottom: 2,
    },
    kvLine: {
      flexDirection: "row",
      justifyContent: "space-between",
      gap: 6,
      marginTop: 2,
    },
    kvKey: {
      fontSize: 8,
      color: "#64748B",
    },
    kvVal: {
      fontSize: 8,
      fontWeight: "bold",
      color: "#0F172A",
      textAlign: "right",
      flexShrink: 1,
    },
    tableContainer: {
      marginBottom: 12,
    },
    tableSectionTitle: {
      fontSize: 9,
      fontWeight: "bold",
      color: "#0F172A",
      marginBottom: 5,
    },
    tableHeaderRow: {
      flexDirection: "row",
      backgroundColor: "#0F172A",
      color: "#FFFFFF",
      borderTopLeftRadius: 4,
      borderTopRightRadius: 4,
      paddingVertical: 5,
      paddingHorizontal: 6,
    },
    tableHeaderText: {
      fontSize: 7.5,
      fontWeight: "bold",
      color: "#FFFFFF",
    },
    tableRow: {
      flexDirection: "row",
      borderBottomWidth: 0.5,
      borderBottomColor: "#E2E8F0",
      borderLeftWidth: 0.5,
      borderRightWidth: 0.5,
      borderLeftColor: "#E2E8F0",
      borderRightColor: "#E2E8F0",
      paddingVertical: 5,
      paddingHorizontal: 6,
      alignItems: "flex-start",
    },
    tableRowAlt: {
      backgroundColor: "#F8FAFC",
    },
    colIndex: {
      width: 18,
    },
    colDesc: {
      flex: 1,
      minWidth: 0,
      paddingRight: 6,
    },
    colQty: {
      width: 52,
      textAlign: "right",
      paddingRight: 4,
    },
    colRate: {
      width: 64,
      textAlign: "right",
      paddingRight: 4,
    },
    colDisc: {
      width: 44,
      textAlign: "right",
      paddingRight: 4,
    },
    colTaxable: {
      width: 66,
      textAlign: "right",
      paddingRight: 4,
    },
    colGst: {
      width: 54,
      textAlign: "right",
      paddingRight: 4,
    },
    colTotal: {
      width: 72,
      textAlign: "right",
    },
    cellMain: {
      fontSize: 8.2,
      color: "#0F172A",
    },
    cellMainBold: {
      fontSize: 8.2,
      fontWeight: "bold",
      color: "#0F172A",
    },
    cellSub: {
      fontSize: 7.2,
      color: "#475569",
      marginTop: 1.5,
    },
    summaryGrid: {
      flexDirection: "row",
      gap: 10,
      marginBottom: 12,
    },
    summaryCard: {
      flex: 1,
      minWidth: 0,
      borderWidth: 0.75,
      borderColor: "#CBD5E1",
      borderRadius: 5,
      padding: 9,
      backgroundColor: "#F8FAFC",
    },
    grandTotalRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      marginTop: 5,
      paddingTop: 5,
      borderTopWidth: 1,
      borderTopColor: "#94A3B8",
    },
    grandTotalLabel: {
      fontSize: 9.5,
      fontWeight: "bold",
      color: "#0F172A",
    },
    grandTotalValue: {
      fontSize: 10,
      fontWeight: "bold",
      color: accentColor,
    },
    subsidyBox: {
      borderWidth: 0.75,
      borderColor: "#10B981",
      backgroundColor: "#ECFDF5",
      borderRadius: 5,
      padding: 8,
      marginBottom: 10,
    },
    subsidyTitle: {
      fontSize: 8.5,
      fontWeight: "bold",
      color: "#065F46",
      marginBottom: 3,
    },
    disclaimerText: {
      fontSize: 7.2,
      color: "#475569",
      marginTop: 4,
    },
    notesBlock: {
      borderWidth: 0.75,
      borderColor: "#E2E8F0",
      borderRadius: 5,
      padding: 9,
      marginBottom: 10,
    },
    bodyParagraph: {
      fontSize: 8,
      color: "#334155",
      marginTop: 2,
    },
    signatoryRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-end",
      marginTop: 12,
      paddingTop: 10,
      borderTopWidth: 0.75,
      borderTopColor: "#CBD5E1",
      gap: 16,
    },
    signatoryBox: {
      width: 210,
    },
    signatoryLine: {
      borderBottomWidth: 0.75,
      borderBottomColor: "#64748B",
      height: 22,
      marginBottom: 4,
    },
    pageFooter: {
      position: "absolute",
      bottom: 20,
      left: 32,
      right: 32,
      borderTopWidth: 0.5,
      borderTopColor: "#CBD5E1",
      paddingTop: 6,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
    },
    footerLeft: {
      fontSize: 7.2,
      color: "#64748B",
      flex: 1,
      paddingRight: 10,
    },
    footerRight: {
      fontSize: 7.2,
      color: "#64748B",
      textAlign: "right",
    },
  });
}

export type QuotationPdfStyles = ReturnType<typeof createPdfStyles>;
