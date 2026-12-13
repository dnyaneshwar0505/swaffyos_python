import { Text, View } from "@react-pdf/renderer";
import {
  formatQuantityValue,
  formatQuotationChargeCategory,
  formatQuotationCurrency,
} from "@/lib/quotations/presentation";
import {
  breakLongPdfTokens,
  type QuotationPdfStyles,
} from "@/lib/quotations/pdf/components/styles";
import type {
  PdfCustomChargeSnapshot,
  PdfLineItemSnapshot,
} from "@/lib/quotations/pdf/snapshot";

interface PdfItemsTablesProps {
  lineItems: ReadonlyArray<PdfLineItemSnapshot>;
  customCharges: ReadonlyArray<PdfCustomChargeSnapshot>;
  styles: QuotationPdfStyles;
}

export function PdfItemsTables({
  lineItems,
  customCharges,
  styles,
}: PdfItemsTablesProps) {
  return (
    <View>
      {lineItems.length > 0 ? (
        <View style={styles.tableContainer}>
          <Text style={styles.tableSectionTitle}>
            Equipment &amp; Bill of Materials ({lineItems.length})
          </Text>
          <View style={styles.tableHeaderRow} fixed>
            <Text style={[styles.tableHeaderText, styles.colIndex]}>#</Text>
            <Text style={[styles.tableHeaderText, styles.colDesc]}>
              Item &amp; Specifications
            </Text>
            <Text style={[styles.tableHeaderText, styles.colQty]}>Qty</Text>
            <Text style={[styles.tableHeaderText, styles.colRate]}>Rate (₹)</Text>
            <Text style={[styles.tableHeaderText, styles.colDisc]}>Disc</Text>
            <Text style={[styles.tableHeaderText, styles.colTaxable]}>
              Taxable
            </Text>
            <Text style={[styles.tableHeaderText, styles.colGst]}>GST</Text>
            <Text style={[styles.tableHeaderText, styles.colTotal]}>Total</Text>
          </View>

          {lineItems.map((item, idx) => {
            const subParts = [
              item.brand,
              item.modelNumber ? `Model: ${item.modelNumber}` : null,
              item.sku ? `SKU: ${item.sku}` : null,
            ]
              .filter(Boolean)
              .join(" · ");
            const specsText = item.specificationHighlights
              .map((s) => `${s.key}: ${s.value}`)
              .join(" | ");

            return (
              <View
                key={`li-${idx}`}
                wrap={false}
                style={[
                  styles.tableRow,
                  idx % 2 === 1 ? styles.tableRowAlt : {},
                ]}
              >
                <Text style={[styles.cellMain, styles.colIndex]}>
                  {idx + 1}
                </Text>
                <View style={styles.colDesc}>
                  <Text style={styles.cellMainBold}>
                    {breakLongPdfTokens(item.productName)}
                  </Text>
                  {subParts ? (
                    <Text style={styles.cellSub}>
                      {breakLongPdfTokens(subParts)}
                    </Text>
                  ) : null}
                  {item.description ? (
                    <Text style={styles.cellSub}>
                      {breakLongPdfTokens(item.description)}
                    </Text>
                  ) : null}
                  {specsText ? (
                    <Text style={styles.cellSub}>
                      {breakLongPdfTokens(specsText)}
                    </Text>
                  ) : null}
                </View>
                <Text style={[styles.cellMain, styles.colQty]}>
                  {formatQuantityValue(item.quantity)} {item.unitOfMeasure}
                </Text>
                <Text style={[styles.cellMain, styles.colRate]}>
                  {formatQuotationCurrency(item.unitSellingPriceInr)}
                </Text>
                <Text style={[styles.cellMain, styles.colDisc]}>
                  {item.discountPct > 0 ? `${item.discountPct}%` : "—"}
                </Text>
                <Text style={[styles.cellMain, styles.colTaxable]}>
                  {formatQuotationCurrency(item.lineSubtotalInr)}
                </Text>
                <Text style={[styles.cellMain, styles.colGst]}>
                  {item.taxRatePct}%{"\n"}
                  <Text style={styles.cellSub}>
                    {formatQuotationCurrency(item.taxAmountInr)}
                  </Text>
                </Text>
                <Text style={[styles.cellMainBold, styles.colTotal]}>
                  {formatQuotationCurrency(item.lineTotalInr)}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {customCharges.length > 0 ? (
        <View style={styles.tableContainer}>
          <Text style={styles.tableSectionTitle}>
            Installation, BOS &amp; Service Charges ({customCharges.length})
          </Text>
          <View style={styles.tableHeaderRow} fixed>
            <Text style={[styles.tableHeaderText, styles.colIndex]}>#</Text>
            <Text style={[styles.tableHeaderText, styles.colDesc]}>
              Service / Charge Description
            </Text>
            <Text style={[styles.tableHeaderText, styles.colQty]}>Qty</Text>
            <Text style={[styles.tableHeaderText, styles.colRate]}>Rate (₹)</Text>
            <Text style={[styles.tableHeaderText, styles.colDisc]}>Disc</Text>
            <Text style={[styles.tableHeaderText, styles.colTaxable]}>
              Taxable
            </Text>
            <Text style={[styles.tableHeaderText, styles.colGst]}>GST</Text>
            <Text style={[styles.tableHeaderText, styles.colTotal]}>Total</Text>
          </View>

          {customCharges.map((charge, idx) => (
            <View
              key={`cc-${idx}`}
              wrap={false}
              style={[
                styles.tableRow,
                idx % 2 === 1 ? styles.tableRowAlt : {},
              ]}
            >
              <Text style={[styles.cellMain, styles.colIndex]}>{idx + 1}</Text>
              <View style={styles.colDesc}>
                <Text style={styles.cellMainBold}>
                  {breakLongPdfTokens(charge.name)}
                </Text>
                <Text style={styles.cellSub}>
                  {formatQuotationChargeCategory(charge.chargeCategory)}
                </Text>
                {charge.description ? (
                  <Text style={styles.cellSub}>
                    {breakLongPdfTokens(charge.description)}
                  </Text>
                ) : null}
              </View>
              <Text style={[styles.cellMain, styles.colQty]}>
                {formatQuantityValue(charge.quantity)} {charge.unit}
              </Text>
              <Text style={[styles.cellMain, styles.colRate]}>
                {formatQuotationCurrency(charge.unitPriceInr)}
              </Text>
              <Text style={[styles.cellMain, styles.colDisc]}>
                {charge.discountPct > 0 ? `${charge.discountPct}%` : "—"}
              </Text>
              <Text style={[styles.cellMain, styles.colTaxable]}>
                {formatQuotationCurrency(charge.subtotalInr)}
              </Text>
              <Text style={[styles.cellMain, styles.colGst]}>
                {charge.taxRatePct}%{"\n"}
                <Text style={styles.cellSub}>
                  {formatQuotationCurrency(charge.taxAmountInr)}
                </Text>
              </Text>
              <Text style={[styles.cellMainBold, styles.colTotal]}>
                {formatQuotationCurrency(charge.totalInr)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}
