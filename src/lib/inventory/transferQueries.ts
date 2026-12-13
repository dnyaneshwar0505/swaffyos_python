import "server-only";

import {
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { type InventoryCapabilities } from "@/lib/inventory/queries";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { buildInventoryIlikeOrFilter } from "@/schemas/inventory";
import {
  computeAvailableQuantity,
  computeTransferLineSettlement,
  formatInventoryTransferMode,
  formatInventoryTransferSerialDisposition,
  formatInventoryTransferStatus,
  milliUnitsToNumber,
  qtyToMilliUnits,
} from "@/lib/inventory/presentation";
import {
  fromMigration0021Table,
  type InventoryTransferLinesRow,
  type InventoryTransferSerialsRow,
  type InventoryTransferStatus,
  type InventoryTransfersRow,
} from "@/lib/inventory/migration0021Types";
import {
  DEFAULT_TRANSFER_LIST_PAGE_SIZE,
  transferIdSchema,
  transferListFilterSchema,
  warehouseProductPairFilterSchema,
  type TransferListFilter,
  type TransferListFilterInput,
} from "@/lib/inventory/transferDamageFilters";
import {
  STAGE2H_IN_CHUNK_SIZE,
  assertActiveCompanyQueryContext,
  chunkQueryIds,
  computePaginationWindow,
  fetchCompanyRowsByIdChunks,
  fetchCompanyRowsInBatches,
  normalizeStage2HQueryFailure,
  resolveTransferDamageCapabilities,
  type Stage2HInventoryQueryDeps,
} from "@/lib/inventory/queryHelpers";

type SupabaseServerClient = Awaited<ReturnType<typeof createSupabaseServerClient>>;

export interface TransferWarehouseSummary {
  id: string;
  name: string;
  code: string | null;
  warehouseType: string;
  isActive: boolean;
}

export interface TransferProductSummary {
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

export interface WarehouseTransferListItem {
  id: string;
  transferNumber: string;
  transferMode: InventoryTransfersRow["transfer_mode"];
  transferModeLabel: string;
  status: InventoryTransferStatus;
  statusLabel: string;
  sourceWarehouse: TransferWarehouseSummary;
  destinationWarehouse: TransferWarehouseSummary;
  reason: string;
  notes: string | null;
  cancellationReason: string | null;
  createdBy: string;
  createdByName: string | null;
  dispatchedBy: string;
  dispatchedByName: string | null;
  dispatchedAt: string;
  lastReceivedBy: string | null;
  lastReceivedByName: string | null;
  lastReceivedAt: string | null;
  completedAt: string | null;
  cancelledBy: string | null;
  cancelledByName: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
  lineCount: number;
  totalDispatchedQty: number;
  totalReceivedGoodQty: number;
  totalDamagedInTransitQty: number;
  totalCancelledRemainingQty: number;
  totalRemainingQty: number;
}

export interface WarehouseTransferListData {
  items: WarehouseTransferListItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
  };
  filters: TransferListFilter;
}

export interface WarehouseTransferListResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: WarehouseTransferListData;
}

export interface WarehouseTransferSerialDetailItem {
  id: string;
  transferLineId: string;
  serialId: string;
  serialNumber: string;
  serialStatus: string | null;
  disposition: InventoryTransferSerialsRow["disposition"];
  dispositionLabel: string;
  movementOutId: string | null;
  movementInId: string | null;
  damageMovementId: string | null;
  settledBy: string | null;
  settledByName: string | null;
  settledAt: string | null;
}

export interface WarehouseTransferLineDetailItem {
  id: string;
  companyProductId: string;
  product: TransferProductSummary;
  dispatchedQty: number;
  receivedGoodQty: number;
  damagedInTransitQty: number;
  cancelledRemainingQty: number;
  settledQty: number;
  remainingQty: number;
  notes: string | null;
  isClosed: boolean;
  hasSettlementOverflow: boolean;
  serials: WarehouseTransferSerialDetailItem[];
}

export type WarehouseTransferMovementDirection =
  | "out"
  | "in"
  | "quarantine"
  | "neutral";

export interface WarehouseTransferMovementItem {
  id: string;
  companyProductId: string;
  productName: string;
  warehouseId: string;
  warehouseName: string;
  sourceWarehouseId: string | null;
  destinationWarehouseId: string | null;
  transferGroupId: string | null;
  projectId: string | null;
  movementType: string;
  direction: WarehouseTransferMovementDirection;
  quantity: number;
  referenceType: string | null;
  referenceId: string | null;
  reason: string | null;
  notes: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
}

export interface WarehouseTransferDetailData {
  transfer: WarehouseTransferListItem;
  lines: WarehouseTransferLineDetailItem[];
  movements: WarehouseTransferMovementItem[];
}

export interface WarehouseTransferDetailResult {
  ok: boolean;
  notFound: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: WarehouseTransferDetailData | null;
}

export interface TransferOperationWarehouseOption extends TransferWarehouseSummary {
  isDefault: boolean;
  city: string | null;
  state: string | null;
}

export interface TransferOperationBalanceItem {
  id: string;
  warehouseId: string;
  companyProductId: string;
  onHandQty: number;
  reservedQty: number;
  availableQty: number;
  damagedQty: number;
  reorderLevel: number | null;
  hasReservationOverflow: boolean;
  updatedAt: string;
}

export interface TransferOperationContextData {
  warehouses: TransferOperationWarehouseOption[];
  products: TransferProductSummary[];
  sourceBalances: TransferOperationBalanceItem[];
}

export interface TransferOperationContextResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  capabilities: InventoryCapabilities;
  data: TransferOperationContextData;
}

export interface TransferAvailableSerialOption {
  id: string;
  serialNumber: string;
  status: string;
}

export interface TransferAvailableSerialsResult {
  ok: boolean;
  schemaPending: boolean;
  error: string | null;
  items: TransferAvailableSerialOption[];
}

export interface TransferInTransitSerialOption {
  id: string;
  serialId: string;
  serialNumber: string;
  disposition: InventoryTransferSerialsRow["disposition"];
  updatedAt: string;
}

export interface TransferInTransitSerialsResult {
  ok: boolean;
  notFound: boolean;
  schemaPending: boolean;
  error: string | null;
  items: TransferInTransitSerialOption[];
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildFallbackWarehouse(warehouseId: string): TransferWarehouseSummary {
  return {
    id: warehouseId,
    name: "Unknown warehouse",
    code: null,
    warehouseType: "unknown",
    isActive: false,
  };
}

function buildFallbackProduct(productId: string): TransferProductSummary {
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

function normalizeDefaultTransferFilters(
  rawFilters?: TransferListFilterInput
): TransferListFilter {
  const safeInput =
    rawFilters && typeof rawFilters === "object" ? rawFilters : {};
  return {
    status: "all",
    transferMode: "all",
    sourceWarehouseId:
      typeof safeInput.sourceWarehouseId === "string"
        ? safeInput.sourceWarehouseId
        : undefined,
    destinationWarehouseId:
      typeof safeInput.destinationWarehouseId === "string"
        ? safeInput.destinationWarehouseId
        : undefined,
    query: typeof safeInput.query === "string" ? safeInput.query.trim() : "",
    dateFrom:
      typeof safeInput.dateFrom === "string" ? safeInput.dateFrom : undefined,
    dateTo: typeof safeInput.dateTo === "string" ? safeInput.dateTo : undefined,
    page: 1,
    pageSize: DEFAULT_TRANSFER_LIST_PAGE_SIZE,
  };
}

function computeLineSettlementWithCancelled(line: {
  dispatched_qty: number | string;
  received_good_qty: number | string;
  damaged_in_transit_qty: number | string;
  cancelled_remaining_qty: number | string;
}) {
  const baseSettlement = computeTransferLineSettlement({
    dispatchedQty: line.dispatched_qty,
    receivedGoodQty: line.received_good_qty,
    damagedInTransitQty: line.damaged_in_transit_qty,
  });

  const dispatchedMilli = qtyToMilliUnits(line.dispatched_qty);
  const receivedGoodMilli = qtyToMilliUnits(line.received_good_qty);
  const damagedMilli = qtyToMilliUnits(line.damaged_in_transit_qty);
  const cancelledMilli = qtyToMilliUnits(line.cancelled_remaining_qty);

  if (cancelledMilli < 0n) {
    throw new Error("Cancelled remaining transfer quantity cannot be negative.");
  }

  const settledWithCancelledMilli =
    receivedGoodMilli + damagedMilli + cancelledMilli;
  const rawRemainingMilli = dispatchedMilli - settledWithCancelledMilli;
  const hasSettlementOverflow =
    baseSettlement.hasSettlementOverflow || rawRemainingMilli < 0n;
  const remainingMilli = rawRemainingMilli < 0n ? 0n : rawRemainingMilli;

  return {
    dispatchedQty: baseSettlement.dispatchedQty,
    receivedGoodQty: baseSettlement.receivedGoodQty,
    damagedInTransitQty: baseSettlement.damagedInTransitQty,
    cancelledRemainingQty: milliUnitsToNumber(cancelledMilli),
    settledQty: baseSettlement.settledQty,
    remainingQty: milliUnitsToNumber(remainingMilli),
    isClosed: remainingMilli === 0n && !hasSettlementOverflow,
    hasSettlementOverflow,
    dispatchedMilli,
    receivedGoodMilli,
    damagedMilli,
    cancelledMilli,
    remainingMilli,
  };
}

/**
 * Resolves actor display names strictly for users belonging to `companyId`.
 * `profiles` RLS permits `shares_active_company(id)` across any shared tenant,
 * so requested user IDs are filtered through `company_memberships` scoped to
 * `companyId` before querying `profiles`.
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

function resolveTransferMovementDirection(
  movementType: string
): WarehouseTransferMovementDirection {
  switch (movementType) {
    case "warehouse_transfer_out":
      return "out";
    case "warehouse_transfer_in":
      return "in";
    case "damage_mark":
      return "quarantine";
    default:
      return "neutral";
  }
}

function mapTransferRowToListItem(
  row: InventoryTransfersRow,
  lines: Array<
    Pick<
      InventoryTransferLinesRow,
      | "id"
      | "company_id"
      | "transfer_id"
      | "company_product_id"
      | "dispatched_qty"
      | "received_good_qty"
      | "damaged_in_transit_qty"
      | "cancelled_remaining_qty"
    >
  >,
  warehouseMap: Map<string, TransferWarehouseSummary>,
  actorMap: Map<string, string>
): WarehouseTransferListItem {
  let totalDispatchedMilli = 0n;
  let totalReceivedGoodMilli = 0n;
  let totalDamagedMilli = 0n;
  let totalCancelledMilli = 0n;
  let totalRemainingMilli = 0n;

  for (const line of lines) {
    const settlement = computeLineSettlementWithCancelled(line);
    totalDispatchedMilli += settlement.dispatchedMilli;
    totalReceivedGoodMilli += settlement.receivedGoodMilli;
    totalDamagedMilli += settlement.damagedMilli;
    totalCancelledMilli += settlement.cancelledMilli;
    totalRemainingMilli += settlement.remainingMilli;
  }

  return {
    id: row.id,
    transferNumber: row.transfer_number,
    transferMode: row.transfer_mode,
    transferModeLabel: formatInventoryTransferMode(row.transfer_mode),
    status: row.status,
    statusLabel: formatInventoryTransferStatus(row.status),
    sourceWarehouse:
      warehouseMap.get(row.source_warehouse_id) ??
      buildFallbackWarehouse(row.source_warehouse_id),
    destinationWarehouse:
      warehouseMap.get(row.destination_warehouse_id) ??
      buildFallbackWarehouse(row.destination_warehouse_id),
    reason: row.reason,
    notes: row.notes,
    cancellationReason: row.cancellation_reason,
    createdBy: row.created_by,
    createdByName: actorMap.get(row.created_by) ?? null,
    dispatchedBy: row.dispatched_by,
    dispatchedByName: actorMap.get(row.dispatched_by) ?? null,
    dispatchedAt: row.dispatched_at,
    lastReceivedBy: row.last_received_by,
    lastReceivedByName: row.last_received_by
      ? (actorMap.get(row.last_received_by) ?? null)
      : null,
    lastReceivedAt: row.last_received_at,
    completedAt: row.completed_at,
    cancelledBy: row.cancelled_by,
    cancelledByName: row.cancelled_by
      ? (actorMap.get(row.cancelled_by) ?? null)
      : null,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lineCount: lines.length,
    totalDispatchedQty: milliUnitsToNumber(totalDispatchedMilli),
    totalReceivedGoodQty: milliUnitsToNumber(totalReceivedGoodMilli),
    totalDamagedInTransitQty: milliUnitsToNumber(totalDamagedMilli),
    totalCancelledRemainingQty: milliUnitsToNumber(totalCancelledMilli),
    totalRemainingQty: milliUnitsToNumber(totalRemainingMilli),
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

export async function listWarehouseTransfers(
  context: WorkspaceAuthorizationContext,
  rawFilters?: TransferListFilterInput,
  deps?: Stage2HInventoryQueryDeps
): Promise<WarehouseTransferListResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const parsedFilters = transferListFilterSchema.safeParse(rawFilters ?? {});
  if (!parsedFilters.success) {
    const fallbackFilters = normalizeDefaultTransferFilters(rawFilters);
    return {
      ok: false,
      schemaPending: false,
      error:
        parsedFilters.error.issues[0]?.message ??
        "Invalid warehouse transfer filter parameters.",
      capabilities,
      data: {
        items: [],
        pagination: {
          page: fallbackFilters.page,
          pageSize: fallbackFilters.pageSize,
          totalCount: 0,
          totalPages: 0,
        },
        filters: fallbackFilters,
      },
    };
  }

  const filters = parsedFilters.data;
  const supabase = await resolveSupabaseClient(deps);

  const buildTransfersPageQuery = (pageNumber: number) => {
    let q = fromMigration0021Table(supabase, "inventory_transfers")
      .select(
        "id, company_id, transfer_number, source_warehouse_id, destination_warehouse_id, transfer_mode, status, reason, notes, dispatched_by, dispatched_at, last_received_by, last_received_at, completed_at, cancelled_by, cancelled_at, cancellation_reason, created_by, updated_by, created_at, updated_at",
        { count: "exact" }
      )
      .eq("company_id", context.companyId);

    if (filters.status !== "all") {
      q = q.eq("status", filters.status);
    }
    if (filters.transferMode !== "all") {
      q = q.eq("transfer_mode", filters.transferMode);
    }
    if (filters.sourceWarehouseId) {
      q = q.eq("source_warehouse_id", filters.sourceWarehouseId);
    }
    if (filters.destinationWarehouseId) {
      q = q.eq("destination_warehouse_id", filters.destinationWarehouseId);
    }
    if (filters.dateFrom) {
      q = q.gte("dispatched_at", `${filters.dateFrom}T00:00:00.000Z`);
    }
    if (filters.dateTo) {
      q = q.lte("dispatched_at", `${filters.dateTo}T23:59:59.999Z`);
    }
    if (filters.query) {
      const orExpr = buildInventoryIlikeOrFilter(
        ["transfer_number", "reason"],
        filters.query
      );
      if (orExpr) {
        q = q.or(orExpr);
      }
    }

    const offset = (pageNumber - 1) * filters.pageSize;
    const end = offset + filters.pageSize - 1;

    return q
      .order("dispatched_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, end);
  };

  const {
    data: initialTransferRows,
    error: transferError,
    count: rawCount,
  } = await buildTransfersPageQuery(filters.page);
  let rawTransferRows = initialTransferRows;

  if (transferError) {
    const failure = normalizeStage2HQueryFailure(transferError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        items: [],
        pagination: {
          page: filters.page,
          pageSize: filters.pageSize,
          totalCount: 0,
          totalPages: 0,
        },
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
    const clampedResult = await buildTransfersPageQuery(pagination.page);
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
    rawTransferRows = clampedResult.data;
  }

  const transferRows = (rawTransferRows ?? []) as InventoryTransfersRow[];
  for (const row of transferRows) {
    if (row.company_id !== context.companyId) {
      return {
        ok: false,
        schemaPending: false,
        error: "Cross-tenant transfer record rejected.",
        capabilities,
        data: {
          items: [],
          pagination: {
            page: pagination.page,
            pageSize: pagination.pageSize,
            totalCount: 0,
            totalPages: 0,
          },
          filters: { ...filters, page: pagination.page },
        },
      };
    }
  }

  if (transferRows.length === 0) {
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

  const transferIds = transferRows.map((row) => row.id);
  const warehouseIds = Array.from(
    new Set(
      transferRows.flatMap((row) => [
        row.source_warehouse_id,
        row.destination_warehouse_id,
      ])
    )
  );
  const actorIds = transferRows.flatMap((row) => [
    row.created_by,
    row.dispatched_by,
    row.last_received_by,
    row.cancelled_by,
  ]);

  type LineSummaryRow = Pick<
    InventoryTransferLinesRow,
    | "id"
    | "company_id"
    | "transfer_id"
    | "company_product_id"
    | "dispatched_qty"
    | "received_good_qty"
    | "damaged_in_transit_qty"
    | "cancelled_remaining_qty"
  >;

  type WarehouseSummaryRow = {
    id: string;
    company_id: string;
    name: string;
    code: string | null;
    warehouse_type: string;
    is_active: boolean;
  };

  const [linesResult, warehousesResult, actorMap] = await Promise.all([
    fetchCompanyRowsByIdChunks<LineSummaryRow>(
      context.companyId,
      transferIds,
      async (scopedCompanyId, idChunk) =>
        await fromMigration0021Table(supabase, "inventory_transfer_lines")
          .select(
            "id, company_id, transfer_id, company_product_id, dispatched_qty, received_good_qty, damaged_in_transit_qty, cancelled_remaining_qty"
          )
          .eq("company_id", scopedCompanyId)
          .in("transfer_id", [...idChunk])
    ),
    fetchCompanyRowsByIdChunks<WarehouseSummaryRow>(
      context.companyId,
      warehouseIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("warehouses")
          .select("id, company_id, name, code, warehouse_type, is_active")
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    resolveTenantActorDisplayNames(supabase, context.companyId, actorIds),
  ]);

  if (linesResult.error) {
    const failure = normalizeStage2HQueryFailure(linesResult.error);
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

  if (warehousesResult.error) {
    const failure = normalizeStage2HQueryFailure(warehousesResult.error);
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

  const warehouseMap = new Map<string, TransferWarehouseSummary>();
  for (const warehouse of warehousesResult.rows) {
    warehouseMap.set(warehouse.id, {
      id: warehouse.id,
      name: warehouse.name,
      code: warehouse.code,
      warehouseType: warehouse.warehouse_type,
      isActive: warehouse.is_active,
    });
  }

  const linesByTransferId = new Map<string, LineSummaryRow[]>();
  for (const line of linesResult.rows) {
    const existing = linesByTransferId.get(line.transfer_id);
    if (existing) {
      existing.push(line);
    } else {
      linesByTransferId.set(line.transfer_id, [line]);
    }
  }

  const items = transferRows.map((row) =>
    mapTransferRowToListItem(
      row,
      linesByTransferId.get(row.id) ?? [],
      warehouseMap,
      actorMap
    )
  );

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

export async function getWarehouseTransferDetail(
  context: WorkspaceAuthorizationContext,
  rawTransferId: string,
  deps?: Stage2HInventoryQueryDeps
): Promise<WarehouseTransferDetailResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");

  const capabilities = resolveTransferDamageCapabilities(context);
  const parsedId = transferIdSchema.safeParse(rawTransferId);
  if (!parsedId.success) {
    return {
      ok: false,
      notFound: false,
      schemaPending: false,
      error:
        parsedId.error.issues[0]?.message ??
        "Valid warehouse transfer ID is required.",
      capabilities,
      data: null,
    };
  }

  const transferId = parsedId.data;
  const supabase = await resolveSupabaseClient(deps);

  const { data: rawTransfer, error: transferError } =
    await fromMigration0021Table(supabase, "inventory_transfers")
      .select(
        "id, company_id, transfer_number, source_warehouse_id, destination_warehouse_id, transfer_mode, status, reason, notes, dispatched_by, dispatched_at, last_received_by, last_received_at, completed_at, cancelled_by, cancelled_at, cancellation_reason, created_by, updated_by, created_at, updated_at"
      )
      .eq("company_id", context.companyId)
      .eq("id", transferId)
      .maybeSingle();

  if (transferError) {
    const failure = normalizeStage2HQueryFailure(transferError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const transferRow = rawTransfer as InventoryTransfersRow | null;
  if (!transferRow || transferRow.company_id !== context.companyId) {
    return {
      ok: false,
      notFound: true,
      schemaPending: false,
      error: "Warehouse transfer was not found in the active company.",
      capabilities,
      data: null,
    };
  }

  type WarehouseDetailRow = {
    id: string;
    company_id: string;
    name: string;
    code: string | null;
    warehouse_type: string;
    is_active: boolean;
  };

  type MovementOperationalRow = {
    id: string;
    company_id: string;
    company_product_id: string;
    warehouse_id: string;
    source_warehouse_id: string | null;
    destination_warehouse_id: string | null;
    transfer_group_id: string | null;
    project_id: string | null;
    movement_type: string;
    quantity: number;
    reference_type: string | null;
    reference_id: string | null;
    reason: string | null;
    notes: string | null;
    created_by: string;
    created_at: string;
  };

  const warehouseIds = Array.from(
    new Set([
      transferRow.source_warehouse_id,
      transferRow.destination_warehouse_id,
    ])
  );

  const [linesResult, warehousesResult, movementsResult] = await Promise.all([
    fetchCompanyRowsInBatches<InventoryTransferLinesRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await fromMigration0021Table(supabase, "inventory_transfer_lines")
          .select(
            "id, company_id, transfer_id, company_product_id, dispatched_qty, received_good_qty, damaged_in_transit_qty, cancelled_remaining_qty, notes, created_at, updated_at"
          )
          .eq("company_id", scopedCompanyId)
          .eq("transfer_id", transferId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
    ),
    fetchCompanyRowsByIdChunks<WarehouseDetailRow>(
      context.companyId,
      warehouseIds,
      async (scopedCompanyId, idChunk) =>
        await supabase
          .from("warehouses")
          .select("id, company_id, name, code, warehouse_type, is_active")
          .eq("company_id", scopedCompanyId)
          .in("id", [...idChunk])
    ),
    fetchCompanyRowsInBatches<MovementOperationalRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await supabase
          .from("inventory_movements")
          .select(
            "id, company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id, transfer_group_id, project_id, movement_type, quantity, reference_type, reference_id, reason, notes, created_by, created_at"
          )
          .eq("company_id", scopedCompanyId)
          .eq("reference_type", "warehouse_transfer")
          .eq("reference_id", transferId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
    ),
  ]);

  const firstChildError =
    linesResult.error ?? warehousesResult.error ?? movementsResult.error;
  if (firstChildError) {
    const failure = normalizeStage2HQueryFailure(firstChildError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const lineIds = linesResult.rows.map((line) => line.id);
  const serialLinksResult = await fetchCompanyRowsByIdChunks<InventoryTransferSerialsRow>(
    context.companyId,
    lineIds,
    async (scopedCompanyId, idChunk) =>
      await fromMigration0021Table(supabase, "inventory_transfer_serials")
        .select(
          "id, company_id, transfer_line_id, company_product_id, serial_id, disposition, movement_out_id, movement_in_id, damage_movement_id, settled_by, settled_at, created_at, updated_at"
        )
        .eq("company_id", scopedCompanyId)
        .in("transfer_line_id", [...idChunk])
  );

  if (serialLinksResult.error) {
    const failure = normalizeStage2HQueryFailure(serialLinksResult.error);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const productIds = Array.from(
    new Set([
      ...linesResult.rows.map((line) => line.company_product_id),
      ...movementsResult.rows.map((movement) => movement.company_product_id),
    ])
  );
  const serialNumberIds = Array.from(
    new Set(serialLinksResult.rows.map((link) => link.serial_id))
  );
  const extraWarehouseIds = Array.from(
    new Set(
      movementsResult.rows
        .flatMap((movement) => [
          movement.warehouse_id,
          movement.source_warehouse_id,
          movement.destination_warehouse_id,
        ])
        .filter(
          (id): id is string =>
            typeof id === "string" && !warehouseIds.includes(id)
        )
    )
  );
  const actorIds = [
    transferRow.created_by,
    transferRow.dispatched_by,
    transferRow.last_received_by,
    transferRow.cancelled_by,
    ...serialLinksResult.rows.map((link) => link.settled_by),
    ...movementsResult.rows.map((movement) => movement.created_by),
  ];

  type ProductOperationalRow = {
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

  type SerialLookupRow = {
    id: string;
    company_id: string;
    company_product_id: string;
    serial_number: string;
    status: string;
  };

  const [productsResult, serialNumbersResult, extraWarehousesResult, actorMap] =
    await Promise.all([
      fetchCompanyRowsByIdChunks<ProductOperationalRow>(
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
      fetchCompanyRowsByIdChunks<SerialLookupRow>(
        context.companyId,
        serialNumberIds,
        async (scopedCompanyId, idChunk) =>
          await supabase
            .from("inventory_serial_numbers")
            .select("id, company_id, company_product_id, serial_number, status")
            .eq("company_id", scopedCompanyId)
            .in("id", [...idChunk])
      ),
      fetchCompanyRowsByIdChunks<WarehouseDetailRow>(
        context.companyId,
        extraWarehouseIds,
        async (scopedCompanyId, idChunk) =>
          await supabase
            .from("warehouses")
            .select("id, company_id, name, code, warehouse_type, is_active")
            .eq("company_id", scopedCompanyId)
            .in("id", [...idChunk])
      ),
      resolveTenantActorDisplayNames(supabase, context.companyId, actorIds),
    ]);

  const secondaryError =
    productsResult.error ??
    serialNumbersResult.error ??
    extraWarehousesResult.error;
  if (secondaryError) {
    const failure = normalizeStage2HQueryFailure(secondaryError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: null,
    };
  }

  const warehouseMap = new Map<string, TransferWarehouseSummary>();
  for (const warehouse of [
    ...warehousesResult.rows,
    ...extraWarehousesResult.rows,
  ]) {
    warehouseMap.set(warehouse.id, {
      id: warehouse.id,
      name: warehouse.name,
      code: warehouse.code,
      warehouseType: warehouse.warehouse_type,
      isActive: warehouse.is_active,
    });
  }

  const productMap = new Map<string, TransferProductSummary>();
  for (const product of productsResult.rows) {
    productMap.set(product.id, {
      id: product.id,
      name: product.name,
      sku: product.sku,
      category: product.category,
      productType: product.product_type,
      brand: product.brand,
      modelNumber: product.model_number,
      unitOfMeasure: product.unit_of_measure,
      isArchived: product.is_archived,
      isSerialTracked: Boolean(product.is_serial_tracked),
    });
  }

  const serialRegistryMap = new Map<string, SerialLookupRow>();
  for (const serial of serialNumbersResult.rows) {
    serialRegistryMap.set(serial.id, serial);
  }

  const sortedSerialLinks = [...serialLinksResult.rows].sort((a, b) => {
    const createdCmp = a.created_at.localeCompare(b.created_at);
    return createdCmp !== 0 ? createdCmp : a.id.localeCompare(b.id);
  });

  const serialsByLineId = new Map<string, WarehouseTransferSerialDetailItem[]>();
  for (const link of sortedSerialLinks) {
    const registryEntry = serialRegistryMap.get(link.serial_id);
    const serialDetail: WarehouseTransferSerialDetailItem = {
      id: link.id,
      transferLineId: link.transfer_line_id,
      serialId: link.serial_id,
      serialNumber: registryEntry?.serial_number ?? link.serial_id,
      serialStatus: registryEntry?.status ?? null,
      disposition: link.disposition,
      dispositionLabel: formatInventoryTransferSerialDisposition(
        link.disposition
      ),
      movementOutId: link.movement_out_id,
      movementInId: link.movement_in_id,
      damageMovementId: link.damage_movement_id,
      settledBy: link.settled_by,
      settledByName: link.settled_by
        ? (actorMap.get(link.settled_by) ?? null)
        : null,
      settledAt: link.settled_at,
    };
    const existing = serialsByLineId.get(link.transfer_line_id);
    if (existing) {
      existing.push(serialDetail);
    } else {
      serialsByLineId.set(link.transfer_line_id, [serialDetail]);
    }
  }

  const lines: WarehouseTransferLineDetailItem[] = linesResult.rows.map(
    (line) => {
      const settlement = computeLineSettlementWithCancelled(line);
      return {
        id: line.id,
        companyProductId: line.company_product_id,
        product:
          productMap.get(line.company_product_id) ??
          buildFallbackProduct(line.company_product_id),
        dispatchedQty: settlement.dispatchedQty,
        receivedGoodQty: settlement.receivedGoodQty,
        damagedInTransitQty: settlement.damagedInTransitQty,
        cancelledRemainingQty: settlement.cancelledRemainingQty,
        settledQty: settlement.settledQty,
        remainingQty: settlement.remainingQty,
        notes: line.notes,
        isClosed: settlement.isClosed,
        hasSettlementOverflow: settlement.hasSettlementOverflow,
        serials: serialsByLineId.get(line.id) ?? [],
      };
    }
  );

  const movements: WarehouseTransferMovementItem[] = movementsResult.rows.map(
    (movement) => ({
      id: movement.id,
      companyProductId: movement.company_product_id,
      productName:
        productMap.get(movement.company_product_id)?.name ?? "Unknown product",
      warehouseId: movement.warehouse_id,
      warehouseName:
        warehouseMap.get(movement.warehouse_id)?.name ?? "Unknown warehouse",
      sourceWarehouseId: movement.source_warehouse_id,
      destinationWarehouseId: movement.destination_warehouse_id,
      transferGroupId: movement.transfer_group_id,
      projectId: movement.project_id,
      movementType: movement.movement_type,
      direction: resolveTransferMovementDirection(movement.movement_type),
      quantity: Number(movement.quantity),
      referenceType: movement.reference_type,
      referenceId: movement.reference_id,
      reason: movement.reason,
      notes: movement.notes,
      createdBy: movement.created_by,
      createdByName: actorMap.get(movement.created_by) ?? null,
      createdAt: movement.created_at,
    })
  );

  const transfer = mapTransferRowToListItem(
    transferRow,
    linesResult.rows,
    warehouseMap,
    actorMap
  );

  return {
    ok: true,
    notFound: false,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      transfer,
      lines,
      movements,
    },
  };
}

export async function getTransferOperationContext(
  context: WorkspaceAuthorizationContext,
  deps?: Stage2HInventoryQueryDeps
): Promise<TransferOperationContextResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_transfers");

  const capabilities = resolveTransferDamageCapabilities(context);
  const supabase = await resolveSupabaseClient(deps);

  type WarehouseOpRow = {
    id: string;
    company_id: string;
    name: string;
    code: string | null;
    warehouse_type: string;
    is_default: boolean;
    is_active: boolean;
    city: string | null;
    state: string | null;
  };

  type ProductOpRow = {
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

  type BalanceOpRow = {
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

  const [warehousesResult, productsResult, balancesResult] = await Promise.all([
    fetchCompanyRowsInBatches<WarehouseOpRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await supabase
          .from("warehouses")
          .select(
            "id, company_id, name, code, warehouse_type, is_default, is_active, city, state"
          )
          .eq("company_id", scopedCompanyId)
          .eq("is_active", true)
          .order("is_default", { ascending: false })
          .order("name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
    ),
    fetchCompanyRowsInBatches<ProductOpRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await supabase
          .from("company_products")
          .select(
            "id, company_id, name, sku, category, product_type, brand, model_number, unit_of_measure, is_archived, is_serial_tracked"
          )
          .eq("company_id", scopedCompanyId)
          .eq("is_archived", false)
          .order("name", { ascending: true })
          .order("id", { ascending: true })
          .range(from, to)
    ),
    fetchCompanyRowsInBatches<BalanceOpRow>(
      context.companyId,
      async (scopedCompanyId, from, to) =>
        await supabase
          .from("inventory_balances")
          .select(
            "id, company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty, reorder_level, updated_at"
          )
          .eq("company_id", scopedCompanyId)
          .gt("on_hand_qty", 0)
          .order("warehouse_id", { ascending: true })
          .order("company_product_id", { ascending: true })
          .range(from, to)
    ),
  ]);

  const firstError =
    warehousesResult.error ?? productsResult.error ?? balancesResult.error;
  if (firstError) {
    const failure = normalizeStage2HQueryFailure(firstError);
    return {
      ok: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      capabilities,
      data: {
        warehouses: [],
        products: [],
        sourceBalances: [],
      },
    };
  }

  const activeWarehouseIds = new Set(warehousesResult.rows.map((w) => w.id));
  const activeProductIds = new Set(productsResult.rows.map((p) => p.id));

  const warehouses: TransferOperationWarehouseOption[] =
    warehousesResult.rows.map((row) => ({
      id: row.id,
      name: row.name,
      code: row.code,
      warehouseType: row.warehouse_type,
      isActive: row.is_active,
      isDefault: row.is_default,
      city: row.city,
      state: row.state,
    }));

  const products: TransferProductSummary[] = productsResult.rows.map((row) => ({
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
  }));

  const sourceBalances: TransferOperationBalanceItem[] = [];
  for (const row of balancesResult.rows) {
    if (
      !activeWarehouseIds.has(row.warehouse_id) ||
      !activeProductIds.has(row.company_product_id)
    ) {
      continue;
    }

    const onHandQty = Number(row.on_hand_qty);
    const reservedQty = Number(row.reserved_qty);
    const available = computeAvailableQuantity({ onHandQty, reservedQty });
    if (available.availableQty <= 0) {
      continue;
    }

    sourceBalances.push({
      id: row.id,
      warehouseId: row.warehouse_id,
      companyProductId: row.company_product_id,
      onHandQty,
      reservedQty,
      availableQty: available.availableQty,
      damagedQty: Number(row.damaged_qty),
      reorderLevel:
        row.reorder_level === null || row.reorder_level === undefined
          ? null
          : Number(row.reorder_level),
      hasReservationOverflow: available.hasReservationOverflow,
      updatedAt: row.updated_at,
    });
  }

  return {
    ok: true,
    schemaPending: false,
    error: null,
    capabilities,
    data: {
      warehouses,
      products,
      sourceBalances,
    },
  };
}

export async function listTransferAvailableSerials(
  context: WorkspaceAuthorizationContext,
  rawPair: { warehouseId: string; companyProductId: string },
  deps?: Stage2HInventoryQueryDeps
): Promise<TransferAvailableSerialsResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_transfers");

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
      error: "Active source warehouse was not found in the active company.",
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

  type AvailableSerialRow = {
    id: string;
    company_id: string;
    warehouse_id: string | null;
    company_product_id: string;
    serial_number: string;
    status: string;
  };

  const serialsResult = await fetchCompanyRowsInBatches<AvailableSerialRow>(
    context.companyId,
    async (scopedCompanyId, from, to) =>
      await supabase
        .from("inventory_serial_numbers")
        .select(
          "id, company_id, warehouse_id, company_product_id, serial_number, status"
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

  const items: TransferAvailableSerialOption[] = serialsResult.rows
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

export async function listTransferLineInTransitSerials(
  context: WorkspaceAuthorizationContext,
  rawTransferLineId: string,
  deps?: Stage2HInventoryQueryDeps
): Promise<TransferInTransitSerialsResult> {
  assertActiveCompanyQueryContext(context);
  requireActiveWorkspacePermission(context, "inventory:read_balances");
  requireActiveWorkspacePermission(context, "inventory:manage_transfers");

  const parsedId = transferIdSchema.safeParse(rawTransferLineId);
  if (!parsedId.success) {
    return {
      ok: false,
      notFound: false,
      schemaPending: false,
      error:
        parsedId.error.issues[0]?.message ??
        "Valid transfer line ID is required.",
      items: [],
    };
  }

  const transferLineId = parsedId.data;
  const supabase = await resolveSupabaseClient(deps);

  const { data: rawLine, error: lineError } = await fromMigration0021Table(
    supabase,
    "inventory_transfer_lines"
  )
    .select("id, company_id, transfer_id, company_product_id")
    .eq("company_id", context.companyId)
    .eq("id", transferLineId)
    .maybeSingle();

  if (lineError) {
    const failure = normalizeStage2HQueryFailure(lineError);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  const lineRow = rawLine as Pick<
    InventoryTransferLinesRow,
    "id" | "company_id" | "transfer_id" | "company_product_id"
  > | null;
  if (!lineRow || lineRow.company_id !== context.companyId) {
    return {
      ok: false,
      notFound: true,
      schemaPending: false,
      error: "Transfer line was not found in the active company.",
      items: [],
    };
  }

  const linksResult = await fetchCompanyRowsInBatches<InventoryTransferSerialsRow>(
    context.companyId,
    async (scopedCompanyId, from, to) =>
      await fromMigration0021Table(supabase, "inventory_transfer_serials")
        .select(
          "id, company_id, transfer_line_id, company_product_id, serial_id, disposition, movement_out_id, movement_in_id, damage_movement_id, settled_by, settled_at, created_at, updated_at"
        )
        .eq("company_id", scopedCompanyId)
        .eq("transfer_line_id", transferLineId)
        .eq("disposition", "in_transit")
        .order("created_at", { ascending: true })
        .order("id", { ascending: true })
        .range(from, to)
  );

  if (linksResult.error) {
    const failure = normalizeStage2HQueryFailure(linksResult.error);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  if (linksResult.rows.length === 0) {
    return {
      ok: true,
      notFound: false,
      schemaPending: false,
      error: null,
      items: [],
    };
  }

  const serialIds = Array.from(
    new Set(linksResult.rows.map((link) => link.serial_id))
  );

  type SerialLookupRow = {
    id: string;
    company_id: string;
    serial_number: string;
    status: string;
  };

  const serialsResult = await fetchCompanyRowsByIdChunks<SerialLookupRow>(
    context.companyId,
    serialIds,
    async (scopedCompanyId, idChunk) =>
      await supabase
        .from("inventory_serial_numbers")
        .select("id, company_id, serial_number, status")
        .eq("company_id", scopedCompanyId)
        .in("id", [...idChunk])
  );

  if (serialsResult.error) {
    const failure = normalizeStage2HQueryFailure(serialsResult.error);
    return {
      ok: false,
      notFound: false,
      schemaPending: failure.migrationPending,
      error: failure.errorMessage,
      items: [],
    };
  }

  const serialMap = new Map(
    serialsResult.rows.map((row) => [row.id, row.serial_number])
  );

  const items: TransferInTransitSerialOption[] = linksResult.rows.map(
    (link) => ({
      id: link.id,
      serialId: link.serial_id,
      serialNumber: serialMap.get(link.serial_id) ?? link.serial_id,
      disposition: link.disposition,
      updatedAt: link.updated_at,
    })
  );

  return {
    ok: true,
    notFound: false,
    schemaPending: false,
    error: null,
    items,
  };
}
