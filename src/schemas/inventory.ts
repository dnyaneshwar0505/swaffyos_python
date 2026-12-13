import { z } from "zod";
import { PRODUCT_CATEGORIES } from "@/schemas/products";
import type {
  InventoryActionName,
  InventoryMovementType,
  InventorySerialStatus,
  WarehouseType,
} from "@/types/database";

const INVENTORY_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAREHOUSE_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{1,23}$/;
const INDIAN_PIN_PATTERN = /^[1-9][0-9]{5}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_POSTGREST_SEARCH_PATTERN = /[(),%*\\"'\u0000-\u001f\u007f]/;
const SAFE_FILTER_COLUMN_PATTERN = /^[a-z][a-z0-9_]*$/;
const THREE_DECIMAL_PATTERN = /^\d+(?:\.\d{1,3})?$/;
const FOUR_DECIMAL_PATTERN = /^\d+(?:\.\d{1,4})?$/;
const TWO_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;

export const WAREHOUSE_TYPES = [
  "main",
  "site",
  "transit",
] as const satisfies readonly WarehouseType[];

export const INVENTORY_MOVEMENT_TYPES = [
  "opening_stock",
  "grn_receipt",
  "project_issue",
  "project_return_good",
  "project_return_damaged",
  "supplier_return_usable",
  "supplier_return_damaged",
  "warehouse_transfer_out",
  "warehouse_transfer_in",
  "stock_adjustment_in",
  "stock_adjustment_out",
  "damage_mark",
  "damage_recovery",
  "damage_writeoff",
] as const satisfies readonly InventoryMovementType[];

export const STOCK_HEALTH_FILTERS = [
  "all",
  "in_stock",
  "low_stock",
  "out_of_stock",
  "has_damaged",
] as const;

export const INVENTORY_SERIAL_STATUSES = [
  "available",
  "reserved",
  "damaged",
  "issued",
  "supplier_returned",
  "written_off",
  "adjusted_out",
] as const satisfies readonly InventorySerialStatus[];

export const INVENTORY_ACTION_NAMES = [
  "set_reorder_level",
  "opening_stock",
  "stock_adjustment_in",
  "stock_adjustment_out",
] as const satisfies readonly InventoryActionName[];

export const INVENTORY_TRANSFER_MODES = ["two_step", "direct"] as const;
export type InventoryTransferMode = (typeof INVENTORY_TRANSFER_MODES)[number];

export const INVENTORY_TRANSFER_STATUSES = [
  "dispatched",
  "partially_received",
  "received",
  "closed_short",
  "cancelled",
] as const;
export type InventoryTransferStatus =
  (typeof INVENTORY_TRANSFER_STATUSES)[number];

export const INVENTORY_TRANSFER_SERIAL_DISPOSITIONS = [
  "in_transit",
  "received_good",
  "damaged_in_transit",
  "cancelled_returned",
] as const;
export type InventoryTransferSerialDisposition =
  (typeof INVENTORY_TRANSFER_SERIAL_DISPOSITIONS)[number];

export const INVENTORY_DAMAGE_RECOVERY_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "cancelled",
] as const;
export type DamageRecoveryRequestStatus =
  (typeof INVENTORY_DAMAGE_RECOVERY_STATUSES)[number];

export const TRANSFER_AND_DAMAGE_ACTION_NAMES = [
  "dispatch_transfer",
  "direct_transfer",
  "receive_transfer",
  "cancel_transfer",
  "damage_mark",
  "damage_recovery_request",
  "damage_recovery_cancel",
  "damage_recovery_reject",
  "damage_recovery",
  "damage_writeoff",
] as const;
export type TransferAndDamageActionName =
  (typeof TRANSFER_AND_DAMAGE_ACTION_NAMES)[number];

export const ALL_INVENTORY_ACTION_NAMES = [
  ...INVENTORY_ACTION_NAMES,
  ...TRANSFER_AND_DAMAGE_ACTION_NAMES,
] as const;
export type AllInventoryActionName =
  (typeof ALL_INVENTORY_ACTION_NAMES)[number];

export const TRANSFER_AND_DAMAGE_PERMISSION_MATRIX = {
  dispatch_transfer: {
    allowedRoles: ["owner", "company_admin", "operations"] as const,
    requiredPermissions: ["inventory:manage_transfers"] as const,
  },
  direct_transfer: {
    allowedRoles: ["owner", "company_admin", "operations"] as const,
    requiredPermissions: ["inventory:manage_transfers"] as const,
  },
  receive_transfer: {
    allowedRoles: ["owner", "company_admin", "operations"] as const,
    requiredPermissions: ["inventory:manage_transfers"] as const,
  },
  cancel_transfer: {
    allowedRoles: ["owner", "company_admin", "operations"] as const,
    requiredPermissions: ["inventory:manage_transfers"] as const,
  },
  damage_mark: {
    allowedRoles: ["owner", "company_admin", "operations", "finance"] as const,
    requiredPermissions: ["inventory:manage_damage"] as const,
  },
  damage_recovery_request: {
    allowedRoles: ["owner", "company_admin", "operations", "finance"] as const,
    requiredPermissions: ["inventory:manage_damage"] as const,
  },
  damage_recovery_cancel: {
    allowedRoles: ["owner", "company_admin", "operations", "finance"] as const,
    requiredPermissions: ["inventory:manage_damage"] as const,
  },
  damage_recovery_reject: {
    allowedRoles: ["owner", "company_admin", "finance"] as const,
    requiredPermissions: [
      "inventory:manage_damage",
      "inventory:manage_financial_stock",
      "inventory:manage_valuation",
    ] as const,
  },
  damage_recovery: {
    allowedRoles: ["owner", "company_admin", "finance"] as const,
    requiredPermissions: [
      "inventory:manage_damage",
      "inventory:manage_financial_stock",
      "inventory:manage_valuation",
    ] as const,
  },
  damage_writeoff: {
    allowedRoles: ["owner", "company_admin", "finance"] as const,
    requiredPermissions: [
      "inventory:manage_damage",
      "inventory:manage_financial_stock",
      "inventory:manage_valuation",
    ] as const,
  },
} as const;

export type StockHealthFilter = (typeof STOCK_HEALTH_FILTERS)[number];

export const warehouseIdSchema = z
  .string({ error: "Warehouse ID is required." })
  .trim()
  .regex(INVENTORY_UUID_PATTERN, "Warehouse ID must be a valid UUID.");

function requiredUuidField(label: string) {
  return z
    .string({ error: `${label} is required.` })
    .trim()
    .regex(INVENTORY_UUID_PATTERN, `${label} must be a valid UUID.`);
}

function optionalUuidField(label: string) {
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
      .regex(INVENTORY_UUID_PATTERN, `${label} must be a valid UUID.`)
      .nullable()
      .optional()
  );
}

function optionalTrimmedString(maxLen: number, label: string, minLen = 1) {
  return z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? null : v),
    z
      .string()
      .trim()
      .min(minLen, `${label} must be at least ${minLen} characters.`)
      .max(maxLen, `${label} must be ${maxLen} characters or fewer.`)
      .nullable()
      .optional()
  );
}

/**
 * Validates that a `YYYY-MM-DD` string represents a real Gregorian calendar
 * date (including leap-year rules) rather than rollover values like `2026-02-31`.
 */
export function isValidIsoCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split("-");
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/**
 * Escapes SQL LIKE/ILIKE pattern wildcards (`\`, `%`, `_`) so literal product
 * identifiers such as `MONO_550` do not behave as wildcard patterns.
 */
export function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * Safely constructs a PostgREST `.or(...)` `ilike` expression for validated
 * inventory columns while preserving literal `.` and `_` in SKUs/models and
 * rejecting structural PostgREST operators or SQL wildcard injection.
 */
export function buildInventoryIlikeOrFilter(
  columns: readonly string[],
  rawQuery: string | null | undefined
): string | null {
  if (typeof rawQuery !== "string") {
    return null;
  }
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > 120 || UNSAFE_POSTGREST_SEARCH_PATTERN.test(trimmed)) {
    throw new Error(
      "Search query cannot include commas, parentheses, wildcards, quotes, or backslashes."
    );
  }
  if (columns.length === 0) {
    throw new Error("At least one filter column is required.");
  }

  const escaped = escapeSqlLikePattern(trimmed);
  return columns
    .map((column) => {
      if (!SAFE_FILTER_COLUMN_PATTERN.test(column)) {
        throw new Error(`Invalid inventory filter column: ${column}`);
      }
      return `${column}.ilike.%${escaped}%`;
    })
    .join(",");
}

function optionalSearchQueryField() {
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

function optionalDateField(label: string) {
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

const warehouseCodeField = z.preprocess(
  (v) => {
    if (typeof v !== "string") {
      return v;
    }
    const trimmed = v.trim();
    return trimmed === "" ? null : trimmed.toUpperCase();
  },
  z
    .string()
    .regex(
      WAREHOUSE_CODE_PATTERN,
      "Warehouse code must be 2–24 characters using letters, numbers, hyphens, or underscores."
    )
    .nullable()
    .optional()
);

const warehousePinField = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? null : v),
  z
    .string()
    .trim()
    .regex(INDIAN_PIN_PATTERN, "PIN code must be a valid 6-digit Indian PIN.")
    .nullable()
    .optional()
);

const warehousePayloadFields = {
  name: z
    .string({ error: "Warehouse name is required." })
    .trim()
    .min(2, "Warehouse name must be at least 2 characters.")
    .max(120, "Warehouse name must be 120 characters or fewer."),
  code: warehouseCodeField,
  warehouseType: z.enum(WAREHOUSE_TYPES).optional().default("site"),
  address: optionalTrimmedString(400, "Warehouse address", 2),
  city: optionalTrimmedString(80, "City", 1),
  state: optionalTrimmedString(80, "State", 1),
  pinCode: warehousePinField,
  isDefault: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
};

function enforceDefaultWarehouseInvariants(
  val: { isDefault: boolean; isActive: boolean; warehouseType: WarehouseType },
  ctx: z.RefinementCtx
) {
  if (val.isDefault && !val.isActive) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["isActive"],
      message: "The default warehouse must remain active.",
    });
  }
  if (val.isDefault && val.warehouseType !== "main") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["warehouseType"],
      message: "Only a main warehouse can be set as the default warehouse.",
    });
  }
}

export const createWarehouseSchema = z
  .object(warehousePayloadFields)
  .superRefine(enforceDefaultWarehouseInvariants);

export const updateWarehouseSchema = z
  .object({
    warehouseId: warehouseIdSchema,
    ...warehousePayloadFields,
  })
  .superRefine(enforceDefaultWarehouseInvariants);

export const setDefaultWarehouseSchema = z.object({
  warehouseId: warehouseIdSchema,
});

export const warehouseFilterSchema = z.object({
  status: z.enum(["all", "active", "inactive"]).optional().default("active"),
  warehouseType: z.enum(["all", ...WAREHOUSE_TYPES]).optional().default("all"),
  query: optionalSearchQueryField(),
});

export const inventoryFilterSchema = z.object({
  page: z.number().int().min(1).max(10_000).optional().default(1),
  pageSize: z.number().int().min(1).max(100).optional().default(20),
  warehouseId: optionalUuidField("Warehouse ID"),
  category: z.enum(["all", ...PRODUCT_CATEGORIES]).optional().default("all"),
  health: z.enum(STOCK_HEALTH_FILTERS).optional().default("all"),
  query: optionalSearchQueryField(),
});

export const movementFilterSchema = z
  .object({
    page: z.number().int().min(1).max(10_000).optional().default(1),
    pageSize: z.number().int().min(1).max(100).optional().default(25),
    warehouseId: optionalUuidField("Warehouse ID"),
    productId: optionalUuidField("Product ID"),
    projectId: optionalUuidField("Project ID"),
    movementType: z
      .enum(["all", ...INVENTORY_MOVEMENT_TYPES])
      .optional()
      .default("all"),
    dateFrom: optionalDateField("Start date"),
    dateTo: optionalDateField("End date"),
    query: optionalSearchQueryField(),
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

export const productStockDetailFilterSchema = z.object({
  productId: requiredUuidField("Product ID"),
  warehouseId: optionalUuidField("Warehouse ID"),
  includeInactiveWarehouses: z.boolean().optional().default(false),
  movementPage: z.number().int().min(1).max(10_000).optional().default(1),
  movementPageSize: z.number().int().min(1).max(100).optional().default(20),
});

function positiveQuantityField(label = "Quantity") {
  return z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.union([
      z
        .number({ error: `${label} must be a valid positive number.` })
        .finite(`${label} must be a finite number.`)
        .gt(0, `${label} must be greater than zero.`)
        .max(999_999_999.999, `${label} exceeds maximum supported limit.`)
        .refine((val) => {
          const scaled = Math.round((val + Number.EPSILON) * 1000);
          return Math.abs(val * 1000 - scaled) < 1e-6;
        }, `${label} supports at most 3 decimal places.`),
      z
        .string()
        .regex(
          THREE_DECIMAL_PATTERN,
          `${label} must be a positive number with up to 3 decimal places.`
        )
        .transform((raw) => Number(raw))
        .refine(
          (val) => Number.isFinite(val) && val > 0 && val <= 999_999_999.999,
          `${label} must be greater than zero and within supported limits.`
        ),
    ])
  );
}

function explicitNonNegativeUnitCostField(label = "Unit cost (INR)") {
  return z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.union([
      z
        .number({ error: `${label} is required.` })
        .finite(`${label} must be a finite number.`)
        .min(0, `${label} cannot be negative.`)
        .max(999_999_999_999.9999, `${label} exceeds maximum supported limit.`)
        .refine((val) => {
          const scaled = Math.round((val + Number.EPSILON) * 10000);
          return Math.abs(val * 10000 - scaled) < 1e-5;
        }, `${label} supports at most 4 decimal places.`),
      z
        .string()
        .regex(
          FOUR_DECIMAL_PATTERN,
          `${label} must be a non-negative number with up to 4 decimal places.`
        )
        .transform((raw) => Number(raw))
        .refine(
          (val) =>
            Number.isFinite(val) && val >= 0 && val <= 999_999_999_999.9999,
          `${label} exceeds maximum supported limit.`
        ),
    ])
  );
}

const serialNumbersInputField = z
  .array(
    z
      .string({ error: "Each serial number must be a string." })
      .trim()
      .min(1, "Serial numbers cannot be blank.")
      .max(120, "Serial number must be 120 characters or fewer.")
  )
  .max(10_000, "Cannot process more than 10,000 serial numbers in one operation.")
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      const normalized = item.toLowerCase();
      if (seen.has(normalized)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: `Duplicate serial number in submission: ${item}`,
        });
      }
      seen.add(normalized);
    });
  })
  .nullable()
  .optional();

export const reorderLevelInputSchema = z.object({
  warehouseId: warehouseIdSchema,
  companyProductId: requiredUuidField("Product ID"),
  reorderLevel: z.preprocess(
    (v) => {
      if (v === null || v === undefined) {
        return null;
      }
      if (typeof v === "string") {
        const trimmed = v.trim();
        return trimmed === "" ? null : trimmed;
      }
      return v;
    },
    z
      .union([
        z.null(),
        z
          .number()
          .finite("Reorder level must be a finite number.")
          .min(0, "Reorder level cannot be negative.")
          .max(999_999_999.999, "Reorder level exceeds maximum supported limit.")
          .refine((val) => {
            const scaled = Math.round((val + Number.EPSILON) * 1000);
            return Math.abs(val * 1000 - scaled) < 1e-6;
          }, "Reorder level supports at most 3 decimal places."),
        z
          .string()
          .regex(
            THREE_DECIMAL_PATTERN,
            "Reorder level must be a non-negative number with up to 3 decimal places."
          )
          .transform((raw) => Number(raw))
          .refine(
            (val) => Number.isFinite(val) && val <= 999_999_999.999,
            "Reorder level exceeds maximum supported limit."
          ),
      ])
  ),
  reason: optionalTrimmedString(300, "Reorder level change reason", 1),
  submissionToken: optionalUuidField("Submission token"),
});

const MAX_INVENTORY_USABLE_VALUE_PAISE = 9_999_999_999_999_999n; // ₹99,999,999,999,999.99 (numeric(16,2))
const MAX_INVENTORY_AVG_COST_TEN_THOUSANDTHS = 9_999_999_999_999_999n; // ₹999,999,999,999.9999 (numeric(16,4))

function finiteNumberToScaledBigInt(value: number, scale: number): bigint | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  const str = value.toString();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(str);
  if (!match) {
    return null;
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;

  let digits = `${intPart}${fracPart}`.replace(/^0+/, "") || "0";
  const shift = exp - fracPart.length + scale;

  if (shift >= 0) {
    digits = digits === "0" ? "0" : `${digits}${"0".repeat(shift)}`;
  } else {
    const cut = digits.length + shift;
    if (cut <= 0) {
      return 0n;
    }
    const remainder = digits.slice(cut);
    if (/[1-9]/.test(remainder)) {
      return null;
    }
    digits = digits.slice(0, cut);
  }

  return sign * BigInt(digits);
}

function validateStockValuationBounds(
  quantity: number,
  unitCostInr: number,
  ctx: z.RefinementCtx
) {
  const qtyMilli = finiteNumberToScaledBigInt(quantity, 3);
  const costTenThousandths = finiteNumberToScaledBigInt(unitCostInr, 4);
  if (qtyMilli === null || qtyMilli <= 0n || costTenThousandths === null || costTenThousandths < 0n) {
    return;
  }

  // Exact scale: (milli = 10^3) * (10_000th = 10^4) = 10^7; round half-away-from-zero to paise (10^2)
  const paise = (qtyMilli * costTenThousandths + 50_000n) / 100_000n;
  if (paise > MAX_INVENTORY_USABLE_VALUE_PAISE) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["unitCostInr"],
      message:
        "Resulting stock value exceeds the maximum supported INR limit (₹99,999,999,999,999.99).",
    });
    return;
  }

  // Resulting avg_unit_cost_inr = round((paise / 100) / (qtyMilli / 1000), 4)
  // = round(paise * 100_000 / qtyMilli) in 10_000ths
  const avgTenThousandths = (2n * (paise * 100_000n) + qtyMilli) / (2n * qtyMilli);
  if (avgTenThousandths > MAX_INVENTORY_AVG_COST_TEN_THOUSANDTHS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["unitCostInr"],
      message:
        "Resulting average unit cost exceeds the maximum supported INR limit (₹999,999,999,999.9999).",
    });
  }
}

export const openingStockInputSchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Opening quantity"),
    unitCostInr: explicitNonNegativeUnitCostField("Opening unit cost (INR)"),
    serialNumbers: serialNumbersInputField,
    reason: optionalTrimmedString(300, "Opening stock reason", 3),
    notes: optionalTrimmedString(2000, "Opening stock notes", 1),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateStockValuationBounds(val.quantity, val.unitCostInr, ctx);
  });

export const positiveStockAdjustmentInputSchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Adjustment quantity"),
    unitCostInr: explicitNonNegativeUnitCostField("Adjustment unit cost (INR)"),
    reason: z
      .string({ error: "Adjustment reason is required." })
      .trim()
      .min(3, "Adjustment reason must be at least 3 characters.")
      .max(300, "Adjustment reason must be 300 characters or fewer."),
    notes: z
      .string({ error: "Detailed adjustment notes are required." })
      .trim()
      .min(5, "Adjustment notes must be at least 5 characters.")
      .max(2000, "Adjustment notes must be 2000 characters or fewer."),
    serialNumbers: serialNumbersInputField,
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateStockValuationBounds(val.quantity, val.unitCostInr, ctx);
  });

export const negativeStockAdjustmentInputSchema = z.object({
  warehouseId: warehouseIdSchema,
  companyProductId: requiredUuidField("Product ID"),
  quantity: positiveQuantityField("Adjustment quantity"),
  reason: z
    .string({ error: "Adjustment reason is required." })
    .trim()
    .min(3, "Adjustment reason must be at least 3 characters.")
    .max(300, "Adjustment reason must be 300 characters or fewer."),
  notes: z
    .string({ error: "Detailed adjustment notes are required." })
    .trim()
    .min(5, "Adjustment notes must be at least 5 characters.")
    .max(2000, "Adjustment notes must be 2000 characters or fewer."),
  serialNumbers: serialNumbersInputField,
  submissionToken: optionalUuidField("Submission token"),
});

export type CreateWarehouseInput = z.input<typeof createWarehouseSchema>;
export type UpdateWarehouseInput = z.input<typeof updateWarehouseSchema>;
export type SetDefaultWarehouseInput = z.input<typeof setDefaultWarehouseSchema>;
export type WarehouseFilterInput = z.input<typeof warehouseFilterSchema>;
export type InventoryFilterInput = z.input<typeof inventoryFilterSchema>;
export type MovementFilterInput = z.input<typeof movementFilterSchema>;
export type ProductStockDetailFilterInput = z.input<
  typeof productStockDetailFilterSchema
>;
export type ReorderLevelInput = z.input<typeof reorderLevelInputSchema>;
export type OpeningStockInput = z.input<typeof openingStockInputSchema>;
export type PositiveStockAdjustmentInput = z.input<
  typeof positiveStockAdjustmentInputSchema
>;
export type NegativeStockAdjustmentInput = z.input<
  typeof negativeStockAdjustmentInputSchema
>;

function nonNegativeQuantityField(label = "Quantity") {
  return z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.union([
      z
        .number({ error: `${label} must be a valid non-negative number.` })
        .finite(`${label} must be a finite number.`)
        .min(0, `${label} cannot be negative.`)
        .max(999_999_999.999, `${label} exceeds maximum supported limit.`)
        .refine((val) => {
          const scaled = Math.round((val + Number.EPSILON) * 1000);
          return Math.abs(val * 1000 - scaled) < 1e-6;
        }, `${label} supports at most 3 decimal places.`),
      z
        .string()
        .regex(
          THREE_DECIMAL_PATTERN,
          `${label} must be a non-negative number with up to 3 decimal places.`
        )
        .transform((raw) => Number(raw))
        .refine(
          (val) =>
            Number.isFinite(val) && val >= 0 && val <= 999_999_999.999,
          `${label} exceeds maximum supported limit.`
        ),
    ])
  );
}

const MAX_SAFE_INR_NUMBER = 90_071_992_547_409.91; // Number.MAX_SAFE_INTEGER / 100
const MAX_INVENTORY_INR_PAISE = 9_999_999_999_999_999n; // ₹99,999,999,999,999.99 (numeric(16,2))
const MAX_SAFE_INR_PAISE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function parseUnsignedDecimalToScaledBigInt(
  raw: string,
  decimals: number
): bigint | null {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!match) {
    return null;
  }
  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  if (fracPart.length > decimals) {
    return null;
  }
  return BigInt(`${intPart}${fracPart.padEnd(decimals, "0")}`);
}

function formatPaiseAsExactDecimalString(paise: bigint): string {
  const whole = paise / 100n;
  const frac = paise % 100n;
  if (frac === 0n) {
    return whole.toString();
  }
  return `${whole.toString()}.${frac.toString().padStart(2, "0")}`;
}

function explicitNonNegativeInrAmountField(label = "Recovered value (INR)") {
  return z.preprocess(
    (v) => (typeof v === "string" ? v.trim() : v),
    z.union([
      z
        .number({ error: `${label} is required.` })
        .finite(`${label} must be a finite number.`)
        .min(0, `${label} cannot be negative.`)
        .max(
          MAX_SAFE_INR_NUMBER,
          `${label} above ₹90,071,992,547,409.91 must be passed as a decimal string so paise precision is preserved.`
        )
        .refine((val) => {
          const scaled = Math.round((val + Number.EPSILON) * 100);
          return Math.abs(val * 100 - scaled) < 1e-6;
        }, `${label} supports at most 2 decimal places.`),
      z
        .string()
        .regex(
          TWO_DECIMAL_PATTERN,
          `${label} must be a non-negative INR amount with up to 2 decimal places.`
        )
        .superRefine((raw, ctx) => {
          const paise = parseUnsignedDecimalToScaledBigInt(raw, 2);
          if (paise === null || paise < 0n || paise > MAX_INVENTORY_INR_PAISE) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `${label} exceeds maximum supported limit (₹99,999,999,999,999.99).`,
            });
          }
        })
        .transform((raw): number | string => {
          const paise = parseUnsignedDecimalToScaledBigInt(raw, 2);
          if (paise !== null && paise <= MAX_SAFE_INR_PAISE_BIGINT) {
            return Number(raw);
          }
          // Preserve high-value numeric(16,2) inputs above MAX_SAFE_INTEGER paise as exact decimal strings
          return paise !== null ? formatPaiseAsExactDecimalString(paise) : raw;
        }),
    ])
  );
}

function requiredTrimmedStringField(
  minLength: number,
  maxLength: number,
  label: string
) {
  return z
    .string({ error: `${label} is required.` })
    .trim()
    .min(minLength, `${label} must be at least ${minLength} characters.`)
    .max(maxLength, `${label} must be ${maxLength} characters or fewer.`);
}

function validateSerialCountMatchesQuantityWhenProvided(
  serialNumbers: string[] | null | undefined,
  quantity: number,
  path: (string | number)[],
  label: string,
  ctx: z.RefinementCtx
) {
  if (!serialNumbers || serialNumbers.length === 0) {
    return;
  }
  const qtyMilli = finiteNumberToScaledBigInt(quantity, 3);
  if (qtyMilli === null) {
    return;
  }
  if (qtyMilli === 0n) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `${label} cannot be supplied when quantity is zero.`,
    });
    return;
  }
  if (qtyMilli % 1000n !== 0n) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["quantity"],
      message: `Serialized ${label.toLowerCase()} require a whole-number quantity.`,
    });
    return;
  }
  if (BigInt(serialNumbers.length) * 1000n !== qtyMilli) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path,
      message: `${label} count (${serialNumbers.length}) must match the specified quantity (${quantity}).`,
    });
  }
}

export const warehouseTransferLineInputSchema = z
  .object({
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Transfer quantity"),
    serialNumbers: serialNumbersInputField,
    notes: optionalTrimmedString(2000, "Transfer line notes", 1),
  })
  .superRefine((val, ctx) => {
    validateSerialCountMatchesQuantityWhenProvided(
      val.serialNumbers,
      val.quantity,
      ["serialNumbers"],
      "Transfer serial numbers",
      ctx
    );
  });

function buildWarehouseTransferPayloadSchema() {
  return z
    .object({
      sourceWarehouseId: requiredUuidField("Source warehouse ID"),
      destinationWarehouseId: requiredUuidField("Destination warehouse ID"),
      lines: z
        .array(warehouseTransferLineInputSchema, {
          error: "Transfer line items are required.",
        })
        .min(1, "Between 1 and 100 transfer line items are required.")
        .max(100, "Cannot transfer more than 100 line items in one transfer."),
      reason: requiredTrimmedStringField(3, 300, "Transfer reason"),
      notes: optionalTrimmedString(2000, "Transfer notes", 1),
      submissionToken: optionalUuidField("Submission token"),
    })
    .superRefine((val, ctx) => {
      if (
        val.sourceWarehouseId.toLowerCase() ===
        val.destinationWarehouseId.toLowerCase()
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["destinationWarehouseId"],
          message: "Source and destination warehouses must be different.",
        });
      }

      const seenProducts = new Set<string>();
      let cumulativeQtyMilli = 0n;
      val.lines.forEach((line, index) => {
        const normalizedProductId = line.companyProductId.toLowerCase();
        if (seenProducts.has(normalizedProductId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["lines", index, "companyProductId"],
            message: "Each product can only appear once per transfer.",
          });
        }
        seenProducts.add(normalizedProductId);

        const lineMilli = finiteNumberToScaledBigInt(line.quantity, 3);
        if (lineMilli !== null) {
          cumulativeQtyMilli += lineMilli;
        }
      });

      if (cumulativeQtyMilli > 999_999_999_999n) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lines"],
          message:
            "Total dispatched transfer quantity exceeds the maximum supported limit (999,999,999.999).",
        });
      }
    });
}

export const dispatchWarehouseTransferSchema =
  buildWarehouseTransferPayloadSchema();

export const directWarehouseTransferSchema =
  buildWarehouseTransferPayloadSchema();

export const receiveWarehouseTransferLineSchema = z
  .object({
    transferLineId: requiredUuidField("Transfer line ID"),
    receivedGoodQty: nonNegativeQuantityField("Received good quantity")
      .optional()
      .default(0),
    damagedInTransitQty: nonNegativeQuantityField(
      "Damaged-in-transit quantity"
    )
      .optional()
      .default(0),
    goodSerialNumbers: serialNumbersInputField,
    damagedSerialNumbers: serialNumbersInputField,
  })
  .superRefine((val, ctx) => {
    const goodMilli = finiteNumberToScaledBigInt(val.receivedGoodQty, 3) ?? 0n;
    const damagedMilli =
      finiteNumberToScaledBigInt(val.damagedInTransitQty, 3) ?? 0n;
    const settledMilli = goodMilli + damagedMilli;

    if (settledMilli <= 0n) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["receivedGoodQty"],
        message:
          "Each receipt line requires a positive total settled quantity (received good + damaged in transit).",
      });
    } else if (settledMilli > 999_999_999_999n) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["receivedGoodQty"],
        message:
          "Total settled quantity on a receipt line exceeds the maximum supported limit (999,999,999.999).",
      });
    }

    if (val.goodSerialNumbers && val.goodSerialNumbers.length > 0) {
      if (goodMilli === 0n) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["goodSerialNumbers"],
          message:
            "Good serial numbers cannot be supplied when received good quantity is zero.",
        });
      } else if (goodMilli % 1000n !== 0n) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["receivedGoodQty"],
          message:
            "Serialized good receipts require a whole-number received good quantity.",
        });
      } else if (BigInt(val.goodSerialNumbers.length) * 1000n !== goodMilli) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["goodSerialNumbers"],
          message: `Good serial number count (${val.goodSerialNumbers.length}) must match received good quantity (${val.receivedGoodQty}).`,
        });
      }
    }

    if (val.damagedSerialNumbers && val.damagedSerialNumbers.length > 0) {
      if (damagedMilli === 0n) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["damagedSerialNumbers"],
          message:
            "Damaged serial numbers cannot be supplied when damaged-in-transit quantity is zero.",
        });
      } else if (damagedMilli % 1000n !== 0n) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["damagedInTransitQty"],
          message:
            "Serialized damaged receipts require a whole-number damaged-in-transit quantity.",
        });
      } else if (
        BigInt(val.damagedSerialNumbers.length) * 1000n !==
        damagedMilli
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["damagedSerialNumbers"],
          message: `Damaged serial number count (${val.damagedSerialNumbers.length}) must match damaged-in-transit quantity (${val.damagedInTransitQty}).`,
        });
      }
    }

    if (
      val.goodSerialNumbers &&
      val.goodSerialNumbers.length > 0 &&
      val.damagedSerialNumbers &&
      val.damagedSerialNumbers.length > 0
    ) {
      const goodSet = new Set(
        val.goodSerialNumbers.map((serial) => serial.toLowerCase())
      );
      for (let i = 0; i < val.damagedSerialNumbers.length; i++) {
        const damagedSerial = val.damagedSerialNumbers[i];
        if (damagedSerial && goodSet.has(damagedSerial.toLowerCase())) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["damagedSerialNumbers", i],
            message:
              "Serial numbers cannot appear in both good and damaged receipt lists.",
          });
        }
      }
    }
  });

export const receiveWarehouseTransferSchema = z
  .object({
    transferId: requiredUuidField("Transfer ID"),
    lineReceipts: z
      .array(receiveWarehouseTransferLineSchema, {
        error: "Line receipt entries are required.",
      })
      .min(1, "Between 1 and 100 line receipts are required.")
      .max(100, "Cannot receive more than 100 transfer lines in one request."),
    notes: optionalTrimmedString(2000, "Receipt notes", 1),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    const seenLineIds = new Set<string>();
    val.lineReceipts.forEach((receipt, index) => {
      const normalizedLineId = receipt.transferLineId.toLowerCase();
      if (seenLineIds.has(normalizedLineId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["lineReceipts", index, "transferLineId"],
          message: "Each transfer line can only appear once per receipt.",
        });
      }
      seenLineIds.add(normalizedLineId);
    });
  });

export const cancelWarehouseTransferSchema = z.object({
  transferId: requiredUuidField("Transfer ID"),
  reason: requiredTrimmedStringField(3, 300, "Cancellation reason"),
  submissionToken: optionalUuidField("Submission token"),
});

export const markInventoryDamagedSchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Quarantine quantity"),
    reason: requiredTrimmedStringField(3, 300, "Damage reason"),
    notes: requiredTrimmedStringField(5, 2000, "Detailed damage notes"),
    serialNumbers: serialNumbersInputField,
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateSerialCountMatchesQuantityWhenProvided(
      val.serialNumbers,
      val.quantity,
      ["serialNumbers"],
      "Damaged serial numbers",
      ctx
    );
  });

export const requestDamageRecoveryReviewSchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Requested recovery quantity"),
    reason: requiredTrimmedStringField(3, 300, "Recovery request reason"),
    notes: requiredTrimmedStringField(
      5,
      2000,
      "Detailed recovery request notes"
    ),
    serialNumbers: serialNumbersInputField,
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateSerialCountMatchesQuantityWhenProvided(
      val.serialNumbers,
      val.quantity,
      ["serialNumbers"],
      "Recovery request serial numbers",
      ctx
    );
  });

export const cancelDamageRecoveryRequestSchema = z.object({
  requestId: requiredUuidField("Recovery request ID"),
  notes: optionalTrimmedString(2000, "Cancellation notes", 1),
  submissionToken: optionalUuidField("Submission token"),
});

export const rejectDamageRecoveryRequestSchema = z.object({
  requestId: requiredUuidField("Recovery request ID"),
  reviewNotes: requiredTrimmedStringField(3, 2000, "Review notes"),
  submissionToken: optionalUuidField("Submission token"),
});

export const recoverDamagedInventorySchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Recovery quantity"),
    recoveredValueInr: explicitNonNegativeInrAmountField(
      "Recovered value (INR)"
    ),
    reason: requiredTrimmedStringField(3, 300, "Recovery reason"),
    notes: requiredTrimmedStringField(5, 2000, "Detailed recovery notes"),
    serialNumbers: serialNumbersInputField,
    recoveryRequestId: optionalUuidField("Recovery request ID"),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateSerialCountMatchesQuantityWhenProvided(
      val.serialNumbers,
      val.quantity,
      ["serialNumbers"],
      "Recovery serial numbers",
      ctx
    );
  });

export const writeOffDamagedInventorySchema = z
  .object({
    warehouseId: warehouseIdSchema,
    companyProductId: requiredUuidField("Product ID"),
    quantity: positiveQuantityField("Write-off quantity"),
    reason: requiredTrimmedStringField(3, 300, "Write-off reason"),
    notes: requiredTrimmedStringField(5, 2000, "Detailed write-off notes"),
    serialNumbers: serialNumbersInputField,
    referenceType: optionalTrimmedString(64, "Reference type", 2),
    referenceId: optionalUuidField("Reference ID"),
    submissionToken: optionalUuidField("Submission token"),
  })
  .superRefine((val, ctx) => {
    validateSerialCountMatchesQuantityWhenProvided(
      val.serialNumbers,
      val.quantity,
      ["serialNumbers"],
      "Write-off serial numbers",
      ctx
    );
    if (val.referenceId && !val.referenceType) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["referenceType"],
        message: "Reference type is required when reference ID is provided.",
      });
    }
  });

export type WarehouseTransferLineInput = z.input<
  typeof warehouseTransferLineInputSchema
>;
export type DispatchWarehouseTransferInput = z.input<
  typeof dispatchWarehouseTransferSchema
>;
export type DirectWarehouseTransferInput = z.input<
  typeof directWarehouseTransferSchema
>;
export type ReceiveWarehouseTransferLineInput = z.input<
  typeof receiveWarehouseTransferLineSchema
>;
export type ReceiveWarehouseTransferInput = z.input<
  typeof receiveWarehouseTransferSchema
>;
export type CancelWarehouseTransferInput = z.input<
  typeof cancelWarehouseTransferSchema
>;
export type MarkInventoryDamagedInput = z.input<
  typeof markInventoryDamagedSchema
>;
export type RequestDamageRecoveryReviewInput = z.input<
  typeof requestDamageRecoveryReviewSchema
>;
export type CancelDamageRecoveryRequestInput = z.input<
  typeof cancelDamageRecoveryRequestSchema
>;
export type RejectDamageRecoveryRequestInput = z.input<
  typeof rejectDamageRecoveryRequestSchema
>;
export type RecoverDamagedInventoryInput = z.input<
  typeof recoverDamagedInventorySchema
>;
export type WriteOffDamagedInventoryInput = z.input<
  typeof writeOffDamagedInventorySchema
>;
