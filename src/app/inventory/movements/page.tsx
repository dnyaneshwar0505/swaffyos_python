import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { InventorySubNav } from "@/components/inventory/InventorySubNav";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { MovementDirectionBadge } from "@/components/ui/StatusBadge";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import {
  buildMovementFilterUrl,
  DEFAULT_MOVEMENT_PAGE_SIZE,
  parseMovementListSearchParams,
  type RawSearchParamsRecord,
} from "@/lib/inventory/filters";
import {
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
  formatMovementType,
} from "@/lib/inventory/presentation";
import { listCompanyInventoryMovements } from "@/lib/inventory/queries";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { formatDisplayDateTime } from "@/lib/utils/dates";
import { INVENTORY_MOVEMENT_TYPES } from "@/schemas/inventory";

export const metadata: Metadata = {
  title: "Stock Movements | Inventory | SWAFFY SOLAR OS",
  description:
    "Audit-ready ledger of stock receipts, warehouse transfers, project issues, returns, damage marks, and authorized movement costs.",
};

interface MovementsPageProps {
  searchParams: Promise<RawSearchParamsRecord>;
}

function formatReferenceLabel(
  referenceType: string | null,
  referenceId: string | null
): string {
  if (!referenceType && !referenceId) {
    return "—";
  }
  const typeLabel = referenceType
    ? referenceType.replace(/_/g, " ")
    : "Reference";
  if (!referenceId) {
    return typeLabel;
  }
  const shortId =
    referenceId.length > 12 ? `${referenceId.slice(0, 8)}…` : referenceId;
  return `${typeLabel} · ${shortId}`;
}

export default async function StockMovementsPage({
  searchParams,
}: MovementsPageProps) {
  const user = await requireAuthenticatedUser("/inventory/movements");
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
          <Alert tone="info" title="Stock movement ledger access restricted">
            Your workspace role ({workspace.membership.role}) does not include{" "}
            <code className="font-mono text-xs">inventory:read_balances</code>{" "}
            permissions.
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

  const rawParams = await searchParams;
  const parsedParams = parseMovementListSearchParams(rawParams);
  const result = await listCompanyInventoryMovements(authContext, parsedParams);

  const query = typeof parsedParams.query === "string" ? parsedParams.query.trim() : "";
  const selectedWarehouseId =
    typeof parsedParams.warehouseId === "string" ? parsedParams.warehouseId : "all";
  const selectedProductId =
    typeof parsedParams.productId === "string" ? parsedParams.productId : "all";
  const selectedProjectId =
    typeof parsedParams.projectId === "string" &&
    parsedParams.projectId.trim() !== "all"
      ? parsedParams.projectId.trim()
      : "";
  const selectedMovementType = parsedParams.movementType ?? "all";
  const dateFrom =
    typeof parsedParams.dateFrom === "string" ? parsedParams.dateFrom.trim() : "";
  const dateTo =
    typeof parsedParams.dateTo === "string" ? parsedParams.dateTo.trim() : "";

  const hasFilters = Boolean(
    query ||
      (selectedWarehouseId && selectedWarehouseId !== "all") ||
      (selectedProductId && selectedProductId !== "all") ||
      selectedProjectId ||
      selectedMovementType !== "all" ||
      dateFrom ||
      dateTo
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="inventory">
      <div className="space-y-6">
        <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="swaffy-kicker">Immutable Audit Ledger</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#1A1D1B]">
              Stock Movements
            </h1>
            <p className="mt-1 text-sm text-[#6B706B]">
              Append-only movement history across warehouses, projects,
              suppliers, and stock adjustments.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/inventory"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Stock Overview
            </Link>
            <Link
              href="/inventory/warehouses"
              className={buttonClasses({ variant: "outline", size: "sm" })}
            >
              Warehouses
            </Link>
          </div>
        </header>

        <InventorySubNav activeTab="movements" />

        <form
          method="get"
          action="/inventory/movements"
          className="swaffy-surface grid gap-3 p-4 sm:grid-cols-6 sm:items-end"
        >
          {selectedProjectId ? (
            <input type="hidden" name="projectId" value={selectedProjectId} />
          ) : null}
          {parsedParams.pageSize !== DEFAULT_MOVEMENT_PAGE_SIZE &&
          Number.isInteger(parsedParams.pageSize) ? (
            <input
              type="hidden"
              name="pageSize"
              value={String(parsedParams.pageSize)}
            />
          ) : null}
          <Input
            id="movements-search"
            name="q"
            label="Search"
            defaultValue={query}
            placeholder="Reason, reference, product or SKU..."
            className="sm:col-span-2"
          />
          <Select
            id="movements-warehouse-filter"
            name="warehouseId"
            label="Warehouse"
            defaultValue={selectedWarehouseId || "all"}
          >
            <option value="all">All warehouses</option>
            {result.warehouses.map((wh) => (
              <option key={wh.id} value={wh.id}>
                {wh.name}
                {wh.code ? ` (${wh.code})` : ""}
              </option>
            ))}
          </Select>
          <Select
            id="movements-product-filter"
            name="productId"
            label="Product"
            defaultValue={selectedProductId || "all"}
          >
            <option value="all">All products</option>
            {result.products.map((prod) => (
              <option key={prod.id} value={prod.id}>
                {prod.name}
                {prod.sku ? ` (${prod.sku})` : ""}
              </option>
            ))}
          </Select>
          <Select
            id="movements-type-filter"
            name="movementType"
            label="Movement Type"
            defaultValue={selectedMovementType}
            className="sm:col-span-2"
          >
            <option value="all">All movement types</option>
            {INVENTORY_MOVEMENT_TYPES.map((mt) => (
              <option key={mt} value={mt}>
                {formatMovementType(mt)}
              </option>
            ))}
          </Select>
          <Input
            id="movements-date-from"
            name="dateFrom"
            type="date"
            label="From Date"
            defaultValue={dateFrom}
          />
          <Input
            id="movements-date-to"
            name="dateTo"
            type="date"
            label="To Date"
            defaultValue={dateTo}
          />
          <div className="flex flex-wrap items-center gap-2 sm:col-span-4">
            <button
              type="submit"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Apply Filters
            </button>
            {hasFilters ? (
              <Link
                href="/inventory/movements"
                className={buttonClasses({ variant: "ghost", size: "sm" })}
              >
                Clear
              </Link>
            ) : null}
            <span className="ml-auto text-xs text-[#6B706B] tabular-nums">
              {result.totalCount}{" "}
              {result.totalCount === 1 ? "movement" : "movements"}
            </span>
          </div>
        </form>

        {result.migrationPending ? (
          <Alert
            tone="info"
            title="Inventory database foundation pending deployment"
          >
            Migration{" "}
            <code className="font-mono text-xs">
              20261211000018_inventory_foundation.sql
            </code>{" "}
            is staged locally and not yet deployed to this environment.
          </Alert>
        ) : result.errorMessage ? (
          <div className="space-y-3">
            <Alert tone="error" title="Could not load stock movements">
              {result.errorMessage}
            </Alert>
            {hasFilters || parsedParams.page !== 1 ? (
              <Link
                href="/inventory/movements"
                className={buttonClasses({ variant: "secondary", size: "sm" })}
              >
                Reset Search &amp; Filters
              </Link>
            ) : null}
          </div>
        ) : result.items.length === 0 ? (
          <div className="swaffy-surface border-dashed px-6 py-12 text-center">
            <h2 className="text-base font-semibold text-[#1A1D1B]">
              {hasFilters
                ? "No stock movements match these filters"
                : "No stock movements recorded yet"}
            </h2>
            <p className="mx-auto mt-1.5 max-w-lg text-sm text-[#6B706B]">
              {hasFilters
                ? "Try clearing your search query, product/warehouse selector, or date range."
                : "Receipts, transfers, project issues, and stock adjustments will appear in this audit ledger once posted."}
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              {hasFilters ? (
                <Link
                  href="/inventory/movements"
                  className={buttonClasses({
                    variant: "secondary",
                    size: "sm",
                  })}
                >
                  Clear Filters
                </Link>
              ) : null}
              <Link
                href="/inventory"
                className={buttonClasses({ variant: "primary", size: "sm" })}
              >
                Back to Stock Overview
              </Link>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="swaffy-surface overflow-x-auto">
              <table className="min-w-full divide-y divide-[#E4E0D6] text-left text-sm">
                <thead className="bg-[#F5F2EB] text-xs font-semibold uppercase tracking-wide text-[#6B706B]">
                  <tr>
                    <th className="px-4 py-3">Date &amp; Type</th>
                    <th className="px-4 py-3">Product</th>
                    <th className="px-4 py-3 text-right">Quantity</th>
                    <th className="px-4 py-3">Warehouse / Route</th>
                    <th className="px-4 py-3">Reference &amp; Reason</th>
                    {result.capabilities.canReadValuation ? (
                      <>
                        <th className="px-4 py-3 text-right">Unit Cost</th>
                        <th className="px-4 py-3 text-right">
                          Value Δ / Expense
                        </th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E4E0D6] bg-white">
                  {result.items.map((item) => {
                    const hasTransferRoute = Boolean(
                      item.sourceWarehouseName || item.destinationWarehouseName
                    );
                    const cost = item.costSnapshot;
                    return (
                      <tr
                        key={item.id}
                        className="transition hover:bg-[#FAF9F5]"
                      >
                        <td className="px-4 py-3.5 align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <MovementDirectionBadge
                              direction={item.direction}
                            />
                            <span className="font-medium text-[#1A1D1B]">
                              {formatMovementType(item.movementType)}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-[#6B706B] tabular-nums">
                            {formatDisplayDateTime(item.createdAt)}
                          </p>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <p className="font-medium text-[#1A1D1B]">
                            {item.productName}
                          </p>
                          {item.sku ? (
                            <p className="mt-0.5 text-[11px] font-mono text-[#6B706B]">
                              {item.sku}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3.5 text-right align-top font-semibold tabular-nums text-[#1A1D1B]">
                          {item.direction === "out"
                            ? "−"
                            : item.direction === "in"
                              ? "+"
                              : ""}
                          {formatInventoryQuantity(
                            item.quantity,
                            item.unitOfMeasure
                          )}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <p className="font-medium text-[#1A1D1B]">
                            {item.warehouseName}
                            {item.warehouseCode ? (
                              <span className="ml-1 text-xs font-mono text-[#6B706B]">
                                ({item.warehouseCode})
                              </span>
                            ) : null}
                          </p>
                          {hasTransferRoute ? (
                            <p className="mt-0.5 text-xs text-[#6B706B]">
                              {item.sourceWarehouseName ?? "—"} →{" "}
                              {item.destinationWarehouseName ?? "—"}
                            </p>
                          ) : null}
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          {item.projectId && item.projectNumber ? (
                            <Link
                              href={`/projects/${encodeURIComponent(item.projectId)}`}
                              className="text-xs font-semibold text-[#164E33] hover:underline"
                            >
                              {item.projectNumber}
                              {item.projectName ? ` · ${item.projectName}` : ""}
                            </Link>
                          ) : (
                            <p className="text-xs font-medium text-[#353A36]">
                              {formatReferenceLabel(
                                item.referenceType,
                                item.referenceId
                              )}
                            </p>
                          )}
                          {item.reason ? (
                            <p className="mt-0.5 max-w-xs text-xs text-[#1A1D1B]">
                              {item.reason}
                            </p>
                          ) : null}
                          {item.notes ? (
                            <p className="mt-0.5 max-w-xs truncate text-[11px] text-[#6B706B]">
                              {item.notes}
                            </p>
                          ) : null}
                        </td>
                        {result.capabilities.canReadValuation ? (
                          <>
                            <td className="px-4 py-3.5 text-right align-top tabular-nums text-[#353A36]">
                              {cost
                                ? formatInventoryUnitCost(cost.unitCostInr)
                                : "—"}
                            </td>
                            <td className="px-4 py-3.5 text-right align-top tabular-nums">
                              {cost ? (
                                <div className="space-y-0.5">
                                  <p className="font-medium text-[#1A1D1B]">
                                    {cost.usableValueDeltaInr > 0 ? "+" : ""}
                                    {formatInventoryCurrency(
                                      cost.usableValueDeltaInr
                                    )}
                                  </p>
                                  {cost.writeoffExpenseInr > 0 ? (
                                    <p className="text-[11px] text-[#881337]">
                                      Write-off:{" "}
                                      {formatInventoryCurrency(
                                        cost.writeoffExpenseInr
                                      )}
                                    </p>
                                  ) : cost.impairmentLossInr > 0 ? (
                                    <p className="text-[11px] text-[#8A4B08]">
                                      Impairment:{" "}
                                      {formatInventoryCurrency(
                                        cost.impairmentLossInr
                                      )}
                                    </p>
                                  ) : null}
                                </div>
                              ) : (
                                <span className="text-[#6B706B]">—</span>
                              )}
                            </td>
                          </>
                        ) : null}
                      </tr>
                    );
                  })}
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
                      href={buildMovementFilterUrl({
                        q: query,
                        warehouseId: selectedWarehouseId,
                        productId: selectedProductId,
                        projectId: selectedProjectId,
                        movementType: selectedMovementType,
                        dateFrom,
                        dateTo,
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
                      href={buildMovementFilterUrl({
                        q: query,
                        warehouseId: selectedWarehouseId,
                        productId: selectedProductId,
                        projectId: selectedProjectId,
                        movementType: selectedMovementType,
                        dateFrom,
                        dateTo,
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
      </div>
    </WorkspaceShell>
  );
}
