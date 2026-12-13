import "server-only";

import {
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { buildInventoryIlikeOrFilter } from "@/schemas/inventory";
import { readExactRpcInrAmount } from "@/lib/inventory/actionHelpers";
import { type Stage2HQueryDbError } from "@/lib/inventory/queryHelpers";
import {
  fromMigration0021Table,
  type DamageRecoveryRequestStatus,
  type ExactNumericInrValue,
  type InventoryDamageRecoveryRequestSerialsRow,
  type InventoryDamageRecoveryRequestsRow,
} from "@/lib/inventory/migration0021Types";
import {
  computeAvailableDamagedQuantity,
  computeAvailableQuantity,
  formatDamageRecoveryFinancialSummary,
  formatDamageRecoveryRequestStatus,
  formatMovementType,
  getMovementDirection,
  milliUnitsToNumber,
  qtyToMilliUnits,
  redactFinancialDamageFields,
  type DamageRecoveryFinancialSummary,
  type MovementDirection,
} from "@/lib/inventory/presentation";
import { type InventoryCapabilities } from "@/lib/inventory/queries";
import {
  STAGE2H_IN_CHUNK_SIZE,
  assertActiveCompanyQueryContext,
  chunkQueryIds,
  computePaginationWindow,
  fetchCompanyRowsByIdChunks,
  fetchCompanyRowsInBatches,
  normalizeStage2HQueryFailure,
  resolveTransferDamageCapabilities,
  runValuationScopedQuery,
  type Stage2HInventoryQueryDeps,
} from "@/lib/inventory/queryHelpers";
import {
  DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE,
  DEFAULT_RECOVERY_REQUEST_PAGE_SIZE,
  damageOverviewFilterSchema,
  recoveryRequestFilterSchema,
  recoveryRequestIdSchema,
  warehouseProductPairFilterSchema,
  type DamageOverviewFilter,
  type DamageOverviewFilterInput,
  type RecoveryRequestFilter,
  type RecoveryRequestFilterInput,
} from "@/lib/inventory/transferDamageFilters";
import { type InventoryMovementType } from "@/types/database";

type SupabaseServerClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DAMAGE_MOVEMENT_TYPES = [
  "damage_mark",
  "damage_recovery",
  "damage_writeoff",
] as const;

export interface DamageWarehouseSummary {
  id: string;
  name: string;
  code: string | null;
  warehouseType: string;
  isActive: boolean;
}

export interface DamageProductSummary {
  id: string;
  name: string;
  sku: string | null;
  category: string;
  productType: string | null;
  brand: string | null;
  modelNumber: string | null;
  unitOfMeasure: string;
  isArchived: boolean;
  isSerialTracked: boolean;
}

export interface DamagedInventoryFinancialContext {
  damagedCostBasisInr: ExactNumericInrValue;
  usableValueInr: ExactNumericInrValue;
  avgUnitCostInr: ExactNumericInrValue;
  cumulativeWriteoffInr: ExactNumericInrValue;
  cumulativeImpairmentInr: ExactNumericInrValue;
}

export interface DamagedInventoryOverviewItem {
  balanceId: string;
  warehouseId: string;
  companyProductId: string;
  warehouse: DamageWarehouseSummary;
  product: DamageProductSummary;
  onHandQty: number;
  reservedQty: number;
  availableUsableQty: number;
  damagedQty: number;
  pendingRecoveryRequestedQty: number;
  availableDamagedQty: number;
  hasReservationOverflow: boolean;
  pendingRequestCount: number;
  updatedAt: string;
  canRequestRecoveryReview: boolean;
  canRecover: boolean;
  canWriteOff: boolean;
  financialSummary: DamageRecoveryFinancialSummary;
  financial: DamagedInventoryFinancialContext | null;
}

export interface DamagedInventoryOverviewData {
  items: DamagedInventoryOverviewItem[];
  pagination: {
    totalCount: number;
    totalPages: number;
    page: number;
    pageSize: number;
    from: number;
    to: number;
  };
  filters: DamageOverviewFilter;
}

export interface DamagedInventoryOverviewResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: DamagedInventoryOverviewData;
}

export interface DamageRecoveryRequestSerialItem {
  id: string;
  requestId: string;
  serialId: string;
  serialNumber: string;
  serialStatus: string | null;
  isPending: boolean;
}

/**
 * Financial breakdown for a recovery review request.
 * `damagedCostBasisInr` reflects the current damaged-pool carrying basis (INR)
 * of the request's `(warehouse_id, company_product_id)` valuation balance across
 * all statuses; `recoveredValueInr`, `impairmentLossInr`, and
 * `damagedBasisRemovedInr` reflect the request-specific linked movement cost
 * ledger record when approved.
 */
export interface DamageRecoveryRequestFinancialContext {
  damagedCostBasisInr: ExactNumericInrValue | null;
  recoveredValueInr: ExactNumericInrValue | null;
  impairmentLossInr: ExactNumericInrValue | null;
  damagedBasisRemovedInr: ExactNumericInrValue | null;
}

export interface DamageRecoveryRequestListItem {
  id: string;
  warehouseId: string;
  companyProductId: string;
  warehouse: DamageWarehouseSummary;
  product: DamageProductSummary;
  requestedQty: number;
  status: DamageRecoveryRequestStatus;
  statusLabel: string;
  requestReason: string;
  requestNotes: string;
  requestedBy: string;
  requestedByName: string | null;
  requestedAt: string;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNotes: string | null;
  recoveryMovementId: string | null;
  createdAt: string;
  updatedAt: string;
  serialCount: number;
  serials: DamageRecoveryRequestSerialItem[];
  canCancel: boolean;
  canReject: boolean;
  canRecover: boolean;
  financialSummary: DamageRecoveryFinancialSummary;
  financial: DamageRecoveryRequestFinancialContext | null;
}

export interface DamageRecoveryRequestListData {
  items: DamageRecoveryRequestListItem[];
  pagination: {
    totalCount: number;
    totalPages: number;
    page: number;
    pageSize: number;
    from: number;
    to: number;
  };
  filters: RecoveryRequestFilter;
}

export interface DamageRecoveryRequestListResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: DamageRecoveryRequestListData;
}

export interface DamageMovementItem {
  id: string;
  companyProductId: string;
  productName: string;
  warehouseId: string;
  warehouseName: string;
  movementType: InventoryMovementType;
  movementTypeLabel: string;
  direction: MovementDirection;
  quantity: number;
  referenceType: string | null;
  referenceId: string | null;
  reason: string | null;
  notes: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  financial: {
    unitCostInr: ExactNumericInrValue;
    usableValueDeltaInr: ExactNumericInrValue;
    damagedBasisDeltaInr: ExactNumericInrValue;
    recoveredValueInr: ExactNumericInrValue | null;
    writeoffExpenseInr: ExactNumericInrValue;
    impairmentLossInr: ExactNumericInrValue;
  } | null;
}

export interface DamageRecoveryRequestDetailData {
  request: DamageRecoveryRequestListItem;
  currentBalance: {
    balanceId: string | null;
    onHandQty: number;
    damagedQty: number;
    pendingRecoveryRequestedQty: number;
    availableDamagedQty: number;
    hasReservationOverflow: boolean;
  };
  linkedMovement: DamageMovementItem | null;
}

export interface DamageRecoveryRequestDetailResult {
  ok: boolean;
  notFound: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: DamageRecoveryRequestDetailData | null;
}

export interface DamageOperationWarehouseOption extends DamageWarehouseSummary {
  isDefault: boolean;
  city: string | null;
  state: string | null;
}

export interface DamageOperationUsableBalanceItem {
  id: string;
  warehouseId: string;
  companyProductId: string;
  onHandQty: number;
  reservedQty: number;
  availableQty: number;
  damagedQty: number;
  hasReservationOverflow: boolean;
  updatedAt: string;
}

export interface DamageOperationDamagedBalanceItem {
  id: string;
  warehouseId: string;
  companyProductId: string;
  warehouseIsActive: boolean;
  onHandQty: number;
  damagedQty: number;
  pendingRecoveryRequestedQty: number;
  availableDamagedQty: number;
  hasReservationOverflow: boolean;
  reservedSerialIds: string[];
  canRequestRecoveryReview: boolean;
  canRecover: boolean;
  canWriteOff: boolean;
  updatedAt: string;
  financialSummary: DamageRecoveryFinancialSummary;
  financial: DamagedInventoryFinancialContext | null;
}

export interface DamageOperationContextData {
  warehouses: DamageOperationWarehouseOption[];
  products: DamageProductSummary[];
  usableBalances: DamageOperationUsableBalanceItem[];
  damagedBalances: DamageOperationDamagedBalanceItem[];
}

export interface DamageOperationContextResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: DamageOperationContextData;
}

export interface DamageAvailableSerialOption {
  id: string;
  serialNumber: string;
  status: string;
}

export interface DamageAvailableSerialsResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  items: DamageAvailableSerialOption[];
}

export interface DamagedSerialOption {
  id: string;
  serialNumber: string;
  status: string;
  notes: string | null;
  isReservedByPendingRequest: boolean;
  pendingRequestId: string | null;
}

export interface DamagedSerialsResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  items: DamagedSerialOption[];
}

export interface DamageMovementsListData {
  items: DamageMovementItem[];
  pagination: {
    totalCount: number;
    totalPages: number;
    page: number;
    pageSize: number;
    from: number;
    to: number;
  };
}

export interface DamageMovementsListResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: DamageMovementsListData;
}

type WarehouseQueryRow = {
  id: string;
  company_id: string;
  name: string;
  code: string | null;
  warehouse_type: string;
  is_active: boolean;
};

type WarehouseOpQueryRow = WarehouseQueryRow & {
  is_default: boolean;
  city: string | null;
  state: string | null;
};

type ProductQueryRow = {
  id: string;
  company_id: string;
  name: string;
  sku: string | null;
  category: string;
  product_type: string | null;
  brand: string | null;
  model_number: string | null;
  unit_of_measure: string;
  is_archived: boolean;
  is_serial_tracked: boolean;
};

type BalanceQueryRow = {
  id: string;
  company_id: string;
  warehouse_id: string;
  company_product_id: string;
  on_hand_qty: number;
  reserved_qty: number;
  damaged_qty: number;
  reorder_level: number | null;
  updated_at: string;
};

type PendingRequestSliceRow = Pick<
  InventoryDamageRecoveryRequestsRow,
  "id" | "company_id" | "warehouse_id" | "company_product_id" | "requested_qty" | "status"
>;

type SerialLookupRow = {
  id: string;
  company_id: string;
  company_product_id: string;
  warehouse_id: string | null;
  serial_number: string;
  status: string;
  notes: string | null;
};

type MovementQueryRow = {
  id: string;
  company_id: string;
  company_product_id: string;
  warehouse_id: string;
  movement_type: string;
  quantity: number;
  reference_type: string | null;
  reference_id: string | null;
  reason: string | null;
  notes: string | null;
  created_by: string;
  created_at: string;
};

type ValuationQueryRow = {
  id: string;
  company_id: string;
  warehouse_id: string;
  company_product_id: string;
  usable_value_inr: number | string;
  avg_unit_cost_inr: number | string;
  damaged_cost_basis_inr: number | string;
  cumulative_writeoff_inr: number | string;
  cumulative_impairment_inr: number | string;
};

type MovementCostQueryRow = {
  id: string;
  company_id: string;
  movement_id: string;
  unit_cost_inr: number | string;
  usable_value_delta_inr: number | string;
  damaged_basis_before_inr: number | string;
  damaged_basis_after_inr: number | string;
  damaged_basis_delta_inr: number | string;
  recovered_value_inr: number | string | null;
  writeoff_expense_inr: number | string;
  impairment_loss_inr: number | string;
};

function makePairKey(warehouseId: string, productId: string): string {
  return `${warehouseId}:${productId}`;
}

function buildFallbackWarehouse(warehouseId: string): DamageWarehouseSummary {
  return {
    id: warehouseId,
    name: "Unknown warehouse",
    code: null,
    warehouseType: "unknown",
    isActive: false,
  };
}

function buildFallbackProduct(productId: string): DamageProductSummary {
  return {
    id: productId,
    name: "Unknown product",
    sku: null,
    category: "other",
    productType: null,
    brand: null,
    modelNumber: null,
    unitOfMeasure: "nos",
    isArchived: false,
    isSerialTracked: false,
  };
}

function toWarehouseSummary(row: WarehouseQueryRow): DamageWarehouseSummary {
  return {
    id: row.id,
    name: row.name,
    code: row.code,
    warehouseType: row.warehouse_type,
    isActive: row.is_active,
  };
}

function toProductSummary(row: ProductQueryRow): DamageProductSummary {
  return {
    id: row.id,
    name: row.name,
    sku: row.sku,
    category: row.category,
    productType: row.product_type,
    brand: row.brand,
    modelNumber: row.model_number,
    unitOfMeasure: row.unit_of_measure,
    isArchived: row.is_archived,
    isSerialTracked: Boolean(row.is_serial_tracked),
  };
}

class DamageFinancialParseError extends Error {
  constructor(message = "Inventory financial record contains invalid INR data.") {
    super(message);
    this.name = "DamageFinancialParseError";
  }
}

function readRequiredExactInr(
  value: number | string | null | undefined,
  options: { maxDecimals?: 2 | 4; allowNegative?: boolean } = {}
): ExactNumericInrValue {
  const parsed = readExactRpcInrAmount(value, options);
  if (parsed === null) {
    throw new DamageFinancialParseError(
      "Inventory financial record contains an invalid or unsupported INR value."
    );
  }
  return parsed;
}

function inrToExactPaise(value: ExactNumericInrValue): bigint {
  const str = typeof value === "number" ? value.toFixed(2) : value;
  const neg = str.startsWith("-");
  const unsigned = neg ? str.slice(1) : str;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  const paise = BigInt(`${intPart}${fracPart.padEnd(2, "0")}`);
  return neg ? -paise : paise;
}

function readNonPositiveInrDeltaAbs(
  value: number | string | null | undefined
): ExactNumericInrValue {
  const delta = readRequiredExactInr(value, {
    maxDecimals: 2,
    allowNegative: true,
  });
  if (typeof delta === "number") {
    if (delta > 0) {
      throw new DamageFinancialParseError(
        "Recovery movement damaged basis delta must be zero or negative."
      );
    }
    return delta === 0 ? 0 : -delta;
  }
  if (!delta.startsWith("-")) {
    throw new DamageFinancialParseError(
      "Recovery movement damaged basis delta must be zero or negative."
    );
  }
  return delta.slice(1);
}

function buildSafeDamageRecoveryFinancialSummary(input: {
  canReadValuation: boolean;
  carryingCostInr?: number | string | null;
  recoveredValueInr?: number | string | null;
}): DamageRecoveryFinancialSummary {
  try {
    return formatDamageRecoveryFinancialSummary(input);
  } catch {
    throw new DamageFinancialParseError(
      "Inventory financial summary contains an invalid or unsupported INR value."
    );
  }
}

function buildDamageRecoveryRequestFinancialProjection(input: {
  status: DamageRecoveryRequestStatus;
  canReadValuation: boolean;
  valRow: ValuationQueryRow | null;
  costRow: MovementCostQueryRow | null;
}): {
  financial: DamageRecoveryRequestFinancialContext | null;
  financialSummary: DamageRecoveryFinancialSummary;
} {
  if (input.canReadValuation !== true) {
    return {
      financial: null,
      financialSummary: buildSafeDamageRecoveryFinancialSummary({
        canReadValuation: false,
      }),
    };
  }

  const damagedCostBasisInr = input.valRow
    ? readRequiredExactInr(input.valRow.damaged_cost_basis_inr, {
        maxDecimals: 2,
      })
    : null;

  if (!input.costRow) {
    return {
      financial: {
        damagedCostBasisInr,
        recoveredValueInr: null,
        impairmentLossInr: null,
        damagedBasisRemovedInr: null,
      },
      financialSummary: buildSafeDamageRecoveryFinancialSummary({
        canReadValuation: true,
        carryingCostInr:
          input.status === "pending" ? damagedCostBasisInr : null,
        recoveredValueInr: null,
      }),
    };
  }

  const requestCarryingBasisInr = readNonPositiveInrDeltaAbs(
    input.costRow.damaged_basis_delta_inr
  );
  if (
    input.costRow.recovered_value_inr === null ||
    input.costRow.recovered_value_inr === undefined
  ) {
    throw new DamageFinancialParseError(
      "Linked recovery cost record is missing recovered INR value."
    );
  }

  const recoveredValueInr = readRequiredExactInr(
    input.costRow.recovered_value_inr,
    { maxDecimals: 2 }
  );
  const impairmentLossInr = readRequiredExactInr(
    input.costRow.impairment_loss_inr,
    { maxDecimals: 2 }
  );
  const damagedBasisRemovedInr = readRequiredExactInr(
    input.costRow.damaged_basis_delta_inr,
    { maxDecimals: 2, allowNegative: true }
  );

  const carryingPaise = inrToExactPaise(requestCarryingBasisInr);
  const recoveredPaise = inrToExactPaise(recoveredValueInr);
  const impairmentPaise = inrToExactPaise(impairmentLossInr);
  if (
    recoveredPaise > carryingPaise ||
    carryingPaise - recoveredPaise !== impairmentPaise
  ) {
    throw new DamageFinancialParseError(
      "Recovery financial ledger values violate damaged-basis conservation."
    );
  }

  return {
    financial: {
      damagedCostBasisInr,
      recoveredValueInr,
      impairmentLossInr,
      damagedBasisRemovedInr,
    },
    financialSummary: buildSafeDamageRecoveryFinancialSummary({
      canReadValuation: true,
      carryingCostInr: requestCarryingBasisInr,
      recoveredValueInr,
    }),
  };
}

function buildFinancialContextFromValuation(
  valuation: ValuationQueryRow
): DamagedInventoryFinancialContext {
  return {
    damagedCostBasisInr: readRequiredExactInr(valuation.damaged_cost_basis_inr, {
      maxDecimals: 2,
    }),
    usableValueInr: readRequiredExactInr(valuation.usable_value_inr, {
      maxDecimals: 2,
    }),
    avgUnitCostInr: readRequiredExactInr(valuation.avg_unit_cost_inr, {
      maxDecimals: 4,
    }),
    cumulativeWriteoffInr: readRequiredExactInr(
      valuation.cumulative_writeoff_inr,
      { maxDecimals: 2 }
    ),
    cumulativeImpairmentInr: readRequiredExactInr(
      valuation.cumulative_impairment_inr,
      { maxDecimals: 2 }
    ),
  };
}

/**
 * Fetches `inventory_valuations` rows strictly scoped to the provided
 * `(warehouseId, companyProductId)` pairs and bounded by `STAGE2H_IN_CHUNK_SIZE`
 * per warehouse, never executing when `capabilities.canReadValuation !== true`.
 */
async function fetchValuationsForPairs(
  supabase: SupabaseServerClient,
  companyId: string,
  capabilities: Pick<InventoryCapabilities, "canReadValuation">,
  pairs: ReadonlyArray<{ warehouseId: string; companyProductId: string }>
): Promise<{
  valuationByPair: Map<string, ValuationQueryRow>;
  error: Stage2HQueryDbError | null;
}> {
  const valuationByPair = new Map<string, ValuationQueryRow>();
  if (pairs.length === 0) {
    return { valuationByPair, error: null };
  }

  const productsByWarehouse = new Map<string, Set<string>>();
  const allowedPairKeys = new Set<string>();
  for (const pair of pairs) {
    allowedPairKeys.add(makePairKey(pair.warehouseId, pair.companyProductId));
    const set =
      productsByWarehouse.get(pair.warehouseId) ?? new Set<string>();
    set.add(pair.companyProductId);
    productsByWarehouse.set(pair.warehouseId, set);
  }

  const warehouseIds = Array.from(productsByWarehouse.keys()).sort();

  const scopedResult = await runValuationScopedQuery(capabilities, async () => {
    const collected: ValuationQueryRow[] = [];
    for (const whChunk of chunkQueryIds(warehouseIds, 20)) {
      const chunkResults = await Promise.all(
        whChunk.map(async (whId) => {
          const prodIds = Array.from(productsByWarehouse.get(whId) ?? []).sort();
          return await fetchCompanyRowsByIdChunks<ValuationQueryRow>(
            companyId,
            prodIds,
            async (scopedCompanyId, idChunk) =>
              await supabase
                .from("inventory_valuations")
                .select(
                  "id, company_id, warehouse_id, company_product_id, usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr, cumulative_writeoff_inr, cumulative_impairment_inr"
                )
                .eq("company_id", scopedCompanyId)
                .eq("warehouse_id", whId)
                .in("company_product_id", [...idChunk])
          );
        })
      );

      for (const res of chunkResults) {
        if (res.error) {
          return { data: null, error: res.error };
        }
        collected.push(...res.rows);
      }
    }
    return { data: collected, error: null };
  });

  if (scopedResult.error) {
    return { valuationByPair, error: scopedResult.error };
  }

  if (scopedResult.executed && Array.isArray(scopedResult.data)) {
    for (const valRow of scopedResult.data) {
      const pairKey = makePairKey(valRow.warehouse_id, valRow.company_product_id);
      if (allowedPairKeys.has(pairKey)) {
        valuationByPair.set(pairKey, valRow);
      }
    }
  }

  return { valuationByPair, error: null };
}

function normalizeDefaultOverviewFilters(
  rawFilters?: DamageOverviewFilterInput
): DamageOverviewFilter {
  const safe = rawFilters && typeof rawFilters === "object" ? rawFilters : {};
  return {
    warehouseId:
      typeof safe.warehouseId === "string" ? safe.warehouseId : undefined,
    onlyUnreservedDamaged: Boolean(safe.onlyUnreservedDamaged),
    onlySerialTracked: Boolean(safe.onlySerialTracked),
    query: typeof safe.query === "string" ? safe.query.trim() : undefined,
    page: 1,
    pageSize: DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE,
  };
}

function normalizeDefaultRequestFilters(
  rawFilters?: RecoveryRequestFilterInput
): RecoveryRequestFilter {
  const safe = rawFilters && typeof rawFilters === "object" ? rawFilters : {};
  return {
    status: "all",
    warehouseId:
      typeof safe.warehouseId === "string" ? safe.warehouseId : undefined,
    companyProductId:
      typeof safe.companyProductId === "string"
        ? safe.companyProductId
        : undefined,
    dateFrom: typeof safe.dateFrom === "string" ? safe.dateFrom : undefined,
    dateTo: typeof safe.dateTo === "string" ? safe.dateTo : undefined,
    query: typeof safe.query === "string" ? safe.query.trim() : undefined,
    page: 1,
    pageSize: DEFAULT_RECOVERY_REQUEST_PAGE_SIZE,
  };
}

async function resolveSupabaseClient(
  deps?: Stage2HInventoryQueryDeps
): Promise<SupabaseServerClient> {
  if (deps?.supabase) {
    return deps.supabase;
  }
  return await createSupabaseServerClient();
}

/**
 * Resolves actor display names strictly for verified members of `companyId`.
 * `profiles` RLS grants `shares_active_company(id)` across any shared tenant,
 * so user IDs are filtered through company-scoped `company_memberships` and
 * chunked into `STAGE2H_IN_CHUNK_SIZE` (`100`) IDs per `profiles` query.
 */
async function resolveTenantActorDisplayNames(
  supabase: SupabaseServerClient,
  companyId: string,
  rawUserIds: ReadonlyArray<string | null | undefined>
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(
      rawUserIds.filter(
        (id): id is string => typeof id === "string" && UUID_PATTERN.test(id)
      )
    )
  );
  if (uniqueIds.length === 0) {
    return new Map();
  }

  const { rows: membershipRows, error: membershipError } =
    await fetchCompanyRowsByIdChunks<{ company_id: string; user_id: string }>(
      companyId,
      uniqueIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("company_memberships")
          .select("company_id, user_id")
          .eq("company_id", scopedCompanyId)
          .in("user_id", [...idChunk])
    );

  if (membershipError || membershipRows.length === 0) {
    return new Map();
  }

  const verifiedMemberIds = Array.from(
    new Set(membershipRows.map((row) => row.user_id))
  ).sort();
  const verifiedMemberSet = new Set(verifiedMemberIds);
  const actorMap = new Map<string, string>();

  for (const idChunk of chunkQueryIds(
    verifiedMemberIds,
    STAGE2H_IN_CHUNK_SIZE
  )) {
    const { data: profiles, error: profilesError } = await supabase
      .from("profiles")
      .select("id, full_name")
      .in("id", [...idChunk]);

    if (profilesError || !Array.isArray(profiles)) {
      continue;
    }

    for (const profile of profiles) {
      if (
        typeof profile.id === "string" &&
        verifiedMemberSet.has(profile.id) &&
        typeof profile.full_name === "string" &&
        profile.full_name.trim().length > 0
      ) {
        actorMap.set(profile.id, profile.full_name.trim());
      }
    }
  }

  return actorMap;
}

function summarizePendingRequestsByPair(
  pendingRows: ReadonlyArray<PendingRequestSliceRow>
): Map<string, { totalMilli: bigint; count: number }> {
  const map = new Map<string, { totalMilli: bigint; count: number }>();
  for (const req of pendingRows) {
    if (req.status !== "pending") {
      continue;
    }
    const key = makePairKey(req.warehouse_id, req.company_product_id);
    const reqMilli = qtyToMilliUnits(req.requested_qty);
    const existing = map.get(key);
    if (existing) {
      existing.totalMilli += reqMilli;
      existing.count += 1;
    } else {
      map.set(key, { totalMilli: reqMilli, count: 1 });
    }
  }
  return map;
}

function matchesSearchText(
  haystackParts: ReadonlyArray<string | null | undefined>,
  query: string
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return true;
  }
  return haystackParts.some(
    (part) => typeof part === "string" && part.toLowerCase().includes(needle)
  );
}

function mapDamageMovementRow(
  movement: MovementQueryRow,
  productMap: Map<string, DamageProductSummary>,
  warehouseMap: Map<string, DamageWarehouseSummary>,
  actorMap: Map<string, string>,
  costRow: MovementCostQueryRow | null,
  capabilities: InventoryCapabilities
): DamageMovementItem {
  const movementType = movement.movement_type as InventoryMovementType;
  const item: DamageMovementItem = {
    id: movement.id,
    companyProductId: movement.company_product_id,
    productName:
      productMap.get(movement.company_product_id)?.name ?? "Unknown product",
    warehouseId: movement.warehouse_id,
    warehouseName:
      warehouseMap.get(movement.warehouse_id)?.name ?? "Unknown warehouse",
    movementType,
    movementTypeLabel: formatMovementType(movementType),
    direction: getMovementDirection(movementType),
    quantity: Number(movement.quantity),
    referenceType: movement.reference_type,
    referenceId: movement.reference_id,
    reason: movement.reason,
    notes: movement.notes,
    createdBy: movement.created_by,
    createdByName: actorMap.get(movement.created_by) ?? null,
    createdAt: movement.created_at,
    financial:
      capabilities.canReadValuation === true && costRow
        ? (() => {
            if (
              movementType === "damage_recovery" &&
              (costRow.recovered_value_inr === null ||
                costRow.recovered_value_inr === undefined)
            ) {
              throw new DamageFinancialParseError(
                "Damage recovery movement cost record is missing recovered INR value."
              );
            }
            return {
              unitCostInr: readRequiredExactInr(costRow.unit_cost_inr, {
                maxDecimals: 4,
              }),
              usableValueDeltaInr: readRequiredExactInr(
                costRow.usable_value_delta_inr,
                { maxDecimals: 2, allowNegative: true }
              ),
              damagedBasisDeltaInr: readRequiredExactInr(
                costRow.damaged_basis_delta_inr,
                { maxDecimals: 2, allowNegative: true }
              ),
              recoveredValueInr:
                costRow.recovered_value_inr === null
                  ? null
                  : readRequiredExactInr(costRow.recovered_value_inr, {
                      maxDecimals: 2,
                    }),
              writeoffExpenseInr: readRequiredExactInr(
                costRow.writeoff_expense_inr,
                { maxDecimals: 2 }
              ),
              impairmentLossInr: readRequiredExactInr(
                costRow.impairment_loss_inr,
                { maxDecimals: 2 }
              ),
            };
          })()
        : null,
  };

  return redactFinancialDamageFields(
    item as unknown as Record<string, unknown>,
    capabilities.canReadValuation === true
  ) as unknown as DamageMovementItem;
}

export async function listDamagedInventoryOverview(
  context: WorkspaceAuthorizationContext,
  rawFilters?: DamageOverviewFilterInput,
  deps?: Stage2HInventoryQueryDeps
): Promise<DamagedInventoryOverviewResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const parsed = damageOverviewFilterSchema.safeParse(rawFilters ?? {});
  if (!parsed.success) {
    const fallbackFilters = normalizeDefaultOverviewFilters(rawFilters);
    return {
      ok: false,
      schemaPending: false,
      error:
        parsed.error.issues[0]?.message ??
        "Invalid damaged inventory filter parameters.",
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, 1, fallbackFilters.pageSize),
        filters: fallbackFilters,
      },
    };
  }

  const filters = parsed.data;
  const supabase = await resolveSupabaseClient(deps);

  const [balancesResult, pendingRequestsResult] = await Promise.all([
    fetchCompanyRowsInBatches<BalanceQueryRow>(
      context.companyId,
      async (scopedCompanyId, from, to) => {
        let q = supabase
          .from("inventory_balances")
          .select(
            "id, company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, updated_at"
          )
          .eq("company_id", scopedCompanyId)
          .gt("damaged_qty", 0);

        if (filters.warehouseId) {
          q = q.eq("warehouse_id", filters.warehouseId);
        }

        return await q
          .order("damaged_qty", { ascending: false })
          .order("id", { ascending: true })
          .range(from, to);
      }
    ),
    fetchCompanyRowsInBatches<PendingRequestSliceRow>(
      context.companyId,
      async (scopedCompanyId, from, to) => {
        let q = fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_requests"
        )
          .select(
            "id, company_id, warehouse_id, company_product_id, requested_qty, status"
          )
          .eq("company_id", scopedCompanyId)
          .eq("status", "pending");

        if (filters.warehouseId) {
          q = q.eq("warehouse_id", filters.warehouseId);
        }

        return await q.order("id", { ascending: true }).range(from, to);
      }
    ),
  ]);

  const initialError = balancesResult.error ?? pendingRequestsResult.error;
  if (initialError) {
    const failure = normalizeStage2HQueryFailure(initialError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, filters.page, filters.pageSize),
        filters,
      },
    };
  }

  if (balancesResult.rows.length === 0) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, filters.page, filters.pageSize),
        filters,
      },
    };
  }

  const warehouseIds = Array.from(
    new Set(balancesResult.rows.map((row) => row.warehouse_id))
  );
  const productIds = Array.from(
    new Set(balancesResult.rows.map((row) => row.company_product_id))
  );

  const [warehousesResult, productsResult] = await Promise.all([
    fetchCompanyRowsByIdChunks<WarehouseQueryRow>(
      context.companyId,
      warehouseIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("warehouses")
          .select("id, company_id, name, code, warehouse_type, is_active")
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    fetchCompanyRowsByIdChunks<ProductQueryRow>(
      context.companyId,
      productIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("company_products")
          .select(
            "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
          )
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
  ]);

  const metaError = warehousesResult.error ?? productsResult.error;
  if (metaError) {
    const failure = normalizeStage2HQueryFailure(metaError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, filters.page, filters.pageSize),
        filters,
      },
    };
  }

  const warehouseMap = new Map<string, DamageWarehouseSummary>(
    warehousesResult.rows.map((w) => [w.id, toWarehouseSummary(w)])
  );
  const productMap = new Map<string, DamageProductSummary>(
    productsResult.rows.map((p) => [p.id, toProductSummary(p)])
  );
  const pendingByPair = summarizePendingRequestsByPair(
    pendingRequestsResult.rows
  );

  type IntermediateRow = {
    row: BalanceQueryRow;
    warehouse: DamageWarehouseSummary;
    product: DamageProductSummary;
    availableUsableQty: number;
    damagedQty: number;
    pendingRecoveryRequestedQty: number;
    availableDamagedQty: number;
    hasReservationOverflow: boolean;
    pendingRequestCount: number;
    damagedMilli: bigint;
    availableDamagedMilli: bigint;
  };

  const filteredRows: IntermediateRow[] = [];

  for (const row of balancesResult.rows) {
    const warehouse =
      warehouseMap.get(row.warehouse_id) ??
      buildFallbackWarehouse(row.warehouse_id);
    const product =
      productMap.get(row.company_product_id) ??
      buildFallbackProduct(row.company_product_id);

    if (filters.onlySerialTracked && !product.isSerialTracked) {
      continue;
    }

    if (
      filters.query &&
      !matchesSearchText(
        [
          product.name,
          product.sku,
          product.brand,
          product.modelNumber,
          warehouse.name,
          warehouse.code,
        ],
        filters.query
      )
    ) {
      continue;
    }

    const usable = computeAvailableQuantity({
      onHandQty: Number(row.on_hand_qty),
      reservedQty: Number(row.reserved_qty),
    });

    const pairKey = makePairKey(row.warehouse_id, row.company_product_id);
    const pendingAgg = pendingByPair.get(pairKey);
    const pendingRecoveryRequestedQty = pendingAgg
      ? milliUnitsToNumber(pendingAgg.totalMilli)
      : 0;
    const damagedAvailability = computeAvailableDamagedQuantity({
      damagedQty: row.damaged_qty,
      pendingRecoveryRequestedQty,
    });

    if (
      filters.onlyUnreservedDamaged &&
      (damagedAvailability.availableDamagedQty <= 0 ||
        damagedAvailability.hasReservationOverflow)
    ) {
      continue;
    }

    filteredRows.push({
      row,
      warehouse,
      product,
      availableUsableQty: usable.availableQty,
      damagedQty: damagedAvailability.damagedQty,
      pendingRecoveryRequestedQty:
        damagedAvailability.pendingRecoveryRequestedQty,
      availableDamagedQty: damagedAvailability.availableDamagedQty,
      hasReservationOverflow: damagedAvailability.hasReservationOverflow,
      pendingRequestCount: pendingAgg?.count ?? 0,
      damagedMilli: qtyToMilliUnits(damagedAvailability.damagedQty),
      availableDamagedMilli: qtyToMilliUnits(
        damagedAvailability.availableDamagedQty
      ),
    });
  }

  filteredRows.sort((a, b) => {
    if (a.damagedMilli !== b.damagedMilli) {
      return b.damagedMilli > a.damagedMilli ? 1 : -1;
    }
    if (a.availableDamagedMilli !== b.availableDamagedMilli) {
      return b.availableDamagedMilli > a.availableDamagedMilli ? 1 : -1;
    }
    const whCmp = a.warehouse.name.localeCompare(b.warehouse.name);
    if (whCmp !== 0) {
      return whCmp;
    }
    const prodCmp = a.product.name.localeCompare(b.product.name);
    if (prodCmp !== 0) {
      return prodCmp;
    }
    return a.row.id.localeCompare(b.row.id);
  });

  const pagination = computePaginationWindow(
    filteredRows.length,
    filters.page,
    filters.pageSize
  );
  const pageSlice =
    filteredRows.length === 0
      ? []
      : filteredRows.slice(pagination.from, pagination.to + 1);

  const pagePairs = pageSlice.map((entry) => ({
    warehouseId: entry.row.warehouse_id,
    companyProductId: entry.row.company_product_id,
  }));

  const { valuationByPair: valuationMap, error: valuationError } =
    await fetchValuationsForPairs(
      supabase,
      context.companyId,
      capabilities,
      pagePairs
    );

  if (valuationError) {
    const failure = normalizeStage2HQueryFailure(valuationError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination,
        filters: { ...filters, page: pagination.page },
      },
    };
  }

  let items: DamagedInventoryOverviewItem[];
  try {
    items = pageSlice.map((entry) => {
      const pairKey = makePairKey(
        entry.row.warehouse_id,
        entry.row.company_product_id
      );
      const valRow =
        capabilities.canReadValuation === true
          ? (valuationMap.get(pairKey) ?? null)
          : null;

      const financialContext =
        capabilities.canReadValuation === true && valRow
          ? buildFinancialContextFromValuation(valRow)
          : null;

      const financialSummary = buildSafeDamageRecoveryFinancialSummary({
        canReadValuation: capabilities.canReadValuation === true,
        carryingCostInr: valRow?.damaged_cost_basis_inr ?? null,
      });

      const dto: DamagedInventoryOverviewItem = {
        balanceId: entry.row.id,
        warehouseId: entry.row.warehouse_id,
        companyProductId: entry.row.company_product_id,
        warehouse: entry.warehouse,
        product: entry.product,
        onHandQty: Number(entry.row.on_hand_qty),
        reservedQty: Number(entry.row.reserved_qty),
        availableUsableQty: entry.availableUsableQty,
        damagedQty: entry.damagedQty,
        pendingRecoveryRequestedQty: entry.pendingRecoveryRequestedQty,
        availableDamagedQty: entry.availableDamagedQty,
        hasReservationOverflow: entry.hasReservationOverflow,
        pendingRequestCount: entry.pendingRequestCount,
        updatedAt: entry.row.updated_at,
        canRequestRecoveryReview:
          capabilities.canManageDamage &&
          entry.warehouse.isActive &&
          entry.availableDamagedQty > 0 &&
          !entry.hasReservationOverflow,
        canRecover:
          capabilities.canManageValuation &&
          entry.warehouse.isActive &&
          entry.availableDamagedQty > 0 &&
          !entry.hasReservationOverflow,
        canWriteOff:
          capabilities.canManageValuation &&
          entry.availableDamagedQty > 0 &&
          !entry.hasReservationOverflow,
        financialSummary,
        financial: financialContext,
      };

      return redactFinancialDamageFields(
        dto as unknown as Record<string, unknown>,
        capabilities.canReadValuation === true
      ) as unknown as DamagedInventoryOverviewItem;
    });
  } catch (err) {
    if (err instanceof DamageFinancialParseError) {
      return {
        ok: false,
        schemaPending: false,
        error: err.message,
        capabilities,
        data: {
          items: [],
          pagination,
          filters: { ...filters, page: pagination.page },
        },
      };
    }
    throw err;
  }

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      items,
      pagination,
      filters: { ...filters, page: pagination.page },
    },
  };
}

export async function listDamageRecoveryRequests(
  context: WorkspaceAuthorizationContext,
  rawFilters?: RecoveryRequestFilterInput,
  deps?: Stage2HInventoryQueryDeps
): Promise<DamageRecoveryRequestListResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const parsed = recoveryRequestFilterSchema.safeParse(rawFilters ?? {});
  if (!parsed.success) {
    const fallbackFilters = normalizeDefaultRequestFilters(rawFilters);
    return {
      ok: false,
      schemaPending: false,
      error:
        parsed.error.issues[0]?.message ??
        "Invalid recovery request filter parameters.",
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, 1, fallbackFilters.pageSize),
        filters: fallbackFilters,
      },
    };
  }

  const filters = parsed.data;
  const supabase = await resolveSupabaseClient(deps);

  const buildRequestsPageQuery = (pageNumber: number) => {
    let q = fromMigration0021Table(
      supabase,
      "inventory_damage_recovery_requests"
    )
      .select(
        "id, company_id, warehouse_id, company_product_id, requested_qty, status, request_reason, request_notes, requested_by, requested_at, reviewed_by, reviewed_at, review_notes, recovery_movement_id, created_at, updated_at",
        { count: "exact" }
      )
      .eq("company_id", context.companyId);

    if (filters.status !== "all") {
      q = q.eq("status", filters.status);
    }
    if (filters.warehouseId) {
      q = q.eq("warehouse_id", filters.warehouseId);
    }
    if (filters.companyProductId) {
      q = q.eq("company_product_id", filters.companyProductId);
    }
    if (filters.dateFrom) {
      q = q.gte("requested_at", `${filters.dateFrom}T00:00:00.000Z`);
    }
    if (filters.dateTo) {
      q = q.lte("requested_at", `${filters.dateTo}T23:59:59.999Z`);
    }
    if (filters.query) {
      const orExpr = buildInventoryIlikeOrFilter(
        ["request_reason", "request_notes"],
        filters.query
      );
      if (orExpr) {
        q = q.or(orExpr);
      }
    }

    const offset = (pageNumber - 1) * filters.pageSize;
    const end = offset + filters.pageSize - 1;

    return q
      .order("requested_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, end);
  };

  const {
    data: initialRows,
    error: requestError,
    count: rawCount,
  } = await buildRequestsPageQuery(filters.page);
  let rawRequestRows = initialRows;

  if (requestError) {
    const failure = normalizeStage2HQueryFailure(requestError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, filters.page, filters.pageSize),
        filters,
      },
    };
  }

  const totalCount = typeof rawCount === "number" ? rawCount : 0;
  const pagination = computePaginationWindow(
    totalCount,
    filters.page,
    filters.pageSize
  );

  if (totalCount > 0 && pagination.page !== filters.page) {
    const clampedResult = await buildRequestsPageQuery(pagination.page);
    if (clampedResult.error) {
      const failure = normalizeStage2HQueryFailure(clampedResult.error);
      return {
        ok: false,
        schemaPending: failure.migrationPending,
        error: failure.errorMessage,
        capabilities,
        data: {
          items: [],
          pagination,
          filters: { ...filters, page: pagination.page },
        },
      };
    }
    rawRequestRows = clampedResult.data;
  }

  const requestRows = (rawRequestRows ?? []) as InventoryDamageRecoveryRequestsRow[];
  for (const row of requestRows) {
    if (row.company_id !== context.companyId) {
      return {
        ok: false,
        schemaPending: false,
        error: "Cross-tenant damage recovery request rejected.",
        capabilities,
        data: {
          items: [],
          pagination,
          filters: { ...filters, page: pagination.page },
        },
      };
    }
  }

  if (requestRows.length === 0) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      capabilities,
      data: {
        items: [],
        pagination,
        filters: { ...filters, page: pagination.page },
      },
    };
  }

  const requestIds = requestRows.map((row) => row.id);
  const warehouseIds = Array.from(
    new Set(requestRows.map((row) => row.warehouse_id))
  );
  const productIds = Array.from(
    new Set(requestRows.map((row) => row.company_product_id))
  );
  const actorIds = requestRows.flatMap((row) => [
    row.requested_by,
    row.reviewed_by,
  ]);
  const approvedMovementIds = Array.from(
    new Set(
      requestRows
        .map((row) => row.recovery_movement_id)
        .filter((id): id is string => typeof id === "string")
    )
  );
  const requestPairs = requestRows.map((row) => ({
    warehouseId: row.warehouse_id,
    companyProductId: row.company_product_id,
  }));

  const [
    warehousesResult,
    productsResult,
    reqSerialsResult,
    actorMap,
    costResult,
    valuationFetchResult,
  ] = await Promise.all([
    fetchCompanyRowsByIdChunks<WarehouseQueryRow>(
      context.companyId,
      warehouseIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("warehouses")
          .select("id, company_id, name, code, warehouse_type, is_active")
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    fetchCompanyRowsByIdChunks<ProductQueryRow>(
      context.companyId,
      productIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("company_products")
          .select(
            "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
          )
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    fetchCompanyRowsByIdChunks<InventoryDamageRecoveryRequestSerialsRow>(
      context.companyId,
      requestIds,
      async (scopedCompanyId, idChunk) =>
        await fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_request_serials"
        )
          .select(
            "id, company_id, request_id, company_product_id, serial_id, is_pending, created_at"
          )
          .eq("company_id", scopedCompanyId)
          .in("request_id", [...idChunk])
    ),
    resolveTenantActorDisplayNames(supabase, context.companyId, actorIds),
    runValuationScopedQuery(capabilities, async () => {
      const result = await fetchCompanyRowsByIdChunks<MovementCostQueryRow>(
        context.companyId,
        approvedMovementIds,
        async (scopedCompanyId, idChunk) =>
          await supabase
            .from("inventory_movement_costs")
            .select(
              "id, company_id, movement_id, unit_cost_inr, usable_value_delta_inr, damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr, recovered_value_inr, writeoff_expense_inr, impairment_loss_inr"
            )
            .eq("company_id", scopedCompanyId)
            .in("movement_id", [...idChunk])
      );
      return { data: result.rows, error: result.error };
    }),
    fetchValuationsForPairs(
      supabase,
      context.companyId,
      capabilities,
      requestPairs
    ),
  ]);

  const childError =
    warehousesResult.error ??
    productsResult.error ??
    reqSerialsResult.error ??
    costResult.error ??
    valuationFetchResult.error;
  if (childError) {
    const failure = normalizeStage2HQueryFailure(childError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination,
        filters: { ...filters, page: pagination.page },
      },
    };
  }

  const serialIds = Array.from(
    new Set(reqSerialsResult.rows.map((link) => link.serial_id))
  );
  const serialNumbersResult = await fetchCompanyRowsByIdChunks<SerialLookupRow>(
    context.companyId,
    serialIds,
    async (scopedCompanyId, idChunk) =>
      await supabase
        .from("inventory_serial_numbers")
        .select(
          "id, company_id, company_product_id, warehouse_id, serial_number, status, notes"
        )
        .eq("company_id", scopedCompanyId)
        .in("id", [...idChunk])
  );

  if (serialNumbersResult.error) {
    const failure = normalizeStage2HQueryFailure(serialNumbersResult.error);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination,
        filters: { ...filters, page: pagination.page },
      },
    };
  }

  const warehouseMap = new Map(
    warehousesResult.rows.map((w) => [w.id, toWarehouseSummary(w)])
  );
  const productMap = new Map(
    productsResult.rows.map((p) => [p.id, toProductSummary(p)])
  );
  const serialRegistryMap = new Map(
    serialNumbersResult.rows.map((s) => [s.id, s])
  );

  const serialsByRequestId = new Map<string, DamageRecoveryRequestSerialItem[]>();
  const sortedLinks = [...reqSerialsResult.rows].sort((a, b) => {
    const c = a.created_at.localeCompare(b.created_at);
    return c !== 0 ? c : a.id.localeCompare(b.id);
  });

  for (const link of sortedLinks) {
    const reg = serialRegistryMap.get(link.serial_id);
    const entry: DamageRecoveryRequestSerialItem = {
      id: link.id,
      requestId: link.request_id,
      serialId: link.serial_id,
      serialNumber: reg?.serial_number ?? link.serial_id,
      serialStatus: reg?.status ?? null,
      isPending: link.is_pending,
    };
    const list = serialsByRequestId.get(link.request_id);
    if (list) {
      list.push(entry);
    } else {
      serialsByRequestId.set(link.request_id, [entry]);
    }
  }

  const costByMovementId = new Map<string, MovementCostQueryRow>();
  if (costResult.executed && Array.isArray(costResult.data)) {
    for (const c of costResult.data) {
      costByMovementId.set(c.movement_id, c);
    }
  }

  const valuationByPair = valuationFetchResult.valuationByPair;

  let items: DamageRecoveryRequestListItem[];
  try {
    items = requestRows.map((row) => {
      const warehouse =
        warehouseMap.get(row.warehouse_id) ??
        buildFallbackWarehouse(row.warehouse_id);
      const product =
        productMap.get(row.company_product_id) ??
        buildFallbackProduct(row.company_product_id);
      const serials = serialsByRequestId.get(row.id) ?? [];

      const costRow =
        capabilities.canReadValuation === true && row.recovery_movement_id
          ? (costByMovementId.get(row.recovery_movement_id) ?? null)
          : null;
      const valRow =
        capabilities.canReadValuation === true
          ? (valuationByPair.get(
              makePairKey(row.warehouse_id, row.company_product_id)
            ) ?? null)
          : null;

      const { financial, financialSummary } =
        buildDamageRecoveryRequestFinancialProjection({
          status: row.status,
          canReadValuation: capabilities.canReadValuation === true,
          valRow,
          costRow,
        });

      const dto: DamageRecoveryRequestListItem = {
        id: row.id,
        warehouseId: row.warehouse_id,
        companyProductId: row.company_product_id,
        warehouse,
        product,
        requestedQty: Number(row.requested_qty),
        status: row.status,
        statusLabel: formatDamageRecoveryRequestStatus(row.status),
        requestReason: row.request_reason,
        requestNotes: row.request_notes,
        requestedBy: row.requested_by,
        requestedByName: actorMap.get(row.requested_by) ?? null,
        requestedAt: row.requested_at,
        reviewedBy: row.reviewed_by,
        reviewedByName: row.reviewed_by
          ? (actorMap.get(row.reviewed_by) ?? null)
          : null,
        reviewedAt: row.reviewed_at,
        reviewNotes: row.review_notes,
        recoveryMovementId: row.recovery_movement_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        serialCount: serials.length,
        serials,
        canCancel: capabilities.canManageDamage && row.status === "pending",
        canReject: capabilities.canManageValuation && row.status === "pending",
        canRecover:
          capabilities.canManageValuation &&
          row.status === "pending" &&
          warehouse.isActive,
        financialSummary,
        financial,
      };

      return redactFinancialDamageFields(
        dto as unknown as Record<string, unknown>,
        capabilities.canReadValuation === true
      ) as unknown as DamageRecoveryRequestListItem;
    });
  } catch (err) {
    if (err instanceof DamageFinancialParseError) {
      return {
        ok: false,
        schemaPending: false,
        error: err.message,
        capabilities,
        data: {
          items: [],
          pagination,
          filters: { ...filters, page: pagination.page },
        },
      };
    }
    throw err;
  }

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      items,
      pagination,
      filters: { ...filters, page: pagination.page },
    },
  };
}

export async function getDamageRecoveryRequestDetail(
  context: WorkspaceAuthorizationContext,
  rawRequestId: string,
  deps?: Stage2HInventoryQueryDeps
): Promise<DamageRecoveryRequestDetailResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const parsedId = recoveryRequestIdSchema.safeParse(rawRequestId);
  if (!parsedId.success) {
    return {
      ok: false,
      notFound: false,
      schemaPending: false,
      error:
        parsedId.error.issues[0]?.message ??
        "Valid recovery request ID is required.",
      capabilities,
      data: null,
    };
  }

  const requestId = parsedId.data;
  const supabase = await resolveSupabaseClient(deps);

  const { data: rawRequest, error: requestError } =
    await fromMigration0021Table(
      supabase,
      "inventory_damage_recovery_requests"
    )
      .select(
        "id, company_id, warehouse_id, company_product_id, requested_qty, status, request_reason, request_notes, requested_by, requested_at, reviewed_by, reviewed_at, review_notes, recovery_movement_id, created_at, updated_at"
      )
      .eq("company_id", context.companyId)
      .eq("id", requestId)
      .maybeSingle();

  if (requestError) {
    const failure = normalizeStage2HQueryFailure(requestError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const requestRow = rawRequest as InventoryDamageRecoveryRequestsRow | null;
  if (!requestRow || requestRow.company_id !== context.companyId) {
    return {
      ok: false,
      notFound: true,
      schemaPending: false,
      error: "Damage recovery request was not found in the active company.",
      capabilities,
      data: null,
    };
  }

  const [
    warehouseResult,
    productResult,
    reqSerialsResult,
    balanceResult,
    pendingReqsResult,
    movementResult,
    valuationResult,
    movementCostResult,
  ] = await Promise.all([
    supabase
      .from("warehouses")
      .select("id, company_id, name, code, warehouse_type, is_active")
      .eq("company_id", context.companyId)
      .eq("id", requestRow.warehouse_id)
      .maybeSingle(),
    supabase
      .from("company_products")
      .select(
        "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
      )
      .eq("company_id", context.companyId)
      .eq("id", requestRow.company_product_id)
      .maybeSingle(),
    fetchCompanyRowsInBatches<InventoryDamageRecoveryRequestSerialsRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_request_serials"
        )
          .select(
            "id, company_id, request_id, company_product_id, serial_id, is_pending, created_at"
          )
          .eq("company_id", scopedCompanyId)
          .eq("request_id", requestId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
    ),
    supabase
      .from("inventory_balances")
      .select(
        "id, company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, updated_at"
      )
      .eq("company_id", context.companyId)
      .eq("warehouse_id", requestRow.warehouse_id)
      .eq("company_product_id", requestRow.company_product_id)
      .maybeSingle(),
    fetchCompanyRowsInBatches<PendingRequestSliceRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_requests"
        )
          .select(
            "id, company_id, warehouse_id, company_product_id, requested_qty, status"
          )
          .eq("company_id", scopedCompanyId)
          .eq("warehouse_id", requestRow.warehouse_id)
          .eq("company_product_id", requestRow.company_product_id)
          .eq("status", "pending")
          .order("id", { ascending: true })
          .range(from, to)
    ),
    requestRow.recovery_movement_id
      ? supabase
          .from("inventory_movements")
          .select(
            "id, company_id, company_product_id, warehouse_id, movement_type, quantity, reference_type, reference_id, reason, notes, created_by, created_at"
          )
          .eq("company_id", context.companyId)
          .eq("id", requestRow.recovery_movement_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    runValuationScopedQuery(capabilities, async () => {
      const res = await supabase
        .from("inventory_valuations")
        .select(
          "id, company_id, warehouse_id, company_product_id, usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr, cumulative_writeoff_inr, cumulative_impairment_inr"
        )
        .eq("company_id", context.companyId)
        .eq("warehouse_id", requestRow.warehouse_id)
        .eq("company_product_id", requestRow.company_product_id)
        .maybeSingle();
      return { data: res.data as ValuationQueryRow | null, error: res.error };
    }),
    runValuationScopedQuery(capabilities, async () => {
      if (!requestRow.recovery_movement_id) {
        return { data: null, error: null };
      }
      const res = await supabase
        .from("inventory_movement_costs")
        .select(
          "id, company_id, movement_id, unit_cost_inr, usable_value_delta_inr, damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr, recovered_value_inr, writeoff_expense_inr, impairment_loss_inr"
        )
        .eq("company_id", context.companyId)
        .eq("movement_id", requestRow.recovery_movement_id)
        .maybeSingle();
      return { data: res.data as MovementCostQueryRow | null, error: res.error };
    }),
  ]);

  const childError =
    warehouseResult.error ??
    productResult.error ??
    reqSerialsResult.error ??
    balanceResult.error ??
    pendingReqsResult.error ??
    movementResult.error ??
    valuationResult.error ??
    movementCostResult.error;
  if (childError) {
    const failure = normalizeStage2HQueryFailure(childError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const warehouseRow = warehouseResult.data as WarehouseQueryRow | null;
  const productRow = productResult.data as ProductQueryRow | null;
  const balanceRow = balanceResult.data as BalanceQueryRow | null;
  const movementRow = movementResult.data as MovementQueryRow | null;

  if (
    (warehouseRow && warehouseRow.company_id !== context.companyId) ||
    (productRow && productRow.company_id !== context.companyId) ||
    (balanceRow && balanceRow.company_id !== context.companyId) ||
    (movementRow && movementRow.company_id !== context.companyId)
  ) {
    return {
      ok: false,
      notFound: false,
      schemaPending: false,
      error: "Cross-tenant damage recovery child record rejected.",
      capabilities,
      data: null,
    };
  }

  const serialIds = Array.from(
    new Set(reqSerialsResult.rows.map((link) => link.serial_id))
  );
  const actorIds = [
    requestRow.requested_by,
    requestRow.reviewed_by,
    movementRow?.created_by,
  ];

  const [serialNumbersResult, actorMap] = await Promise.all([
    fetchCompanyRowsByIdChunks<SerialLookupRow>(
      context.companyId,
      serialIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("inventory_serial_numbers")
          .select(
            "id, company_id, company_product_id, warehouse_id, serial_number, status, notes"
          )
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    resolveTenantActorDisplayNames(supabase, context.companyId, actorIds),
  ]);

  if (serialNumbersResult.error) {
    const failure = normalizeStage2HQueryFailure(serialNumbersResult.error);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const warehouse = warehouseRow
    ? toWarehouseSummary(warehouseRow)
    : buildFallbackWarehouse(requestRow.warehouse_id);
  const product = productRow
    ? toProductSummary(productRow)
    : buildFallbackProduct(requestRow.company_product_id);

  const serialRegistryMap = new Map(
    serialNumbersResult.rows.map((s) => [s.id, s])
  );
  const serials: DamageRecoveryRequestSerialItem[] = reqSerialsResult.rows.map(
    (link) => {
      const reg = serialRegistryMap.get(link.serial_id);
      return {
        id: link.id,
        requestId: link.request_id,
        serialId: link.serial_id,
        serialNumber: reg?.serial_number ?? link.serial_id,
        serialStatus: reg?.status ?? null,
        isPending: link.is_pending,
      };
    }
  );

  const totalPendingMilli = pendingReqsResult.rows.reduce(
    (acc, req) => acc + qtyToMilliUnits(req.requested_qty),
    0n
  );
  const damagedAvailability = computeAvailableDamagedQuantity({
    damagedQty: balanceRow ? Number(balanceRow.damaged_qty) : 0,
    pendingRecoveryRequestedQty: milliUnitsToNumber(totalPendingMilli),
  });

  const valRow =
    capabilities.canReadValuation === true ? valuationResult.data : null;
  const costRow =
    capabilities.canReadValuation === true ? movementCostResult.data : null;

  let request: DamageRecoveryRequestListItem;
  let linkedMovement: DamageMovementItem | null;
  try {
    const { financial, financialSummary } =
      buildDamageRecoveryRequestFinancialProjection({
        status: requestRow.status,
        canReadValuation: capabilities.canReadValuation === true,
        valRow,
        costRow,
      });

    const requestDtoRaw: DamageRecoveryRequestListItem = {
      id: requestRow.id,
      warehouseId: requestRow.warehouse_id,
      companyProductId: requestRow.company_product_id,
      warehouse,
      product,
      requestedQty: Number(requestRow.requested_qty),
      status: requestRow.status,
      statusLabel: formatDamageRecoveryRequestStatus(requestRow.status),
      requestReason: requestRow.request_reason,
      requestNotes: requestRow.request_notes,
      requestedBy: requestRow.requested_by,
      requestedByName: actorMap.get(requestRow.requested_by) ?? null,
      requestedAt: requestRow.requested_at,
      reviewedBy: requestRow.reviewed_by,
      reviewedByName: requestRow.reviewed_by
        ? (actorMap.get(requestRow.reviewed_by) ?? null)
        : null,
      reviewedAt: requestRow.reviewed_at,
      reviewNotes: requestRow.review_notes,
      recoveryMovementId: requestRow.recovery_movement_id,
      createdAt: requestRow.created_at,
      updatedAt: requestRow.updated_at,
      serialCount: serials.length,
      serials,
      canCancel:
        capabilities.canManageDamage && requestRow.status === "pending",
      canReject:
        capabilities.canManageValuation && requestRow.status === "pending",
      canRecover:
        capabilities.canManageValuation &&
        requestRow.status === "pending" &&
        warehouse.isActive,
      financialSummary,
      financial,
    };

    request = redactFinancialDamageFields(
      requestDtoRaw as unknown as Record<string, unknown>,
      capabilities.canReadValuation === true
    ) as unknown as DamageRecoveryRequestListItem;

    const warehouseMap = new Map([[warehouse.id, warehouse]]);
    const productMap = new Map([[product.id, product]]);
    linkedMovement = movementRow
      ? mapDamageMovementRow(
          movementRow,
          productMap,
          warehouseMap,
          actorMap,
          costRow,
          capabilities
        )
      : null;
  } catch (err) {
    if (err instanceof DamageFinancialParseError) {
      return {
        ok: false,
        notFound: false,
        schemaPending: false,
        error: err.message,
        capabilities,
        data: null,
      };
    }
    throw err;
  }

  return {
    ok: true,
    notFound: false,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      request,
      currentBalance: {
        balanceId: balanceRow?.id ?? null,
        onHandQty: balanceRow ? Number(balanceRow.on_hand_qty) : 0,
        damagedQty: damagedAvailability.damagedQty,
        pendingRecoveryRequestedQty:
          damagedAvailability.pendingRecoveryRequestedQty,
        availableDamagedQty: damagedAvailability.availableDamagedQty,
        hasReservationOverflow: damagedAvailability.hasReservationOverflow,
      },
      linkedMovement,
    },
  };
}

export async function getDamageOperationContext(
  context: WorkspaceAuthorizationContext,
  deps?: Stage2HInventoryQueryDeps
): Promise<DamageOperationContextResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_damage");

  const capabilities = resolveTransferDamageCapabilities(context);
  const supabase = await resolveSupabaseClient(deps);

  const [warehousesResult, productsResult, balancesResult, pendingReqsResult] =
    await Promise.all([
      fetchCompanyRowsInBatches<WarehouseOpQueryRow>(
        context.companyId,
        async (scopedCompanyId, from, to) =>
          await supabase
            .from("warehouses")
            .select(
              "id, company_id, name, code, warehouse_type, is_default, is_active, city, state"
            )
            .eq("company_id", scopedCompanyId)
            .order("is_active", { ascending: false })
            .order("is_default", { ascending: false })
            .order("name", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to)
      ),
      fetchCompanyRowsInBatches<ProductQueryRow>(
        context.companyId,
        async (scopedCompanyId, from, to) =>
          await supabase
            .from("company_products")
            .select(
              "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
            )
            .eq("company_id", scopedCompanyId)
            .order("is_archived", { ascending: true })
            .order("name", { ascending: true })
            .order("id", { ascending: true })
            .range(from, to)
      ),
      fetchCompanyRowsInBatches<BalanceQueryRow>(
        context.companyId,
        async (scopedCompanyId, from, to) =>
          await supabase
            .from("inventory_balances")
            .select(
              "id, company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, updated_at"
            )
            .eq("company_id", scopedCompanyId)
            .order("warehouse_id", { ascending: true })
            .order("company_product_id", { ascending: true })
            .range(from, to)
      ),
      fetchCompanyRowsInBatches<PendingRequestSliceRow>(
        context.companyId,
        async (scopedCompanyId, from, to) =>
          await fromMigration0021Table(
            supabase,
            "inventory_damage_recovery_requests"
          )
            .select(
              "id, company_id, warehouse_id, company_product_id, requested_qty, status"
            )
            .eq("company_id", scopedCompanyId)
            .eq("status", "pending")
            .order("id", { ascending: true })
            .range(from, to)
      ),
    ]);

  const initialError =
    warehousesResult.error ??
    productsResult.error ??
    balancesResult.error ??
    pendingReqsResult.error;
  if (initialError) {
    const failure = normalizeStage2HQueryFailure(initialError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        warehouses: [],
        products: [],
        usableBalances: [],
        damagedBalances: [],
      },
    };
  }

  const pendingRequestIds = pendingReqsResult.rows.map((req) => req.id);
  const pendingReqSerialsResult =
    await fetchCompanyRowsByIdChunks<InventoryDamageRecoveryRequestSerialsRow>(
      context.companyId,
      pendingRequestIds,
      async (scopedCompanyId, idChunk) =>
        await fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_request_serials"
        )
          .select(
            "id, company_id, request_id, company_product_id, serial_id, is_pending, created_at"
          )
          .eq("company_id", scopedCompanyId)
          .eq("is_pending", true)
          .in("request_id", [...idChunk])
    );

  if (pendingReqSerialsResult.error) {
    const failure = normalizeStage2HQueryFailure(pendingReqSerialsResult.error);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        warehouses: [],
        products: [],
        usableBalances: [],
        damagedBalances: [],
      },
    };
  }

  const warehouseMap = new Map<string, DamageOperationWarehouseOption>(
    warehousesResult.rows.map((w) => [
      w.id,
      {
        ...toWarehouseSummary(w),
        isDefault: w.is_default,
        city: w.city,
        state: w.state,
      },
    ])
  );
  const productMap = new Map<string, DamageProductSummary>(
    productsResult.rows.map((p) => [p.id, toProductSummary(p)])
  );

  const pendingByPair = summarizePendingRequestsByPair(
    pendingReqsResult.rows
  );
  const requestPairById = new Map(
    pendingReqsResult.rows.map((r) => [
      r.id,
      makePairKey(r.warehouse_id, r.company_product_id),
    ])
  );
  const reservedSerialIdsByPair = new Map<string, Set<string>>();
  for (const link of pendingReqSerialsResult.rows) {
    if (!link.is_pending) {
      continue;
    }
    const pairKey = requestPairById.get(link.request_id);
    if (!pairKey) {
      continue;
    }
    const set = reservedSerialIdsByPair.get(pairKey) ?? new Set<string>();
    set.add(link.serial_id);
    reservedSerialIdsByPair.set(pairKey, set);
  }

  const damagedPairs = balancesResult.rows
    .filter(
      (b) =>
        Number(b.damaged_qty) > 0 &&
        warehouseMap.has(b.warehouse_id) &&
        productMap.has(b.company_product_id)
    )
    .map((b) => ({
      warehouseId: b.warehouse_id,
      companyProductId: b.company_product_id,
    }));

  const { valuationByPair, error: valuationError } =
    await fetchValuationsForPairs(
      supabase,
      context.companyId,
      capabilities,
      damagedPairs
    );

  if (valuationError) {
    const failure = normalizeStage2HQueryFailure(valuationError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        warehouses: [],
        products: [],
        usableBalances: [],
        damagedBalances: [],
      },
    };
  }

  const usableBalances: DamageOperationUsableBalanceItem[] = [];
  const damagedBalances: DamageOperationDamagedBalanceItem[] = [];

  try {
    for (const row of balancesResult.rows) {
      const warehouse = warehouseMap.get(row.warehouse_id);
      const product = productMap.get(row.company_product_id);
      if (!warehouse || !product) {
        continue;
      }

      const onHandQty = Number(row.on_hand_qty);
      const reservedQty = Number(row.reserved_qty);
      const damagedQty = Number(row.damaged_qty);

      if (warehouse.isActive && !product.isArchived && onHandQty > 0) {
        const usable = computeAvailableQuantity({ onHandQty, reservedQty });
        if (usable.availableQty > 0 && !usable.hasReservationOverflow) {
          usableBalances.push({
            id: row.id,
            warehouseId: row.warehouse_id,
            companyProductId: row.company_product_id,
            onHandQty,
            reservedQty,
            availableQty: usable.availableQty,
            damagedQty,
            hasReservationOverflow: usable.hasReservationOverflow,
            updatedAt: row.updated_at,
          });
        }
      }

      if (damagedQty > 0) {
        const pairKey = makePairKey(row.warehouse_id, row.company_product_id);
        const pendingAgg = pendingByPair.get(pairKey);
        const pendingRecoveryRequestedQty = pendingAgg
          ? milliUnitsToNumber(pendingAgg.totalMilli)
          : 0;
        const damagedAvailability = computeAvailableDamagedQuantity({
          damagedQty,
          pendingRecoveryRequestedQty,
        });

        const valRow =
          capabilities.canReadValuation === true
            ? (valuationByPair.get(pairKey) ?? null)
            : null;

        const damagedBalanceRaw: DamageOperationDamagedBalanceItem = {
          id: row.id,
          warehouseId: row.warehouse_id,
          companyProductId: row.company_product_id,
          warehouseIsActive: warehouse.isActive,
          onHandQty,
          damagedQty: damagedAvailability.damagedQty,
          pendingRecoveryRequestedQty:
            damagedAvailability.pendingRecoveryRequestedQty,
          availableDamagedQty: damagedAvailability.availableDamagedQty,
          hasReservationOverflow: damagedAvailability.hasReservationOverflow,
          reservedSerialIds: Array.from(
            reservedSerialIdsByPair.get(pairKey) ?? []
          ).sort(),
          canRequestRecoveryReview:
            capabilities.canManageDamage &&
            warehouse.isActive &&
            damagedAvailability.availableDamagedQty > 0 &&
            !damagedAvailability.hasReservationOverflow,
          canRecover:
            capabilities.canManageValuation &&
            warehouse.isActive &&
            damagedAvailability.availableDamagedQty > 0 &&
            !damagedAvailability.hasReservationOverflow,
          canWriteOff:
            capabilities.canManageValuation &&
            damagedAvailability.availableDamagedQty > 0 &&
            !damagedAvailability.hasReservationOverflow,
          updatedAt: row.updated_at,
          financialSummary: buildSafeDamageRecoveryFinancialSummary({
            canReadValuation: capabilities.canReadValuation === true,
            carryingCostInr: valRow?.damaged_cost_basis_inr ?? null,
          }),
          financial:
            capabilities.canReadValuation === true && valRow
              ? buildFinancialContextFromValuation(valRow)
              : null,
        };

        damagedBalances.push(
          redactFinancialDamageFields(
            damagedBalanceRaw as unknown as Record<string, unknown>,
            capabilities.canReadValuation === true
          ) as unknown as DamageOperationDamagedBalanceItem
        );
      }
    }
  } catch (err) {
    if (err instanceof DamageFinancialParseError) {
      return {
        ok: false,
        schemaPending: false,
        error: err.message,
        capabilities,
        data: {
          warehouses: [],
          products: [],
          usableBalances: [],
          damagedBalances: [],
        },
      };
    }
    throw err;
  }

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      warehouses: Array.from(warehouseMap.values()),
      products: Array.from(productMap.values()),
      usableBalances,
      damagedBalances,
    },
  };
}

export async function listWarehouseProductUsableSerialsForDamage(
  context: WorkspaceAuthorizationContext,
  rawPair: { warehouseId: string; companyProductId: string },
  deps?: Stage2HInventoryQueryDeps
): Promise<DamageAvailableSerialsResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_damage");

  const parsed = warehouseProductPairFilterSchema.safeParse(rawPair);
  if (!parsed.success) {
    return {
      ok: false,
      schemaPending: false,
      error:
        parsed.error.issues[0]?.message ??
        "Valid warehouse ID and product ID are required.",
      items: [],
    };
  }

  const { warehouseId, companyProductId } = parsed.data;
  const supabase = await resolveSupabaseClient(deps);

  const [
    { data: warehouseRow, error: warehouseError },
    { data: productRow, error: productError },
  ] = await Promise.all([
    supabase
      .from("warehouses")
      .select("id, company_id, is_active")
      .eq("company_id", context.companyId)
      .eq("id", warehouseId)
      .maybeSingle(),
    supabase
      .from("company_products")
      .select("id, company_id, is_archived, is_serial_tracked")
      .eq("company_id", context.companyId)
      .eq("id", companyProductId)
      .maybeSingle(),
  ]);

  const entityError = warehouseError ?? productError;
  if (entityError) {
    const failure = normalizeStage2HQueryFailure(entityError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  if (
    !warehouseRow ||
    warehouseRow.company_id !== context.companyId ||
    !warehouseRow.is_active
  ) {
    return {
      ok: false,
      schemaPending: false,
      error: "Active warehouse was not found in the active company.",
      items: [],
    };
  }

  if (
    !productRow ||
    productRow.company_id !== context.companyId ||
    productRow.is_archived
  ) {
    return {
      ok: false,
      schemaPending: false,
      error: "Active product was not found in the active company.",
      items: [],
    };
  }

  if (!productRow.is_serial_tracked) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      items: [],
    };
  }

  const serialsResult = await fetchCompanyRowsInBatches<SerialLookupRow>(
    context.companyId,
    async (scopedCompanyId, from, to) =>
      await supabase
        .from("inventory_serial_numbers")
        .select(
          "id, company_id, company_product_id, warehouse_id, serial_number, status, notes"
        )
        .eq("company_id", scopedCompanyId)
        .eq("warehouse_id", warehouseId)
        .eq("company_product_id", companyProductId)
        .eq("status", "available")
        .order("serial_number", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
  );

  if (serialsResult.error) {
    const failure = normalizeStage2HQueryFailure(serialsResult.error);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  const items: DamageAvailableSerialOption[] = serialsResult.rows
    .filter(
      (row) =>
        row.company_id === context.companyId &&
        row.warehouse_id === warehouseId &&
        row.company_product_id === companyProductId &&
        row.status === "available"
    )
    .map((row) => ({
      id: row.id,
      serialNumber: row.serial_number,
      status: row.status,
    }));

  return {
    ok: true,
    schemaPending: false,
    error: null,
    items,
  };
}

export async function listWarehouseProductDamagedSerials(
  context: WorkspaceAuthorizationContext,
  rawPair: { warehouseId: string; companyProductId: string },
  deps?: Stage2HInventoryQueryDeps
): Promise<DamagedSerialsResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_damage");

  const parsed = warehouseProductPairFilterSchema.safeParse(rawPair);
  if (!parsed.success) {
    return {
      ok: false,
      schemaPending: false,
      error:
        parsed.error.issues[0]?.message ??
        "Valid warehouse ID and product ID are required.",
      items: [],
    };
  }

  const { warehouseId, companyProductId } = parsed.data;
  const supabase = await resolveSupabaseClient(deps);

  const [
    { data: warehouseRow, error: warehouseError },
    { data: productRow, error: productError },
  ] = await Promise.all([
    supabase
      .from("warehouses")
      .select("id, company_id, is_active")
      .eq("company_id", context.companyId)
      .eq("id", warehouseId)
      .maybeSingle(),
    supabase
      .from("company_products")
      .select("id, company_id, is_serial_tracked")
      .eq("company_id", context.companyId)
      .eq("id", companyProductId)
      .maybeSingle(),
  ]);

  const entityError = warehouseError ?? productError;
  if (entityError) {
    const failure = normalizeStage2HQueryFailure(entityError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  // Write-off and inspection remain valid even when a warehouse was later deactivated
  if (!warehouseRow || warehouseRow.company_id !== context.companyId) {
    return {
      ok: false,
      schemaPending: false,
      error: "Warehouse was not found in the active company.",
      items: [],
    };
  }

  if (!productRow || productRow.company_id !== context.companyId) {
    return {
      ok: false,
      schemaPending: false,
      error: "Product was not found in the active company.",
      items: [],
    };
  }

  if (!productRow.is_serial_tracked) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      items: [],
    };
  }

  const serialsResult = await fetchCompanyRowsInBatches<SerialLookupRow>(
    context.companyId,
    async (scopedCompanyId, from, to) =>
      await supabase
        .from("inventory_serial_numbers")
        .select(
          "id, company_id, company_product_id, warehouse_id, serial_number, status, notes"
        )
        .eq("company_id", scopedCompanyId)
        .eq("warehouse_id", warehouseId)
        .eq("company_product_id", companyProductId)
        .eq("status", "damaged")
        .order("serial_number", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
  );

  if (serialsResult.error) {
    const failure = normalizeStage2HQueryFailure(serialsResult.error);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  const ownedDamagedSerials = serialsResult.rows.filter(
    (row) =>
      row.company_id === context.companyId &&
      row.warehouse_id === warehouseId &&
      row.company_product_id === companyProductId &&
      row.status === "damaged"
  );

  if (ownedDamagedSerials.length === 0) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      items: [],
    };
  }

  const serialIds = ownedDamagedSerials.map((s) => s.id);
  const pendingLinksResult =
    await fetchCompanyRowsByIdChunks<InventoryDamageRecoveryRequestSerialsRow>(
      context.companyId,
      serialIds,
      async (scopedCompanyId, idChunk) =>
        await fromMigration0021Table(
          supabase,
          "inventory_damage_recovery_request_serials"
        )
          .select(
            "id, company_id, request_id, company_product_id, serial_id, is_pending, created_at"
          )
          .eq("company_id", scopedCompanyId)
          .eq("is_pending", true)
          .in("serial_id", [...idChunk])
    );

  if (pendingLinksResult.error) {
    const failure = normalizeStage2HQueryFailure(pendingLinksResult.error);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  const pendingRequestBySerialId = new Map<string, string>();
  for (const link of pendingLinksResult.rows) {
    if (link.is_pending && link.company_id === context.companyId) {
      pendingRequestBySerialId.set(link.serial_id, link.request_id);
    }
  }

  const items: DamagedSerialOption[] = ownedDamagedSerials.map((row) => {
    const pendingRequestId = pendingRequestBySerialId.get(row.id) ?? null;
    return {
      id: row.id,
      serialNumber: row.serial_number,
      status: row.status,
      notes: row.notes,
      isReservedByPendingRequest: pendingRequestId !== null,
      pendingRequestId,
    };
  });

  return {
    ok: true,
    schemaPending: false,
    error: null,
    items,
  };
}

export async function listDamageMovements(
  context: WorkspaceAuthorizationContext,
  rawOptions?: {
    warehouseId?: string | null;
    companyProductId?: string | null;
    page?: number;
    pageSize?: number;
  },
  deps?: Stage2HInventoryQueryDeps
): Promise<DamageMovementsListResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const requestedPage =
    typeof rawOptions?.page === "number" && Number.isInteger(rawOptions.page)
      ? Math.max(1, Math.min(10_000, rawOptions.page))
      : 1;
  const pageSize =
    typeof rawOptions?.pageSize === "number" &&
    Number.isInteger(rawOptions.pageSize)
      ? Math.max(1, Math.min(100, rawOptions.pageSize))
      : 20;

  const rawWarehouseId =
    typeof rawOptions?.warehouseId === "string"
      ? rawOptions.warehouseId.trim()
      : "";
  const rawProductId =
    typeof rawOptions?.companyProductId === "string"
      ? rawOptions.companyProductId.trim()
      : "";

  if (
    rawWarehouseId !== "" &&
    rawWarehouseId !== "all" &&
    !UUID_PATTERN.test(rawWarehouseId)
  ) {
    return {
      ok: false,
      schemaPending: false,
      error: "Warehouse ID must be a valid UUID.",
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, requestedPage, pageSize),
      },
    };
  }
  if (
    rawProductId !== "" &&
    rawProductId !== "all" &&
    !UUID_PATTERN.test(rawProductId)
  ) {
    return {
      ok: false,
      schemaPending: false,
      error: "Product ID must be a valid UUID.",
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, requestedPage, pageSize),
      },
    };
  }

  const warehouseId =
    rawWarehouseId !== "" && rawWarehouseId !== "all" ? rawWarehouseId : null;
  const companyProductId =
    rawProductId !== "" && rawProductId !== "all" ? rawProductId : null;

  const supabase = await resolveSupabaseClient(deps);

  const buildPageQuery = (pageNumber: number) => {
    let q = supabase
      .from("inventory_movements")
      .select(
        "id, company_id, company_product_id, warehouse_id, movement_type, quantity, reference_type, reference_id, reason, notes, created_by, created_at",
        { count: "exact" }
      )
      .eq("company_id", context.companyId)
      .in("movement_type", [...DAMAGE_MOVEMENT_TYPES]);

    if (warehouseId) {
      q = q.eq("warehouse_id", warehouseId);
    }
    if (companyProductId) {
      q = q.eq("company_product_id", companyProductId);
    }

    const offset = (pageNumber - 1) * pageSize;
    const end = offset + pageSize - 1;

    return q
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, end);
  };

  const {
    data: initialRows,
    error: movementError,
    count: rawCount,
  } = await buildPageQuery(requestedPage);
  let rawRows = initialRows;

  if (movementError) {
    const failure = normalizeStage2HQueryFailure(movementError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination: computePaginationWindow(0, requestedPage, pageSize),
      },
    };
  }

  const totalCount = typeof rawCount === "number" ? rawCount : 0;
  const pagination = computePaginationWindow(
    totalCount,
    requestedPage,
    pageSize
  );

  if (totalCount > 0 && pagination.page !== requestedPage) {
    const clampedResult = await buildPageQuery(pagination.page);
    if (clampedResult.error) {
      const failure = normalizeStage2HQueryFailure(clampedResult.error);
      return {
        ok: false,
        schemaPending: failure.migrationPending,
        error: failure.errorMessage,
        capabilities,
        data: {
          items: [],
          pagination,
        },
      };
    }
    rawRows = clampedResult.data;
  }

  const movements = (rawRows ?? []) as MovementQueryRow[];
  for (const m of movements) {
    if (m.company_id !== context.companyId) {
      return {
        ok: false,
        schemaPending: false,
        error: "Cross-tenant damage movement rejected.",
        capabilities,
        data: {
          items: [],
          pagination,
        },
      };
    }
  }

  if (movements.length === 0) {
    return {
      ok: true,
      schemaPending: false,
      error: null,
      capabilities,
      data: {
        items: [],
        pagination,
      },
    };
  }

  const movementIds = movements.map((m) => m.id);
  const warehouseIds = Array.from(new Set(movements.map((m) => m.warehouse_id)));
  const productIds = Array.from(
    new Set(movements.map((m) => m.company_product_id))
  );
  const actorIds = movements.map((m) => m.created_by);

  const [warehousesResult, productsResult, actorMap, costsResult] =
    await Promise.all([
      fetchCompanyRowsByIdChunks<WarehouseQueryRow>(
        context.companyId,
        warehouseIds,
        async (scopedCompanyId, idChunk) =>
          await supabase
            .from("warehouses")
            .select("id, company_id, name, code, warehouse_type, is_active")
            .eq("company_id", scopedCompanyId)
            .in("id", [...idChunk])
      ),
      fetchCompanyRowsByIdChunks<ProductQueryRow>(
        context.companyId,
        productIds,
        async (scopedCompanyId, idChunk) =>
          await supabase
            .from("company_products")
            .select(
              "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
            )
            .eq("company_id", scopedCompanyId)
            .in("id", [...idChunk])
      ),
      resolveTenantActorDisplayNames(supabase, context.companyId, actorIds),
      runValuationScopedQuery(capabilities, async () => {
        const result = await fetchCompanyRowsByIdChunks<MovementCostQueryRow>(
          context.companyId,
          movementIds,
          async (scopedCompanyId, idChunk) =>
            await supabase
              .from("inventory_movement_costs")
              .select(
                "id, company_id, movement_id, unit_cost_inr, usable_value_delta_inr, damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr, recovered_value_inr, writeoff_expense_inr, impairment_loss_inr"
              )
              .eq("company_id", scopedCompanyId)
              .in("movement_id", [...idChunk])
        );
        return { data: result.rows, error: result.error };
      }),
    ]);

  const childError =
    warehousesResult.error ?? productsResult.error ?? costsResult.error;
  if (childError) {
    const failure = normalizeStage2HQueryFailure(childError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination,
      },
    };
  }

  const warehouseMap = new Map(
    warehousesResult.rows.map((w) => [w.id, toWarehouseSummary(w)])
  );
  const productMap = new Map(
    productsResult.rows.map((p) => [p.id, toProductSummary(p)])
  );
  const costMap = new Map<string, MovementCostQueryRow>();
  if (costsResult.executed && Array.isArray(costsResult.data)) {
    for (const c of costsResult.data) {
      costMap.set(c.movement_id, c);
    }
  }

  let items: DamageMovementItem[];
  try {
    items = movements.map((m) =>
      mapDamageMovementRow(
        m,
        productMap,
        warehouseMap,
        actorMap,
        costMap.get(m.id) ?? null,
        capabilities
      )
    );
  } catch (err) {
    if (err instanceof DamageFinancialParseError) {
      return {
        ok: false,
        schemaPending: false,
        error: err.message,
        capabilities,
        data: {
          items: [],
          pagination,
        },
      };
    }
    throw err;
  }

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      items,
      pagination,
    },
  };
}
