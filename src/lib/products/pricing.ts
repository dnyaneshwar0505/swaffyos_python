import type {
  Json,
  ProductCategory,
  ProductSegmentCompatibility,
  ProductType,
  ProductUnitOfMeasure,
} from "@/types/database";

export interface PublicPricingSummary {
  currencyCode: string;
  sellingPriceInr: number;
  gstRatePct: number;
  defaultDiscountPct: number;
  minSellingPriceInr: number | null;
  discountedSellingPriceInr: number;
  gstAmountInr: number;
  customerTotalInclGstInr: number;
  discountViolatesFloor: boolean;
}

export interface ConfidentialCostMetrics {
  purchaseCostInr: number;
  grossProfitInr: number;
  grossMarginPct: number | null;
  markupPct: number | null;
  discountedGrossProfitInr: number;
  discountedGrossMarginPct: number | null;
  discountedMarkupPct: number | null;
  internalPricingNotes: string | null;
  lastCostUpdatedAt: string | null;
}

export interface QuotationLineItemSnapshotTemplate {
  productId: string;
  sharedProductId: string | null;
  sku: string | null;
  name: string;
  category: ProductCategory;
  productType: ProductType;
  brand: string | null;
  modelNumber: string | null;
  description: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  segmentCompatibility: ProductSegmentCompatibility;
  specifications: Json;
  unitPriceExGstInr: number;
  gstRatePct: number;
  discountPct: number;
  currencyCode: string;
}

export function roundCurrency2(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatINRCurrency(
  value: number,
  options: { decimals?: number } = {}
): string {
  if (!Number.isFinite(value)) {
    return "₹0";
  }
  const decimals = options.decimals ?? (Number.isInteger(value) ? 0 : 2);
  const absFormatted = new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  }).format(Math.abs(value));
  return value < 0 ? `-₹${absFormatted}` : `₹${absFormatted}`;
}

/**
 * Computes customer-facing GST and discount figures strictly separated from
 * confidential purchase cost, gross profit, gross margin %, and markup %.
 */
export function computePublicPricingSummary(input: {
  currencyCode?: string;
  sellingPriceInr: number;
  gstRatePct: number;
  defaultDiscountPct: number;
  minSellingPriceInr: number | null;
}): PublicPricingSummary {
  const selling = Math.max(0, roundCurrency2(input.sellingPriceInr));
  const gstPct = Math.min(28, Math.max(0, roundCurrency2(input.gstRatePct)));
  const discountPct = Math.min(
    100,
    Math.max(0, roundCurrency2(input.defaultDiscountPct))
  );
  const minFloor =
    input.minSellingPriceInr !== null && Number.isFinite(input.minSellingPriceInr)
      ? Math.max(0, roundCurrency2(input.minSellingPriceInr))
      : null;

  const discountedSelling = roundCurrency2(selling * (1 - discountPct / 100));
  const gstAmount = roundCurrency2(discountedSelling * (gstPct / 100));
  const customerTotal = roundCurrency2(discountedSelling + gstAmount);

  const discountViolatesFloor =
    minFloor !== null && discountedSelling < minFloor;

  return {
    currencyCode: input.currencyCode ?? "INR",
    sellingPriceInr: selling,
    gstRatePct: gstPct,
    defaultDiscountPct: discountPct,
    minSellingPriceInr: minFloor,
    discountedSellingPriceInr: discountedSelling,
    gstAmountInr: gstAmount,
    customerTotalInclGstInr: customerTotal,
    discountViolatesFloor,
  };
}

/**
 * Computes confidential procurement cost metrics:
 * - Gross Profit = Selling Price - Purchase Cost
 * - Gross Margin % = ((Selling Price - Purchase Cost) / Selling Price) * 100
 * - Markup % = ((Selling Price - Purchase Cost) / Purchase Cost) * 100
 */
export function computeConfidentialCostMetrics(input: {
  purchaseCostInr: number;
  sellingPriceInr: number;
  defaultDiscountPct: number;
  internalPricingNotes?: string | null;
  lastCostUpdatedAt?: string | null;
}): ConfidentialCostMetrics {
  const cost = Math.max(0, roundCurrency2(input.purchaseCostInr));
  const selling = Math.max(0, roundCurrency2(input.sellingPriceInr));
  const discountPct = Math.min(
    100,
    Math.max(0, roundCurrency2(input.defaultDiscountPct))
  );
  const discountedSelling = roundCurrency2(selling * (1 - discountPct / 100));

  const grossProfit = roundCurrency2(selling - cost);
  const grossMarginPct =
    selling > 0 ? roundCurrency2((grossProfit / selling) * 100) : null;
  const markupPct =
    cost > 0 ? roundCurrency2((grossProfit / cost) * 100) : null;

  const discountedProfit = roundCurrency2(discountedSelling - cost);
  const discountedGrossMarginPct =
    discountedSelling > 0
      ? roundCurrency2((discountedProfit / discountedSelling) * 100)
      : null;
  const discountedMarkupPct =
    cost > 0 ? roundCurrency2((discountedProfit / cost) * 100) : null;

  return {
    purchaseCostInr: cost,
    grossProfitInr: grossProfit,
    grossMarginPct,
    markupPct,
    discountedGrossProfitInr: discountedProfit,
    discountedGrossMarginPct,
    discountedMarkupPct,
    internalPricingNotes: input.internalPricingNotes ?? null,
    lastCostUpdatedAt: input.lastCostUpdatedAt ?? null,
  };
}

/**
 * Guards future quotation/BOM pickers from silently selecting archived or unavailable products.
 */
export function isProductSelectableForQuotation(product: {
  isArchived: boolean;
  isAvailable: boolean;
}): boolean {
  return !product.isArchived && product.isAvailable;
}

/**
 * Builds an immutable quotation snapshot template from a company product
 * so future edits or archival never mutate historical quotations.
 */
export function buildQuotationLineItemTemplate(product: {
  id: string;
  sharedProductId: string | null;
  sku: string | null;
  name: string;
  category: ProductCategory;
  productType: ProductType;
  brand: string | null;
  modelNumber: string | null;
  description: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  segmentCompatibility: ProductSegmentCompatibility;
  specifications: Json;
  sellingPriceInr: number;
  gstRatePct: number;
  defaultDiscountPct: number;
  currencyCode: string;
}): QuotationLineItemSnapshotTemplate {
  return {
    productId: product.id,
    sharedProductId: product.sharedProductId,
    sku: product.sku,
    name: product.name,
    category: product.category,
    productType: product.productType,
    brand: product.brand,
    modelNumber: product.modelNumber,
    description: product.description,
    unitOfMeasure: product.unitOfMeasure,
    segmentCompatibility: product.segmentCompatibility,
    specifications: JSON.parse(JSON.stringify(product.specifications)) as Json,
    unitPriceExGstInr: product.sellingPriceInr,
    gstRatePct: product.gstRatePct,
    discountPct: product.defaultDiscountPct,
    currencyCode: product.currencyCode,
  };
}
