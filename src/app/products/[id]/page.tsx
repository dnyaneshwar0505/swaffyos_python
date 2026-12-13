import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { formatSpecEntries } from "@/components/products/CategorySpecFields";
import { ProductDetailClientPanels } from "@/components/products/ProductDetailClientPanels";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { formatINRCurrency } from "@/lib/products/pricing";
import { getCompanyProductDetail } from "@/lib/products/queries";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import {
  formatCategoryLabel,
  formatProductTypeLabel,
  formatSegmentLabel,
  formatUnitLabel,
} from "@/schemas/products";

export const metadata: Metadata = {
  title: "Product Detail | SWAFFY SOLAR OS",
  description:
    "Product specifications, segment compatibility, supplier link, and pricing.",
};

interface ProductDetailPageProps {
  params: Promise<{ id: string }>;
}

export default async function ProductDetailPage({
  params,
}: ProductDetailPageProps) {
  const { id } = await params;
  const user = await requireAuthenticatedUser(`/products/${id}`);
  const ctx = await getActiveModuleContext(user);

  if (ctx.status === "needs_onboarding") {
    redirect(ONBOARDING_PATH);
  }
  if (ctx.status === "error") {
    return (
      <main className="mx-auto max-w-2xl px-4 py-12">
        <Alert tone="error">{ctx.message}</Alert>
      </main>
    );
  }

  const { workspace, authContext } = ctx;
  if (!hasPermission(authContext.role, "products:read")) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="products">
        <Alert tone="info" title="Product access restricted">
          Your role ({workspace.membership.role}) does not have{" "}
          <code className="font-mono text-xs">products:read</code> permission.
        </Alert>
      </WorkspaceShell>
    );
  }

  const detail = await getCompanyProductDetail(authContext, id);
  if (!detail) {
    notFound();
  }

  const {
    product,
    publicPricing,
    costMetrics,
    linkedSupplier,
    sharedSource,
    capabilities,
  } = detail;

  const specEntries = formatSpecEntries(product.specifications);

  return (
    <WorkspaceShell workspace={workspace} activeNav="products">
      <div className="flex flex-col gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <Link href="/products" className="hover:text-slate-900">
              Products
            </Link>
            <span>/</span>
            <span>Product Detail</span>
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
              {product.name}
            </h1>
            {product.is_archived ? (
              <span className="rounded-full border border-slate-300 bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                Archived (Blocked on New Quotes)
              </span>
            ) : product.is_available ? (
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-800">
                Active &amp; Available
              </span>
            ) : (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                Unavailable
              </span>
            )}
          </div>

          <p className="mt-1 text-xs text-slate-600">
            {formatCategoryLabel(product.category)} ·{" "}
            {formatSegmentLabel(product.segment_compatibility)}
            {product.sku ? ` · SKU: ${product.sku}` : ""}
            {product.brand ? ` · ${product.brand}` : ""}
            {product.model_number ? ` ${product.model_number}` : ""}
          </p>
        </div>

        <Link
          href="/products"
          className={buttonClasses({ variant: "ghost", size: "sm" })}
        >
          All products
        </Link>
      </div>

      <div className="mt-5">
        <ProductDetailClientPanels detail={detail} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.35fr_1fr]">
        <div className="space-y-6">
          <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Catalogue Metadata
            </h2>

            <dl className="grid gap-4 text-xs sm:grid-cols-2">
              <div>
                <dt className="text-slate-500">Product Type</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {formatProductTypeLabel(product.product_type)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Unit of Measure</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {formatUnitLabel(product.unit_of_measure)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Segment Compatibility</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {formatSegmentLabel(product.segment_compatibility)}
                </dd>
              </div>
              <div>
                <dt className="text-slate-500">Source Catalogue</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {sharedSource
                    ? `Company copy of Shared Item (${sharedSource.catalog_code})`
                    : "Company Custom Product"}
                </dd>
              </div>
              {capabilities.canViewSuppliers ? (
                <div>
                  <dt className="text-slate-500">Preferred Supplier</dt>
                  <dd className="mt-0.5 font-medium text-slate-900">
                    {linkedSupplier ? linkedSupplier.supplier_name : "Unassigned"}
                  </dd>
                </div>
              ) : null}
              <div>
                <dt className="text-slate-500">Last Updated</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {formatDisplayDateTime(product.updated_at)}
                </dd>
              </div>
            </dl>

            {product.description ? (
              <div className="border-t border-slate-100 pt-3 text-xs">
                <p className="text-slate-500">Description</p>
                <p className="mt-1 whitespace-pre-wrap leading-relaxed text-slate-800">
                  {product.description}
                </p>
              </div>
            ) : null}
          </section>

          <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Technical Specifications ({formatCategoryLabel(product.category)})
            </h2>

            {specEntries.length === 0 ? (
              <p className="text-xs text-slate-500">
                No structured specifications entered for this product yet.
              </p>
            ) : (
              <dl className="grid gap-3 text-xs sm:grid-cols-2">
                {specEntries.map((entry) => (
                  <div
                    key={entry.label}
                    className="rounded-lg border border-slate-100 bg-slate-50/70 p-3"
                  >
                    <dt className="text-slate-500">{entry.label}</dt>
                    <dd className="mt-0.5 font-semibold text-slate-900">
                      {entry.value}
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </section>
        </div>

        <aside className="space-y-6">
          <section className="rounded-xl border border-slate-200 bg-white p-6 space-y-4">
            <h2 className="border-b border-slate-200 pb-2 text-sm font-semibold text-slate-900">
              Customer Pricing ({publicPricing.currencyCode})
            </h2>

            <dl className="space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <dt className="text-slate-600">Base Selling Price (ex-GST)</dt>
                <dd className="font-semibold text-slate-900">
                  {formatINRCurrency(publicPricing.sellingPriceInr)}
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-slate-600">Default Discount</dt>
                <dd className="font-medium text-slate-900">
                  {publicPricing.defaultDiscountPct}%
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-slate-600">Net Price (ex-GST)</dt>
                <dd className="font-medium text-slate-900">
                  {formatINRCurrency(publicPricing.discountedSellingPriceInr)}
                </dd>
              </div>
              <div className="flex items-center justify-between">
                <dt className="text-slate-600">
                  GST ({publicPricing.gstRatePct}%)
                </dt>
                <dd className="font-medium text-slate-900">
                  {formatINRCurrency(publicPricing.gstAmountInr)}
                </dd>
              </div>
              <div className="flex items-center justify-between border-t border-slate-100 pt-2.5">
                <dt className="font-semibold text-slate-900">
                  Customer Price (incl. GST)
                </dt>
                <dd className="text-sm font-semibold text-slate-900">
                  {formatINRCurrency(publicPricing.customerTotalInclGstInr)}
                </dd>
              </div>
              {publicPricing.minSellingPriceInr !== null ? (
                <div className="flex items-center justify-between border-t border-slate-100 pt-2">
                  <dt className="text-slate-500">Minimum Selling Floor</dt>
                  <dd className="font-medium text-slate-700">
                    {formatINRCurrency(publicPricing.minSellingPriceInr)}
                  </dd>
                </div>
              ) : null}
              {product.price_updated_at ? (
                <p className="pt-1 text-[11px] text-slate-400">
                  Last price update:{" "}
                  {formatDisplayDateTime(product.price_updated_at)}
                </p>
              ) : null}
            </dl>
          </section>

          {capabilities.canViewCost && costMetrics ? (
            <section className="rounded-xl border border-amber-200 bg-amber-50/40 p-6 space-y-4">
              <div className="border-b border-amber-200/70 pb-2">
                <h2 className="text-sm font-semibold text-slate-900">
                  Confidential Cost, Margin &amp; Markup
                </h2>
                <p className="mt-0.5 text-[11px] text-slate-600">
                  Visible strictly to Owner, Company Admin, Operations, and
                  Finance.
                </p>
              </div>

              <dl className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <dt className="text-slate-600">Purchase Cost (ex-GST)</dt>
                  <dd className="font-semibold text-slate-900">
                    {formatINRCurrency(costMetrics.purchaseCostInr)}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-slate-600">Gross Profit (List)</dt>
                  <dd className="font-semibold text-slate-900">
                    {formatINRCurrency(costMetrics.grossProfitInr)}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-slate-600">Gross Margin (% of Selling)</dt>
                  <dd className="font-semibold text-slate-900">
                    {costMetrics.grossMarginPct !== null
                      ? `${costMetrics.grossMarginPct.toFixed(2)}%`
                      : "—"}
                  </dd>
                </div>
                <div className="flex items-center justify-between">
                  <dt className="text-slate-600">Markup (% of Cost)</dt>
                  <dd className="font-semibold text-slate-900">
                    {costMetrics.markupPct !== null
                      ? `${costMetrics.markupPct.toFixed(2)}%`
                      : "—"}
                  </dd>
                </div>
                {publicPricing.defaultDiscountPct > 0 ? (
                  <div className="flex items-center justify-between border-t border-amber-200/70 pt-2">
                    <dt className="text-slate-600">
                      Net Profit After {publicPricing.defaultDiscountPct}% Disc.
                    </dt>
                    <dd className="font-semibold text-slate-900">
                      {formatINRCurrency(costMetrics.discountedGrossProfitInr)} (
                      {costMetrics.discountedGrossMarginPct !== null
                        ? `${costMetrics.discountedGrossMarginPct.toFixed(1)}%`
                        : "—"}
                      )
                    </dd>
                  </div>
                ) : null}
              </dl>

              {costMetrics.internalPricingNotes ? (
                <div className="border-t border-amber-200/70 pt-3 text-xs">
                  <p className="text-slate-500">Internal Pricing Notes</p>
                  <p className="mt-1 whitespace-pre-wrap text-slate-800">
                    {costMetrics.internalPricingNotes}
                  </p>
                </div>
              ) : null}
            </section>
          ) : null}
        </aside>
      </div>
    </WorkspaceShell>
  );
}
