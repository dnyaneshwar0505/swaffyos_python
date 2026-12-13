import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { hasPermission } from "@/lib/permissions";
import {
  requireActiveWorkspacePermission,
  requireAnyActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import {
  classifyInventoryDbError,
  isInventoryMigrationPendingError,
} from "@/lib/inventory/errors";
import {
  aggregateWarehouseQuantities,
  classifyStockHealth,
  computeAvailableQuantity,
  computeAvgUnitCostInr,
  getMovementDirection,
  hasDamagedStock,
  milliUnitsToNumber,
  qtyToMilliUnits,
  sumInventoryCurrencyInr,
  type MovementDirection,
  type StockHealthStatus,
} from "@/lib/inventory/presentation";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  buildInventoryIlikeOrFilter,
  inventoryFilterSchema,
  movementFilterSchema,
  warehouseFilterSchema,
  warehouseIdSchema,
  type InventoryFilterInput,
  type MovementFilterInput,
  type WarehouseFilterInput,
} from "@/schemas/inventory";
import { z } from "zod";
import type {
  Database,
  InventoryMovementType,
  ProductCategory,
  ProductType,
  ProductUnitOfMeasure,
  Tables,
  WarehouseType,
} from "@/types/database";

const INVENTORY_QUERY_BATCH_SIZE = 1000;
const INVENTORY_QUERY_MAX_BATCHES = 100;
const INVENTORY_IN_CHUNK_SIZE = 100;
const MOVEMENT_PRODUCT_OR_INLINE_LIMIT = 40;

interface InventoryDbQueryError {
  message?: string;
  code?: string;
}

async function fetchAllTenantRowsInBatches<TRow>(
  fetchBatch: (
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown; error: InventoryDbQueryError | null }>
): Promise<{ rows: TRow[]; error: InventoryDbQueryError | null }> {
  const rows: TRow[] = [];
  let batchIndex = 0;

  while (batchIndex < INVENTORY_QUERY_MAX_BATCHES) {
    const from = batchIndex * INVENTORY_QUERY_BATCH_SIZE;
    const to = from + INVENTORY_QUERY_BATCH_SIZE - 1;
    const { data, error } = await fetchBatch(from, to);

    if (error) {
      return { rows: [], error };
    }

    const batch = (data ?? []) as TRow[];
    rows.push(...batch);

    if (batch.length < INVENTORY_QUERY_BATCH_SIZE) {
      return { rows, error: null };
    }

    batchIndex += 1;
  }

  return {
    rows: [],
    error: {
      message:
        "Inventory dataset exceeded the maximum batch pagination safety limit.",
    },
  };
}

function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export interface InventoryQueryDeps {
  supabase?: SupabaseClient<Database>;
}

export interface InventoryCapabilities {
  canReadBalances: boolean;
  canReadValuation: boolean;
  canManageWarehouses: boolean;
  canManageValuation: boolean;
  canManageReorderLevels: boolean;
  canManageFinancialStock: boolean;
  canManageTransfers: boolean;
  canManageDamage: boolean;
}

export interface InventoryWarehouseOption {
  id: string;
  name: string;
  code: string | null;
  warehouseType: WarehouseType;
  isDefault: boolean;
  isActive: boolean;
}

export interface WarehouseListItemView {
  id: string;
  companyId: string;
  name: string;
  code: string | null;
  warehouseType: WarehouseType;
  address: string | null;
  city: string | null;
  state: string | null;
  pinCode: string | null;
  isDefault: boolean;
  isActive: boolean;
  stockedProductCount: number;
  trackedBalanceCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface WarehouseListResult {
  items: WarehouseListItemView[];
  totalCount: number;
  activeCount: number;
  inactiveCount: number;
  migrationPending: boolean;
  errorMessage: string | null;
  capabilities: InventoryCapabilities;
}

export interface InventoryBalanceRowView {
  balanceId: string;
  warehouseId: string;
  warehouseName: string;
  warehouseCode: string | null;
  warehouseType: WarehouseType;
  warehouseIsActive: boolean;
  companyProductId: string;
  productName: string;
  sku: string | null;
  category: ProductCategory;
  brand: string | null;
  modelNumber: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  onHandQty: number;
  reservedQty: number;
  availableQty: number;
  damagedQty: number;
  reorderLevel: number | null;
  hasReservationOverflow: boolean;
  healthStatus: StockHealthStatus;
  hasDamaged: boolean;
  lastMovementAt: string | null;
  /** Confidential valuation fields; strictly `null` without `inventory:read_valuation`. */
  usableValueInr: number | null;
  avgUnitCostInr: number | null;
  damagedCostBasisInr: number | null;
}

export interface ProductStockSummaryView {
  companyProductId: string;
  productName: string;
  sku: string | null;
  category: ProductCategory;
  productType: ProductType;
  brand: string | null;
  modelNumber: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  isArchived: boolean;
  warehouseCount: number;
  totalOnHandQty: number;
  totalReservedQty: number;
  totalAvailableQty: number;
  totalDamagedQty: number;
  lowStockWarehouseCount: number;
  outOfStockWarehouseCount: number;
  damagedWarehouseCount: number;
  reservationOverflowWarehouseCount: number;
  healthStatus: StockHealthStatus;
  /** Confidential valuation fields; strictly `null` without `inventory:read_valuation`. */
  totalUsableValueInr: number | null;
  avgUnitCostInr: number | null;
  totalDamagedCostBasisInr: number | null;
}

export interface InventoryValuationSummary {
  totalUsableValueInr: number;
  totalDamagedCostBasisInr: number;
  totalCumulativeWriteoffInr: number;
  totalCumulativeImpairmentInr: number;
  valuedRowCount: number;
}

export interface InventoryDashboardMetrics {
  trackedStockRowsCount: number;
  trackedProductCount: number;
  activeWarehouseCount: number;
  totalOnHandQty: number;
  totalReservedQty: number;
  totalAvailableQty: number;
  totalDamagedQty: number;
  lowStockRowCount: number;
  outOfStockRowCount: number;
  damagedRowCount: number;
  reservationOverflowRowCount: number;
}

export interface InventoryDashboardResult {
  metrics: InventoryDashboardMetrics;
  /** Strictly `null` when caller lacks `inventory:read_valuation` or when migration/error prevents load. */
  valuationSummary: InventoryValuationSummary | null;
  productSummaries: ProductStockSummaryView[];
  attentionRows: InventoryBalanceRowView[];
  warehouses: InventoryWarehouseOption[];
  totalProductCount: number;
  totalPages: number;
  page: number;
  pageSize: number;
  migrationPending: boolean;
  errorMessage: string | null;
  capabilities: InventoryCapabilities;
}

export interface InventoryMovementCostView {
  unitCostInr: number;
  usableValueBeforeInr: number;
  usableValueAfterInr: number;
  usableValueDeltaInr: number;
  damagedBasisDeltaInr: number;
  writeoffExpenseInr: number;
  impairmentLossInr: number;
  currencyCode: string;
}

export interface InventoryMovementItemView {
  id: string;
  companyProductId: string;
  productName: string;
  sku: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  warehouseId: string;
  warehouseName: string;
  warehouseCode: string | null;
  sourceWarehouseId: string | null;
  sourceWarehouseName: string | null;
  destinationWarehouseId: string | null;
  destinationWarehouseName: string | null;
  movementType: InventoryMovementType;
  direction: MovementDirection;
  quantity: number;
  projectId: string | null;
  projectNumber: string | null;
  projectName: string | null;
  referenceType: string | null;
  referenceId: string | null;
  reason: string | null;
  notes: string | null;
  createdAt: string;
  /** Strictly `null` whenever caller lacks `inventory:read_valuation` or cost row does not apply. */
  costSnapshot: InventoryMovementCostView | null;
}

export interface MovementListResult {
  items: InventoryMovementItemView[];
  warehouses: InventoryWarehouseOption[];
  products: Array<{ id: string; name: string; sku: string | null }>;
  totalCount: number;
  totalPages: number;
  page: number;
  pageSize: number;
  migrationPending: boolean;
  errorMessage: string | null;
  capabilities: InventoryCapabilities;
}

export interface StockOperationProductOption {
  id: string;
  name: string;
  sku: string | null;
  category: ProductCategory;
  productType: ProductType;
  brand: string | null;
  modelNumber: string | null;
  unitOfMeasure: ProductUnitOfMeasure;
  isArchived: boolean;
  isSerialTracked: boolean;
}

export interface StockOperationBalanceEntry {
  balanceId: string;
  warehouseId: string;
  companyProductId: string;
  onHandQty: number;
  reservedQty: number;
  availableQty: number;
  damagedQty: number;
  reorderLevel: number | null;
  hasBalanceRecord: true;
  hasReservationOverflow: boolean;
  lastMovementAt: string | null;
}

export interface StockOperationsContextResult {
  warehouses: InventoryWarehouseOption[];
  products: StockOperationProductOption[];
  balances: StockOperationBalanceEntry[];
  migrationPending: boolean;
  errorMessage: string | null;
  capabilities: InventoryCapabilities;
}

export type OpeningStockEligibilityStatus =
  | "eligible"
  | "ineligible"
  | "unknown";

export interface OpeningStockEligibilityResult {
  warehouseId: string;
  companyProductId: string;
  /**
   * Advisory opening-stock eligibility state; Migration 0020 RPC remains authoritative.
   * Note: `"unknown"` means the check could not be completed (e.g. query failure or
   * migration pending) and MUST NOT be presented to the user as `"eligible"`.
   */
  status: OpeningStockEligibilityStatus;
  hasExistingMovements: boolean | null;
  hasNonZeroBalance: boolean | null;
  hasBalanceRecord: boolean | null;
  isWarehouseActive: boolean | null;
  isProductArchived: boolean | null;
  isSerialTracked: boolean | null;
  migrationPending: boolean;
  errorMessage: string | null;
}

export interface StockOperationSerialOption {
  id: string;
  serialNumber: string;
  warehouseId: string;
  createdAt: string;
}

export interface StockOperationSerialListResult {
  warehouseId: string;
  companyProductId: string;
  isSerialTracked: boolean;
  serials: StockOperationSerialOption[];
  migrationPending: boolean;
  errorMessage: string | null;
}

function resolveInventoryCapabilities(
  context: WorkspaceAuthorizationContext
): InventoryCapabilities {
  return {
    canReadBalances: hasPermission(context.role, "inventory:read_balances"),
    canReadValuation: hasPermission(context.role, "inventory:read_valuation"),
    canManageWarehouses: hasPermission(
      context.role,
      "inventory:manage_warehouses"
    ),
    canManageValuation: hasPermission(
      context.role,
      "inventory:manage_valuation"
    ),
    canManageReorderLevels: hasPermission(
      context.role,
      "inventory:manage_reorder_levels"
    ),
    canManageFinancialStock: hasPermission(
      context.role,
      "inventory:manage_financial_stock"
    ),
    canManageTransfers: hasPermission(
      context.role,
      "inventory:manage_transfers"
    ),
    canManageDamage: hasPermission(context.role, "inventory:manage_damage"),
  };
}

type CompanyProductOperationalRow = Pick<
  Tables<"company_products">,
  | "id"
  | "name"
  | "sku"
  | "category"
  | "product_type"
  | "brand"
  | "model_number"
  | "unit_of_measure"
  | "is_archived"
>;

type WarehouseOperationalRow = Pick<
  Tables<"warehouses">,
  | "id"
  | "company_id"
  | "name"
  | "code"
  | "warehouse_type"
  | "address"
  | "city"
  | "state"
  | "pin_code"
  | "is_default"
  | "is_active"
  | "created_at"
  | "updated_at"
>;

type InventoryValuationSliceRow = Pick<
  Tables<"inventory_valuations">,
  | "warehouse_id"
  | "company_product_id"
  | "usable_value_inr"
  | "avg_unit_cost_inr"
  | "damaged_cost_basis_inr"
  | "cumulative_writeoff_inr"
  | "cumulative_impairment_inr"
>;

type InventoryMovementCostSliceRow = Pick<
  Tables<"inventory_movement_costs">,
  | "movement_id"
  | "unit_cost_inr"
  | "usable_value_before_inr"
  | "usable_value_after_inr"
  | "usable_value_delta_inr"
  | "damaged_basis_delta_inr"
  | "writeoff_expense_inr"
  | "impairment_loss_inr"
  | "currency_code"
>;

const EMPTY_DASHBOARD_METRICS: InventoryDashboardMetrics = {
  trackedStockRowsCount: 0,
  trackedProductCount: 0,
  activeWarehouseCount: 0,
  totalOnHandQty: 0,
  totalReservedQty: 0,
  totalAvailableQty: 0,
  totalDamagedQty: 0,
  lowStockRowCount: 0,
  outOfStockRowCount: 0,
  damagedRowCount: 0,
  reservationOverflowRowCount: 0,
};

function matchesProductSearch(
  product: CompanyProductOperationalRow,
  searchLower: string
): boolean {
  return [product.name, product.sku, product.brand, product.model_number]
    .filter(Boolean)
    .some((value) => String(value).toLowerCase().includes(searchLower));
}

function summarizeProductHealth(params: {
  warehouseCount: number;
  totalAvailableQty: number;
  lowStockWarehouseCount: number;
  outOfStockWarehouseCount: number;
}): StockHealthStatus {
  if (
    params.totalAvailableQty <= 0 ||
    (params.warehouseCount > 0 &&
      params.outOfStockWarehouseCount === params.warehouseCount)
  ) {
    return "out_of_stock";
  }
  if (
    params.lowStockWarehouseCount > 0 ||
    params.outOfStockWarehouseCount > 0
  ) {
    return "low_stock";
  }
  return "in_stock";
}

function handleInventoryQueryFailure(error: {
  message?: string;
  code?: string;
}): { migrationPending: boolean; errorMessage: string | null } {
  if (isInventoryMigrationPendingError(error.message, error.code)) {
    return { migrationPending: true, errorMessage: null };
  }
  return {
    migrationPending: false,
    errorMessage: classifyInventoryDbError(error.message, error.code).message,
  };
}

/**
 * Lists tenant-isolated company warehouses along with stocked SKU counts.
 * Requires `inventory:read_balances` (project managers without balance rights are blocked).
 */
export async function listCompanyWarehouses(
  context: WorkspaceAuthorizationContext,
  rawFilters: Partial<WarehouseFilterInput> | Record<string, unknown> = {},
  deps?: InventoryQueryDeps
): Promise<WarehouseListResult> {
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  const capabilities = resolveInventoryCapabilities(context);

  const parsedFilters = warehouseFilterSchema.safeParse(rawFilters);
  if (!parsedFilters.success) {
    return {
      items: [],
      totalCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      migrationPending: false,
      errorMessage:
        parsedFilters.error.issues[0]?.message ??
        "Warehouse filters are invalid.",
      capabilities,
    };
  }

  const filters = parsedFilters.data;
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  const [filteredRes, workspaceCountsRes] = await Promise.all([
    fetchAllTenantRowsInBatches<WarehouseOperationalRow>((from, to) => {
      let dbQuery = supabase
        .from("warehouses")
        .select(
          "id, company_id, name, code, warehouse_type, address, city, state, pin_code, is_default, is_active, created_at, updated_at"
        )
        .eq("company_id", context.companyId)
        .order("is_default", { ascending: false })
        .order("is_active", { ascending: false })
        .order("name", { ascending: true })
        .order("id", { ascending: true });

      if (filters.status === "active") {
        dbQuery = dbQuery.eq("is_active", true);
      } else if (filters.status === "inactive") {
        dbQuery = dbQuery.eq("is_active", false);
      }

      if (filters.warehouseType !== "all") {
        dbQuery = dbQuery.eq("warehouse_type", filters.warehouseType);
      }

      if (filters.query) {
        const orExpr = buildInventoryIlikeOrFilter(
          ["name", "code", "city", "state"],
          filters.query
        );
        if (orExpr) {
          dbQuery = dbQuery.or(orExpr);
        }
      }

      return dbQuery.range(from, to);
    }),
    fetchAllTenantRowsInBatches<Pick<Tables<"warehouses">, "id" | "is_active">>(
      (from, to) =>
        supabase
          .from("warehouses")
          .select("id, is_active")
          .eq("company_id", context.companyId)
          .order("id", { ascending: true })
          .range(from, to)
    ),
  ]);

  const warehouseError = filteredRes.error ?? workspaceCountsRes.error;
  if (warehouseError) {
    const status = handleInventoryQueryFailure(warehouseError);
    return {
      items: [],
      totalCount: 0,
      activeCount: 0,
      inactiveCount: 0,
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
      capabilities,
    };
  }

  const warehouses = filteredRes.rows;
  const warehouseIds = warehouses.map((w) => w.id);

  let activeCount = 0;
  let inactiveCount = 0;
  for (const whSummary of workspaceCountsRes.rows) {
    if (whSummary.is_active) {
      activeCount += 1;
    } else {
      inactiveCount += 1;
    }
  }

  const stockedProductsByWarehouse = new Map<string, Set<string>>();
  const trackedRowsByWarehouse = new Map<string, number>();

  if (warehouseIds.length > 0) {
    const warehouseIdChunks = chunkArray(warehouseIds, INVENTORY_IN_CHUNK_SIZE);

    for (const whChunk of warehouseIdChunks) {
      const balanceBatchRes = await fetchAllTenantRowsInBatches<
        Pick<
          Tables<"inventory_balances">,
          | "warehouse_id"
          | "company_product_id"
          | "on_hand_qty"
          | "reserved_qty"
          | "damaged_qty"
        >
      >((from, to) =>
        supabase
          .from("inventory_balances")
          .select(
            "warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty"
          )
          .eq("company_id", context.companyId)
          .in("warehouse_id", whChunk)
          .order("id", { ascending: true })
          .range(from, to)
      );

      if (balanceBatchRes.error) {
        const status = handleInventoryQueryFailure(balanceBatchRes.error);
        return {
          items: [],
          totalCount: 0,
          activeCount: 0,
          inactiveCount: 0,
          migrationPending: status.migrationPending,
          errorMessage: status.errorMessage,
          capabilities,
        };
      }

      for (const row of balanceBatchRes.rows) {
        trackedRowsByWarehouse.set(
          row.warehouse_id,
          (trackedRowsByWarehouse.get(row.warehouse_id) ?? 0) + 1
        );

        let hasPositiveQty = false;
        try {
          hasPositiveQty =
            qtyToMilliUnits(Number(row.on_hand_qty)) > 0n ||
            qtyToMilliUnits(Number(row.damaged_qty)) > 0n;
        } catch {
          return {
            items: [],
            totalCount: 0,
            activeCount: 0,
            inactiveCount: 0,
            migrationPending: false,
            errorMessage:
              "Warehouse stock balances contain an invalid quantity value.",
            capabilities,
          };
        }

        if (hasPositiveQty) {
          let productSet = stockedProductsByWarehouse.get(row.warehouse_id);
          if (!productSet) {
            productSet = new Set<string>();
            stockedProductsByWarehouse.set(row.warehouse_id, productSet);
          }
          productSet.add(row.company_product_id);
        }
      }
    }
  }

  const items: WarehouseListItemView[] = warehouses.map((wh) => ({
    id: wh.id,
    companyId: wh.company_id,
    name: wh.name,
    code: wh.code,
    warehouseType: wh.warehouse_type,
    address: wh.address,
    city: wh.city,
    state: wh.state,
    pinCode: wh.pin_code,
    isDefault: wh.is_default,
    isActive: wh.is_active,
    stockedProductCount: stockedProductsByWarehouse.get(wh.id)?.size ?? 0,
    trackedBalanceCount: trackedRowsByWarehouse.get(wh.id) ?? 0,
    createdAt: wh.created_at,
    updatedAt: wh.updated_at,
  }));

  return {
    items,
    totalCount: items.length,
    activeCount,
    inactiveCount,
    migrationPending: false,
    errorMessage: null,
    capabilities,
  };
}

/**
 * Loads tenant-isolated stock overview KPIs, product-wise stock aggregations,
 * low-stock/damaged alerts, and (only when `inventory:read_valuation` is granted)
 * confidential inventory valuation metrics.
 */
export async function getInventoryDashboardData(
  context: WorkspaceAuthorizationContext,
  rawFilters: Partial<InventoryFilterInput> | Record<string, unknown> = {},
  deps?: InventoryQueryDeps
): Promise<InventoryDashboardResult> {
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  const capabilities = resolveInventoryCapabilities(context);

  const parsedFilters = inventoryFilterSchema.safeParse(rawFilters);
  if (!parsedFilters.success) {
    return {
      metrics: EMPTY_DASHBOARD_METRICS,
      valuationSummary: null,
      productSummaries: [],
      attentionRows: [],
      warehouses: [],
      totalProductCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: 20,
      migrationPending: false,
      errorMessage:
        parsedFilters.error.issues[0]?.message ??
        "Inventory filters are invalid.",
      capabilities,
    };
  }

  const filters = parsedFilters.data;
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  type WarehouseSummarySlice = Pick<
    Tables<"warehouses">,
    "id" | "name" | "code" | "warehouse_type" | "is_default" | "is_active"
  >;
  type BalanceSliceRow = Pick<
    Tables<"inventory_balances">,
    | "id"
    | "warehouse_id"
    | "company_product_id"
    | "on_hand_qty"
    | "reserved_qty"
    | "damaged_qty"
    | "reorder_level"
    | "last_movement_at"
  >;

  // Confidential valuation query is STRICTLY skipped before DB dispatch unless permitted.
  const valuationPromise: Promise<{
    rows: InventoryValuationSliceRow[];
    error: InventoryDbQueryError | null;
  }> = capabilities.canReadValuation
    ? fetchAllTenantRowsInBatches<InventoryValuationSliceRow>((from, to) => {
        let valQuery = supabase
          .from("inventory_valuations")
          .select(
            "warehouse_id, company_product_id, usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr, cumulative_writeoff_inr, cumulative_impairment_inr"
          )
          .eq("company_id", context.companyId)
          .order("id", { ascending: true });

        if (filters.warehouseId) {
          valQuery = valQuery.eq("warehouse_id", filters.warehouseId);
        }

        return valQuery.range(from, to);
      })
    : Promise.resolve({ rows: [], error: null });

  const [warehousesRes, balancesRes, productsRes, valuationsRes] =
    await Promise.all([
      fetchAllTenantRowsInBatches<WarehouseSummarySlice>((from, to) =>
        supabase
          .from("warehouses")
          .select("id, name, code, warehouse_type, is_default, is_active")
          .eq("company_id", context.companyId)
          .order("is_default", { ascending: false })
          .order("name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllTenantRowsInBatches<BalanceSliceRow>((from, to) => {
        let balancesQuery = supabase
          .from("inventory_balances")
          .select(
            "id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, last_movement_at"
          )
          .eq("company_id", context.companyId)
          .order("id", { ascending: true });

        if (filters.warehouseId) {
          balancesQuery = balancesQuery.eq("warehouse_id", filters.warehouseId);
        }

        return balancesQuery.range(from, to);
      }),
      fetchAllTenantRowsInBatches<CompanyProductOperationalRow>((from, to) =>
        supabase
          .from("company_products")
          .select(
            "id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived"
          )
          .eq("company_id", context.companyId)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      valuationPromise,
    ]);

  const firstError =
    warehousesRes.error ??
    balancesRes.error ??
    productsRes.error ??
    valuationsRes.error;
  if (firstError) {
    const status = handleInventoryQueryFailure(firstError);
    return {
      metrics: EMPTY_DASHBOARD_METRICS,
      valuationSummary: null,
      productSummaries: [],
      attentionRows: [],
      warehouses: [],
      totalProductCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: filters.pageSize,
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
      capabilities,
    };
  }

  const warehouseRows = warehousesRes.rows;
  const warehouseMap = new Map<string, InventoryWarehouseOption>();
  const warehouseOptions: InventoryWarehouseOption[] = warehouseRows.map(
    (wh) => {
      const option: InventoryWarehouseOption = {
        id: wh.id,
        name: wh.name,
        code: wh.code,
        warehouseType: wh.warehouse_type,
        isDefault: wh.is_default,
        isActive: wh.is_active,
      };
      warehouseMap.set(wh.id, option);
      return option;
    }
  );

  const productMap = new Map<string, CompanyProductOperationalRow>();
  for (const prod of productsRes.rows) {
    productMap.set(prod.id, prod);
  }

  const valuationByBalanceKey = new Map<string, InventoryValuationSliceRow>();
  if (capabilities.canReadValuation) {
    for (const val of valuationsRes.rows) {
      valuationByBalanceKey.set(
        `${val.warehouse_id}:${val.company_product_id}`,
        val
      );
    }
  }

  const rawBalances = balancesRes.rows;

  const searchLower = filters.query ? filters.query.toLowerCase() : "";
  const filteredRows: InventoryBalanceRowView[] = [];
  const filteredBalanceValuations: InventoryValuationSliceRow[] = [];

  try {
    for (const row of rawBalances) {
      const product = productMap.get(row.company_product_id);
      const warehouse = warehouseMap.get(row.warehouse_id);
      if (!product || !warehouse) {
        continue;
      }

      if (filters.category !== "all" && product.category !== filters.category) {
        continue;
      }

      if (
        searchLower &&
        !matchesProductSearch(product, searchLower) &&
        !warehouse.name.toLowerCase().includes(searchLower) &&
        !(warehouse.code?.toLowerCase().includes(searchLower) ?? false)
      ) {
        continue;
      }

      const onHandQty = Number(row.on_hand_qty);
      const reservedQty = Number(row.reserved_qty);
      const damagedQty = Number(row.damaged_qty);
      const reorderLevel =
        row.reorder_level === null ? null : Number(row.reorder_level);

      const { availableQty, hasReservationOverflow } = computeAvailableQuantity({
        onHandQty,
        reservedQty,
      });
      const healthStatus = classifyStockHealth({
        onHandQty,
        reservedQty,
        reorderLevel,
      });
      const damaged = hasDamagedStock(damagedQty);

      if (filters.health === "in_stock" && healthStatus !== "in_stock") {
        continue;
      }
      if (filters.health === "low_stock" && healthStatus !== "low_stock") {
        continue;
      }
      if (filters.health === "out_of_stock" && healthStatus !== "out_of_stock") {
        continue;
      }
      if (filters.health === "has_damaged" && !damaged) {
        continue;
      }

      const valRow = capabilities.canReadValuation
        ? valuationByBalanceKey.get(
            `${row.warehouse_id}:${row.company_product_id}`
          ) ?? null
        : null;

      if (valRow) {
        filteredBalanceValuations.push(valRow);
      }

      filteredRows.push({
        balanceId: row.id,
        warehouseId: row.warehouse_id,
        warehouseName: warehouse.name,
        warehouseCode: warehouse.code,
        warehouseType: warehouse.warehouseType,
        warehouseIsActive: warehouse.isActive,
        companyProductId: row.company_product_id,
        productName: product.name,
        sku: product.sku,
        category: product.category,
        brand: product.brand,
        modelNumber: product.model_number,
        unitOfMeasure: product.unit_of_measure,
        onHandQty,
        reservedQty,
        availableQty,
        damagedQty,
        reorderLevel,
        hasReservationOverflow,
        healthStatus,
        hasDamaged: damaged,
        lastMovementAt: row.last_movement_at,
        usableValueInr:
          capabilities.canReadValuation && valRow
            ? Number(valRow.usable_value_inr)
            : null,
        avgUnitCostInr:
          capabilities.canReadValuation && valRow
            ? Number(valRow.avg_unit_cost_inr)
            : null,
        damagedCostBasisInr:
          capabilities.canReadValuation && valRow
            ? Number(valRow.damaged_cost_basis_inr)
            : null,
      });
    }

    const rowAggregation = aggregateWarehouseQuantities(
      filteredRows.map((row) => ({
        onHandQty: row.onHandQty,
        reservedQty: row.reservedQty,
        damagedQty: row.damagedQty,
        reorderLevel: row.reorderLevel,
      }))
    );

    const rowsByProduct = new Map<string, InventoryBalanceRowView[]>();
    for (const row of filteredRows) {
      const list = rowsByProduct.get(row.companyProductId);
      if (list) {
        list.push(row);
      } else {
        rowsByProduct.set(row.companyProductId, [row]);
      }
    }

    const allProductSummaries: ProductStockSummaryView[] = [];
    for (const [productId, productRows] of rowsByProduct.entries()) {
      const product = productMap.get(productId);
      if (!product) {
        continue;
      }

      const agg = aggregateWarehouseQuantities(
        productRows.map((r) => ({
          onHandQty: r.onHandQty,
          reservedQty: r.reservedQty,
          damagedQty: r.damagedQty,
          reorderLevel: r.reorderLevel,
        }))
      );

      let totalUsableValueInr: number | null = null;
      let avgUnitCostInr: number | null = null;
      let totalDamagedCostBasisInr: number | null = null;

      if (capabilities.canReadValuation) {
        const usableValues: number[] = [];
        const damagedBases: number[] = [];
        for (const r of productRows) {
          if (r.usableValueInr !== null) {
            usableValues.push(r.usableValueInr);
          }
          if (r.damagedCostBasisInr !== null) {
            damagedBases.push(r.damagedCostBasisInr);
          }
        }
        totalUsableValueInr = sumInventoryCurrencyInr(usableValues);
        totalDamagedCostBasisInr = sumInventoryCurrencyInr(damagedBases);
        avgUnitCostInr = computeAvgUnitCostInr({
          usableValueInr: totalUsableValueInr,
          onHandQty: agg.totalOnHandQty,
        });
      }

      allProductSummaries.push({
        companyProductId: product.id,
        productName: product.name,
        sku: product.sku,
        category: product.category,
        productType: product.product_type,
        brand: product.brand,
        modelNumber: product.model_number,
        unitOfMeasure: product.unit_of_measure,
        isArchived: product.is_archived,
        warehouseCount: agg.warehouseCount,
        totalOnHandQty: agg.totalOnHandQty,
        totalReservedQty: agg.totalReservedQty,
        totalAvailableQty: agg.totalAvailableQty,
        totalDamagedQty: agg.totalDamagedQty,
        lowStockWarehouseCount: agg.lowStockWarehouseCount,
        outOfStockWarehouseCount: agg.outOfStockWarehouseCount,
        damagedWarehouseCount: agg.damagedWarehouseCount,
        reservationOverflowWarehouseCount:
          agg.reservationOverflowWarehouseCount,
        healthStatus: summarizeProductHealth({
          warehouseCount: agg.warehouseCount,
          totalAvailableQty: agg.totalAvailableQty,
          lowStockWarehouseCount: agg.lowStockWarehouseCount,
          outOfStockWarehouseCount: agg.outOfStockWarehouseCount,
        }),
        totalUsableValueInr,
        avgUnitCostInr,
        totalDamagedCostBasisInr,
      });
    }

    allProductSummaries.sort((a, b) => {
      const rank = (status: StockHealthStatus) =>
        status === "out_of_stock" ? 0 : status === "low_stock" ? 1 : 2;
      const diff = rank(a.healthStatus) - rank(b.healthStatus);
      if (diff !== 0) {
        return diff;
      }
      return a.productName.localeCompare(b.productName);
    });

    const totalProductCount = allProductSummaries.length;
    const totalPages =
      totalProductCount === 0
        ? 0
        : Math.ceil(totalProductCount / filters.pageSize);
    const currentPage =
      totalPages === 0 ? 1 : Math.min(filters.page, totalPages);
    const startIdx = (currentPage - 1) * filters.pageSize;
    const productSummaries =
      totalProductCount === 0
        ? []
        : allProductSummaries.slice(startIdx, startIdx + filters.pageSize);

    const attentionRows = filteredRows
      .filter(
        (r) =>
          r.healthStatus !== "in_stock" ||
          r.hasDamaged ||
          r.hasReservationOverflow
      )
      .sort((a, b) => {
        if (a.hasReservationOverflow !== b.hasReservationOverflow) {
          return a.hasReservationOverflow ? -1 : 1;
        }
        if (a.healthStatus !== b.healthStatus) {
          return a.healthStatus === "out_of_stock" ? -1 : 1;
        }
        return a.availableQty - b.availableQty;
      })
      .slice(0, 12);

    let valuationSummary: InventoryValuationSummary | null = null;
    if (capabilities.canReadValuation) {
      valuationSummary = {
        totalUsableValueInr: sumInventoryCurrencyInr(
          filteredBalanceValuations.map((v) => Number(v.usable_value_inr))
        ),
        totalDamagedCostBasisInr: sumInventoryCurrencyInr(
          filteredBalanceValuations.map((v) => Number(v.damaged_cost_basis_inr))
        ),
        totalCumulativeWriteoffInr: sumInventoryCurrencyInr(
          filteredBalanceValuations.map((v) =>
            Number(v.cumulative_writeoff_inr)
          )
        ),
        totalCumulativeImpairmentInr: sumInventoryCurrencyInr(
          filteredBalanceValuations.map((v) =>
            Number(v.cumulative_impairment_inr)
          )
        ),
        valuedRowCount: filteredBalanceValuations.length,
      };
    }

    const activeWarehouseCount = warehouseOptions.filter(
      (wh) => wh.isActive
    ).length;

    return {
      metrics: {
        trackedStockRowsCount: filteredRows.length,
        trackedProductCount: totalProductCount,
        activeWarehouseCount,
        totalOnHandQty: rowAggregation.totalOnHandQty,
        totalReservedQty: rowAggregation.totalReservedQty,
        totalAvailableQty: rowAggregation.totalAvailableQty,
        totalDamagedQty: rowAggregation.totalDamagedQty,
        lowStockRowCount: rowAggregation.lowStockWarehouseCount,
        outOfStockRowCount: rowAggregation.outOfStockWarehouseCount,
        damagedRowCount: rowAggregation.damagedWarehouseCount,
        reservationOverflowRowCount:
          rowAggregation.reservationOverflowWarehouseCount,
      },
      valuationSummary,
      productSummaries,
      attentionRows,
      warehouses: warehouseOptions,
      totalProductCount,
      totalPages,
      page: currentPage,
      pageSize: filters.pageSize,
      migrationPending: false,
      errorMessage: null,
      capabilities,
    };
  } catch (err) {
    return {
      metrics: EMPTY_DASHBOARD_METRICS,
      valuationSummary: null,
      productSummaries: [],
      attentionRows: [],
      warehouses: warehouseOptions,
      totalProductCount: 0,
      totalPages: 0,
      page: filters.page,
      pageSize: filters.pageSize,
      migrationPending: false,
      errorMessage:
        err instanceof Error && err.message
          ? err.message
          : "Could not aggregate inventory balances right now.",
      capabilities,
    };
  }
}

/**
 * Lists immutable inventory stock movements with filters and pagination.
 * Strictly gates `inventory_movement_costs` reads behind `inventory:read_valuation`.
 */
export async function listCompanyInventoryMovements(
  context: WorkspaceAuthorizationContext,
  rawFilters: Partial<MovementFilterInput> | Record<string, unknown> = {},
  deps?: InventoryQueryDeps
): Promise<MovementListResult> {
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  const capabilities = resolveInventoryCapabilities(context);

  const parsedFilters = movementFilterSchema.safeParse(rawFilters);
  if (!parsedFilters.success) {
    return {
      items: [],
      warehouses: [],
      products: [],
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: 25,
      migrationPending: false,
      errorMessage:
        parsedFilters.error.issues[0]?.message ??
        "Movement filters are invalid.",
      capabilities,
    };
  }

  const filters = parsedFilters.data;
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  type MovementWarehouseSlice = Pick<
    Tables<"warehouses">,
    "id" | "name" | "code" | "warehouse_type" | "is_default" | "is_active"
  >;
  type MovementSliceRow = Pick<
    Tables<"inventory_movements">,
    | "id"
    | "company_product_id"
    | "warehouse_id"
    | "source_warehouse_id"
    | "destination_warehouse_id"
    | "movement_type"
    | "quantity"
    | "project_id"
    | "reference_type"
    | "reference_id"
    | "reason"
    | "notes"
    | "created_at"
  >;

  const [warehousesRes, productsRes] = await Promise.all([
    fetchAllTenantRowsInBatches<MovementWarehouseSlice>((from, to) =>
      supabase
        .from("warehouses")
        .select("id, name, code, warehouse_type, is_default, is_active")
        .eq("company_id", context.companyId)
        .order("is_default", { ascending: false })
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllTenantRowsInBatches<CompanyProductOperationalRow>((from, to) =>
      supabase
        .from("company_products")
        .select(
          "id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived"
        )
        .eq("company_id", context.companyId)
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const refError = warehousesRes.error ?? productsRes.error;
  if (refError) {
    const status = handleInventoryQueryFailure(refError);
    return {
      items: [],
      warehouses: [],
      products: [],
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: filters.pageSize,
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
      capabilities,
    };
  }

  const warehouseRows = warehousesRes.rows;
  const warehouseMap = new Map<string, InventoryWarehouseOption>();
  const warehouseOptions: InventoryWarehouseOption[] = warehouseRows.map(
    (wh) => {
      const option: InventoryWarehouseOption = {
        id: wh.id,
        name: wh.name,
        code: wh.code,
        warehouseType: wh.warehouse_type,
        isDefault: wh.is_default,
        isActive: wh.is_active,
      };
      warehouseMap.set(wh.id, option);
      return option;
    }
  );

  const productRows = productsRes.rows;
  const productMap = new Map<string, CompanyProductOperationalRow>();
  const productOptions: Array<{ id: string; name: string; sku: string | null }> =
    [];
  for (const prod of productRows) {
    productMap.set(prod.id, prod);
    productOptions.push({ id: prod.id, name: prod.name, sku: prod.sku });
  }

  const createFilteredMovementQuery = (includeExactCount: boolean) => {
    let q = supabase
      .from("inventory_movements")
      .select(
        "id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id, movement_type, quantity, project_id, reference_type, reference_id, reason, notes, created_at",
        includeExactCount ? { count: "exact" } : undefined
      )
      .eq("company_id", context.companyId)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false });

    if (filters.warehouseId) {
      q = q.eq("warehouse_id", filters.warehouseId);
    }
    if (filters.productId) {
      q = q.eq("company_product_id", filters.productId);
    }
    if (filters.projectId) {
      q = q.eq("project_id", filters.projectId);
    }
    if (filters.movementType !== "all") {
      q = q.eq("movement_type", filters.movementType);
    }
    if (filters.dateFrom) {
      q = q.gte("created_at", `${filters.dateFrom}T00:00:00.000Z`);
    }
    if (filters.dateTo) {
      q = q.lte("created_at", `${filters.dateTo}T23:59:59.999Z`);
    }
    return q;
  };

  const orExpr = filters.query
    ? buildInventoryIlikeOrFilter(["reference_type", "reason", "notes"], filters.query)
    : null;
  const matchingProductIds = filters.query
    ? productRows
        .filter((p) => matchesProductSearch(p, filters.query!.toLowerCase()))
        .map((p) => p.id)
    : [];

  let movementRows: MovementSliceRow[] = [];
  let totalCount = 0;
  let totalPages = 0;
  let currentPage = 1;

  if (matchingProductIds.length > MOVEMENT_PRODUCT_OR_INLINE_LIMIT) {
    // Scalable path when many products match search text: avoid oversized PostgREST `.or()` expressions
    // and avoid dropping products beyond an arbitrary slice cap by batching text and product chunks.
    const productChunks = chunkArray(
      matchingProductIds,
      MOVEMENT_PRODUCT_OR_INLINE_LIMIT
    );
    const branchPromises: Array<
      Promise<{ rows: MovementSliceRow[]; error: InventoryDbQueryError | null }>
    > = [];

    if (orExpr) {
      branchPromises.push(
        fetchAllTenantRowsInBatches<MovementSliceRow>((from, to) =>
          createFilteredMovementQuery(false).or(orExpr).range(from, to)
        )
      );
    }
    for (const chunk of productChunks) {
      branchPromises.push(
        fetchAllTenantRowsInBatches<MovementSliceRow>((from, to) =>
          createFilteredMovementQuery(false)
            .in("company_product_id", chunk)
            .range(from, to)
        )
      );
    }

    const branchResults = await Promise.all(branchPromises);
    const branchError = branchResults.find((r) => r.error !== null)?.error;
    if (branchError) {
      const status = handleInventoryQueryFailure(branchError);
      return {
        items: [],
        warehouses: warehouseOptions,
        products: productOptions,
        totalCount: 0,
        totalPages: 0,
        page: 1,
        pageSize: filters.pageSize,
        migrationPending: status.migrationPending,
        errorMessage: status.errorMessage,
        capabilities,
      };
    }

    const dedupedById = new Map<string, MovementSliceRow>();
    for (const res of branchResults) {
      for (const row of res.rows) {
        dedupedById.set(row.id, row);
      }
    }

    const mergedRows = Array.from(dedupedById.values()).sort((a, b) => {
      const timeA = Date.parse(a.created_at);
      const timeB = Date.parse(b.created_at);
      if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
        return timeB - timeA;
      }
      const strDiff = b.created_at.localeCompare(a.created_at);
      if (strDiff !== 0) {
        return strDiff;
      }
      return b.id.localeCompare(a.id);
    });

    totalCount = mergedRows.length;
    totalPages = totalCount === 0 ? 0 : Math.ceil(totalCount / filters.pageSize);
    currentPage = totalPages === 0 ? 1 : Math.min(filters.page, totalPages);
    const startIdx = (currentPage - 1) * filters.pageSize;
    movementRows =
      totalCount === 0
        ? []
        : mergedRows.slice(startIdx, startIdx + filters.pageSize);
  } else {
    const buildSingleMovementQuery = () => {
      let q = createFilteredMovementQuery(true);
      if (orExpr && matchingProductIds.length > 0) {
        q = q.or(
          `${orExpr},company_product_id.in.(${matchingProductIds.join(",")})`
        );
      } else if (orExpr) {
        q = q.or(orExpr);
      }
      return q;
    };

    const initialFrom = (filters.page - 1) * filters.pageSize;
    const initialTo = initialFrom + filters.pageSize - 1;
    const {
      data: initialData,
      count,
      error: movementError,
    } = await buildSingleMovementQuery().range(initialFrom, initialTo);

    if (movementError) {
      const status = handleInventoryQueryFailure(movementError);
      return {
        items: [],
        warehouses: warehouseOptions,
        products: productOptions,
        totalCount: 0,
        totalPages: 0,
        page: 1,
        pageSize: filters.pageSize,
        migrationPending: status.migrationPending,
        errorMessage: status.errorMessage,
        capabilities,
      };
    }

    const initialRows = (initialData ?? []) as MovementSliceRow[];
    totalCount = count ?? initialRows.length;
    totalPages = totalCount === 0 ? 0 : Math.ceil(totalCount / filters.pageSize);

    if (totalCount === 0) {
      currentPage = 1;
      movementRows = [];
    } else if (filters.page > totalPages) {
      currentPage = totalPages;
      const clampedFrom = (currentPage - 1) * filters.pageSize;
      const clampedTo = clampedFrom + filters.pageSize - 1;
      const {
        data: clampedData,
        error: clampedError,
      } = await buildSingleMovementQuery().range(clampedFrom, clampedTo);

      if (clampedError) {
        const status = handleInventoryQueryFailure(clampedError);
        return {
          items: [],
          warehouses: warehouseOptions,
          products: productOptions,
          totalCount: 0,
          totalPages: 0,
          page: 1,
          pageSize: filters.pageSize,
          migrationPending: status.migrationPending,
          errorMessage: status.errorMessage,
          capabilities,
        };
      }
      movementRows = (clampedData ?? []) as MovementSliceRow[];
    } else {
      currentPage = filters.page;
      movementRows = initialRows;
    }
  }

  const movementIds = movementRows.map((m) => m.id);
  const projectIds = Array.from(
    new Set(
      movementRows
        .map((m) => m.project_id)
        .filter((id): id is string => Boolean(id))
    )
  );

  // Confidential cost query is strictly skipped unless `inventory:read_valuation` is granted.
  const [costsRes, projectsRes] = await Promise.all([
    capabilities.canReadValuation && movementIds.length > 0
      ? supabase
          .from("inventory_movement_costs")
          .select(
            "movement_id, unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr, damaged_basis_delta_inr, writeoff_expense_inr, impairment_loss_inr, currency_code"
          )
          .eq("company_id", context.companyId)
          .in("movement_id", movementIds)
      : Promise.resolve({ data: null, error: null }),
    projectIds.length > 0
      ? supabase
          .from("projects")
          .select("id, project_number, project_name")
          .eq("company_id", context.companyId)
          .in("id", projectIds)
      : Promise.resolve({ data: null, error: null }),
  ]);

  if (costsRes.error) {
    const status = handleInventoryQueryFailure(costsRes.error);
    return {
      items: [],
      warehouses: warehouseOptions,
      products: productOptions,
      totalCount: 0,
      totalPages: 0,
      page: filters.page,
      pageSize: filters.pageSize,
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
      capabilities,
    };
  }

  const costMap = new Map<string, InventoryMovementCostView>();
  if (capabilities.canReadValuation && costsRes.data) {
    for (const c of costsRes.data as InventoryMovementCostSliceRow[]) {
      costMap.set(c.movement_id, {
        unitCostInr: Number(c.unit_cost_inr),
        usableValueBeforeInr: Number(c.usable_value_before_inr),
        usableValueAfterInr: Number(c.usable_value_after_inr),
        usableValueDeltaInr: Number(c.usable_value_delta_inr),
        damagedBasisDeltaInr: Number(c.damaged_basis_delta_inr),
        writeoffExpenseInr: Number(c.writeoff_expense_inr),
        impairmentLossInr: Number(c.impairment_loss_inr),
        currencyCode: c.currency_code,
      });
    }
  }

  const projectMap = new Map<
    string,
    { projectNumber: string; projectName: string }
  >();
  if (!projectsRes.error && projectsRes.data) {
    for (const p of projectsRes.data as Array<
      Pick<Tables<"projects">, "id" | "project_number" | "project_name">
    >) {
      projectMap.set(p.id, {
        projectNumber: p.project_number,
        projectName: p.project_name,
      });
    }
  }

  let items: InventoryMovementItemView[];
  try {
    items = movementRows.map((row) => {
      const product = productMap.get(row.company_product_id);
      const warehouse = warehouseMap.get(row.warehouse_id);
      const srcWh = row.source_warehouse_id
        ? warehouseMap.get(row.source_warehouse_id)
        : undefined;
      const dstWh = row.destination_warehouse_id
        ? warehouseMap.get(row.destination_warehouse_id)
        : undefined;
      const project = row.project_id ? projectMap.get(row.project_id) : undefined;
      const quantity = milliUnitsToNumber(
        qtyToMilliUnits(Number(row.quantity))
      );

      return {
        id: row.id,
        companyProductId: row.company_product_id,
        productName: product?.name ?? "Product",
        sku: product?.sku ?? null,
        unitOfMeasure: product?.unit_of_measure ?? "unit",
        warehouseId: row.warehouse_id,
        warehouseName: warehouse?.name ?? "Warehouse",
        warehouseCode: warehouse?.code ?? null,
        sourceWarehouseId: row.source_warehouse_id,
        sourceWarehouseName: srcWh?.name ?? null,
        destinationWarehouseId: row.destination_warehouse_id,
        destinationWarehouseName: dstWh?.name ?? null,
        movementType: row.movement_type,
        direction: getMovementDirection(row.movement_type),
        quantity,
        projectId: row.project_id,
        projectNumber: project?.projectNumber ?? null,
        projectName: project?.projectName ?? null,
        referenceType: row.reference_type,
        referenceId: row.reference_id,
        reason: row.reason,
        notes: row.notes,
        createdAt: row.created_at,
        costSnapshot: capabilities.canReadValuation
          ? (costMap.get(row.id) ?? null)
          : null,
      };
    });
  } catch (err) {
    return {
      items: [],
      warehouses: warehouseOptions,
      products: productOptions,
      totalCount: 0,
      totalPages: 0,
      page: 1,
      pageSize: filters.pageSize,
      migrationPending: false,
      errorMessage:
        err instanceof Error && err.message
          ? err.message
          : "Inventory movements contain an invalid quantity value.",
      capabilities,
    };
  }

  return {
    items,
    warehouses: warehouseOptions,
    products: productOptions,
    totalCount,
    totalPages,
    page: currentPage,
    pageSize: filters.pageSize,
    migrationPending: false,
    errorMessage: null,
    capabilities,
  };
}

const warehouseProductPairSchema = z.object({
  warehouseId: warehouseIdSchema,
  companyProductId: z
    .string({ error: "Product ID is required." })
    .trim()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      "Product ID must be a valid UUID."
    ),
});

/**
 * Loads strictly operational workspace context for Stage A Basic Stock Operations
 * (warehouses, full company product catalog including unstocked SKUs and `is_serial_tracked`,
 * and operational warehouse-product balances).
 *
 * Does NOT scan `inventory_movements`; movement-history eligibility for opening stock is
 * resolved on demand via `checkOpeningStockEligibility`.
 * Strictly NEVER queries `inventory_valuations` or `inventory_movement_costs`, even for finance/owners.
 */
export async function getStockOperationsContext(
  context: WorkspaceAuthorizationContext,
  deps?: InventoryQueryDeps
): Promise<StockOperationsContextResult> {
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireAnyActiveWorkspacePermission(context, [
    "inventory:manage_reorder_levels",
    "inventory:manage_financial_stock",
  ]);
  const capabilities = resolveInventoryCapabilities(context);
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  type WarehouseSlice = Pick<
    Tables<"warehouses">,
    "id" | "name" | "code" | "warehouse_type" | "is_default" | "is_active"
  >;
  type ProductSelectionSlice = Pick<
    Tables<"company_products">,
    | "id"
    | "name"
    | "sku"
    | "category"
    | "product_type"
    | "brand"
    | "model_number"
    | "unit_of_measure"
    | "is_archived"
    | "is_serial_tracked"
  >;
  type BalanceOperationalSlice = Pick<
    Tables<"inventory_balances">,
    | "id"
    | "warehouse_id"
    | "company_product_id"
    | "on_hand_qty"
    | "reserved_qty"
    | "damaged_qty"
    | "reorder_level"
    | "last_movement_at"
  >;

  const [warehousesRes, productsRes, balancesRes] = await Promise.all([
    fetchAllTenantRowsInBatches<WarehouseSlice>((from, to) =>
      supabase
        .from("warehouses")
        .select("id, name, code, warehouse_type, is_default, is_active")
        .eq("company_id", context.companyId)
        .order("is_default", { ascending: false })
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllTenantRowsInBatches<ProductSelectionSlice>((from, to) =>
      supabase
        .from("company_products")
        .select(
          "id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
        )
        .eq("company_id", context.companyId)
        .order("name", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchAllTenantRowsInBatches<BalanceOperationalSlice>((from, to) =>
      supabase
        .from("inventory_balances")
        .select(
          "id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, last_movement_at"
        )
        .eq("company_id", context.companyId)
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  const firstError =
    warehousesRes.error ?? productsRes.error ?? balancesRes.error;
  if (firstError) {
    const status = handleInventoryQueryFailure(firstError);
    return {
      warehouses: [],
      products: [],
      balances: [],
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
      capabilities,
    };
  }

  const warehouses: InventoryWarehouseOption[] = warehousesRes.rows.map(
    (wh) => ({
      id: wh.id,
      name: wh.name,
      code: wh.code,
      warehouseType: wh.warehouse_type,
      isDefault: wh.is_default,
      isActive: wh.is_active,
    })
  );

  const products: StockOperationProductOption[] = productsRes.rows.map(
    (prod) => ({
      id: prod.id,
      name: prod.name,
      sku: prod.sku,
      category: prod.category,
      productType: prod.product_type,
      brand: prod.brand,
      modelNumber: prod.model_number,
      unitOfMeasure: prod.unit_of_measure,
      isArchived: Boolean(prod.is_archived),
      isSerialTracked: Boolean(prod.is_serial_tracked),
    })
  );

  try {
    const balances: StockOperationBalanceEntry[] = balancesRes.rows.map(
      (row) => {
        const onHandQty = milliUnitsToNumber(
          qtyToMilliUnits(Number(row.on_hand_qty))
        );
        const reservedQty = milliUnitsToNumber(
          qtyToMilliUnits(Number(row.reserved_qty))
        );
        const damagedQty = milliUnitsToNumber(
          qtyToMilliUnits(Number(row.damaged_qty))
        );
        const reorderLevel =
          row.reorder_level === null
            ? null
            : milliUnitsToNumber(qtyToMilliUnits(Number(row.reorder_level)));

        const { availableQty, hasReservationOverflow } =
          computeAvailableQuantity({ onHandQty, reservedQty });

        return {
          balanceId: row.id,
          warehouseId: row.warehouse_id,
          companyProductId: row.company_product_id,
          onHandQty,
          reservedQty,
          availableQty,
          damagedQty,
          reorderLevel,
          hasBalanceRecord: true,
          hasReservationOverflow,
          lastMovementAt: row.last_movement_at,
        };
      }
    );

    return {
      warehouses,
      products,
      balances,
      migrationPending: false,
      errorMessage: null,
      capabilities,
    };
  } catch (err) {
    return {
      warehouses,
      products,
      balances: [],
      migrationPending: false,
      errorMessage:
        err instanceof Error && err.message
          ? err.message
          : "Inventory balances contain an invalid quantity value.",
      capabilities,
    };
  }
}

/**
 * Lightweight, indexed, tenant-scoped advisory check for whether Opening Stock
 * can be recorded for a single `(warehouseId, companyProductId)` pair.
 *
 * Uses `inventory_movements_company_wh_prod_idx` with `.limit(1)` so movement history
 * scale never causes full-table scans or impacts `getStockOperationsContext`.
 * If any lookup fails, returns `status: "unknown"` with `hasExistingMovements: null`
 * rather than falsely reporting `"eligible"` or `hasExistingMovements: false`.
 */
export async function checkOpeningStockEligibility(
  context: WorkspaceAuthorizationContext,
  rawInput: { warehouseId: string; companyProductId: string },
  deps?: InventoryQueryDeps
): Promise<OpeningStockEligibilityResult> {
  requireActiveWorkspacePermission(context, "inventory:manage_financial_stock");

  const parsed = warehouseProductPairSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      warehouseId: rawInput.warehouseId,
      companyProductId: rawInput.companyProductId,
      status: "unknown",
      hasExistingMovements: null,
      hasNonZeroBalance: null,
      hasBalanceRecord: null,
      isWarehouseActive: null,
      isProductArchived: null,
      isSerialTracked: null,
      migrationPending: false,
      errorMessage:
        parsed.error.issues[0]?.message ??
        "Warehouse and product identifiers must be valid UUIDs.",
    };
  }

  const { warehouseId, companyProductId } = parsed.data;
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  const [warehouseRes, productRes, balanceRes, movementRes] = await Promise.all([
    supabase
      .from("warehouses")
      .select("id, is_active")
      .eq("company_id", context.companyId)
      .eq("id", warehouseId)
      .maybeSingle(),
    supabase
      .from("company_products")
      .select("id, is_archived, is_serial_tracked")
      .eq("company_id", context.companyId)
      .eq("id", companyProductId)
      .maybeSingle(),
    supabase
      .from("inventory_balances")
      .select("id, on_hand_qty, reserved_qty, damaged_qty")
      .eq("company_id", context.companyId)
      .eq("warehouse_id", warehouseId)
      .eq("company_product_id", companyProductId)
      .maybeSingle(),
    supabase
      .from("inventory_movements")
      .select("id")
      .eq("company_id", context.companyId)
      .eq("warehouse_id", warehouseId)
      .eq("company_product_id", companyProductId)
      .limit(1),
  ]);

  const baseError = warehouseRes.error ?? productRes.error;
  if (baseError) {
    const queryStatus = handleInventoryQueryFailure(baseError);
    return {
      warehouseId,
      companyProductId,
      status: "unknown",
      hasExistingMovements: null,
      hasNonZeroBalance: null,
      hasBalanceRecord: null,
      isWarehouseActive: null,
      isProductArchived: null,
      isSerialTracked: null,
      migrationPending: queryStatus.migrationPending,
      errorMessage: queryStatus.errorMessage,
    };
  }

  if (!warehouseRes.data || !productRes.data) {
    return {
      warehouseId,
      companyProductId,
      status: "ineligible",
      hasExistingMovements: null,
      hasNonZeroBalance: null,
      hasBalanceRecord: null,
      isWarehouseActive: warehouseRes.data
        ? Boolean(warehouseRes.data.is_active)
        : null,
      isProductArchived: productRes.data
        ? Boolean(productRes.data.is_archived)
        : null,
      isSerialTracked: productRes.data
        ? Boolean(productRes.data.is_serial_tracked)
        : null,
      migrationPending: false,
      errorMessage:
        "The selected warehouse or product was not found in your active workspace.",
    };
  }

  const isWarehouseActive = Boolean(warehouseRes.data.is_active);
  const isProductArchived = Boolean(productRes.data.is_archived);
  const isSerialTracked = Boolean(productRes.data.is_serial_tracked);

  const detailError = balanceRes.error ?? movementRes.error;
  if (detailError) {
    const queryStatus = handleInventoryQueryFailure(detailError);
    return {
      warehouseId,
      companyProductId,
      status: "unknown",
      hasExistingMovements: null,
      hasNonZeroBalance: null,
      hasBalanceRecord: null,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: queryStatus.migrationPending,
      errorMessage: queryStatus.errorMessage,
    };
  }

  if (!Array.isArray(movementRes.data)) {
    return {
      warehouseId,
      companyProductId,
      status: "unknown",
      hasExistingMovements: null,
      hasNonZeroBalance: null,
      hasBalanceRecord: null,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: false,
      errorMessage: "Unable to verify opening-stock movement history.",
    };
  }

  let hasBalanceRecord = false;
  let hasNonZeroBalance = false;
  if (balanceRes.data) {
    hasBalanceRecord = true;
    const onHandQty = Number(balanceRes.data.on_hand_qty);
    const reservedQty = Number(balanceRes.data.reserved_qty);
    const damagedQty = Number(balanceRes.data.damaged_qty);
    if (
      !Number.isFinite(onHandQty) ||
      !Number.isFinite(reservedQty) ||
      !Number.isFinite(damagedQty)
    ) {
      return {
        warehouseId,
        companyProductId,
        status: "unknown",
        hasExistingMovements: movementRes.data.length > 0,
        hasNonZeroBalance: null,
        hasBalanceRecord: true,
        isWarehouseActive,
        isProductArchived,
        isSerialTracked,
        migrationPending: false,
        errorMessage: "Inventory balance contains an invalid quantity value.",
      };
    }
    hasNonZeroBalance =
      onHandQty !== 0 || reservedQty !== 0 || damagedQty !== 0;
  }

  const hasExistingMovements = movementRes.data.length > 0;

  if (!isWarehouseActive) {
    return {
      warehouseId,
      companyProductId,
      status: "ineligible",
      hasExistingMovements,
      hasNonZeroBalance,
      hasBalanceRecord,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: false,
      errorMessage:
        "Opening stock cannot be recorded in an inactive warehouse.",
    };
  }

  if (isProductArchived) {
    return {
      warehouseId,
      companyProductId,
      status: "ineligible",
      hasExistingMovements,
      hasNonZeroBalance,
      hasBalanceRecord,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: false,
      errorMessage: "Opening stock cannot be recorded for an archived product.",
    };
  }

  if (hasNonZeroBalance) {
    return {
      warehouseId,
      companyProductId,
      status: "ineligible",
      hasExistingMovements,
      hasNonZeroBalance,
      hasBalanceRecord,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: false,
      errorMessage:
        "Opening stock can only be recorded before non-zero stock exists for this warehouse product.",
    };
  }

  if (hasExistingMovements) {
    return {
      warehouseId,
      companyProductId,
      status: "ineligible",
      hasExistingMovements,
      hasNonZeroBalance,
      hasBalanceRecord,
      isWarehouseActive,
      isProductArchived,
      isSerialTracked,
      migrationPending: false,
      errorMessage:
        "Opening stock cannot be recorded because stock movements already exist for this warehouse product.",
    };
  }

  return {
    warehouseId,
    companyProductId,
    status: "eligible",
    hasExistingMovements: false,
    hasNonZeroBalance: false,
    hasBalanceRecord,
    isWarehouseActive,
    isProductArchived,
    isSerialTracked,
    migrationPending: false,
    errorMessage: null,
  };
}

/**
 * Retrieves available (`status = 'available'`) serial numbers located in a specific
 * warehouse for a serial-tracked product in the caller's active company.
 * Restricted to roles permitted to perform negative stock adjustments (`inventory:manage_financial_stock`).
 */
export async function listAvailableSerialsForAdjustmentOut(
  context: WorkspaceAuthorizationContext,
  rawInput: { warehouseId: string; companyProductId: string },
  deps?: InventoryQueryDeps
): Promise<StockOperationSerialListResult> {
  requireActiveWorkspacePermission(context, "inventory:manage_financial_stock");

  const parsed = warehouseProductPairSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      warehouseId: rawInput.warehouseId,
      companyProductId: rawInput.companyProductId,
      isSerialTracked: false,
      serials: [],
      migrationPending: false,
      errorMessage:
        parsed.error.issues[0]?.message ??
        "Warehouse and product identifiers must be valid UUIDs.",
    };
  }

  const { warehouseId, companyProductId } = parsed.data;
  const supabase = deps?.supabase ?? (await createSupabaseServerClient());

  const [warehouseRes, productRes] = await Promise.all([
    supabase
      .from("warehouses")
      .select("id")
      .eq("company_id", context.companyId)
      .eq("id", warehouseId)
      .maybeSingle(),
    supabase
      .from("company_products")
      .select("id, is_serial_tracked")
      .eq("company_id", context.companyId)
      .eq("id", companyProductId)
      .maybeSingle(),
  ]);

  if (warehouseRes.error) {
    const status = handleInventoryQueryFailure(warehouseRes.error);
    return {
      warehouseId,
      companyProductId,
      isSerialTracked: false,
      serials: [],
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
    };
  }

  if (productRes.error) {
    const status = handleInventoryQueryFailure(productRes.error);
    return {
      warehouseId,
      companyProductId,
      isSerialTracked: false,
      serials: [],
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
    };
  }

  if (!warehouseRes.data || !productRes.data) {
    return {
      warehouseId,
      companyProductId,
      isSerialTracked: false,
      serials: [],
      migrationPending: false,
      errorMessage:
        "The selected warehouse or product was not found in your active workspace.",
    };
  }

  if (!productRes.data.is_serial_tracked) {
    return {
      warehouseId,
      companyProductId,
      isSerialTracked: false,
      serials: [],
      migrationPending: false,
      errorMessage: null,
    };
  }

  type SerialRowSlice = Pick<
    Tables<"inventory_serial_numbers">,
    "id" | "serial_number" | "warehouse_id" | "created_at"
  >;

  const serialsRes = await fetchAllTenantRowsInBatches<SerialRowSlice>(
    (from, to) =>
      supabase
        .from("inventory_serial_numbers")
        .select("id, serial_number, warehouse_id, created_at")
        .eq("company_id", context.companyId)
        .eq("warehouse_id", warehouseId)
        .eq("company_product_id", companyProductId)
        .eq("status", "available")
        .order("serial_number", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
  );

  if (serialsRes.error) {
    const status = handleInventoryQueryFailure(serialsRes.error);
    return {
      warehouseId,
      companyProductId,
      isSerialTracked: true,
      serials: [],
      migrationPending: status.migrationPending,
      errorMessage: status.errorMessage,
    };
  }

  return {
    warehouseId,
    companyProductId,
    isSerialTracked: true,
    serials: serialsRes.rows
      .filter((row) => row.warehouse_id === warehouseId)
      .map((row) => ({
        id: row.id,
        serialNumber: row.serial_number,
        warehouseId,
        createdAt: row.created_at,
      })),
    migrationPending: false,
    errorMessage: null,
  };
}
