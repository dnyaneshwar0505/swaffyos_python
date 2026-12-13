import type { z } from "zod";
import type {
  InventoryActionResult,
  NegativeStockAdjustmentActionData,
  OpeningStockActionData,
  PositiveStockAdjustmentActionData,
  ReorderLevelActionData,
} from "@/lib/inventory/actions";
import type {
  InventoryCapabilities,
  InventoryWarehouseOption,
  OpeningStockEligibilityResult,
  StockOperationBalanceEntry,
  StockOperationProductOption,
  StockOperationsContextResult,
} from "@/lib/inventory/queries";
import {
  buildSubmissionTokenSignature,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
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
import type { InventoryActionName } from "@/types/database";

export type ValidatedReorderLevelPayload = Omit<
  z.output<typeof reorderLevelInputSchema>,
  "submissionToken"
>;

export type ValidatedOpeningStockPayload = Omit<
  z.output<typeof openingStockInputSchema>,
  "submissionToken"
>;

export type ValidatedPositiveAdjustmentPayload = Omit<
  z.output<typeof positiveStockAdjustmentInputSchema>,
  "submissionToken"
>;

export type ValidatedNegativeAdjustmentPayload = Omit<
  z.output<typeof negativeStockAdjustmentInputSchema>,
  "submissionToken"
>;

export interface StockOperationMetadata {
  id: InventoryActionName;
  label: string;
  shortLabel: string;
  description: string;
  isFinancial: boolean;
}

export const STOCK_OPERATION_DEFINITIONS: readonly StockOperationMetadata[] = [
  {
    id: "set_reorder_level",
    label: "Reorder Level",
    shortLabel: "Reorder Level",
    description: "Set or clear low-stock warning thresholds per warehouse and product.",
    isFinancial: false,
  },
  {
    id: "opening_stock",
    label: "Opening Stock",
    shortLabel: "Opening Stock",
    description: "Record initial stock and opening cost for an unstocked warehouse product.",
    isFinancial: true,
  },
  {
    id: "stock_adjustment_in",
    label: "Positive Adjustment",
    shortLabel: "+ Adjustment",
    description: "Add verified surplus units with explicit unit cost and audit notes.",
    isFinancial: true,
  },
  {
    id: "stock_adjustment_out",
    label: "Negative Adjustment",
    shortLabel: "− Adjustment",
    description: "Remove unreserved available stock after operational confirmation.",
    isFinancial: true,
  },
];

/**
 * Derives allowed stock operations strictly from server-resolved capabilities.
 * UI hiding is convenience only; server actions and PostgreSQL RPCs remain authoritative.
 */
export function getAvailableStockOperations(
  capabilities: InventoryCapabilities
): StockOperationMetadata[] {
  return STOCK_OPERATION_DEFINITIONS.filter((op) => {
    if (op.id === "set_reorder_level") {
      return Boolean(capabilities.canManageReorderLevels);
    }
    return Boolean(capabilities.canManageFinancialStock);
  });
}

export function canDisplayValuationUi(
  capabilities: InventoryCapabilities
): boolean {
  return Boolean(capabilities.canReadValuation);
}

export interface ResolvedStockPairContext {
  warehouse: InventoryWarehouseOption | null;
  product: StockOperationProductOption | null;
  balance: StockOperationBalanceEntry | null;
  onHandQty: number;
  reservedQty: number;
  availableQty: number;
  damagedQty: number;
  reorderLevel: number | null;
  hasBalanceRecord: boolean;
  hasReservationOverflow: boolean;
}

export function resolveSelectedStockContext(
  context: Pick<StockOperationsContextResult, "warehouses" | "products" | "balances">,
  warehouseId: string,
  companyProductId: string
): ResolvedStockPairContext {
  const warehouse =
    context.warehouses.find((item) => item.id === warehouseId) ?? null;
  const product =
    context.products.find((item) => item.id === companyProductId) ?? null;
  const balance =
    warehouse && product
      ? (context.balances.find(
          (row) =>
            row.warehouseId === warehouse.id &&
            row.companyProductId === product.id
        ) ?? null)
      : null;

  return {
    warehouse,
    product,
    balance,
    onHandQty: balance?.onHandQty ?? 0,
    reservedQty: balance?.reservedQty ?? 0,
    availableQty: balance?.availableQty ?? 0,
    damagedQty: balance?.damagedQty ?? 0,
    reorderLevel: balance?.reorderLevel ?? null,
    hasBalanceRecord: Boolean(balance),
    hasReservationOverflow: balance?.hasReservationOverflow ?? false,
  };
}

export function parseSerialNumbersText(raw: string): string[] {
  if (!raw.trim()) {
    return [];
  }
  return raw
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export interface OpeningStockEligibilityFetchState {
  phase: "idle" | "loading" | "resolved";
  warehouseId: string;
  companyProductId: string;
  result: OpeningStockEligibilityResult | null;
  fetchError: string | null;
}

export interface EvaluatedOpeningStockEligibility {
  state: "idle" | "loading" | "eligible" | "ineligible" | "unknown";
  canSubmit: boolean;
  suggestPositiveAdjustment: boolean;
  migrationPending: boolean;
  headline: string;
  detail: string | null;
}

export function evaluateOpeningStockEligibility(
  fetchState: OpeningStockEligibilityFetchState,
  selectedWarehouseId: string,
  selectedProductId: string
): EvaluatedOpeningStockEligibility {
  if (!selectedWarehouseId || !selectedProductId) {
    return {
      state: "idle",
      canSubmit: false,
      suggestPositiveAdjustment: false,
      migrationPending: false,
      headline: "Select a warehouse and product to verify opening-stock eligibility.",
      detail: null,
    };
  }

  if (
    fetchState.phase === "loading" ||
    fetchState.warehouseId !== selectedWarehouseId ||
    fetchState.companyProductId !== selectedProductId
  ) {
    return {
      state: "loading",
      canSubmit: false,
      suggestPositiveAdjustment: false,
      migrationPending: false,
      headline: "Checking warehouse and product opening-stock eligibility...",
      detail: null,
    };
  }

  if (fetchState.fetchError || !fetchState.result) {
    return {
      state: "unknown",
      canSubmit: true,
      suggestPositiveAdjustment: false,
      migrationPending: false,
      headline: "Opening-stock eligibility could not be verified.",
      detail:
        fetchState.fetchError ??
        "Could not confirm whether prior movements exist. You may still submit and let the server validate eligibility authoritatively.",
    };
  }

  const res = fetchState.result;

  if (res.status === "eligible") {
    return {
      state: "eligible",
      canSubmit: true,
      suggestPositiveAdjustment: false,
      migrationPending: false,
      headline: "Eligible for initial opening stock.",
      detail:
        "No prior balance or stock movements were found for this warehouse and product pair.",
    };
  }

  if (res.status === "ineligible") {
    const suggestPositiveAdjustment = Boolean(
      res.isWarehouseActive &&
        !res.isProductArchived &&
        (res.hasExistingMovements || res.hasNonZeroBalance)
    );
    return {
      state: "ineligible",
      canSubmit: false,
      suggestPositiveAdjustment,
      migrationPending: false,
      headline: "Opening stock cannot be recorded for this selection.",
      detail:
        res.errorMessage ??
        "This warehouse and product pair is not eligible for opening stock.",
    };
  }

  // `status === "unknown"` — never treat as eligible or claim zero prior movements.
  if (res.migrationPending) {
    return {
      state: "unknown",
      canSubmit: false,
      suggestPositiveAdjustment: false,
      migrationPending: true,
      headline: "Inventory database migrations are pending deployment.",
      detail:
        "Apply Migrations 0018–0020 before recording opening stock.",
    };
  }

  return {
    state: "unknown",
    canSubmit: true,
    suggestPositiveAdjustment: false,
    migrationPending: false,
    headline: "Opening-stock eligibility is currently unknown.",
    detail:
      res.errorMessage ??
      "Prior movement history could not be confirmed. Submitting will rely on authoritative database validation.",
  };
}

export type ClientFormValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; fieldErrors: Record<string, string> };

function formatZodIssues(
  issues: Array<{ path: PropertyKey[]; message: string }>
): { message: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return {
    message: issues[0]?.message ?? "Please review the highlighted fields.",
    fieldErrors,
  };
}

function validateSerialCountAgainstProduct(params: {
  quantity: number;
  isSerialTracked: boolean;
  serials: string[];
}): { field: string; message: string } | null {
  if (params.isSerialTracked) {
    if (!Number.isInteger(params.quantity)) {
      return {
        field: "quantity",
        message: "Serial-tracked products require a whole-number quantity.",
      };
    }
    if (params.serials.length !== params.quantity) {
      return {
        field: "serialNumbers",
        message: `Enter exactly ${params.quantity} unique serial ${
          params.quantity === 1 ? "number" : "numbers"
        } to match the quantity (${params.serials.length} provided).`,
      };
    }
  } else if (params.serials.length > 0) {
    return {
      field: "serialNumbers",
      message: "Serial numbers cannot be submitted for non-serial-tracked products.",
    };
  }
  return null;
}

export function validateReorderLevelForm(input: {
  warehouseId: string;
  companyProductId: string;
  reorderLevelText: string;
  reason: string;
}): ClientFormValidationResult<Omit<ReorderLevelInput, "submissionToken">> {
  const candidate: ReorderLevelInput = {
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    reorderLevel:
      input.reorderLevelText.trim() === "" ? null : input.reorderLevelText.trim(),
    reason: input.reason.trim() === "" ? null : input.reason.trim(),
  };

  const parsed = reorderLevelInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, ...formatZodIssues(parsed.error.issues) };
  }

  return {
    ok: true,
    data: {
      warehouseId: parsed.data.warehouseId,
      companyProductId: parsed.data.companyProductId,
      reorderLevel: parsed.data.reorderLevel,
      reason: parsed.data.reason ?? null,
    },
  };
}

export function validateOpeningStockForm(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  unitCostInrText: string;
  reason: string;
  notes: string;
  serialsText: string;
  isSerialTracked: boolean;
}): ClientFormValidationResult<Omit<OpeningStockInput, "submissionToken">> {
  const serials = parseSerialNumbersText(input.serialsText);
  const candidate: OpeningStockInput = {
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: input.quantityText.trim(),
    unitCostInr: input.unitCostInrText.trim(),
    reason: input.reason.trim() === "" ? null : input.reason.trim(),
    notes: input.notes.trim() === "" ? null : input.notes.trim(),
    serialNumbers: input.isSerialTracked ? serials : null,
  };

  const parsed = openingStockInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, ...formatZodIssues(parsed.error.issues) };
  }

  const serialMismatch = validateSerialCountAgainstProduct({
    quantity: parsed.data.quantity,
    isSerialTracked: input.isSerialTracked,
    serials: parsed.data.serialNumbers ?? [],
  });
  if (serialMismatch) {
    return {
      ok: false,
      message: serialMismatch.message,
      fieldErrors: { [serialMismatch.field]: serialMismatch.message },
    };
  }

  return {
    ok: true,
    data: {
      warehouseId: parsed.data.warehouseId,
      companyProductId: parsed.data.companyProductId,
      quantity: parsed.data.quantity,
      unitCostInr: parsed.data.unitCostInr,
      reason: parsed.data.reason ?? null,
      notes: parsed.data.notes ?? null,
      serialNumbers: input.isSerialTracked ? parsed.data.serialNumbers ?? [] : null,
    },
  };
}

export function validatePositiveAdjustmentForm(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  unitCostInrText: string;
  reason: string;
  notes: string;
  serialsText: string;
  isSerialTracked: boolean;
}): ClientFormValidationResult<ValidatedPositiveAdjustmentPayload> {
  const serials = parseSerialNumbersText(input.serialsText);
  const candidate: PositiveStockAdjustmentInput = {
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: input.quantityText.trim(),
    unitCostInr: input.unitCostInrText.trim(),
    reason: input.reason.trim(),
    notes: input.notes.trim(),
    serialNumbers: input.isSerialTracked ? serials : null,
  };

  const parsed = positiveStockAdjustmentInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, ...formatZodIssues(parsed.error.issues) };
  }

  const serialMismatch = validateSerialCountAgainstProduct({
    quantity: parsed.data.quantity,
    isSerialTracked: input.isSerialTracked,
    serials: parsed.data.serialNumbers ?? [],
  });
  if (serialMismatch) {
    return {
      ok: false,
      message: serialMismatch.message,
      fieldErrors: { [serialMismatch.field]: serialMismatch.message },
    };
  }

  return {
    ok: true,
    data: {
      warehouseId: parsed.data.warehouseId,
      companyProductId: parsed.data.companyProductId,
      quantity: parsed.data.quantity,
      unitCostInr: parsed.data.unitCostInr,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
      serialNumbers: input.isSerialTracked ? parsed.data.serialNumbers ?? [] : null,
    },
  };
}

export function validateNegativeAdjustmentForm(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  reason: string;
  notes: string;
  selectedSerials: string[];
  isSerialTracked: boolean;
  availableQty: number;
  unitLabel: string;
}): ClientFormValidationResult<ValidatedNegativeAdjustmentPayload> {
  const candidate: NegativeStockAdjustmentInput = {
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: input.quantityText.trim(),
    reason: input.reason.trim(),
    notes: input.notes.trim(),
    serialNumbers: input.isSerialTracked ? input.selectedSerials : null,
  };

  const parsed = negativeStockAdjustmentInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return { ok: false, ...formatZodIssues(parsed.error.issues) };
  }

  if (parsed.data.quantity > input.availableQty) {
    const msg = `Quantity (${parsed.data.quantity} ${input.unitLabel}) exceeds available unreserved stock (${input.availableQty} ${input.unitLabel}). Reserved stock cannot be removed.`;
    return {
      ok: false,
      message: msg,
      fieldErrors: { quantity: msg },
    };
  }

  const serialMismatch = validateSerialCountAgainstProduct({
    quantity: parsed.data.quantity,
    isSerialTracked: input.isSerialTracked,
    serials: parsed.data.serialNumbers ?? [],
  });
  if (serialMismatch) {
    return {
      ok: false,
      message: serialMismatch.message,
      fieldErrors: { [serialMismatch.field]: serialMismatch.message },
    };
  }

  return {
    ok: true,
    data: {
      warehouseId: parsed.data.warehouseId,
      companyProductId: parsed.data.companyProductId,
      quantity: parsed.data.quantity,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
      serialNumbers: input.isSerialTracked ? parsed.data.serialNumbers ?? [] : null,
    },
  };
}

/**
 * Resolves and persists a stable per-form submission token before invoking a Server Action.
 * Identical payload retries reuse the exact same UUID; any edit rotates to a fresh UUID.
 */
export function prepareStockOperationToken(
  currentState: StableSubmissionTokenState | null,
  actionName: InventoryActionName,
  payloadBody: Record<string, unknown>
): { nextState: StableSubmissionTokenState; token: string } {
  const signature = buildSubmissionTokenSignature({
    actionName,
    payloadBody,
  });
  const nextState = resolveStableSubmissionToken(currentState, signature);
  return {
    nextState,
    token: nextState.token,
  };
}

/**
 * Clears token state ONLY when the server confirms `status === "ok"`.
 * Network errors, validation failures, conflicts, and retryable errors keep
 * the token intact so retries remain idempotent.
 */
export function reconcileSubmissionTokenAfterResult<T>(
  currentState: StableSubmissionTokenState | null,
  result: InventoryActionResult<T>
): StableSubmissionTokenState | null {
  return result.status === "ok" ? null : currentState;
}

export type StockOperationLifecycleOutcome<TData> =
  | { skippedDuplicate: true }
  | {
      skippedDuplicate: false;
      result: InventoryActionResult<TData>;
      tokenUsed: string;
    }
  | {
      skippedDuplicate: false;
      networkError: string;
      tokenUsed: string;
    };

/**
 * Coordinates duplicate-submission locking + frozen `StableSubmissionTokenState`
 * lifecycle around any of the four Stage 3.1.3.4.2C inventory server actions.
 */
export async function executeStockOperationWithLifecycle<
  TPayload extends Record<string, unknown>,
  TData,
>(params: {
  tokenRef: { current: StableSubmissionTokenState | null };
  inFlightRef: { current: boolean };
  actionName: InventoryActionName;
  payloadBody: TPayload;
  invokeAction: (
    payloadWithToken: TPayload & { submissionToken: string }
  ) => Promise<InventoryActionResult<TData>>;
}): Promise<StockOperationLifecycleOutcome<TData>> {
  if (params.inFlightRef.current) {
    return { skippedDuplicate: true };
  }

  params.inFlightRef.current = true;
  const { nextState, token } = prepareStockOperationToken(
    params.tokenRef.current,
    params.actionName,
    params.payloadBody
  );
  params.tokenRef.current = nextState;

  try {
    const result = await params.invokeAction({
      ...params.payloadBody,
      submissionToken: token,
    });
    params.tokenRef.current = reconcileSubmissionTokenAfterResult(
      params.tokenRef.current,
      result
    );
    return {
      skippedDuplicate: false,
      result,
      tokenUsed: token,
    };
  } catch (err) {
    // Preserve tokenRef.current intact across unexpected/network errors for safe retry.
    const message =
      err instanceof Error && err.message
        ? "Could not reach the server. Please retry — your submission token has been preserved."
        : "Network request failed. Please retry.";
    return {
      skippedDuplicate: false,
      networkError: message,
      tokenUsed: token,
    };
  } finally {
    params.inFlightRef.current = false;
  }
}

export type AnyStockOperationResult =
  | InventoryActionResult<ReorderLevelActionData>
  | InventoryActionResult<OpeningStockActionData>
  | InventoryActionResult<PositiveStockAdjustmentActionData>
  | InventoryActionResult<NegativeStockAdjustmentActionData>;
