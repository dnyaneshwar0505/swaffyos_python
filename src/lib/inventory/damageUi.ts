import type { InventoryActionResult } from "@/lib/inventory/actions";
import { type RawSearchParamsRecord } from "@/lib/inventory/filters";
import type { InventoryCapabilities } from "@/lib/inventory/queries";
import { reconcileSubmissionTokenAfterResult } from "@/lib/inventory/stockOperationsUi";
import {
  DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE,
  DEFAULT_RECOVERY_REQUEST_PAGE_SIZE,
} from "@/lib/inventory/transferDamageFilters";
import {
  hasPermission,
  type CompanyRole,
  type Permission,
} from "@/lib/permissions";
import {
  buildSubmissionTokenSignature,
  resolveStableSubmissionToken,
  type StableSubmissionTokenState,
} from "@/lib/utils/submissionToken";
import {
  INVENTORY_DAMAGE_RECOVERY_STATUSES,
  TRANSFER_AND_DAMAGE_PERMISSION_MATRIX,
  isValidIsoCalendarDate,
  type DamageRecoveryRequestStatus,
  type TransferAndDamageActionName,
} from "@/schemas/inventory";

export const DAMAGE_WORKSPACE_TABS = [
  "balances",
  "requests",
  "movements",
] as const;

export type DamageWorkspaceTab = (typeof DAMAGE_WORKSPACE_TABS)[number];

export const STAGE2H_DAMAGE_ACTION_NAMES = [
  "damage_mark",
  "damage_recovery_request",
  "damage_recovery_cancel",
  "damage_recovery_reject",
  "damage_recovery",
  "damage_writeoff",
] as const;

export type DamageOperationActionName = Extract<
  TransferAndDamageActionName,
  (typeof STAGE2H_DAMAGE_ACTION_NAMES)[number]
>;

export type DamageBalanceActionId =
  | "damage_mark"
  | "damage_recovery_request"
  | "damage_recovery"
  | "damage_writeoff";

export type DamageRecoveryRequestActionId =
  | "damage_recovery_cancel"
  | "damage_recovery_reject"
  | "damage_recovery";

export interface DamageActionMetadata<TId extends string> {
  id: TId;
  label: string;
  shortLabel: string;
  description: string;
  isFinancial: boolean;
  isDestructive: boolean;
}

export type DamageBalanceActionMetadata =
  DamageActionMetadata<DamageBalanceActionId>;

export type DamageRecoveryRequestActionMetadata =
  DamageActionMetadata<DamageRecoveryRequestActionId>;

export interface AvailableDamageBalanceActionsResult {
  actions: DamageBalanceActionMetadata[];
  canViewFinancials: boolean;
  canMarkDamaged: boolean;
  canRequestRecoveryReview: boolean;
  canRecover: boolean;
  canWriteOff: boolean;
}

export interface AvailableRecoveryRequestActionsResult {
  actions: DamageRecoveryRequestActionMetadata[];
  canViewFinancials: boolean;
  canCancel: boolean;
  canReject: boolean;
  canRecover: boolean;
}

export const DAMAGE_BALANCE_ACTION_DEFINITIONS: readonly DamageBalanceActionMetadata[] =
  [
    {
      id: "damage_mark",
      label: "Mark Damaged",
      shortLabel: "Mark Damaged",
      description:
        "Quarantine usable stock units into the damaged pool for tracking.",
      isFinancial: false,
      isDestructive: false,
    },
    {
      id: "damage_recovery_request",
      label: "Request Recovery Review",
      shortLabel: "Request Review",
      description:
        "Reserve unreserved damaged units and submit a financial recovery review request.",
      isFinancial: false,
      isDestructive: false,
    },
    {
      id: "damage_recovery",
      label: "Recover Damaged Stock",
      shortLabel: "Recover Stock",
      description:
        "Restore damaged stock to usable inventory with an authorized recovered INR value.",
      isFinancial: true,
      isDestructive: false,
    },
    {
      id: "damage_writeoff",
      label: "Write Off Damaged Stock",
      shortLabel: "Write Off",
      description:
        "Permanently remove unreserved damaged inventory and record write-off expense.",
      isFinancial: true,
      isDestructive: true,
    },
  ];

export const DAMAGE_RECOVERY_REQUEST_ACTION_DEFINITIONS: readonly DamageRecoveryRequestActionMetadata[] =
  [
    {
      id: "damage_recovery_cancel",
      label: "Cancel Request",
      shortLabel: "Cancel",
      description:
        "Cancel this pending recovery request and release reserved damaged stock.",
      isFinancial: false,
      isDestructive: false,
    },
    {
      id: "damage_recovery_reject",
      label: "Reject Request",
      shortLabel: "Reject",
      description:
        "Reject this pending recovery request with mandatory finance review notes.",
      isFinancial: true,
      isDestructive: true,
    },
    {
      id: "damage_recovery",
      label: "Approve & Recover",
      shortLabel: "Recover",
      description:
        "Approve this pending recovery request and restore units with recovered INR value.",
      isFinancial: true,
      isDestructive: false,
    },
  ];

const CAPABILITY_PERMISSION_MAP: Partial<
  Record<Permission, keyof InventoryCapabilities>
> = {
  "inventory:read_balances": "canReadBalances",
  "inventory:read_valuation": "canReadValuation",
  "inventory:manage_warehouses": "canManageWarehouses",
  "inventory:manage_valuation": "canManageValuation",
  "inventory:manage_reorder_levels": "canManageReorderLevels",
  "inventory:manage_financial_stock": "canManageFinancialStock",
  "inventory:manage_transfers": "canManageTransfers",
  "inventory:manage_damage": "canManageDamage",
};

/**
 * Resolves `InventoryCapabilities` directly from the authoritative permission matrix
 * without duplicating role-name allowlists.
 */
export function resolveDamageCapabilitiesForRole(
  role: CompanyRole
): InventoryCapabilities {
  return {
    canReadBalances: hasPermission(role, "inventory:read_balances"),
    canReadValuation: hasPermission(role, "inventory:read_valuation"),
    canManageWarehouses: hasPermission(role, "inventory:manage_warehouses"),
    canManageValuation: hasPermission(role, "inventory:manage_valuation"),
    canManageReorderLevels: hasPermission(role, "inventory:manage_reorder_levels"),
    canManageFinancialStock: hasPermission(
      role,
      "inventory:manage_financial_stock"
    ),
    canManageTransfers: hasPermission(role, "inventory:manage_transfers"),
    canManageDamage: hasPermission(role, "inventory:manage_damage"),
  };
}

function isCapabilityRecord(value: unknown): value is InventoryCapabilities {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value)
  );
}

/**
 * Checks whether resolved capabilities satisfy `inventory:read_balances` AND every
 * permission required by `TRANSFER_AND_DAMAGE_PERMISSION_MATRIX[actionName]`.
 * Always fails closed on missing, null, or non-object capability inputs.
 */
export function hasCapabilitiesForDamageAction(
  capabilities: InventoryCapabilities,
  actionName: DamageOperationActionName
): boolean {
  if (!isCapabilityRecord(capabilities) || capabilities.canReadBalances !== true) {
    return false;
  }

  const matrixEntry = TRANSFER_AND_DAMAGE_PERMISSION_MATRIX[actionName];
  if (!matrixEntry) {
    return false;
  }

  return matrixEntry.requiredPermissions.every((permission) => {
    const capabilityKey = CAPABILITY_PERMISSION_MAP[permission];
    return capabilityKey ? capabilities[capabilityKey] === true : false;
  });
}

/**
 * Resolves damage balance actions permitted by server-resolved capabilities and
 * optional live stock/warehouse eligibility constraints.
 */
export function getAvailableDamageBalanceActions(
  capabilities: InventoryCapabilities,
  options?: {
    availableUsableQty?: number;
    availableDamagedQty?: number;
    warehouseIsActive?: boolean;
    hasReservationOverflow?: boolean;
  }
): AvailableDamageBalanceActionsResult {
  if (!isCapabilityRecord(capabilities) || capabilities.canReadBalances !== true) {
    return {
      actions: [],
      canViewFinancials: false,
      canMarkDamaged: false,
      canRequestRecoveryReview: false,
      canRecover: false,
      canWriteOff: false,
    };
  }

  const canViewFinancials =
    capabilities.canReadBalances === true && capabilities.canReadValuation === true;

  const hasOverflow = options?.hasReservationOverflow === true;
  const warehouseInactive = options?.warehouseIsActive === false;
  const hasUsableQty =
    options?.availableUsableQty === undefined ||
    (Number.isFinite(options.availableUsableQty) &&
      options.availableUsableQty > 0);
  const hasDamagedQty =
    options?.availableDamagedQty === undefined ||
    (Number.isFinite(options.availableDamagedQty) &&
      options.availableDamagedQty > 0);

  const canMarkDamaged =
    hasCapabilitiesForDamageAction(capabilities, "damage_mark") &&
    !warehouseInactive &&
    hasUsableQty;

  const canRequestRecoveryReview =
    hasCapabilitiesForDamageAction(capabilities, "damage_recovery_request") &&
    !warehouseInactive &&
    !hasOverflow &&
    hasDamagedQty;

  const canRecover =
    hasCapabilitiesForDamageAction(capabilities, "damage_recovery") &&
    !warehouseInactive &&
    !hasOverflow &&
    hasDamagedQty;

  // Migration 0021 allows writing off unreserved damaged stock even when the warehouse is inactive.
  const canWriteOff =
    hasCapabilitiesForDamageAction(capabilities, "damage_writeoff") &&
    !hasOverflow &&
    hasDamagedQty;

  const allowedMap: Record<DamageBalanceActionId, boolean> = {
    damage_mark: canMarkDamaged,
    damage_recovery_request: canRequestRecoveryReview,
    damage_recovery: canRecover,
    damage_writeoff: canWriteOff,
  };

  return {
    actions: DAMAGE_BALANCE_ACTION_DEFINITIONS.filter(
      (action) => allowedMap[action.id]
    ),
    canViewFinancials,
    canMarkDamaged,
    canRequestRecoveryReview,
    canRecover,
    canWriteOff,
  };
}

/**
 * Resolves recovery request actions from capabilities and request state.
 * Cancellation follows the frozen policy: any active authorized member
 * (`owner`, `company_admin`, `operations`, `finance`) may cancel any pending
 * request without requester-only restrictions.
 */
export function getAvailableRecoveryRequestActions(
  capabilities: InventoryCapabilities,
  options?: {
    status?: DamageRecoveryRequestStatus | string;
    warehouseIsActive?: boolean;
    requestedBy?: string | null;
    currentUserId?: string | null;
  }
): AvailableRecoveryRequestActionsResult {
  if (!isCapabilityRecord(capabilities) || capabilities.canReadBalances !== true) {
    return {
      actions: [],
      canViewFinancials: false,
      canCancel: false,
      canReject: false,
      canRecover: false,
    };
  }

  const canViewFinancials =
    capabilities.canReadBalances === true && capabilities.canReadValuation === true;

  const isPending =
    options?.status === undefined || options.status === "pending";
  const warehouseInactive = options?.warehouseIsActive === false;

  const canCancel =
    isPending &&
    hasCapabilitiesForDamageAction(capabilities, "damage_recovery_cancel");

  const canReject =
    isPending &&
    hasCapabilitiesForDamageAction(capabilities, "damage_recovery_reject");

  const canRecover =
    isPending &&
    !warehouseInactive &&
    hasCapabilitiesForDamageAction(capabilities, "damage_recovery");

  const allowedMap: Record<DamageRecoveryRequestActionId, boolean> = {
    damage_recovery_cancel: canCancel,
    damage_recovery_reject: canReject,
    damage_recovery: canRecover,
  };

  return {
    actions: DAMAGE_RECOVERY_REQUEST_ACTION_DEFINITIONS.filter(
      (action) => allowedMap[action.id]
    ),
    canViewFinancials,
    canCancel,
    canReject,
    canRecover,
  };
}

export interface DamageOverviewFilterUrlInput {
  warehouseId?: string | null;
  onlyUnreservedDamaged?: boolean;
  onlySerialTracked?: boolean;
  query?: string | null;
  page?: number;
  pageSize?: number;
  tab?: DamageWorkspaceTab;
  preserveParams?: RawSearchParamsRecord;
}

export interface RecoveryRequestFilterUrlInput {
  status?: DamageRecoveryRequestStatus | "all" | string | null;
  warehouseId?: string | null;
  companyProductId?: string | null;
  dateFrom?: string | null;
  dateTo?: string | null;
  query?: string | null;
  page?: number;
  pageSize?: number;
  tab?: DamageWorkspaceTab;
  preserveParams?: RawSearchParamsRecord;
}

export interface DamageMovementFilterUrlInput {
  warehouseId?: string | null;
  companyProductId?: string | null;
  page?: number;
  pageSize?: number;
}

const DEFAULT_MOVEMENT_LIST_PAGE_SIZE = 20;
const DAMAGE_UI_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUPPORTED_PRESERVED_OVERVIEW_KEYS = [
  "tab",
  "status",
  "companyProductId",
  "dateFrom",
  "dateTo",
] as const;

const SUPPORTED_PRESERVED_REQUEST_KEYS = [
  "tab",
  "unreservedOnly",
  "serialOnly",
] as const;

function readSinglePreservedParam(
  params: RawSearchParamsRecord | undefined,
  key: string
): string | null {
  if (!params) {
    return null;
  }
  const raw = params[key];
  const val =
    typeof raw === "string"
      ? raw
      : Array.isArray(raw) && typeof raw[0] === "string"
        ? raw[0]
        : null;
  if (!val) {
    return null;
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isDamageWorkspaceTab(value: string): value is DamageWorkspaceTab {
  return (DAMAGE_WORKSPACE_TABS as readonly string[]).includes(value);
}

function applyPreservedSupportedParams(
  search: URLSearchParams,
  preserveParams: RawSearchParamsRecord | undefined,
  allowedKeys: readonly string[]
) {
  if (!preserveParams) {
    return;
  }
  for (const key of allowedKeys) {
    const val = readSinglePreservedParam(preserveParams, key);
    if (!val) {
      continue;
    }
    if (key === "tab") {
      if (isDamageWorkspaceTab(val) && val !== "balances") {
        search.set("tab", val);
      }
      continue;
    }
    if (key === "status") {
      if (
        val !== "all" &&
        (INVENTORY_DAMAGE_RECOVERY_STATUSES as readonly string[]).includes(val)
      ) {
        search.set("status", val);
      }
      continue;
    }
    if (key === "companyProductId") {
      if (val !== "all" && DAMAGE_UI_UUID_PATTERN.test(val)) {
        search.set("companyProductId", val);
      }
      continue;
    }
    if (key === "unreservedOnly" || key === "serialOnly") {
      if (val.toLowerCase() === "true") {
        search.set(key, "true");
      }
      continue;
    }
    if (key === "dateFrom" || key === "dateTo") {
      if (isValidIsoCalendarDate(val)) {
        search.set(key, val);
      }
    }
  }
}

function appendPositivePageParams(
  search: URLSearchParams,
  page: number | undefined,
  pageSize: number | undefined,
  defaultPageSize: number
) {
  if (page !== undefined && Number.isInteger(page) && page > 1) {
    search.set("page", String(page));
  }
  if (
    pageSize !== undefined &&
    Number.isInteger(pageSize) &&
    pageSize >= 1 &&
    pageSize <= 100 &&
    pageSize !== defaultPageSize
  ) {
    search.set("pageSize", String(pageSize));
  }
}

/**
 * Builds canonical `/inventory/damage` filter URLs aligned with
 * `parseDamageOverviewSearchParams`.
 */
export function buildDamageOverviewFilterUrl(
  params: DamageOverviewFilterUrlInput = {}
): string {
  const search = new URLSearchParams();
  applyPreservedSupportedParams(
    search,
    params.preserveParams,
    SUPPORTED_PRESERVED_OVERVIEW_KEYS
  );

  if (params.tab !== undefined) {
    if (params.tab === "balances") {
      search.delete("tab");
    } else if (isDamageWorkspaceTab(params.tab)) {
      search.set("tab", params.tab);
    }
  }

  if (
    params.warehouseId &&
    params.warehouseId.trim() &&
    params.warehouseId.trim() !== "all"
  ) {
    search.set("warehouseId", params.warehouseId.trim());
  }
  if (params.onlyUnreservedDamaged === true) {
    search.set("unreservedOnly", "true");
  }
  if (params.onlySerialTracked === true) {
    search.set("serialOnly", "true");
  }
  if (params.query && params.query.trim()) {
    search.set("q", params.query.trim());
  }

  appendPositivePageParams(
    search,
    params.page,
    params.pageSize,
    DEFAULT_DAMAGE_OVERVIEW_PAGE_SIZE
  );

  const qs = search.toString();
  return qs ? `/inventory/damage?${qs}` : "/inventory/damage";
}

/**
 * Builds canonical `/inventory/damage` URLs for recovery request filters
 * aligned with `parseRecoveryRequestSearchParams`.
 */
export function buildRecoveryRequestFilterUrl(
  params: RecoveryRequestFilterUrlInput = {}
): string {
  const search = new URLSearchParams();
  applyPreservedSupportedParams(
    search,
    params.preserveParams,
    SUPPORTED_PRESERVED_REQUEST_KEYS
  );

  const effectiveTab = params.tab ?? "requests";
  if (effectiveTab === "balances") {
    search.delete("tab");
  } else if (isDamageWorkspaceTab(effectiveTab)) {
    search.set("tab", effectiveTab);
  }

  if (
    params.status &&
    params.status.trim() &&
    params.status.trim() !== "all" &&
    (INVENTORY_DAMAGE_RECOVERY_STATUSES as readonly string[]).includes(
      params.status.trim()
    )
  ) {
    search.set("status", params.status.trim());
  }
  if (
    params.warehouseId &&
    params.warehouseId.trim() &&
    params.warehouseId.trim() !== "all"
  ) {
    search.set("warehouseId", params.warehouseId.trim());
  }
  if (
    params.companyProductId &&
    params.companyProductId.trim() &&
    params.companyProductId.trim() !== "all"
  ) {
    search.set("companyProductId", params.companyProductId.trim());
  }
  if (params.dateFrom && params.dateFrom.trim()) {
    search.set("dateFrom", params.dateFrom.trim());
  }
  if (params.dateTo && params.dateTo.trim()) {
    search.set("dateTo", params.dateTo.trim());
  }
  if (params.query && params.query.trim()) {
    search.set("q", params.query.trim());
  }

  appendPositivePageParams(
    search,
    params.page,
    params.pageSize,
    DEFAULT_RECOVERY_REQUEST_PAGE_SIZE
  );

  const qs = search.toString();
  return qs ? `/inventory/damage?${qs}` : "/inventory/damage";
}

/**
 * Builds `/inventory/damage` URLs across all workspace tabs (`balances`,
 * `requests`, `movements`) without emitting unsupported movement filters.
 */
export function buildDamageWorkspaceUrl(params?: {
  tab?: DamageWorkspaceTab;
  overview?: Omit<DamageOverviewFilterUrlInput, "tab">;
  requests?: Omit<RecoveryRequestFilterUrlInput, "tab">;
  movements?: DamageMovementFilterUrlInput;
  preserveParams?: RawSearchParamsRecord;
}): string {
  const tab = params?.tab ?? "balances";

  if (tab === "requests") {
    return buildRecoveryRequestFilterUrl({
      ...(params?.requests ?? {}),
      tab: "requests",
      preserveParams: params?.requests?.preserveParams ?? params?.preserveParams,
    });
  }

  if (tab === "movements") {
    const search = new URLSearchParams();
    search.set("tab", "movements");
    const mov = params?.movements;
    const preservedWarehouseId = readSinglePreservedParam(
      params?.preserveParams,
      "warehouseId"
    );
    const preservedProductId = readSinglePreservedParam(
      params?.preserveParams,
      "companyProductId"
    );
    const warehouseId =
      mov?.warehouseId !== undefined
        ? mov.warehouseId
        : preservedWarehouseId &&
            DAMAGE_UI_UUID_PATTERN.test(preservedWarehouseId)
          ? preservedWarehouseId
          : null;
    const companyProductId =
      mov?.companyProductId !== undefined
        ? mov.companyProductId
        : preservedProductId && DAMAGE_UI_UUID_PATTERN.test(preservedProductId)
          ? preservedProductId
          : null;

    if (warehouseId && warehouseId.trim() && warehouseId.trim() !== "all") {
      search.set("warehouseId", warehouseId.trim());
    }
    if (
      companyProductId &&
      companyProductId.trim() &&
      companyProductId.trim() !== "all"
    ) {
      search.set("companyProductId", companyProductId.trim());
    }

    appendPositivePageParams(
      search,
      mov?.page,
      mov?.pageSize,
      DEFAULT_MOVEMENT_LIST_PAGE_SIZE
    );
    return `/inventory/damage?${search.toString()}`;
  }

  return buildDamageOverviewFilterUrl({
    ...(params?.overview ?? {}),
    tab: "balances",
    preserveParams: params?.overview?.preserveParams ?? params?.preserveParams,
  });
}

/**
 * Resolves and persists a stable per-form submission token before invoking a
 * Stage 2H damage Server Action. Retries with identical signature reuse the
 * caller's token; payload changes allocate a fresh UUID.
 */
export function prepareDamageOperationToken(
  currentState: StableSubmissionTokenState | null,
  actionName: DamageOperationActionName,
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

export { reconcileSubmissionTokenAfterResult };

export type DamageOperationLifecycleOutcome<TData> =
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
 * Coordinates duplicate-submission locking and `StableSubmissionTokenState`
 * lifecycle around any of the six Stage 2H damage Server Actions.
 */
export async function executeDamageOperationWithLifecycle<
  TPayload extends Record<string, unknown>,
  TData,
>(params: {
  tokenRef: { current: StableSubmissionTokenState | null };
  inFlightRef: { current: boolean };
  actionName: DamageOperationActionName;
  payloadBody: TPayload;
  invokeAction: (
    payloadWithToken: TPayload & { submissionToken: string }
  ) => Promise<InventoryActionResult<TData>>;
}): Promise<DamageOperationLifecycleOutcome<TData>> {
  if (params.inFlightRef.current) {
    return { skippedDuplicate: true };
  }

  params.inFlightRef.current = true;
  let token = "";

  try {
    const prepared = prepareDamageOperationToken(
      params.tokenRef.current,
      params.actionName,
      params.payloadBody
    );
    params.tokenRef.current = prepared.nextState;
    token = prepared.token;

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

const TWO_DECIMAL_INR_PATTERN = /^(\d+)(?:\.(\d{1,2}))?$/;
const MAX_DAMAGE_INR_PAISE = 9_999_999_999_999_999n; // numeric(16,2): ₹99,999,999,999,999.99
const MAX_SAFE_INR_NUMBER = 90_071_992_547_409.91; // Number.MAX_SAFE_INTEGER / 100
const MAX_SAFE_INR_PAISE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type NormalizedDamageInrResult =
  | {
      ok: true;
      canonicalString: string;
      paise: bigint;
      schemaValue: number | string;
    }
  | {
      ok: false;
      message: string;
    };

/**
 * Normalizes non-negative INR amounts with strict 2-decimal BigInt arithmetic
 * (zero floating-point scaling or silent rounding). Matches `explicitNonNegativeInrAmountField`
 * limits for `recoverDamagedInventorySchema`.
 */
export function normalizeDamageInrInput(
  rawInput: string | number,
  label = "Recovered value (INR)"
): NormalizedDamageInrResult {
  let rawString: string;

  if (typeof rawInput === "number") {
    if (!Number.isFinite(rawInput)) {
      return { ok: false, message: `${label} must be a finite number.` };
    }
    if (rawInput < 0 || Object.is(rawInput, -0)) {
      return { ok: false, message: `${label} cannot be negative.` };
    }
    if (rawInput > MAX_SAFE_INR_NUMBER) {
      return {
        ok: false,
        message: `${label} above ₹90,071,992,547,409.91 must be entered as a decimal string to preserve exact paise precision.`,
      };
    }
    rawString = String(rawInput);
  } else if (typeof rawInput === "string") {
    rawString = rawInput.trim();
    if (!rawString) {
      return { ok: false, message: `${label} is required.` };
    }
  } else {
    return { ok: false, message: `${label} is required.` };
  }

  const match = TWO_DECIMAL_INR_PATTERN.exec(rawString);
  if (!match) {
    return {
      ok: false,
      message: `${label} must be a non-negative INR amount with up to 2 decimal places.`,
    };
  }

  const intPart = match[1] ?? "0";
  const fracPart = match[2] ?? "";
  const paise = BigInt(`${intPart}${fracPart.padEnd(2, "0")}`);

  if (paise < 0n || paise > MAX_DAMAGE_INR_PAISE) {
    return {
      ok: false,
      message: `${label} exceeds maximum supported limit (₹99,999,999,999,999.99).`,
    };
  }

  const whole = paise / 100n;
  const frac = paise % 100n;
  const canonicalString =
    frac === 0n
      ? whole.toString()
      : `${whole.toString()}.${frac.toString().padStart(2, "0")}`;

  const schemaValue =
    paise <= MAX_SAFE_INR_PAISE_BIGINT ? Number(canonicalString) : canonicalString;

  return {
    ok: true,
    canonicalString,
    paise,
    schemaValue,
  };
}
