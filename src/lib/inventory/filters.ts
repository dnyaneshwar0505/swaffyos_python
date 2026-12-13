import { PRODUCT_CATEGORIES } from "@/schemas/products";
import {
  INVENTORY_MOVEMENT_TYPES,
  STOCK_HEALTH_FILTERS,
  WAREHOUSE_TYPES,
  type InventoryFilterInput,
  type MovementFilterInput,
  type StockHealthFilter,
  type WarehouseFilterInput,
} from "@/schemas/inventory";
import type {
  InventoryMovementType,
  ProductCategory,
  WarehouseType,
} from "@/types/database";

export type RawSearchParamsRecord = Record<
  string,
  string | string[] | undefined
>;

export const DEFAULT_INVENTORY_PAGE_SIZE = 20;
export const DEFAULT_MOVEMENT_PAGE_SIZE = 25;

function readSingleParam(
  params: RawSearchParamsRecord,
  key: string
): string | undefined {
  const raw = params[key];
  if (typeof raw === "string") {
    return raw;
  }
  if (Array.isArray(raw) && typeof raw[0] === "string") {
    return raw[0];
  }
  return undefined;
}

/**
 * Validates and parses a positive-integer URL search param into a `number`
 * before Zod schema validation. Returns `fallback` when omitted/blank, and
 * returns `Number.NaN` for non-integer garbage so schemas reject bad inputs cleanly.
 */
export function parseUrlIntegerParam(
  raw: string | string[] | undefined,
  fallback: number
): number {
  const str = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : undefined;
  if (str === undefined) {
    return fallback;
  }
  const trimmed = str.trim();
  if (trimmed === "") {
    return fallback;
  }
  if (!/^-?\d+$/.test(trimmed)) {
    return Number.NaN;
  }
  return Number.parseInt(trimmed, 10);
}

export function parseInventoryDashboardSearchParams(
  params: RawSearchParamsRecord
): InventoryFilterInput {
  const page = parseUrlIntegerParam(params.page, 1);
  const pageSize = parseUrlIntegerParam(
    params.pageSize,
    DEFAULT_INVENTORY_PAGE_SIZE
  );
  const rawWarehouseId = readSingleParam(params, "warehouseId");
  const rawCategory = readSingleParam(params, "category")?.trim() ?? "all";
  const rawHealth = readSingleParam(params, "health")?.trim() ?? "all";
  const rawQuery = readSingleParam(params, "q");

  const category = (PRODUCT_CATEGORIES as readonly string[]).includes(rawCategory)
    ? (rawCategory as ProductCategory)
    : "all";
  const health = (STOCK_HEALTH_FILTERS as readonly string[]).includes(rawHealth)
    ? (rawHealth as StockHealthFilter)
    : "all";

  return {
    page,
    pageSize,
    warehouseId: rawWarehouseId ?? null,
    category,
    health,
    query: rawQuery ?? null,
  };
}

export function parseWarehouseListSearchParams(
  params: RawSearchParamsRecord
): WarehouseFilterInput {
  const rawStatus = readSingleParam(params, "status")?.trim() ?? "active";
  const rawType = readSingleParam(params, "type")?.trim() ?? "all";
  const rawQuery = readSingleParam(params, "q");

  const status =
    rawStatus === "inactive" || rawStatus === "all" ? rawStatus : "active";
  const warehouseType = (WAREHOUSE_TYPES as readonly string[]).includes(rawType)
    ? (rawType as WarehouseType)
    : "all";

  return {
    status,
    warehouseType,
    query: rawQuery ?? null,
  };
}

export function parseMovementListSearchParams(
  params: RawSearchParamsRecord
): MovementFilterInput {
  const page = parseUrlIntegerParam(params.page, 1);
  const pageSize = parseUrlIntegerParam(
    params.pageSize,
    DEFAULT_MOVEMENT_PAGE_SIZE
  );
  const rawWarehouseId = readSingleParam(params, "warehouseId");
  const rawProductId = readSingleParam(params, "productId");
  const rawProjectId = readSingleParam(params, "projectId");
  const rawMovementType =
    readSingleParam(params, "movementType")?.trim() ?? "all";
  const rawDateFrom = readSingleParam(params, "dateFrom");
  const rawDateTo = readSingleParam(params, "dateTo");
  const rawQuery = readSingleParam(params, "q");

  const movementType = (INVENTORY_MOVEMENT_TYPES as readonly string[]).includes(
    rawMovementType
  )
    ? (rawMovementType as InventoryMovementType)
    : "all";

  return {
    page,
    pageSize,
    warehouseId: rawWarehouseId ?? null,
    productId: rawProductId ?? null,
    projectId: rawProjectId ?? null,
    movementType,
    dateFrom: rawDateFrom ?? null,
    dateTo: rawDateTo ?? null,
    query: rawQuery ?? null,
  };
}

export function buildInventoryFilterUrl(params: {
  q?: string | null;
  warehouseId?: string | null;
  category?: string | null;
  health?: string | null;
  page?: number;
  pageSize?: number;
}): string {
  const search = new URLSearchParams();
  if (params.q && params.q.trim()) search.set("q", params.q.trim());
  if (params.warehouseId && params.warehouseId !== "all") {
    search.set("warehouseId", params.warehouseId);
  }
  if (params.category && params.category !== "all") {
    search.set("category", params.category);
  }
  if (params.health && params.health !== "all") {
    search.set("health", params.health);
  }
  if (params.page && params.page > 1) {
    search.set("page", String(params.page));
  }
  if (
    params.pageSize &&
    Number.isInteger(params.pageSize) &&
    params.pageSize >= 1 &&
    params.pageSize !== DEFAULT_INVENTORY_PAGE_SIZE
  ) {
    search.set("pageSize", String(params.pageSize));
  }
  const qs = search.toString();
  return qs ? `/inventory?${qs}` : "/inventory";
}

export function buildWarehouseFilterUrl(params: {
  q?: string | null;
  status?: string | null;
  type?: string | null;
}): string {
  const search = new URLSearchParams();
  if (params.q && params.q.trim()) search.set("q", params.q.trim());
  if (params.status && params.status !== "active") {
    search.set("status", params.status);
  }
  if (params.type && params.type !== "all") {
    search.set("type", params.type);
  }
  const qs = search.toString();
  return qs ? `/inventory/warehouses?${qs}` : "/inventory/warehouses";
}

export function buildMovementFilterUrl(params: {
  q?: string | null;
  warehouseId?: string | null;
  productId?: string | null;
  projectId?: string | null;
  movementType?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  page?: number;
  pageSize?: number;
}): string {
  const search = new URLSearchParams();
  if (params.q && params.q.trim()) search.set("q", params.q.trim());
  if (params.warehouseId && params.warehouseId !== "all") {
    search.set("warehouseId", params.warehouseId);
  }
  if (params.productId && params.productId !== "all") {
    search.set("productId", params.productId);
  }
  if (params.projectId && params.projectId !== "all") {
    search.set("projectId", params.projectId);
  }
  if (params.movementType && params.movementType !== "all") {
    search.set("movementType", params.movementType);
  }
  if (params.dateFrom && params.dateFrom.trim()) {
    search.set("dateFrom", params.dateFrom.trim());
  }
  if (params.dateTo && params.dateTo.trim()) {
    search.set("dateTo", params.dateTo.trim());
  }
  if (params.page && params.page > 1) {
    search.set("page", String(params.page));
  }
  if (
    params.pageSize &&
    Number.isInteger(params.pageSize) &&
    params.pageSize >= 1 &&
    params.pageSize !== DEFAULT_MOVEMENT_PAGE_SIZE
  ) {
    search.set("pageSize", String(params.pageSize));
  }
  const qs = search.toString();
  return qs ? `/inventory/movements?${qs}` : "/inventory/movements";
}
