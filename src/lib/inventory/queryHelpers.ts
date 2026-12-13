import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyInventoryDbError, isInventoryMigrationPendingError } from "@/lib/inventory/errors";
import type { InventoryCapabilities } from "@/lib/inventory/queries";
import { hasPermission } from "@/lib/permissions";
import {
  AuthorizationError,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import type { Database } from "@/types/database";

export const STAGE2H_QUERY_BATCH_SIZE = 1000;
export const STAGE2H_QUERY_MAX_BATCHES = 100;
export const STAGE2H_IN_CHUNK_SIZE = 100;

const COMPANY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Stage2HInventoryQueryDeps {
  supabase?: SupabaseClient<Database>;
}

export interface Stage2HQueryDbError {
  message?: string;
  code?: string;
}

export interface PaginationWindow {
  totalCount: number;
  totalPages: number;
  page: number;
  pageSize: number;
  from: number;
  to: number;
}

export function assertActiveCompanyQueryContext(
  context: WorkspaceAuthorizationContext | null | undefined
): WorkspaceAuthorizationContext {
  if (!context || context.status !== "active") {
    throw new AuthorizationError("Active company membership is required.");
  }
  if (
    typeof context.companyId !== "string" ||
    !COMPANY_UUID_PATTERN.test(context.companyId)
  ) {
    throw new AuthorizationError("Valid active company identifier is required.");
  }
  return context;
}

export function resolveTransferDamageCapabilities(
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

export function normalizeStage2HQueryFailure(error: Stage2HQueryDbError): {
  migrationPending: boolean;
  errorMessage: string | null;
} {
  if (isInventoryMigrationPendingError(error.message, error.code)) {
    return { migrationPending: true, errorMessage: null };
  }
  return {
    migrationPending: false,
    errorMessage: classifyInventoryDbError(error.message, error.code).message,
  };
}

export function computePaginationWindow(
  totalCountRaw: number,
  requestedPageRaw: number,
  pageSizeRaw: number
): PaginationWindow {
  const totalCount =
    Number.isInteger(totalCountRaw) && totalCountRaw > 0 ? totalCountRaw : 0;
  const pageSize =
    Number.isInteger(pageSizeRaw) && pageSizeRaw >= 1 && pageSizeRaw <= 100
      ? pageSizeRaw
      : 20;
  const totalPages = totalCount === 0 ? 0 : Math.ceil(totalCount / pageSize);
  const requestedPage =
    Number.isInteger(requestedPageRaw) && requestedPageRaw >= 1
      ? requestedPageRaw
      : 1;
  const page =
    totalPages === 0 ? 1 : Math.min(requestedPage, Math.max(1, totalPages));
  const from = (page - 1) * pageSize;
  const to = from + pageSize - 1;

  return {
    totalCount,
    totalPages,
    page,
    pageSize,
    from,
    to,
  };
}

export function chunkQueryIds<T>(
  items: readonly T[],
  chunkSize = STAGE2H_IN_CHUNK_SIZE
): T[][] {
  if (chunkSize < 1) {
    throw new Error("Query chunk size must be at least 1.");
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

/**
 * Fetches tenant-scoped rows in deterministic 1000-row batches with an explicit
 * `100,000`-row pagination safety ceiling and strict cross-tenant row assertion.
 */
export async function fetchCompanyRowsInBatches<
  TRow extends { company_id?: string },
>(
  expectedCompanyId: string,
  fetchBatch: (
    companyId: string,
    from: number,
    to: number
  ) => PromiseLike<{ data: unknown; error: Stage2HQueryDbError | null }>
): Promise<{ rows: TRow[]; error: Stage2HQueryDbError | null }> {
  if (!COMPANY_UUID_PATTERN.test(expectedCompanyId)) {
    return {
      rows: [],
      error: { message: "Valid active company identifier is required." },
    };
  }

  const normalizedCompanyId = expectedCompanyId.toLowerCase();
  const rows: TRow[] = [];
  let batchIndex = 0;

  while (batchIndex < STAGE2H_QUERY_MAX_BATCHES) {
    const from = batchIndex * STAGE2H_QUERY_BATCH_SIZE;
    const to = from + STAGE2H_QUERY_BATCH_SIZE - 1;
    const { data, error } = await fetchBatch(expectedCompanyId, from, to);

    if (error) {
      return { rows: [], error };
    }

    const batch = (data ?? []) as TRow[];
    for (const row of batch) {
      if (
        typeof row.company_id === "string" &&
        row.company_id.toLowerCase() !== normalizedCompanyId
      ) {
        return {
          rows: [],
          error: {
            code: "42501",
            message: "Cross-tenant inventory record rejected by workspace guard.",
          },
        };
      }
    }

    rows.push(...batch);

    if (batch.length < STAGE2H_QUERY_BATCH_SIZE) {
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

/**
 * Fetches tenant-scoped rows across large ID lists in bounded `.in(...)` chunks
 * so PostgREST URL limits are never exceeded and every row matches `expectedCompanyId`.
 */
export async function fetchCompanyRowsByIdChunks<
  TRow extends { company_id?: string },
>(
  expectedCompanyId: string,
  ids: readonly string[],
  fetchChunk: (
    companyId: string,
    idChunk: readonly string[]
  ) => PromiseLike<{ data: unknown; error: Stage2HQueryDbError | null }>
): Promise<{ rows: TRow[]; error: Stage2HQueryDbError | null }> {
  if (!COMPANY_UUID_PATTERN.test(expectedCompanyId)) {
    return {
      rows: [],
      error: { message: "Valid active company identifier is required." },
    };
  }
  if (ids.length === 0) {
    return { rows: [], error: null };
  }

  const normalizedCompanyId = expectedCompanyId.toLowerCase();
  const rows: TRow[] = [];
  const uniqueIds = Array.from(new Set(ids));

  for (const idChunk of chunkQueryIds(uniqueIds, STAGE2H_IN_CHUNK_SIZE)) {
    const { data, error } = await fetchChunk(expectedCompanyId, idChunk);
    if (error) {
      return { rows: [], error };
    }

    const batch = (data ?? []) as TRow[];
    for (const row of batch) {
      if (
        typeof row.company_id === "string" &&
        row.company_id.toLowerCase() !== normalizedCompanyId
      ) {
        return {
          rows: [],
          error: {
            code: "42501",
            message: "Cross-tenant inventory record rejected by workspace guard.",
          },
        };
      }
    }
    rows.push(...batch);
  }

  return { rows, error: null };
}

/**
 * Structural financial-query gate: confidential `inventory_valuations` and
 * `inventory_movement_costs` queries are NEVER invoked unless `canReadValuation === true`.
 */
export async function runValuationScopedQuery<T>(
  capabilities: Pick<InventoryCapabilities, "canReadValuation">,
  queryFn: () => Promise<{ data: T | null; error: Stage2HQueryDbError | null }>
): Promise<{
  executed: boolean;
  data: T | null;
  error: Stage2HQueryDbError | null;
}> {
  if (capabilities.canReadValuation !== true) {
    return { executed: false, data: null, error: null };
  }
  const result = await queryFn();
  return {
    executed: true,
    data: result.data,
    error: result.error,
  };
}
