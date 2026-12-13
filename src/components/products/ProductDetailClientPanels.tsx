"use client";

import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { CompanyProductForm } from "@/components/products/CompanyProductForm";
import {
  archiveCompanyProductAction,
  updateCompanyProductPricingAction,
} from "@/lib/products/actions";
import {
  computeConfidentialCostMetrics,
  computePublicPricingSummary,
  formatINRCurrency,
} from "@/lib/products/pricing";
import type { ProductDetailData } from "@/lib/products/queries";

interface ProductDetailClientPanelsProps {
  detail: ProductDetailData;
}

export function ProductDetailClientPanels({
  detail,
}: ProductDetailClientPanelsProps) {
  const router = useRouter();
  const { product, costMetrics, availableSuppliers, capabilities } = detail;

  const [editOpen, setEditOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);

  const [sellingPriceInr, setSellingPriceInr] = useState(
    String(product.selling_price_inr)
  );
  const [gstRatePct, setGstRatePct] = useState(String(product.gst_rate_pct));
  const [defaultDiscountPct, setDefaultDiscountPct] = useState(
    String(product.default_discount_pct)
  );
  const [minSellingPriceInr, setMinSellingPriceInr] = useState(
    product.min_selling_price_inr !== null
      ? String(product.min_selling_price_inr)
      : ""
  );
  const [purchaseCostInr, setPurchaseCostInr] = useState(
    costMetrics ? String(costMetrics.purchaseCostInr) : "0"
  );
  const [internalPricingNotes, setInternalPricingNotes] = useState(
    costMetrics?.internalPricingNotes ?? ""
  );

  const [pricingFieldErrors, setPricingFieldErrors] = useState<
    Record<string, string>
  >({});
  const [feedback, setFeedback] = useState<{
    status: "ok" | "error";
    message: string;
  } | null>(null);
  const [busy, setBusy] = useState<"archive" | "pricing" | null>(null);
  const inFlightRef = useRef(false);

  const livePricing = useMemo(() => {
    const sp = Number(sellingPriceInr);
    const gst = Number(gstRatePct);
    const disc = Number(defaultDiscountPct);
    const floor = minSellingPriceInr.trim() ? Number(minSellingPriceInr) : null;
    const cost = Number(purchaseCostInr);

    const pub = computePublicPricingSummary({
      sellingPriceInr: Number.isFinite(sp) ? sp : 0,
      gstRatePct: Number.isFinite(gst) ? gst : 0,
      defaultDiscountPct: Number.isFinite(disc) ? disc : 0,
      minSellingPriceInr: floor !== null && Number.isFinite(floor) ? floor : null,
    });
    const conf = capabilities.canViewCost
      ? computeConfidentialCostMetrics({
          purchaseCostInr: Number.isFinite(cost) ? cost : 0,
          sellingPriceInr: pub.sellingPriceInr,
          defaultDiscountPct: pub.defaultDiscountPct,
        })
      : null;

    return { pub, conf };
  }, [
    sellingPriceInr,
    gstRatePct,
    defaultDiscountPct,
    minSellingPriceInr,
    purchaseCostInr,
    capabilities.canViewCost,
  ]);

  async function handleArchiveToggle() {
    if (inFlightRef.current || busy !== null) {
      return;
    }
    inFlightRef.current = true;
    setBusy("archive");
    setFeedback(null);

    try {
      const res = await archiveCompanyProductAction(
        product.id,
        !product.is_archived
      );
      if (res.status === "ok") {
        setConfirmArchive(false);
        setFeedback({ status: "ok", message: res.message });
        router.refresh();
      } else {
        setFeedback({ status: "error", message: res.message });
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while updating archive state.",
      });
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  async function handleSavePricing(e: React.FormEvent) {
    e.preventDefault();
    if (inFlightRef.current || busy !== null) {
      return;
    }
    inFlightRef.current = true;
    setBusy("pricing");
    setPricingFieldErrors({});
    setFeedback(null);

    try {
      const res = await updateCompanyProductPricingAction({
        productId: product.id,
        sellingPriceInr,
        gstRatePct,
        defaultDiscountPct,
        minSellingPriceInr,
        purchaseCostInr: capabilities.canViewCost ? purchaseCostInr : undefined,
        internalPricingNotes: capabilities.canViewCost
          ? internalPricingNotes
          : undefined,
      });

      if (res.status === "validation_error") {
        setPricingFieldErrors(res.fieldErrors);
        setFeedback({ status: "error", message: res.message });
      } else if (res.status === "error") {
        setFeedback({ status: "error", message: res.message });
      } else {
        setFeedback({ status: "ok", message: res.message });
        setPricingOpen(false);
        router.refresh();
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while updating pricing.",
      });
    } finally {
      inFlightRef.current = false;
      setBusy(null);
    }
  }

  if (!capabilities.canManageProducts && !capabilities.canManagePricing) {
    return null;
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2.5">
        {capabilities.canManageProducts ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setEditOpen((prev) => !prev);
              setPricingOpen(false);
            }}
          >
            {editOpen ? "Close Product Editor" : "Edit Product & Specs"}
          </Button>
        ) : null}

        {capabilities.canManagePricing ? (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setPricingOpen((prev) => !prev);
              setEditOpen(false);
            }}
          >
            {pricingOpen ? "Close Pricing Editor" : "Update Pricing"}
          </Button>
        ) : null}

        {capabilities.canManageProducts ? (
          confirmArchive ? (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs">
              <span className="font-medium text-amber-950">
                {product.is_archived
                  ? "Restore product to active catalogue?"
                  : "Archive product? Archived items cannot be selected on new quotations."}
              </span>
              <Button
                type="button"
                size="sm"
                disabled={busy !== null}
                onClick={handleArchiveToggle}
              >
                {busy === "archive" ? "Updating..." : "Confirm"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => setConfirmArchive(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setConfirmArchive(true)}
            >
              {product.is_archived ? "Restore Product" : "Archive Product"}
            </Button>
          )
        ) : null}
      </div>

      {feedback ? (
        <Alert tone={feedback.status === "ok" ? "success" : "error"}>
          {feedback.message}
        </Alert>
      ) : null}

      {editOpen && capabilities.canManageProducts ? (
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <CompanyProductForm
            mode="edit"
            product={product}
            initialPurchaseCostInr={costMetrics?.purchaseCostInr ?? null}
            initialInternalPricingNotes={
              costMetrics?.internalPricingNotes ?? null
            }
            canViewCost={capabilities.canViewCost}
            canViewSuppliers={capabilities.canViewSuppliers}
            suppliers={availableSuppliers}
            onCancel={() => setEditOpen(false)}
          />
        </div>
      ) : null}

      {pricingOpen && capabilities.canManagePricing ? (
        <form
          onSubmit={handleSavePricing}
          className="rounded-xl border border-slate-200 bg-white p-5 space-y-4"
        >
          <div className="border-b border-slate-100 pb-3">
            <h3 className="text-sm font-semibold text-slate-900">
              Update Company Pricing
            </h3>
            <p className="mt-0.5 text-xs text-slate-500">
              Changes apply to future quotations only and never alter previously
              issued quotation snapshots.
            </p>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Input
              id="quick-selling-price"
              type="number"
              min="0"
              step="0.01"
              required
              disabled={busy !== null}
              label="Selling price (₹ ex-GST)"
              value={sellingPriceInr}
              error={pricingFieldErrors.sellingPriceInr}
              onChange={(e) => setSellingPriceInr(e.target.value)}
            />
            <Input
              id="quick-gst"
              type="number"
              min="0"
              max="28"
              step="0.5"
              required
              disabled={busy !== null}
              label="GST rate (%)"
              value={gstRatePct}
              error={pricingFieldErrors.gstRatePct}
              onChange={(e) => setGstRatePct(e.target.value)}
            />
            <Input
              id="quick-discount"
              type="number"
              min="0"
              max="100"
              step="0.5"
              disabled={busy !== null}
              label="Default discount (%)"
              value={defaultDiscountPct}
              error={pricingFieldErrors.defaultDiscountPct}
              onChange={(e) => setDefaultDiscountPct(e.target.value)}
            />
            <Input
              id="quick-min-price"
              type="number"
              min="0"
              step="0.01"
              disabled={busy !== null}
              label="Min selling price (₹)"
              value={minSellingPriceInr}
              error={pricingFieldErrors.minSellingPriceInr}
              onChange={(e) => setMinSellingPriceInr(e.target.value)}
            />
          </div>

          {capabilities.canViewCost ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <Input
                id="quick-purchase-cost"
                type="number"
                min="0"
                step="0.01"
                disabled={busy !== null}
                label="Purchase cost (₹ ex-GST)"
                value={purchaseCostInr}
                error={pricingFieldErrors.purchaseCostInr}
                onChange={(e) => setPurchaseCostInr(e.target.value)}
              />
              <Input
                id="quick-pricing-notes"
                disabled={busy !== null}
                label="Internal pricing notes"
                value={internalPricingNotes}
                error={pricingFieldErrors.internalPricingNotes}
                onChange={(e) => setInternalPricingNotes(e.target.value)}
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs">
            <div className="flex flex-wrap gap-4">
              <span>
                Customer incl. GST:{" "}
                <strong>
                  {formatINRCurrency(livePricing.pub.customerTotalInclGstInr)}
                </strong>
              </span>
              {livePricing.conf ? (
                <>
                  <span>
                    Gross Profit:{" "}
                    <strong>
                      {formatINRCurrency(livePricing.conf.grossProfitInr)}
                    </strong>
                  </span>
                  <span>
                    Margin:{" "}
                    <strong>
                      {livePricing.conf.grossMarginPct !== null
                        ? `${livePricing.conf.grossMarginPct.toFixed(2)}%`
                        : "—"}
                    </strong>
                  </span>
                  <span>
                    Markup:{" "}
                    <strong>
                      {livePricing.conf.markupPct !== null
                        ? `${livePricing.conf.markupPct.toFixed(2)}%`
                        : "—"}
                    </strong>
                  </span>
                </>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => setPricingOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={busy !== null}>
                {busy === "pricing" ? "Saving..." : "Save Pricing"}
              </Button>
            </div>
          </div>
        </form>
      ) : null}
    </div>
  );
}
