"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button, buttonClasses } from "@/components/ui/Button";
import {
  archiveCompanyProductAction,
  cloneSharedProductToCompanyAction,
} from "@/lib/products/actions";
import { formatINRCurrency } from "@/lib/products/pricing";
import type {
  CompanyProductView,
  SharedProductView,
} from "@/lib/products/queries";
import {
  formatCategoryLabel,
  formatSegmentLabel,
  formatUnitLabel,
} from "@/schemas/products";

interface ProductsCatalogueClientProps {
  initialTab: "company" | "shared";
  companyProducts: CompanyProductView[];
  sharedItems: SharedProductView[];
  canManageProducts: boolean;
  canViewCost: boolean;
  canViewSuppliers: boolean;
}

export function ProductsCatalogueClient({
  initialTab,
  companyProducts,
  sharedItems,
  canManageProducts,
  canViewCost,
  canViewSuppliers,
}: ProductsCatalogueClientProps) {
  const router = useRouter();
  const [activeTab, setActiveTab] = useState<"company" | "shared">(initialTab);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    status: "ok" | "error";
    message: string;
  } | null>(null);
  const inFlightRef = useRef(false);

  async function handleArchiveToggle(productId: string, nextArchive: boolean) {
    if (inFlightRef.current || busyId !== null) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(productId);
    setFeedback(null);

    try {
      const res = await archiveCompanyProductAction(productId, nextArchive);
      if (res.status === "ok") {
        setConfirmArchiveId(null);
        setFeedback({ status: "ok", message: res.message });
        router.refresh();
      } else {
        setFeedback({ status: "error", message: res.message });
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while updating product status.",
      });
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  async function handleAddSharedProduct(sharedProductId: string) {
    if (inFlightRef.current || busyId !== null) {
      return;
    }
    inFlightRef.current = true;
    setBusyId(sharedProductId);
    setFeedback(null);

    try {
      const res = await cloneSharedProductToCompanyAction({
        sharedProductId,
        gstRatePct: 18,
      });
      if (res.status === "ok" && res.id) {
        setFeedback({ status: "ok", message: res.message });
        router.push(`/products/${res.id}`);
        router.refresh();
      } else {
        setFeedback({ status: "error", message: res.message });
      }
    } catch {
      setFeedback({
        status: "error",
        message: "Network error while copying shared product.",
      });
    } finally {
      inFlightRef.current = false;
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Catalogue source"
          className="inline-flex rounded-lg border border-slate-200 bg-white p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "company"}
            onClick={() => setActiveTab("company")}
            className={
              activeTab === "company"
                ? "rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white"
                : "rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
            }
          >
            Company Catalogue ({companyProducts.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "shared"}
            onClick={() => setActiveTab("shared")}
            className={
              activeTab === "shared"
                ? "rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white"
                : "rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:text-slate-900"
            }
          >
            Shared System Catalogue ({sharedItems.length})
          </button>
        </div>

        <p className="text-xs text-slate-500">
          {activeTab === "company"
            ? "Company-specific SKUs, specifications, and customer/company pricing."
            : "Read-only system catalogue items. Copy any item into your company catalogue to configure pricing and SKU."}
        </p>
      </div>

      {feedback ? (
        <Alert tone={feedback.status === "ok" ? "success" : "error"}>
          {feedback.message}
        </Alert>
      ) : null}

      {activeTab === "company" ? (
        companyProducts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
            <p className="text-sm font-semibold text-slate-900">
              No company products match the current filters
            </p>
            <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
              Add your company&apos;s solar panels, inverters, batteries, BOS, or
              cables with validated specs and pricing.
            </p>
            {canManageProducts ? (
              <div className="mt-4">
                <Link
                  href="/products/new"
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Add company product
                </Link>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="border-b border-slate-200 bg-slate-50 text-[11px] uppercase tracking-wider text-slate-500">
                <tr>
                  <th className="px-4 py-3">Product &amp; SKU</th>
                  <th className="px-4 py-3">Category &amp; Segment</th>
                  <th className="px-4 py-3">Selling Price (INR)</th>
                  {canViewCost ? (
                    <th className="px-4 py-3">Purchase Cost &amp; Margin</th>
                  ) : null}
                  {canViewSuppliers ? (
                    <th className="px-4 py-3">Supplier</th>
                  ) : null}
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {companyProducts.map((item) => {
                  const { product, publicPricing, costMetrics, supplierName } =
                    item;
                  const isConfirming = confirmArchiveId === product.id;
                  const isBusy = busyId === product.id;

                  return (
                    <tr key={product.id} className="hover:bg-slate-50/70">
                      <td className="px-4 py-3 align-top">
                        <Link
                          href={`/products/${product.id}`}
                          className="font-semibold text-slate-900 hover:underline"
                        >
                          {product.name}
                        </Link>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                          {product.sku ? (
                            <span className="font-mono">SKU: {product.sku}</span>
                          ) : (
                            <span>No SKU</span>
                          )}
                          {product.brand ? `· ${product.brand}` : ""}
                          {product.model_number
                            ? ` · ${product.model_number}`
                            : ""}
                        </div>
                        {product.shared_product_id ? (
                          <span className="mt-1 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                            Linked from Shared Catalogue
                          </span>
                        ) : null}
                      </td>

                      <td className="px-4 py-3 align-top text-slate-700">
                        <p className="font-medium">
                          {formatCategoryLabel(product.category)}
                        </p>
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          {formatSegmentLabel(product.segment_compatibility)} ·{" "}
                          {formatUnitLabel(product.unit_of_measure)}
                        </p>
                      </td>

                      <td className="px-4 py-3 align-top">
                        <p className="font-semibold text-slate-900">
                          {formatINRCurrency(publicPricing.sellingPriceInr)}
                        </p>
                        <p className="mt-0.5 text-[11px] text-slate-500">
                          GST {publicPricing.gstRatePct}% · Incl. GST{" "}
                          {formatINRCurrency(
                            publicPricing.customerTotalInclGstInr
                          )}
                        </p>
                      </td>

                      {canViewCost ? (
                        <td className="px-4 py-3 align-top">
                          {costMetrics ? (
                            <>
                              <p className="font-medium text-slate-900">
                                Cost:{" "}
                                {formatINRCurrency(costMetrics.purchaseCostInr)}
                              </p>
                              <p className="mt-0.5 text-[11px] text-slate-600">
                                Margin:{" "}
                                {costMetrics.grossMarginPct !== null
                                  ? `${costMetrics.grossMarginPct.toFixed(1)}%`
                                  : "—"}{" "}
                                · Markup:{" "}
                                {costMetrics.markupPct !== null
                                  ? `${costMetrics.markupPct.toFixed(1)}%`
                                  : "—"}
                              </p>
                            </>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                      ) : null}

                      {canViewSuppliers ? (
                        <td className="px-4 py-3 align-top text-slate-600">
                          {supplierName ?? (
                            <span className="text-slate-400">Unassigned</span>
                          )}
                        </td>
                      ) : null}

                      <td className="px-4 py-3 align-top">
                        <div className="flex flex-col gap-1">
                          {product.is_archived ? (
                            <span className="inline-flex w-fit rounded-full border border-slate-300 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700">
                              Archived
                            </span>
                          ) : product.is_available ? (
                            <span className="inline-flex w-fit rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                              Active
                            </span>
                          ) : (
                            <span className="inline-flex w-fit rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
                              Unavailable
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3 align-top text-right">
                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                          <Link
                            href={`/products/${product.id}`}
                            className={buttonClasses({
                              variant: "secondary",
                              size: "sm",
                            })}
                          >
                            View
                          </Link>

                          {canManageProducts ? (
                            isConfirming ? (
                              <>
                                <Button
                                  type="button"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() =>
                                    handleArchiveToggle(
                                      product.id,
                                      !product.is_archived
                                    )
                                  }
                                >
                                  {isBusy
                                    ? "Updating..."
                                    : product.is_archived
                                      ? "Confirm Restore"
                                      : "Confirm Archive"}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={isBusy}
                                  onClick={() => setConfirmArchiveId(null)}
                                >
                                  Cancel
                                </Button>
                              </>
                            ) : (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmArchiveId(product.id)}
                              >
                                {product.is_archived ? "Restore" : "Archive"}
                              </Button>
                            )
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      ) : sharedItems.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center">
          <p className="text-sm font-semibold text-slate-900">
            No shared system catalogue products available
          </p>
          <p className="mx-auto mt-1 max-w-md text-xs text-slate-500">
            Centrally published standard solar equipment appears here as
            read-only templates. You can continue adding custom equipment
            directly under your Company Catalogue.
          </p>
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {sharedItems.map(({ sharedProduct, existingCompanyProductId }) => {
            const isBusy = busyId === sharedProduct.id;
            return (
              <article
                key={sharedProduct.id}
                className="rounded-xl border border-slate-200 bg-white p-5 space-y-3"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-slate-900">
                        {sharedProduct.name}
                      </h3>
                      <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-800">
                        Shared Read-Only
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      Code:{" "}
                      <span className="font-mono">
                        {sharedProduct.catalog_code}
                      </span>
                      {sharedProduct.brand ? ` · ${sharedProduct.brand}` : ""}
                      {sharedProduct.model_number
                        ? ` · ${sharedProduct.model_number}`
                        : ""}
                    </p>
                  </div>
                </div>

                <p className="text-xs text-slate-600">
                  {formatCategoryLabel(sharedProduct.category)} ·{" "}
                  {formatSegmentLabel(sharedProduct.segment_compatibility)} ·{" "}
                  {formatUnitLabel(sharedProduct.unit_of_measure)}
                </p>

                {sharedProduct.description ? (
                  <p className="text-xs leading-relaxed text-slate-600">
                    {sharedProduct.description}
                  </p>
                ) : null}

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-3">
                  <span className="text-[11px] text-slate-500">
                    Pricing is configured per company after adding.
                  </span>

                  {existingCompanyProductId ? (
                    <Link
                      href={`/products/${existingCompanyProductId}`}
                      className={buttonClasses({
                        variant: "secondary",
                        size: "sm",
                      })}
                    >
                      View in Company Catalogue
                    </Link>
                  ) : canManageProducts ? (
                    <Button
                      type="button"
                      size="sm"
                      disabled={isBusy}
                      onClick={() => handleAddSharedProduct(sharedProduct.id)}
                    >
                      {isBusy ? "Adding..." : "Add to Company Catalogue"}
                    </Button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
