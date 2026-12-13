"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  CategorySpecFields,
  specificationsToFormRecord,
  type SpecFormRecord,
} from "@/components/products/CategorySpecFields";
import {
  createCompanyProductAction,
  updateCompanyProductAction,
} from "@/lib/products/actions";
import {
  computeConfidentialCostMetrics,
  computePublicPricingSummary,
  formatINRCurrency,
} from "@/lib/products/pricing";
import {
  PRODUCT_CATEGORIES,
  PRODUCT_CATEGORY_LABELS,
  PRODUCT_SEGMENTS,
  PRODUCT_SEGMENT_LABELS,
  PRODUCT_TYPES,
  PRODUCT_TYPE_LABELS,
  PRODUCT_UNITS,
  PRODUCT_UNIT_LABELS,
  getSpecGroupForCategory,
} from "@/schemas/products";
import type {
  ProductCategory,
  ProductSegmentCompatibility,
  ProductType,
  ProductUnitOfMeasure,
  Tables,
} from "@/types/database";

interface CompanyProductFormProps {
  mode: "create" | "edit";
  product?: Tables<"company_products">;
  initialPurchaseCostInr?: number | null;
  initialInternalPricingNotes?: string | null;
  canViewCost: boolean;
  canViewSuppliers: boolean;
  suppliers: Array<{ id: string; supplierName: string; isArchived: boolean }>;
  onCancel?: () => void;
}

const VALID_SPEC_KEYS_BY_GROUP: Record<string, readonly string[]> = {
  solar_panel: [
    "ratedWattageW",
    "cellTechnology",
    "efficiencyPct",
    "dimensionsMm",
    "productWarrantyYears",
    "performanceWarrantyYears",
  ],
  inverter: [
    "ratedCapacityKw",
    "phase",
    "mpptCount",
    "mpptVoltageRangeV",
    "efficiencyPct",
    "warrantyYears",
  ],
  battery: [
    "chemistry",
    "nominalVoltageV",
    "capacityValue",
    "capacityUnit",
    "usableCapacityKwh",
    "warrantyYears",
  ],
  mounting_structure: ["material", "roofCompatibility", "panelConfiguration"],
  cable_electrical: ["cableType", "crossSectionSqMm", "ratedVoltageV", "notes"],
};

export function CompanyProductForm({
  mode,
  product,
  initialPurchaseCostInr = null,
  initialInternalPricingNotes = null,
  canViewCost,
  canViewSuppliers,
  suppliers,
  onCancel,
}: CompanyProductFormProps) {
  const router = useRouter();

  const [name, setName] = useState(product?.name ?? "");
  const [sku, setSku] = useState(product?.sku ?? "");
  const [category, setCategory] = useState<ProductCategory>(
    product?.category ?? "solar_panel"
  );
  const [productType, setProductType] = useState<ProductType>(
    product?.product_type ?? "equipment"
  );
  const [brand, setBrand] = useState(product?.brand ?? "");
  const [modelNumber, setModelNumber] = useState(product?.model_number ?? "");
  const [description, setDescription] = useState(product?.description ?? "");
  const [unitOfMeasure, setUnitOfMeasure] = useState<ProductUnitOfMeasure>(
    product?.unit_of_measure ?? "panel"
  );
  const [segmentCompatibility, setSegmentCompatibility] =
    useState<ProductSegmentCompatibility>(
      product?.segment_compatibility ?? "both"
    );
  const [imageUrl, setImageUrl] = useState(product?.image_url ?? "");
  const [preferredSupplierId, setPreferredSupplierId] = useState(
    product?.preferred_supplier_id ?? ""
  );
  const [isAvailable, setIsAvailable] = useState(product?.is_available ?? true);

  const [sellingPriceInr, setSellingPriceInr] = useState(
    product ? String(product.selling_price_inr) : "0"
  );
  const [gstRatePct, setGstRatePct] = useState(
    product ? String(product.gst_rate_pct) : "12"
  );
  const [defaultDiscountPct, setDefaultDiscountPct] = useState(
    product ? String(product.default_discount_pct) : "0"
  );
  const [minSellingPriceInr, setMinSellingPriceInr] = useState(
    product?.min_selling_price_inr !== null &&
      product?.min_selling_price_inr !== undefined
      ? String(product.min_selling_price_inr)
      : ""
  );
  const [purchaseCostInr, setPurchaseCostInr] = useState(
    initialPurchaseCostInr !== null ? String(initialPurchaseCostInr) : "0"
  );
  const [internalPricingNotes, setInternalPricingNotes] = useState(
    initialInternalPricingNotes ?? ""
  );

  const [specs, setSpecs] = useState<SpecFormRecord>(() =>
    specificationsToFormRecord(product?.specifications)
  );

  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    status: "ok" | "error";
    message: string;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const inFlightRef = useRef(false);

  function handleCategoryChange(nextCategory: ProductCategory) {
    setCategory(nextCategory);
    if (nextCategory === "solar_panel" && unitOfMeasure === "piece") {
      setUnitOfMeasure("panel");
    } else if (
      (nextCategory === "dc_cable" || nextCategory === "ac_cable") &&
      (unitOfMeasure === "panel" || unitOfMeasure === "piece")
    ) {
      setUnitOfMeasure("meter");
    }
  }

  const pricingPreview = useMemo(() => {
    const sp = Number(sellingPriceInr);
    const gst = Number(gstRatePct);
    const disc = Number(defaultDiscountPct);
    const floor = minSellingPriceInr.trim() ? Number(minSellingPriceInr) : null;
    const cost = Number(purchaseCostInr);

    const publicSummary = computePublicPricingSummary({
      sellingPriceInr: Number.isFinite(sp) ? sp : 0,
      gstRatePct: Number.isFinite(gst) ? gst : 0,
      defaultDiscountPct: Number.isFinite(disc) ? disc : 0,
      minSellingPriceInr: floor !== null && Number.isFinite(floor) ? floor : null,
    });

    const costSummary = canViewCost
      ? computeConfidentialCostMetrics({
          purchaseCostInr: Number.isFinite(cost) ? cost : 0,
          sellingPriceInr: publicSummary.sellingPriceInr,
          defaultDiscountPct: publicSummary.defaultDiscountPct,
        })
      : null;

    return { publicSummary, costSummary };
  }, [
    sellingPriceInr,
    gstRatePct,
    defaultDiscountPct,
    minSellingPriceInr,
    purchaseCostInr,
    canViewCost,
  ]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlightRef.current || isSubmitting) {
      return;
    }

    inFlightRef.current = true;
    setIsSubmitting(true);
    setFieldErrors({});
    setFeedback(null);

    const allowedKeys =
      VALID_SPEC_KEYS_BY_GROUP[getSpecGroupForCategory(category)] ?? [];
    const filteredSpecs: Record<string, string> = {};
    for (const key of allowedKeys) {
      if (specs[key] !== undefined && specs[key] !== "") {
        filteredSpecs[key] = specs[key];
      }
    }

    const payload = {
      name,
      sku,
      category,
      productType,
      brand,
      modelNumber,
      description,
      unitOfMeasure,
      segmentCompatibility,
      imageUrl,
      preferredSupplierId: canViewSuppliers ? preferredSupplierId : undefined,
      isAvailable,
      currencyCode: "INR" as const,
      sellingPriceInr,
      gstRatePct,
      defaultDiscountPct,
      minSellingPriceInr,
      purchaseCostInr: canViewCost ? purchaseCostInr : undefined,
      internalPricingNotes: canViewCost ? internalPricingNotes : undefined,
      specifications: filteredSpecs,
    };

    try {
      const result =
        mode === "create"
          ? await createCompanyProductAction(payload)
          : await updateCompanyProductAction(product!.id, payload);

      if (result.status === "validation_error") {
        setFieldErrors(result.fieldErrors);
        setFeedback({ status: "error", message: result.message });
      } else if (result.status === "error") {
        setFeedback({ status: "error", message: result.message });
      } else {
        setFeedback({ status: "ok", message: result.message });
        if (mode === "create" && result.id) {
          router.push(`/products/${result.id}`);
          router.refresh();
        } else {
          router.refresh();
          onCancel?.();
        }
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while saving product.",
      });
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-6">
      {feedback ? (
        <Alert
          tone={feedback.status === "ok" ? "success" : "error"}
          title={feedback.status === "ok" ? "Saved" : "Unable to save product"}
        >
          {feedback.message}
        </Alert>
      ) : null}

      <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="border-b border-slate-100 pb-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Basic Product Details
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Core identity, category taxonomy, unit of measurement, and customer
            segment compatibility.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <Input
            id="product-name"
            required
            disabled={isSubmitting}
            label="Product name"
            placeholder="e.g. Mono PERC Half-Cut 550W"
            value={name}
            error={fieldErrors.name}
            onChange={(e) => setName(e.target.value)}
          />
          <Input
            id="product-sku"
            disabled={isSubmitting}
            label="SKU / internal code"
            hint="Unique per company"
            placeholder="e.g. PAN-550W-MP"
            value={sku}
            error={fieldErrors.sku}
            onChange={(e) => setSku(e.target.value)}
          />
          <Select
            id="product-category"
            disabled={isSubmitting}
            label="Category"
            value={category}
            error={fieldErrors.category}
            onChange={(e) =>
              handleCategoryChange(e.target.value as ProductCategory)
            }
          >
            {PRODUCT_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {PRODUCT_CATEGORY_LABELS[cat]}
              </option>
            ))}
          </Select>

          <Select
            id="product-type"
            disabled={isSubmitting}
            label="Product type"
            value={productType}
            error={fieldErrors.productType}
            onChange={(e) => setProductType(e.target.value as ProductType)}
          >
            {PRODUCT_TYPES.map((t) => (
              <option key={t} value={t}>
                {PRODUCT_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>

          <Input
            id="product-brand"
            disabled={isSubmitting}
            label="Brand / manufacturer"
            placeholder="Optional"
            value={brand}
            error={fieldErrors.brand}
            onChange={(e) => setBrand(e.target.value)}
          />

          <Input
            id="product-model"
            disabled={isSubmitting}
            label="Model number"
            placeholder="Optional"
            value={modelNumber}
            error={fieldErrors.modelNumber}
            onChange={(e) => setModelNumber(e.target.value)}
          />

          <Select
            id="product-unit"
            disabled={isSubmitting}
            label="Unit of measurement"
            value={unitOfMeasure}
            error={fieldErrors.unitOfMeasure}
            onChange={(e) =>
              setUnitOfMeasure(e.target.value as ProductUnitOfMeasure)
            }
          >
            {PRODUCT_UNITS.map((u) => (
              <option key={u} value={u}>
                {PRODUCT_UNIT_LABELS[u]}
              </option>
            ))}
          </Select>

          <Select
            id="product-segment"
            disabled={isSubmitting}
            label="Segment compatibility"
            value={segmentCompatibility}
            error={fieldErrors.segmentCompatibility}
            onChange={(e) =>
              setSegmentCompatibility(
                e.target.value as ProductSegmentCompatibility
              )
            }
          >
            {PRODUCT_SEGMENTS.map((seg) => (
              <option key={seg} value={seg}>
                {PRODUCT_SEGMENT_LABELS[seg]}
              </option>
            ))}
          </Select>

          {canViewSuppliers ? (
            <Select
              id="product-supplier"
              disabled={isSubmitting}
              label="Preferred supplier"
              hint="Optional"
              value={preferredSupplierId}
              error={fieldErrors.preferredSupplierId}
              onChange={(e) => setPreferredSupplierId(e.target.value)}
            >
              <option value="">No supplier assigned</option>
              {suppliers.map((sup) => (
                <option key={sup.id} value={sup.id}>
                  {sup.supplierName}
                  {sup.isArchived ? " (Archived)" : ""}
                </option>
              ))}
            </Select>
          ) : null}
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Input
            id="product-image-url"
            disabled={isSubmitting}
            label="Product image reference URL"
            hint="Optional HTTPS URL"
            placeholder="https://..."
            value={imageUrl}
            error={fieldErrors.imageUrl}
            onChange={(e) => setImageUrl(e.target.value)}
          />
          <div className="flex items-end">
            <label className="flex h-10 w-full cursor-pointer items-center gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                checked={isAvailable}
                disabled={isSubmitting}
                onChange={(e) => setIsAvailable(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              Available for active quotations and project planning
            </label>
          </div>
        </div>

        <Textarea
          id="product-description"
          disabled={isSubmitting}
          label="Description"
          hint="Optional summary shown in catalogue"
          placeholder="Concise operational description..."
          value={description}
          error={fieldErrors.description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
        <div className="border-b border-slate-100 pb-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Category Specifications ({PRODUCT_CATEGORY_LABELS[category]})
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Fields adjust automatically for {PRODUCT_CATEGORY_LABELS[category]}.
            Enter verified specs only.
          </p>
        </div>

        {fieldErrors.specifications ? (
          <Alert tone="error">{fieldErrors.specifications}</Alert>
        ) : null}

        <CategorySpecFields
          category={category}
          specs={specs}
          onChange={setSpecs}
          disabled={isSubmitting}
          fieldErrors={fieldErrors}
        />
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-5">
        <div className="border-b border-slate-100 pb-3">
          <h2 className="text-sm font-semibold text-slate-900">
            Company Pricing {canViewCost ? "& Margin Analysis" : ""}
          </h2>
          <p className="mt-0.5 text-xs text-slate-500">
            Currency: INR (₹). Gross margin % uses selling price as denominator;
            markup % uses purchase cost as denominator.
          </p>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Input
            id="product-selling-price"
            type="number"
            min="0"
            step="0.01"
            required
            disabled={isSubmitting}
            label="Selling price (₹ ex-GST)"
            value={sellingPriceInr}
            error={fieldErrors.sellingPriceInr}
            onChange={(e) => setSellingPriceInr(e.target.value)}
          />
          <Input
            id="product-gst"
            type="number"
            min="0"
            max="28"
            step="0.5"
            required
            disabled={isSubmitting}
            label="GST rate (%)"
            value={gstRatePct}
            error={fieldErrors.gstRatePct}
            onChange={(e) => setGstRatePct(e.target.value)}
          />
          <Input
            id="product-discount"
            type="number"
            min="0"
            max="100"
            step="0.5"
            disabled={isSubmitting}
            label="Default discount (%)"
            value={defaultDiscountPct}
            error={fieldErrors.defaultDiscountPct}
            onChange={(e) => setDefaultDiscountPct(e.target.value)}
          />
          <Input
            id="product-min-price"
            type="number"
            min="0"
            step="0.01"
            disabled={isSubmitting}
            label="Minimum selling price (₹)"
            hint="Optional floor"
            placeholder="Optional"
            value={minSellingPriceInr}
            error={fieldErrors.minSellingPriceInr}
            onChange={(e) => setMinSellingPriceInr(e.target.value)}
          />
        </div>

        {canViewCost ? (
          <div className="grid gap-4 sm:grid-cols-2 border-t border-slate-100 pt-4">
            <Input
              id="product-purchase-cost"
              type="number"
              min="0"
              step="0.01"
              disabled={isSubmitting}
              label="Purchase cost (₹ ex-GST)"
              hint="Restricted to financial & procurement roles"
              value={purchaseCostInr}
              error={fieldErrors.purchaseCostInr}
              onChange={(e) => setPurchaseCostInr(e.target.value)}
            />
            <Input
              id="product-pricing-notes"
              disabled={isSubmitting}
              label="Internal pricing notes"
              hint="Hidden from non-financial roles"
              placeholder="Optional supplier rebate or procurement note"
              value={internalPricingNotes}
              error={fieldErrors.internalPricingNotes}
              onChange={(e) => setInternalPricingNotes(e.target.value)}
            />
          </div>
        ) : null}

        <div className="grid gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4 text-xs sm:grid-cols-2 lg:grid-cols-5">
          <div>
            <p className="text-slate-500">Customer Price (incl. GST)</p>
            <p className="mt-0.5 text-sm font-semibold text-slate-900">
              {formatINRCurrency(
                pricingPreview.publicSummary.customerTotalInclGstInr
              )}
            </p>
          </div>
          {canViewCost && pricingPreview.costSummary ? (
            <>
              <div>
                <p className="text-slate-500">Purchase Cost</p>
                <p className="mt-0.5 text-sm font-semibold text-slate-900">
                  {formatINRCurrency(pricingPreview.costSummary.purchaseCostInr)}
                </p>
              </div>
              <div>
                <p className="text-slate-500">Gross Profit (List)</p>
                <p className="mt-0.5 text-sm font-semibold text-slate-900">
                  {formatINRCurrency(pricingPreview.costSummary.grossProfitInr)}
                </p>
              </div>
              <div>
                <p className="text-slate-500">Gross Margin %</p>
                <p className="mt-0.5 text-sm font-semibold text-slate-900">
                  {pricingPreview.costSummary.grossMarginPct !== null
                    ? `${pricingPreview.costSummary.grossMarginPct.toFixed(2)}%`
                    : "—"}
                </p>
              </div>
              <div>
                <p className="text-slate-500">Markup %</p>
                <p className="mt-0.5 text-sm font-semibold text-slate-900">
                  {pricingPreview.costSummary.markupPct !== null
                    ? `${pricingPreview.costSummary.markupPct.toFixed(2)}%`
                    : "—"}
                </p>
              </div>
            </>
          ) : null}
        </div>
      </section>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {onCancel ? (
          <Button
            type="button"
            variant="ghost"
            disabled={isSubmitting}
            onClick={onCancel}
          >
            Cancel
          </Button>
        ) : null}
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting
            ? mode === "create"
              ? "Creating product..."
              : "Saving changes..."
            : mode === "create"
              ? "Create Company Product"
              : "Save Product Changes"}
        </Button>
      </div>
    </form>
  );
}
