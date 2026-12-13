import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { InventorySubNav } from "@/components/inventory/InventorySubNav";
import { WorkspaceShell } from "@/components/layout/WorkspaceShell";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { ONBOARDING_PATH } from "@/lib/auth/redirect";
import { requireAuthenticatedUser } from "@/lib/auth/session";
import {
  parseWarehouseListSearchParams,
  type RawSearchParamsRecord,
} from "@/lib/inventory/filters";
import { formatWarehouseType } from "@/lib/inventory/presentation";
import { listCompanyWarehouses } from "@/lib/inventory/queries";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission } from "@/lib/permissions";
import { WAREHOUSE_TYPES } from "@/schemas/inventory";

export const metadata: Metadata = {
  title: "Warehouses | Inventory | SWAFFY SOLAR OS",
  description:
    "Inspect active company warehouses, default storage hubs, site stores, addresses, and stocked SKU counts.",
};

interface WarehousesPageProps {
  searchParams: Promise<RawSearchParamsRecord>;
}

function formatLocationLine(params: {
  address: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
}): { primary: string; secondary: string | null } {
  const regionParts = [
    params.city,
    params.state,
    params.pinCode ? `PIN ${params.pinCode}` : null,
  ].filter(Boolean);

  if (params.address && regionParts.length > 0) {
    return {
      primary: params.address,
      secondary: regionParts.join(", "),
    };
  }
  if (params.address) {
    return { primary: params.address, secondary: null };
  }
  if (regionParts.length > 0) {
    return { primary: regionParts.join(", "), secondary: null };
  }
  return { primary: "Address not added", secondary: null };
}

export default async function WarehousesPage({
  searchParams,
}: WarehousesPageProps) {
  const user = await requireAuthenticatedUser("/inventory/warehouses");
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
          <Alert tone="info" title="Warehouse access restricted">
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
  const parsedParams = parseWarehouseListSearchParams(rawParams);
  const result = await listCompanyWarehouses(authContext, parsedParams);

  const query = typeof parsedParams.query === "string" ? parsedParams.query.trim() : "";
  const status = parsedParams.status ?? "active";
  const warehouseType = parsedParams.warehouseType ?? "all";
  const hasFilters = Boolean(
    query || status !== "active" || warehouseType !== "all"
  );

  return (
    <WorkspaceShell workspace={workspace} activeNav="inventory">
      <div className="space-y-6">
        <header className="flex flex-col gap-4 border-b border-[#E4E0D6] pb-5 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="swaffy-kicker">Storage Network</p>
            <h1 className="mt-1 text-2xl font-semibold tracking-tight text-[#1A1D1B]">
              Warehouses
            </h1>
            <p className="mt-1 text-sm text-[#6B706B]">
              Company depots, EPC site stores, and transit hubs with stocked SKU
              counts.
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
              href="/inventory/movements"
              className={buttonClasses({ variant: "outline", size: "sm" })}
            >
              Stock Movements
            </Link>
          </div>
        </header>

        <InventorySubNav activeTab="warehouses" />

        <form
          method="get"
          action="/inventory/warehouses"
          className="swaffy-surface grid gap-3 p-4 sm:grid-cols-4 sm:items-end"
        >
          <Input
            id="warehouses-search"
            name="q"
            label="Search"
            defaultValue={query}
            placeholder="Warehouse name, code, city, state..."
            className="sm:col-span-2"
          />
          <Select
            id="warehouses-status-filter"
            name="status"
            label="Status"
            defaultValue={status}
          >
            <option value="active">Active only</option>
            <option value="inactive">Inactive only</option>
            <option value="all">All statuses</option>
          </Select>
          <Select
            id="warehouses-type-filter"
            name="type"
            label="Warehouse Type"
            defaultValue={warehouseType}
          >
            <option value="all">All types</option>
            {WAREHOUSE_TYPES.map((t) => (
              <option key={t} value={t}>
                {formatWarehouseType(t)}
              </option>
            ))}
          </Select>
          <div className="flex flex-wrap items-center gap-2 sm:col-span-4">
            <button
              type="submit"
              className={buttonClasses({ variant: "primary", size: "sm" })}
            >
              Apply Filters
            </button>
            {hasFilters ? (
              <Link
                href="/inventory/warehouses"
                className={buttonClasses({ variant: "ghost", size: "sm" })}
              >
                Clear
              </Link>
            ) : null}
            <span className="ml-auto text-xs text-[#6B706B] tabular-nums">
              {result.totalCount}{" "}
              {result.totalCount === 1 ? "warehouse" : "warehouses"} (
              {result.activeCount} active · {result.inactiveCount} inactive)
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
            is ready locally and has not been deployed to this database yet.
          </Alert>
        ) : result.errorMessage ? (
          <div className="space-y-3">
            <Alert tone="error" title="Could not load warehouses">
              {result.errorMessage}
            </Alert>
            {hasFilters ? (
              <Link
                href="/inventory/warehouses"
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
                ? "No warehouses match these filters"
                : "No warehouses found for this workspace"}
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-sm text-[#6B706B]">
              {hasFilters
                ? "Try clearing your search or switching the active status and warehouse type filters."
                : "Your company default Main Warehouse is provisioned automatically when the inventory foundation is active."}
            </p>
            {hasFilters ? (
              <div className="mt-4">
                <Link
                  href="/inventory/warehouses"
                  className={buttonClasses({
                    variant: "secondary",
                    size: "sm",
                  })}
                >
                  Clear Filters
                </Link>
              </div>
            ) : null}
          </div>
        ) : (
          <div className="swaffy-surface overflow-x-auto">
            <table className="min-w-full divide-y divide-[#E4E0D6] text-left text-sm">
              <thead className="bg-[#F5F2EB] text-xs font-semibold uppercase tracking-wide text-[#6B706B]">
                <tr>
                  <th className="px-4 py-3">Warehouse &amp; Code</th>
                  <th className="px-4 py-3">Type</th>
                  <th className="px-4 py-3">Location</th>
                  <th className="px-4 py-3 text-right">Stocked Products</th>
                  <th className="px-4 py-3 text-right">Status</th>
                  <th className="px-4 py-3 text-right">Inspect</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E4E0D6] bg-white">
                {result.items.map((wh) => {
                  const location = formatLocationLine({
                    address: wh.address,
                    city: wh.city,
                    state: wh.state,
                    pinCode: wh.pinCode,
                  });
                  return (
                    <tr key={wh.id} className="transition hover:bg-[#FAF9F5]">
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold text-[#1A1D1B]">
                            {wh.name}
                          </span>
                          {wh.isDefault ? (
                            <span className="inline-flex items-center rounded-md border border-[#164E33]/25 bg-[#EAF4EE] px-2 py-0.5 text-[11px] font-medium text-[#14532D]">
                              Default
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 text-xs font-mono text-[#6B706B]">
                          {wh.code ?? "No code assigned"}
                        </p>
                      </td>
                      <td className="px-4 py-3.5 align-top">
                        <span className="inline-flex items-center rounded-md border border-[#DDD7CA] bg-[#F5F2EB] px-2 py-0.5 text-[11px] font-medium text-[#353A36]">
                          {formatWarehouseType(wh.warehouseType)}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 align-top">
                        <p className="max-w-sm text-sm text-[#1A1D1B]">
                          {location.primary}
                        </p>
                        {location.secondary ? (
                          <p className="mt-0.5 text-xs text-[#6B706B]">
                            {location.secondary}
                          </p>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 text-right align-top">
                        <p className="font-semibold text-[#1A1D1B] tabular-nums">
                          {wh.stockedProductCount}
                        </p>
                        <p className="text-[11px] text-[#6B706B] tabular-nums">
                          {wh.trackedBalanceCount} tracked{" "}
                          {wh.trackedBalanceCount === 1 ? "row" : "rows"}
                        </p>
                      </td>
                      <td className="px-4 py-3.5 text-right align-top">
                        <span
                          className={
                            wh.isActive
                              ? "inline-flex items-center rounded-md border border-[#164E33]/25 bg-[#EAF4EE] px-2 py-0.5 text-[11px] font-medium text-[#14532D]"
                              : "inline-flex items-center rounded-md border border-[#DDD7CA] bg-[#F5F2EB] px-2 py-0.5 text-[11px] font-medium text-[#6B706B]"
                          }
                        >
                          {wh.isActive ? "Active" : "Inactive"}
                        </span>
                      </td>
                      <td className="px-4 py-3.5 text-right align-top">
                        <div className="flex justify-end gap-2">
                          <Link
                            href={`/inventory?warehouseId=${encodeURIComponent(wh.id)}`}
                            className={buttonClasses({
                              variant: "outline",
                              size: "sm",
                            })}
                          >
                            Balances
                          </Link>
                          <Link
                            href={`/inventory/movements?warehouseId=${encodeURIComponent(wh.id)}`}
                            className={buttonClasses({
                              variant: "ghost",
                              size: "sm",
                            })}
                          >
                            Ledger
                          </Link>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </WorkspaceShell>
  );
}
