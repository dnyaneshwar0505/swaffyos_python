import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { InventorySubNav } from "@/components/inventory/InventorySubNav";
import { StockOperationsPanel } from "@/components/inventory/StockOperationsPanel";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { StockHealthBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import {
  buildInventoryFilterUrl,
  DEFAULT_INVENTORY_PAGE_SIZE,
  parseInventoryDashboardSearchParams,
  type RawSearchParamsRecord,
} from "@/lib/inventory/filters";
import {
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
} from "@/lib/inventory/presentation";
import {
  getInventoryDashboardData,
  getStockOperationsContext,
} from "@/lib/inventory/queries";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasAnyPermission, hasPermission } from "@/lib/permissions";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import { STOCK_HEALTH_FILTERS } from "@/schemas/inventory";
import { PRODUCT_CATEGORIES, PRODUCT_CATEGORY_LABELS } from "@/schemas/products";

export const metadata: Metadata = {
  title: "Inventory | SWAFFY SOLAR OS",
  description:
    "Monitor warehouse balances, product-wise stock availability, low-stock thresholds, and authorized inventory valuations.",
};

interface InventoryPageProps {
  searchParams: Promise<RawSearchParamsRecord>;
}

const HEALTH_FILTER_LABELS: Record<
  (typeof STOCK_HEALTH_FILTERS)[number],
  string
> = {
  all: "All stock states",
  in_stock: "In Stock",
  low_stock: "Low Stock",
  out_of_stock: "Out of Stock",
  has_damaged: "Has Damaged Stock",
};

export default async function InventoryPage({
  searchParams,
}: InventoryPageProps) {
  const user = await requireAuthenticatedUser("/inventory");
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
  const canReadBalances = hasPermission(
    authContext.role,
    "inventory:read_balances"
  );

  if (!canReadBalances) {
    return (
      <WorkspaceShell workspace={workspace} activeNav="inventory">
        <div className="space-y-4">
          <Alert tone="info" title="Inventory workspace access restricted">
            Your workspace role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">inventory:read_balances</code>{" "}
            permissions. Project managers view project material availability from
            individual project records.
          </Alert>
          <Link
            href="/workspace"
            className={buttonClasses({ variant: "secondary", size: "sm" })}
          >
            Back to dashboard
          </Link>
        </div>
      </WorkspaceShell>
    );
  }

  const canManageStockOps = hasAnyPermission(authContext.role, [
    "inventory:manage_reorder_levels",
    "inventory:manage_financial_stock",
  ]);

  const rawParams = await searchParams;
  const parsedParams = parseInventoryDashboardSearchParams(rawParams);
  const [result, stockOpsContext] = await Promise.all([
    getInventoryDashboardData(authContext, parsedParams),
    canManageStockOps
      ? getStockOperationsContext(authContext)
      : Promise.resolve(null),
  ]);

  const query = typeof parsedParams.query === "string" ? parsedParams.query.trim() : "";
  const selectedWarehouseId =
    typeof parsedParams.warehouseId === "string" ? parsedParams.warehouseId : "all";
  const selectedCategory = parsedParams.category ?? "all";
  const selectedHealth = parsedParams.health ?? "all";
  const hasFilters = Boolean(
    query ||
      (selectedWarehouseId && selectedWarehouseId !== "all") ||
      selectedCategory !== "all" ||
      selectedHealth !== "all"
  );

  const { metrics, capabilities, valuationSummary } = result;

  return (
    <WorkspaceShell workspace={workspace} activeNav="inventory">
      <div className="space-y-6">
        <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="swaffy-kicker">Warehouse &amp; Stock Control</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#1A1D1B]">
              Inventory Overview
            </h1>
            <p className="mt-1 text-sm text-[#6B706B]">
              Real-time product availability, warehouse reservations, and stock
              health across active company depots.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/inventory/warehouses"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              View Warehouses ({metrics.activeWarehouseCount})
            </Link>
            <Link
              href="/inventory/movements"
              className={buttonClasses({ variant: "outline", size: "sm" })}
            >
              Stock Movements
            </Link>
          </div>
        </header>

        <InventorySubNav activeTab="overview" />

        {result.migrationPending ? (
          <Alert
            tone="info"
            title="Inventory database foundation pending deployment"
          >
            Migration{" "}
            <code className="font-mono text-xs">
              20261211000018_inventory_foundation.sql
            </code>{" "}
            is ready locally and has not been applied to this Supabase
            environment yet. Apply it before tracking warehouse balances or
            movements.
          </Alert>
        ) : result.errorMessage ? (
          <div className="space-y-3">
            <Alert tone="error" title="Could not load inventory balances">
              {result.errorMessage}
            </Alert>
            {hasFilters || parsedParams.page !== 1 ? (
              <Link
                href="/inventory"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Reset Search &amp; Filters
              </Link>
            ) : null}
          </div>
        ) : (
          <>
            {/* Primary Operational KPIs */}
            <section
              aria-label="Inventory operational summary"
              className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4"
            >
              <div className="swaffy-surface p-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
                  Tracked Stock Rows
                </p>
                <p className="mt-2 text-2xl font-semibold text-[#1A1D1B] tabular-nums">
                  {metrics.trackedStockRowsCount}
                </p>
                <p className="mt-1 text-xs text-[#6B706B] tabular-nums">
                  Across {metrics.trackedProductCount}{" "}
                  {metrics.trackedProductCount === 1 ? "product" : "products"} ·{" "}
                  {metrics.activeWarehouseCount} active{" "}
                  {metrics.activeWarehouseCount === 1
                    ? "warehouse"
                    : "warehouses"}
                </p>
              </div>

              <div className="swaffy-surface p-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
                  On-Hand &amp; Reserved
                </p>
                <p className="mt-2 text-2xl font-semibold text-[#1A1D1B] tabular-nums">
                  {formatInventoryQuantity(metrics.totalOnHandQty)}
                </p>
                <p className="mt-1 text-xs text-[#6B706B] tabular-nums">
                  {formatInventoryQuantity(metrics.totalReservedQty)} reserved
                  for allocation
                </p>
              </div>

              <div className="swaffy-surface p-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
                  Available to Allocate
                </p>
                <p className="mt-2 text-2xl font-semibold text-[#164E33] tabular-nums">
                  {formatInventoryQuantity(metrics.totalAvailableQty)}
                </p>
                <p className="mt-1 text-xs text-[#6B706B] tabular-nums">
                  Net usable stock after warehouse reservations
                </p>
              </div>

              <div className="swaffy-surface p-5">
                <p className="text-xs font-semibold uppercase tracking-wider text-[#6B706B]">
                  Alerts &amp; Quarantined
                </p>
                <p className="mt-2 text-2xl font-semibold text-[#1A1D1B] tabular-nums">
                  {metrics.lowStockRowCount + metrics.outOfStockRowCount}
                </p>
                <p className="mt-1 text-xs text-[#6B706B] tabular-nums">
                  {metrics.lowStockRowCount} low · {metrics.outOfStockRowCount}{" "}
                  out · {formatInventoryQuantity(metrics.totalDamagedQty)}{" "}
                  damaged
                </p>
              </div>
            </section>

            {/* Confidential Financial Valuation — strictly gated by inventory:read_valuation */}
            {capabilities.canReadValuation && valuationSummary !== null ? (
              <section
                aria-label="Confidential inventory valuation"
                className="swaffy-surface-warm p-5"
              >
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-[#164E33]">
                      Authorized Inventory Valuation (INR)
                    </p>
                    <p className="text-xs text-[#6B706B]">
                      Visible only to roles with inventory valuation access.
                    </p>
                  </div>
                  <span className="text-xs text-[#6B706B] tabular-nums">
                    {valuationSummary.valuedRowCount} valued balance{" "}
                    {valuationSummary.valuedRowCount === 1 ? "row" : "rows"}
                  </span>
                </div>
                <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                  <div className="rounded-lg border border-[#E4E0D6] bg-white p-3.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[#6B706B]">
                      Usable Stock Value
                    </p>
                    <p className="mt-1 text-lg font-semibold text-[#1A1D1B] tabular-nums">
                      {formatInventoryCurrency(
                        valuationSummary.totalUsableValueInr
                      )}
                    </p>
                  </div>
                  <div className="rounded-lg border border-[#E4E0D6] bg-white p-3.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[#6B706B]">
                      Damaged Cost Basis
                    </p>
                    <p className="mt-1 text-lg font-semibold text-[#8A4B08] tabular-nums">
                      {formatInventoryCurrency(
                        valuationSummary.totalDamagedCostBasisInr
                      )}
                    </p>
                  </div>
                  <div className="rounded-lg border border-[#E4E0D6] bg-white p-3.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[#6B706B]">
                      Cumulative Impairments
                    </p>
                    <p className="mt-1 text-lg font-semibold text-[#1A1D1B] tabular-nums">
                      {formatInventoryCurrency(
                        valuationSummary.totalCumulativeImpairmentInr
                      )}
                    </p>
                  </div>
                  <div className="rounded-lg border border-[#E4E0D6] bg-white p-3.5">
                    <p className="text-[11px] font-medium uppercase tracking-wide text-[#6B706B]">
                      Cumulative Write-Offs
                    </p>
                    <p className="mt-1 text-lg font-semibold text-[#1A1D1B] tabular-nums">
                      {formatInventoryCurrency(
                        valuationSummary.totalCumulativeWriteoffInr
                      )}
                    </p>
                  </div>
                </div>
              </section>
            ) : null}

            {/* Basic Stock Operations — strictly visible only for permitted roles */}
            {stockOpsContext ? (
              <StockOperationsPanel context={stockOpsContext} />
            ) : null}

            {/* Search & Filter Toolbar */}
            <form
              method="get"
              action="/inventory"
              className="swaffy-surface grid gap-3 p-4 sm:grid-cols-5 sm:items-end"
            >
              {parsedParams.pageSize !== DEFAULT_INVENTORY_PAGE_SIZE &&
              Number.isInteger(parsedParams.pageSize) ? (
                <input
                  type="hidden"
                  name="pageSize"
                  value={String(parsedParams.pageSize)}
                />
              ) : null}
              <Input
                id="inventory-search"
                name="q"
                label="Search"
                defaultValue={query}
                placeholder="Product, SKU (e.g. MONO_550), warehouse..."
                className="sm:col-span-2"
              />
              <Select
                id="inventory-warehouse-filter"
                name="warehouseId"
                label="Warehouse"
                defaultValue={selectedWarehouseId || "all"}
              >
                <option value="all">All warehouses</option>
                {result.warehouses.map((wh) => (
                  <option key={wh.id} value={wh.id}>
                    {wh.name}
                    {wh.code ? ` (${wh.code})` : ""}
                    {!wh.isActive ? " [Inactive]" : ""}
                  </option>
                ))}
              </Select>
              <Select
                id="inventory-category-filter"
                name="category"
                label="Category"
                defaultValue={selectedCategory}
              >
                <option value="all">All categories</option>
                {PRODUCT_CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {PRODUCT_CATEGORY_LABELS[cat]}
                  </option>
                ))}
              </Select>
              <Select
                id="inventory-health-filter"
                name="health"
                label="Stock Health"
                defaultValue={selectedHealth}
              >
                {STOCK_HEALTH_FILTERS.map((healthKey) => (
                  <option key={healthKey} value={healthKey}>
                    {HEALTH_FILTER_LABELS[healthKey]}
                  </option>
                ))}
              </Select>
              <div className="flex flex-wrap items-center gap-2 sm:col-span-5">
                <button
                  type="submit"
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Apply Filters
                </button>
                {hasFilters ? (
                  <Link
                    href="/inventory"
                    className={buttonClasses({ variant: "ghost", size: "sm" })}
                  >
                    Clear
                  </Link>
                ) : null}
                <span className="ml-auto text-xs text-[#6B706B] tabular-nums">
                  {result.totalProductCount}{" "}
                  {result.totalProductCount === 1 ? "product" : "products"} shown
                </span>
              </div>
            </form>

            {/* Product-Wise Stock Aggregation */}
            {result.productSummaries.length === 0 ? (
              <div className="swaffy-surface border-dashed px-6 py-12 text-center">
                <h2 className="text-base font-semibold text-[#1A1D1B]">
                  {hasFilters
                    ? "No stock balances match these filters"
                    : "No inventory balances recorded yet"}
                </h2>
                <p className="mx-auto mt-1.5 max-w-lg text-sm text-[#6B706B]">
                  {hasFilters
                    ? "Try clearing your search query or adjusting the warehouse, category, and stock health filters."
                    : "Warehouse balances appear here automatically once opening stock or goods receipts are posted to your active warehouses."}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {hasFilters ? (
                    <Link
                      href="/inventory"
                      className={buttonClasses({
                        variant: "secondary",
                        size: "sm",
                      })}
                    >
                      Clear Filters
                    </Link>
                  ) : null}
                  <Link
                    href="/inventory/warehouses"
                    className={buttonClasses({
                      variant: "primary",
                      size: "sm",
                    })}
                  >
                    Inspect Warehouses
                  </Link>
                  <Link
                    href="/inventory/movements"
                    className={buttonClasses({
                      variant: "outline",
                      size: "sm",
                    })}
                  >
                    View Stock Movements
                  </Link>
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="swaffy-surface overflow-x-auto">
                  <div className="flex items-center justify-between border-b border-[#E4E0D6] px-4 py-3">
                    <div>
                      <h2 className="text-sm font-semibold text-[#1A1D1B]">
                        Product-Wise Stock Aggregation
                      </h2>
                      <p className="text-xs text-[#6B706B]">
                        Consolidated across active and inactive balance rows
                        without double counting.
                      </p>
                    </div>
                  </div>
                  <table className="min-w-full divide-y divide-[#E4E0D6] text-left text-sm">
                    <thead className="bg-[#F5F2EB] text-xs font-semibold uppercase tracking-wide text-[#6B706B]">
                      <tr>
                        <th className="px-4 py-3">Product</th>
                        <th className="px-4 py-3 text-right">Warehouses</th>
                        <th className="px-4 py-3 text-right">On Hand</th>
                        <th className="px-4 py-3 text-right">Reserved</th>
                        <th className="px-4 py-3 text-right">Available</th>
                        <th className="px-4 py-3 text-right">Damaged</th>
                        {capabilities.canReadValuation ? (
                          <>
                            <th className="px-4 py-3 text-right">Avg Cost</th>
                            <th className="px-4 py-3 text-right">
                              Usable Value
                            </th>
                          </>
                        ) : null}
                        <th className="px-4 py-3 text-right">Health</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E4E0D6] bg-white">
                      {result.productSummaries.map((item) => (
                        <tr
                          key={item.companyProductId}
                          className="transition hover:bg-[#FAF9F5]"
                        >
                          <td className="px-4 py-3.5 align-top">
                            <Link
                              href={buildMovementUrlForProduct(
                                item.companyProductId
                              )}
                              className="font-semibold text-[#164E33] hover:underline"
                            >
                              {item.productName}
                            </Link>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-[#6B706B]">
                              {item.sku ? (
                                <span className="rounded bg-[#F5F2EB] px-1.5 py-0.5 font-mono text-[#353A36]">
                                  {item.sku}
                                </span>
                              ) : null}
                              <span>
                                {PRODUCT_CATEGORY_LABELS[item.category]}
                              </span>
                              {item.brand ? <span>· {item.brand}</span> : null}
                            </div>
                          </td>
                          <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#353A36]">
                            {item.warehouseCount}
                          </td>
                          <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#1A1D1B]">
                            {formatInventoryQuantity(
                              item.totalOnHandQty,
                              item.unitOfMeasure
                            )}
                          </td>
                          <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#6B706B]">
                            {formatInventoryQuantity(
                              item.totalReservedQty,
                              item.unitOfMeasure
                            )}
                          </td>
                          <td className="px-4 py-3.5 text-right align-top font-semibold tabular-nums text-[#164E33]">
                            {formatInventoryQuantity(
                              item.totalAvailableQty,
                              item.unitOfMeasure
                            )}
                          </td>
                          <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#353A36]">
                            {item.totalDamagedQty > 0 ? (
                              <span className="font-medium text-[#8A4B08]">
                                {formatInventoryQuantity(
                                  item.totalDamagedQty,
                                  item.unitOfMeasure
                                )}
                              </span>
                            ) : (
                              <span className="text-[#6B706B]">0</span>
                            )}
                          </td>
                          {capabilities.canReadValuation ? (
                            <>
                              <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#353A36]">
                                {item.avgUnitCostInr !== null
                                  ? formatInventoryUnitCost(item.avgUnitCostInr)
                                  : "—"}
                              </td>
                              <td className="px-4 py-3.5 text-right align-top font-medium tabular-nums text-[#1A1D1B]">
                                {item.totalUsableValueInr !== null
                                  ? formatInventoryCurrency(
                                      item.totalUsableValueInr
                                    )
                                  : "—"}
                              </td>
                            </>
                          ) : null}
                          <td className="px-4 py-3.5 text-right align-top">
                            <StockHealthBadge status={item.healthStatus} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {result.totalPages > 1 ? (
                  <div className="flex items-center justify-between text-xs text-[#6B706B]">
                    <span>
                      Page {result.page} of {result.totalPages}
                    </span>
                    <div className="flex items-center gap-2">
                      {result.page > 1 ? (
                        <Link
                          href={buildInventoryFilterUrl({
                            q: query,
                            warehouseId: selectedWarehouseId,
                            category: selectedCategory,
                            health: selectedHealth,
                            page: result.page - 1,
                            pageSize: result.pageSize,
                          })}
                          className={buttonClasses({
                            variant: "secondary",
                            size: "sm",
                          })}
                        >
                          Previous
                        </Link>
                      ) : null}
                      {result.page < result.totalPages ? (
                        <Link
                          href={buildInventoryFilterUrl({
                            q: query,
                            warehouseId: selectedWarehouseId,
                            category: selectedCategory,
                            health: selectedHealth,
                            page: result.page + 1,
                            pageSize: result.pageSize,
                          })}
                          className={buttonClasses({
                            variant: "secondary",
                            size: "sm",
                          })}
                        >
                          Next
                        </Link>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
            )}

            {/* Warehouse-Level Low Stock, Out-of-Stock & Damaged Watchlist */}
            {result.attentionRows.length > 0 ? (
              <section
                aria-label="Warehouse stock attention rows"
                className="swaffy-surface overflow-x-auto"
              >
                <div className="border-b border-[#E4E0D6] px-4 py-3">
                  <h2 className="text-sm font-semibold text-[#1A1D1B]">
                    Warehouse Attention Watchlist
                  </h2>
                  <p className="text-xs text-[#6B706B]">
                    Warehouse and SKU rows currently at or below reorder
                    thresholds, out of stock, or carrying damaged units.
                  </p>
                </div>
                <table className="min-w-full divide-y divide-[#E4E0D6] text-left text-sm">
                  <thead className="bg-[#F5F2EB] text-xs font-semibold uppercase tracking-wide text-[#6B706B]">
                    <tr>
                      <th className="px-4 py-2.5">Warehouse</th>
                      <th className="px-4 py-2.5">Product</th>
                      <th className="px-4 py-2.5 text-right">Available</th>
                      <th className="px-4 py-2.5 text-right">Reorder At</th>
                      <th className="px-4 py-2.5 text-right">Damaged</th>
                      <th className="px-4 py-2.5">Last Movement</th>
                      <th className="px-4 py-2.5 text-right">Health</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E4E0D6] bg-white">
                    {result.attentionRows.map((row) => (
                      <tr
                        key={row.balanceId}
                        className="transition hover:bg-[#FAF9F5]"
                      >
                        <td className="px-4 py-3 align-top">
                          <p className="font-medium text-[#1A1D1B]">
                            {row.warehouseName}
                          </p>
                          {row.warehouseCode ? (
                            <p className="text-[11px] font-mono text-[#6B706B]">
                              {row.warehouseCode}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 align-top">
                          <Link
                            href={`/inventory/movements?warehouseId=${row.warehouseId}&productId=${row.companyProductId}`}
                            className="font-medium text-[#164E33] hover:underline"
                          >
                            {row.productName}
                          </Link>
                          {row.sku ? (
                            <p className="text-[11px] font-mono text-[#6B706B]">
                              {row.sku}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums text-[#1A1D1B]">
                          {formatInventoryQuantity(
                            row.availableQty,
                            row.unitOfMeasure
                          )}
                          {row.hasReservationOverflow ? (
                            <p className="text-[11px] font-medium text-[#881337]">
                              Reserved exceeds on-hand
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums text-[#6B706B]">
                          {row.reorderLevel !== null
                            ? formatInventoryQuantity(
                                row.reorderLevel,
                                row.unitOfMeasure
                              )
                            : "—"}
                        </td>
                        <td className="px-4 py-3 text-right align-top tabular-nums text-[#353A36]">
                          {row.damagedQty > 0
                            ? formatInventoryQuantity(
                                row.damagedQty,
                                row.unitOfMeasure
                              )
                            : "0"}
                        </td>
                        <td className="px-4 py-3 align-top text-xs text-[#6B706B]">
                          {formatDisplayDateTime(row.lastMovementAt)}
                        </td>
                        <td className="px-4 py-3 text-right align-top">
                          <StockHealthBadge status={row.healthStatus} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            ) : null}
          </>
        )}
      </div>
    </WorkspaceShell>
  );
}

function buildMovementUrlForProduct(companyProductId: string): string {
  return `/inventory/movements?productId=${encodeURIComponent(companyProductId)}`;
}
