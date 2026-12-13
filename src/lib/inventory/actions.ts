"use server";

import { revalidatePath } from "next/cache";
import {
  classifyInventoryDbError,
  type InventoryErrorCode,
} from "@/lib/inventory/errors";
import { getActiveModuleContext } from "@/lib/leads/queries";
import { hasPermission, type Permission } from "@/lib/permissions";
import {
  AuthorizationError,
  requireActiveWorkspacePermission,
  type WorkspaceAuthorizationContext,
} from "@/lib/permissions/guards";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  buildSubmissionTokenSignature,
  resolveStableSubmissionToken,
} from "@/lib/utils/submissionToken";
import {
  negativeStockAdjustmentInputSchema,
  openingStockInputSchema,
  positiveStockAdjustmentInputSchema,
  reorderLevelInputSchema,
  type NegativeStockAdjustmentInput,
  type OpeningStockInput,
  type PositiveStockAdjustmentInput,
  type ReorderLevelInput,
} from "@/schemas/inventory";

export interface ReorderLevelActionData {
  balanceId: string;
  auditLogId: string | null;
  previousReorderLevel: number | null;
  newReorderLevel: number | null;
  changed: boolean;
  alreadyApplied: boolean;
}

export interface OpeningStockActionData {
  balanceId: string;
  movementId: string;
  movementType: "opening_stock";
  quantity: number;
  alreadyApplied: boolean;
  /** Financial fields are populated strictly when caller holds `inventory:read_valuation`. */
  unitCostInr: number | null;
  usableValueAfterInr: number | null;
  avgUnitCostAfterInr: number | null;
}

export interface PositiveStockAdjustmentActionData {
  balanceId: string;
  movementId: string;
  movementType: "stock_adjustment_in";
  quantity: number;
  qtyAfter: number;
  alreadyApplied: boolean;
  /** Financial fields are populated strictly when caller holds `inventory:read_valuation`. */
  unitCostInr: number | null;
  usableValueAfterInr: number | null;
  avgUnitCostAfterInr: number | null;
}

export interface NegativeStockAdjustmentActionData {
  balanceId: string;
  movementId: string;
  movementType: "stock_adjustment_out";
  quantity: number;
  qtyAfter: number;
  alreadyApplied: boolean;
  /** Financial fields are populated strictly when caller holds `inventory:read_valuation`. */
  unitCostAppliedInr: number | null;
  writeoffExpenseInr: number | null;
  usableValueAfterInr: number | null;
  avgUnitCostAfterInr: number | null;
}

export type InventoryActionResult<TData = unknown> =
  | {
      status: "ok";
      data: TData;
      alreadyApplied: boolean;
      message: string;
    }
  | {
      status: "validation_error";
      message: string;
      fieldErrors: Record<string, string>;
    }
  | {
      status: "error";
      errorCode: InventoryErrorCode;
      isMigrationPending: boolean;
      message: string;
    };

function zodIssuesToFieldErrors(
  issues: Array<{ path: PropertyKey[]; message: string }>
): Record<string, string> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return fieldErrors;
}

async function resolveInventoryActionContext(
  requiredPermission: Permission,
  deniedMessage: string
): Promise<
  | {
      ok: true;
      authContext: WorkspaceAuthorizationContext;
      supabase: Awaited<ReturnType<typeof createSupabaseServerClient>>;
    }
  | {
      ok: false;
      result: {
        status: "error";
        errorCode: InventoryErrorCode;
        isMigrationPending: boolean;
        message: string;
      };
    }
> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return {
      ok: false,
      result: {
        status: "error",
        errorCode: "permission_denied",
        isMigrationPending: false,
        message: "Your session has expired. Please sign in again.",
      },
    };
  }

  const ctx = await getActiveModuleContext(user);
  if (ctx.status !== "ready") {
    return {
      ok: false,
      result: {
        status: "error",
        errorCode: "permission_denied",
        isMigrationPending: false,
        message: "Active company workspace membership is required.",
      },
    };
  }

  const authContext = ctx.authContext;

  try {
    requireActiveWorkspacePermission(authContext, requiredPermission);
  } catch (err) {
    return {
      ok: false,
      result: {
        status: "error",
        errorCode: "permission_denied",
        isMigrationPending: false,
        message:
          err instanceof AuthorizationError ? err.message : deniedMessage,
      },
    };
  }

  return { ok: true, authContext, supabase };
}

function safeRevalidateInventoryPaths(includeMovements: boolean) {
  try {
    revalidatePath("/workspace");
    revalidatePath("/inventory");
    revalidatePath("/inventory/warehouses");
    if (includeMovements) {
      revalidatePath("/inventory/movements");
    }
  } catch {
    // No Next.js static store inside unit tests.
  }
}

function asRpcRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  return raw as Record<string, unknown>;
}

function readOptionalFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function readRequiredFiniteNumber(value: unknown): number | null {
  return readOptionalFiniteNumber(value);
}

/**
 * Resolves the idempotency submission token sent to Migration 0020 atomic RPCs.
 *
 * Interactive Stage 3.1.3.4.2D UI callers MUST supply a caller-managed
 * `submissionToken` backed by `StableSubmissionTokenState` (`resolveStableSubmissionToken`
 * + `buildSubmissionTokenSignature`): keep the same token across network retries and
 * double-clicks, rotate automatically when meaningful payload fields change, and clear
 * only after a confirmed `status === "ok"` response.
 *
 * When a programmatic or direct caller omits `submissionToken`, this stateless server
 * helper delegates to `resolveStableSubmissionToken(null, ...)` to mint a fresh UUID for
 * the downstream RPC. Because Server Actions are stateless across HTTP requests, this
 * fallback cannot deduplicate cross-request client retries on its own.
 */
function resolveActionSubmissionToken(
  providedToken: string | null | undefined,
  actionName: string,
  payloadBody: Record<string, unknown>
): string {
  if (providedToken) {
    return providedToken;
  }
  return resolveStableSubmissionToken(
    null,
    buildSubmissionTokenSignature({ actionName, payloadBody })
  ).token;
}

/**
 * Sets or clears a warehouse-product reorder threshold atomically via
 * `public.set_inventory_reorder_level_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance`, `operations`.
 */
export async function setInventoryReorderLevelAction(
  rawInput: ReorderLevelInput
): Promise<InventoryActionResult<ReorderLevelActionData>> {
  const parsed = reorderLevelInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review reorder level details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveInventoryActionContext(
    "inventory:manage_reorder_levels",
    "You do not have permission to update inventory reorder levels."
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const { authContext, supabase } = ctx;
  const d = parsed.data;
  const submissionToken = resolveActionSubmissionToken(
    d.submissionToken,
    "set_reorder_level",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      reorderLevel: d.reorderLevel,
      reason: d.reason ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "set_inventory_reorder_level_atomic",
    {
      p_company_id: authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_reorder_level: d.reorderLevel,
      p_reason: d.reason ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    const classified = classifyInventoryDbError(
      rpcError.message,
      rpcError.code
    );
    return {
      status: "error",
      errorCode: classified.code,
      isMigrationPending: classified.isMigrationPending,
      message: classified.message,
    };
  }

  const payload = asRpcRecord(rpcRaw);
  const balanceId =
    payload && typeof payload.balanceId === "string" ? payload.balanceId : null;
  if (!payload || !balanceId) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message: "Reorder level update returned an unexpected server response.",
    };
  }

  const auditLogId =
    typeof payload.auditLogId === "string" ? payload.auditLogId : null;
  const previousReorderLevel = readOptionalFiniteNumber(
    payload.previousReorderLevel
  );
  const newReorderLevel = readOptionalFiniteNumber(payload.newReorderLevel);
  const changed = Boolean(payload.changed);
  const alreadyApplied = Boolean(payload.alreadyApplied);

  safeRevalidateInventoryPaths(false);

  return {
    status: "ok",
    alreadyApplied,
    data: {
      balanceId,
      auditLogId,
      previousReorderLevel,
      newReorderLevel,
      changed,
      alreadyApplied,
    },
    message: alreadyApplied
      ? "Reorder level update was already recorded."
      : newReorderLevel === null
        ? changed
          ? "Reorder threshold cleared."
          : "Reorder threshold is already cleared."
        : changed
          ? "Reorder threshold updated."
          : "Reorder threshold confirmed with no changes.",
  };
}

/**
 * Records initial opening stock balance and valuation atomically via
 * `public.record_opening_stock_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance`.
 */
export async function recordOpeningStockAction(
  rawInput: OpeningStockInput
): Promise<InventoryActionResult<OpeningStockActionData>> {
  const parsed = openingStockInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review opening stock details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveInventoryActionContext(
    "inventory:manage_financial_stock",
    "Only company owners, company admins, or finance users can record opening stock."
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const { authContext, supabase } = ctx;
  const d = parsed.data;
  const submissionToken = resolveActionSubmissionToken(
    d.submissionToken,
    "opening_stock",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity: d.quantity,
      unitCostInr: d.unitCostInr,
      serialNumbers: d.serialNumbers ?? null,
      reason: d.reason ?? null,
      notes: d.notes ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "record_opening_stock_atomic",
    {
      p_company_id: authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: d.quantity,
      p_unit_cost_inr: d.unitCostInr,
      p_serial_numbers: d.serialNumbers ?? null,
      p_reason: d.reason ?? undefined,
      p_notes: d.notes ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    const classified = classifyInventoryDbError(
      rpcError.message,
      rpcError.code
    );
    return {
      status: "error",
      errorCode: classified.code,
      isMigrationPending: classified.isMigrationPending,
      message: classified.message,
    };
  }

  const payload = asRpcRecord(rpcRaw);
  const balanceId =
    payload && typeof payload.balanceId === "string" ? payload.balanceId : null;
  const movementId =
    payload && typeof payload.movementId === "string"
      ? payload.movementId
      : null;
  const quantity = payload
    ? readRequiredFiniteNumber(payload.quantity)
    : null;
  if (!payload || !balanceId || !movementId || quantity === null) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message: "Opening stock operation returned an unexpected server response.",
    };
  }

  const canReadValuation = hasPermission(
    authContext.role,
    "inventory:read_valuation"
  );
  const alreadyApplied = Boolean(payload.alreadyApplied);

  safeRevalidateInventoryPaths(true);

  return {
    status: "ok",
    alreadyApplied,
    data: {
      balanceId,
      movementId,
      movementType: "opening_stock",
      quantity,
      alreadyApplied,
      unitCostInr: canReadValuation
        ? readOptionalFiniteNumber(payload.unitCostInr)
        : null,
      usableValueAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.usableValueAfterInr)
        : null,
      avgUnitCostAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.avgUnitCostAfterInr)
        : null,
    },
    message: alreadyApplied
      ? "Opening stock entry was already recorded."
      : "Opening stock recorded successfully.",
  };
}

/**
 * Records a positive stock adjustment atomically via
 * `public.record_stock_adjustment_in_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance`.
 */
export async function recordPositiveStockAdjustmentAction(
  rawInput: PositiveStockAdjustmentInput
): Promise<InventoryActionResult<PositiveStockAdjustmentActionData>> {
  const parsed = positiveStockAdjustmentInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review positive adjustment details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveInventoryActionContext(
    "inventory:manage_financial_stock",
    "Only company owners, company admins, or finance users can record positive stock adjustments."
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const { authContext, supabase } = ctx;
  const d = parsed.data;
  const submissionToken = resolveActionSubmissionToken(
    d.submissionToken,
    "stock_adjustment_in",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity: d.quantity,
      unitCostInr: d.unitCostInr,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "record_stock_adjustment_in_atomic",
    {
      p_company_id: authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: d.quantity,
      p_unit_cost_inr: d.unitCostInr,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    const classified = classifyInventoryDbError(
      rpcError.message,
      rpcError.code
    );
    return {
      status: "error",
      errorCode: classified.code,
      isMigrationPending: classified.isMigrationPending,
      message: classified.message,
    };
  }

  const payload = asRpcRecord(rpcRaw);
  const balanceId =
    payload && typeof payload.balanceId === "string" ? payload.balanceId : null;
  const movementId =
    payload && typeof payload.movementId === "string"
      ? payload.movementId
      : null;
  const quantity = payload
    ? readRequiredFiniteNumber(payload.quantity)
    : null;
  const qtyAfter = payload
    ? readRequiredFiniteNumber(payload.qtyAfter)
    : null;
  if (
    !payload ||
    !balanceId ||
    !movementId ||
    quantity === null ||
    qtyAfter === null
  ) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message: "Positive stock adjustment returned an unexpected server response.",
    };
  }

  const canReadValuation = hasPermission(
    authContext.role,
    "inventory:read_valuation"
  );
  const alreadyApplied = Boolean(payload.alreadyApplied);

  safeRevalidateInventoryPaths(true);

  return {
    status: "ok",
    alreadyApplied,
    data: {
      balanceId,
      movementId,
      movementType: "stock_adjustment_in",
      quantity,
      qtyAfter,
      alreadyApplied,
      unitCostInr: canReadValuation
        ? readOptionalFiniteNumber(payload.unitCostInr)
        : null,
      usableValueAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.usableValueAfterInr)
        : null,
      avgUnitCostAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.avgUnitCostAfterInr)
        : null,
    },
    message: alreadyApplied
      ? "Positive stock adjustment was already recorded."
      : "Positive stock adjustment recorded successfully.",
  };
}

/**
 * Records a negative stock adjustment atomically via
 * `public.record_stock_adjustment_out_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance`.
 */
export async function recordNegativeStockAdjustmentAction(
  rawInput: NegativeStockAdjustmentInput
): Promise<InventoryActionResult<NegativeStockAdjustmentActionData>> {
  const parsed = negativeStockAdjustmentInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      status: "validation_error",
      message:
        parsed.error.issues[0]?.message ??
        "Review negative adjustment details and try again.",
      fieldErrors: zodIssuesToFieldErrors(parsed.error.issues),
    };
  }

  const ctx = await resolveInventoryActionContext(
    "inventory:manage_financial_stock",
    "Only company owners, company admins, or finance users can record negative stock adjustments."
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const { authContext, supabase } = ctx;
  const d = parsed.data;
  const submissionToken = resolveActionSubmissionToken(
    d.submissionToken,
    "stock_adjustment_out",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity: d.quantity,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await supabase.rpc(
    "record_stock_adjustment_out_atomic",
    {
      p_company_id: authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: d.quantity,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    const classified = classifyInventoryDbError(
      rpcError.message,
      rpcError.code
    );
    return {
      status: "error",
      errorCode: classified.code,
      isMigrationPending: classified.isMigrationPending,
      message: classified.message,
    };
  }

  const payload = asRpcRecord(rpcRaw);
  const balanceId =
    payload && typeof payload.balanceId === "string" ? payload.balanceId : null;
  const movementId =
    payload && typeof payload.movementId === "string"
      ? payload.movementId
      : null;
  const quantity = payload
    ? readRequiredFiniteNumber(payload.quantity)
    : null;
  const qtyAfter = payload
    ? readRequiredFiniteNumber(payload.qtyAfter)
    : null;
  if (
    !payload ||
    !balanceId ||
    !movementId ||
    quantity === null ||
    qtyAfter === null
  ) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message: "Negative stock adjustment returned an unexpected server response.",
    };
  }

  const canReadValuation = hasPermission(
    authContext.role,
    "inventory:read_valuation"
  );
  const alreadyApplied = Boolean(payload.alreadyApplied);

  safeRevalidateInventoryPaths(true);

  return {
    status: "ok",
    alreadyApplied,
    data: {
      balanceId,
      movementId,
      movementType: "stock_adjustment_out",
      quantity,
      qtyAfter,
      alreadyApplied,
      unitCostAppliedInr: canReadValuation
        ? readOptionalFiniteNumber(payload.unitCostAppliedInr)
        : null,
      writeoffExpenseInr: canReadValuation
        ? readOptionalFiniteNumber(payload.writeoffExpenseInr)
        : null,
      usableValueAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.usableValueAfterInr)
        : null,
      avgUnitCostAfterInr: canReadValuation
        ? readOptionalFiniteNumber(payload.avgUnitCostAfterInr)
        : null,
    },
    message: alreadyApplied
      ? "Negative stock adjustment was already recorded."
      : "Negative stock adjustment recorded successfully.",
  };
}
