import { z } from "zod";
import {
  parseUrlIntegerParam,
  type RawSearchParamsRecord,
} from "@/lib/inventory/filters";
import {
  INVENTORY_DAMAGE_RECOVERY_STATUSES,
  INVENTORY_TRANSFER_MODES,
  INVENTORY_TRANSFER_STATUSES,
  isValidIsoCalendarDate,
  type DamageRecoveryRequestStatus,
  type InventoryTransferMode,
  type InventoryTransferStatus,
} from "@/schemas/inventory";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_POSTGREST_SEARCH_PATTERN = /[(),%*\\"'\u0000-\u001f\u007f]/;

export const DEFAULT_TRANSFER_LIST_PAGE_SIZE = 20;
export const DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE = 20;
export const DEFAULT_RECOVERY_REQUEST_PAGE_SIZE = 20;

export function requiredInventoryEntityIdSchema(label: string) {
  return z
    .string({ error: `${label} is required.` })
    .trim()
    .regex(UUID_PATTERN, `${label} must be a valid UUID.`);
}

function optionalFilterUuidField(label: string) {
  return z.preprocess(
    (v) => {
      if (typeof v !== "string") {
        return v;
      }
      const trimmed = v.trim();
      return trimmed === "" || trimmed === "all" ? null : trimmed;
    },
    z
      .string()
      .trim()
      .regex(UUID_PATTERN, `${label} must be a valid UUID.`)
      .nullable()
      .optional()
  );
}

function boundedSafeSearchField() {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .min(1, "Search query must be at least 1 character.")
      .max(120, "Search query must be 120 characters or fewer.")
      .refine(
        (val) => !UNSAFE_POSTGREST_SEARCH_PATTERN.test(val),
        "Search query cannot include commas, parentheses, wildcards, quotes, or backslashes."
      )
      .nullable()
      .optional()
  );
}

function optionalCalendarDateField(label: string) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .regex(DATE_PATTERN, `${label} must use YYYY-MM-DD format.`)
      .refine(
        isValidIsoCalendarDate,
        `${label} must be a valid calendar date.`
      )
      .nullable()
      .optional()
  );
}

export const transferIdSchema = requiredInventoryEntityIdSchema("Transfer ID");
export const recoveryRequestIdSchema =
  requiredInventoryEntityIdSchema("Recovery request ID");
export const warehouseProductPairFilterSchema = z.object({
  warehouseId: requiredInventoryEntityIdSchema("Warehouse ID"),
  companyProductId: requiredInventoryEntityIdSchema("Product ID"),
});

export const transferListFilterSchema = z
  .object({
    page: z.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(DEFAULT_TRANSFER_LIST_PAGE_SIZE),
    status: z
      .enum(["all", ...INVENTORY_TRANSFER_STATUSES])
      .optional()
      .default("all"),
    transferMode: z
      .enum(["all", ...INVENTORY_TRANSFER_MODES])
      .optional()
      .default("all"),
    sourceWarehouseId: optionalFilterUuidField("Source warehouse ID"),
    destinationWarehouseId: optionalFilterUuidField("Destination warehouse ID"),
    dateFrom: optionalCalendarDateField("Start date"),
    dateTo: optionalCalendarDateField("End date"),
    query: boundedSafeSearchField(),
  })
  .superRefine((val, ctx) => {
    if (val.dateFrom && val.dateTo && val.dateTo < val.dateFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateTo"],
        message: "End date cannot be earlier than start date.",
      });
    }
  });

export const damageOverviewFilterSchema = z.object({
  page: z.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .default(DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE),
  warehouseId: optionalFilterUuidField("Warehouse ID"),
  onlyUnreservedDamaged: z.boolean().optional().default(false),
  onlySerialTracked: z.boolean().optional().default(false),
  query: boundedSafeSearchField(),
});

export const recoveryRequestFilterSchema = z
  .object({
    page: z.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .default(DEFAULT_RECOVERY_REQUEST_PAGE_SIZE),
    status: z
      .enum(["all", ...INVENTORY_DAMAGE_RECOVERY_STATUSES])
      .optional()
      .default("all"),
    warehouseId: optionalFilterUuidField("Warehouse ID"),
    companyProductId: optionalFilterUuidField("Product ID"),
    dateFrom: optionalCalendarDateField("Start date"),
    dateTo: optionalCalendarDateField("End date"),
    query: boundedSafeSearchField(),
  })
  .superRefine((val, ctx) => {
    if (val.dateFrom && val.dateTo && val.dateTo < val.dateFrom) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dateTo"],
        message: "End date cannot be earlier than start date.",
      });
    }
  });

function readSingleSearchParam(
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

export function parseTransferListSearchParams(
  params: RawSearchParamsRecord
): TransferListFilterInput {
  const page = parseUrlIntegerParam(params.page, 1);
  const pageSize = parseUrlIntegerParam(
    params.pageSize,
    DEFAULT_TRANSFER_LIST_PAGE_SIZE
  );
  const rawStatus = readSingleSearchParam(params, "status")?.trim() ?? "all";
  const rawMode =
    readSingleSearchParam(params, "transferMode")?.trim() ?? "all";

  const status = (INVENTORY_TRANSFER_STATUSES as readonly string[]).includes(
    rawStatus
  )
    ? (rawStatus as InventoryTransferStatus)
    : "all";
  const transferMode = (INVENTORY_TRANSFER_MODES as readonly string[]).includes(
    rawMode
  )
    ? (rawMode as InventoryTransferMode)
    : "all";

  return {
    page,
    pageSize,
    status,
    transferMode,
    sourceWarehouseId:
      readSingleSearchParam(params, "sourceWarehouseId") ?? null,
    destinationWarehouseId:
      readSingleSearchParam(params, "destinationWarehouseId") ?? null,
    dateFrom: readSingleSearchParam(params, "dateFrom") ?? null,
    dateTo: readSingleSearchParam(params, "dateTo") ?? null,
    query: readSingleSearchParam(params, "q") ?? null,
  };
}

export function parseDamageOverviewSearchParams(
  params: RawSearchParamsRecord
): DamageOverviewFilterInput {
  const page = parseUrlIntegerParam(params.page, 1);
  const pageSize = parseUrlIntegerParam(
    params.pageSize,
    DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE
  );
  const onlyUnreserved =
    readSingleSearchParam(params, "unreservedOnly")?.trim().toLowerCase() ===
    "true";
  const onlySerialTracked =
    readSingleSearchParam(params, "serialOnly")?.trim().toLowerCase() ===
    "true";

  return {
    page,
    pageSize,
    warehouseId: readSingleSearchParam(params, "warehouseId") ?? null,
    onlyUnreservedDamaged: onlyUnreserved,
    onlySerialTracked,
    query: readSingleSearchParam(params, "q") ?? null,
  };
}

export function parseRecoveryRequestSearchParams(
  params: RawSearchParamsRecord
): RecoveryRequestFilterInput {
  const page = parseUrlIntegerParam(params.page, 1);
  const pageSize = parseUrlIntegerParam(
    params.pageSize,
    DEFAULT_RECOVERY_REQUEST_PAGE_SIZE
  );
  const rawStatus = readSingleSearchParam(params, "status")?.trim() ?? "all";

  const status = (
    INVENTORY_DAMAGE_RECOVERY_STATUSES as readonly string[]
  ).includes(rawStatus)
    ? (rawStatus as DamageRecoveryRequestStatus)
    : "all";

  return {
    page,
    pageSize,
    status,
    warehouseId: readSingleSearchParam(params, "warehouseId") ?? null,
    companyProductId:
      readSingleSearchParam(params, "companyProductId") ?? null,
    dateFrom: readSingleSearchParam(params, "dateFrom") ?? null,
    dateTo: readSingleSearchParam(params, "dateTo") ?? null,
    query: readSingleSearchParam(params, "q") ?? null,
  };
}

export type TransferListFilterInput = z.input<typeof transferListFilterSchema>;
export type TransferListFilter = z.output<typeof transferListFilterSchema>;
export type DamageOverviewFilterInput = z.input<
  typeof damageOverviewFilterSchema
>;
export type DamageOverviewFilter = z.output<typeof damageOverviewFilterSchema>;
export type RecoveryRequestFilterInput = z.input<
  typeof recoveryRequestFilterSchema
>;
export type RecoveryRequestFilter = z.output<
  typeof recoveryRequestFilterSchema
>;
export type WarehouseProductPairFilter = z.output<
  typeof warehouseProductPairFilterSchema
>;
