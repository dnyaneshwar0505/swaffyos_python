import { Text, View } from "@react-pdf/renderer";
import {
  formatQuantityValue,
  formatQuotationCurrency,
} from "@/lib/quotations/presentation";
import {
  breakLongPdfTokens,
  type QuotationPdfStyles,
} from "@/lib/quotations/pdf/components/styles";
import type { OfficialQuotationPdfSnapshot } from "@/lib/quotations/pdf/snapshot";

interface PdfCustomerAndSystemSectionProps {
  snapshot: OfficialQuotationPdfSnapshot;
  styles: QuotationPdfStyles;
}

function formatRoofTypeLabel(roofType: string | null): string | null {
  if (!roofType) return null;
  return roofType.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function PdfCustomerAndSystemSection({
  snapshot,
  styles,
}: PdfCustomerAndSystemSectionProps) {
  const { customer, system } = snapshot;
  const addressLine = [customer.address, customer.city, customer.state]
    .filter(Boolean)
    .join(", ");
  const roofLabel = formatRoofTypeLabel(system.roofType);

  return (
    <View>
      <View style={styles.titleBar}>
        <Text style={styles.proposalTitle}>
          {breakLongPdfTokens(snapshot.title)}
        </Text>
      </View>

      <View style={styles.twoColRow} wrap={false}>
        <View style={styles.cardHalf}>
          <Text style={styles.sectionLabel}>Prepared For (Customer)</Text>
          <Text style={styles.cardHeadline}>
            {breakLongPdfTokens(customer.name)}
          </Text>
          {customer.commercialBusinessName ? (
            <Text style={styles.mutedSmall}>
              Business: {breakLongPdfTokens(customer.commercialBusinessName)}
            </Text>
          ) : null}
          {customer.contactPerson ? (
            <Text style={styles.mutedSmall}>
              Attn: {breakLongPdfTokens(customer.contactPerson)}
            </Text>
          ) : null}
          {addressLine ? (
            <Text style={styles.mutedSmall}>
              {breakLongPdfTokens(addressLine)}
            </Text>
          ) : null}
          {customer.phone || customer.email ? (
            <Text style={styles.mutedSmall}>
              {[customer.phone, customer.email].filter(Boolean).join(" · ")}
            </Text>
          ) : null}
          {customer.gstin ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Customer GSTIN</Text>
              <Text style={styles.kvVal}>{customer.gstin}</Text>
            </View>
          ) : null}
        </View>

        <View style={styles.cardHalf}>
          <Text style={styles.sectionLabel}>Solar System &amp; Site Summary</Text>
          <View style={styles.kvLine}>
            <Text style={styles.kvKey}>Segment</Text>
            <Text style={styles.kvVal}>
              {snapshot.segment === "commercial"
                ? "Commercial / Industrial"
                : "Residential"}
            </Text>
          </View>
          {system.systemCapacityKw !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Proposed Capacity</Text>
              <Text style={styles.kvVal}>
                {formatQuantityValue(system.systemCapacityKw)} kW
              </Text>
            </View>
          ) : null}
          {system.panelSummary ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Solar Modules</Text>
              <Text style={styles.kvVal}>
                {breakLongPdfTokens(system.panelSummary)}
              </Text>
            </View>
          ) : null}
          {system.inverterSummary ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Inverter</Text>
              <Text style={styles.kvVal}>
                {breakLongPdfTokens(system.inverterSummary)}
              </Text>
            </View>
          ) : null}
          {system.estimatedMonthlyGenerationKwh !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Est. Monthly Gen.*</Text>
              <Text style={styles.kvVal}>
                {formatQuantityValue(system.estimatedMonthlyGenerationKwh)} kWh
              </Text>
            </View>
          ) : null}
          {system.estimatedAnnualGenerationKwh !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Est. Annual Gen.*</Text>
              <Text style={styles.kvVal}>
                {formatQuantityValue(system.estimatedAnnualGenerationKwh)} kWh
              </Text>
            </View>
          ) : null}
          {roofLabel || system.availableRoofAreaSqft !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Site Roof</Text>
              <Text style={styles.kvVal}>
                {[
                  roofLabel,
                  system.availableRoofAreaSqft !== null
                    ? `${formatQuantityValue(system.availableRoofAreaSqft)} sq.ft`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ) : null}
          {system.siteAddress ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Site Address</Text>
              <Text style={styles.kvVal}>
                {breakLongPdfTokens(system.siteAddress)}
              </Text>
            </View>
          ) : null}
          {system.discomName || system.sanctionedLoadKw !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Utility / Load</Text>
              <Text style={styles.kvVal}>
                {[
                  system.discomName,
                  system.sanctionedLoadKw !== null
                    ? `${formatQuantityValue(system.sanctionedLoadKw)} kW`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ) : null}
          {system.indicativeAnnualSavingsInr !== null ||
          system.indicativePaybackYears !== null ? (
            <View style={styles.kvLine}>
              <Text style={styles.kvKey}>Indicative Savings*</Text>
              <Text style={styles.kvVal}>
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
              </Text>
            </View>
          ) : null}
          {system.estimatedMonthlyGenerationKwh !== null ||
          system.estimatedAnnualGenerationKwh !== null ||
          system.indicativeAnnualSavingsInr !== null ? (
            <Text style={styles.disclaimerText}>
              *Generation and savings figures are non-guaranteed estimates dependent on irradiance, shading, tariff, and grid availability.
            </Text>
          ) : null}
        </View>
      </View>
    </View>
  );
}
