import { formatINRCurrency } from "@/lib/products/pricing";
import { divRoundHalfUp } from "@/lib/quotations/engine";
import type {
  DamageRecoveryRequestStatus,
  InventoryTransferMode,
  InventoryTransferSerialDisposition,
  InventoryTransferStatus,
} from "@/schemas/inventory";
import { formatUnitLabel } from "@/schemas/products";
import type {
  InventoryMovementType,
  ProductUnitOfMeasure,
  WarehouseType,
} from "@/types/database";

const QTY_SCALE = 1000n;
const PAISE_SCALE = 100n;
const MAX_QTY_MILLI = 999_999_999_999n; // numeric(12,3) max
const MAX_SAFE_INR_PAISE = 9_999_999_999_999_999n; // ₹99,999,999,999,999.99 (numeric(16,2))
const MAX_SAFE_INR_NUMBER = 90_071_992_547_409.91; // Number.MAX_SAFE_INTEGER / 100
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Sentinel displayed when an inventory quantity or currency input is non-finite
 * or exceeds supported precision bounds, avoiding misleading `0` / `₹0` output.
 */
export const INVALID_INVENTORY_DISPLAY = "—";

export const WAREHOUSE_TYPE_LABELS: Record<WarehouseType, string> = {
  main: "Main Warehouse",
  site: "Site Store",
  transit: "In Transit",
};

export const INVENTORY_MOVEMENT_TYPE_LABELS: Record<
  InventoryMovementType,
  string
> = {
  opening_stock: "Opening Stock",
  grn_receipt: "GRN Receipt",
  project_issue: "Project Issue",
  project_return_good: "Project Return (Good)",
  project_return_damaged: "Project Return (Damaged)",
  supplier_return_usable: "Supplier Return (Usable)",
  supplier_return_damaged: "Supplier Return (Damaged)",
  warehouse_transfer_out: "Warehouse Transfer Out",
  warehouse_transfer_in: "Warehouse Transfer In",
  stock_adjustment_in: "Stock Adjustment (+)",
  stock_adjustment_out: "Stock Adjustment (-)",
  damage_mark: "Marked Damaged",
  damage_recovery: "Damaged Stock Recovered",
  damage_writeoff: "Damaged Stock Write-Off",
};

export type StockHealthStatus = "in_stock" | "low_stock" | "out_of_stock";

export type MovementDirection = "in" | "out" | "internal";

export const INVENTORY_TRANSFER_MODE_LABELS: Record<
  InventoryTransferMode,
  string
> = {
  two_step: "Two-Step Dispatch & Receipt",
  direct: "Direct Transfer Now",
};

export const INVENTORY_TRANSFER_STATUS_LABELS: Record<
  InventoryTransferStatus,
  string
> = {
  dispatched: "Dispatched",
  partially_received: "Partially Received",
  received: "Received",
  closed_short: "Closed Short",
  cancelled: "Cancelled",
};

export const INVENTORY_TRANSFER_SERIAL_DISPOSITION_LABELS: Record<
  InventoryTransferSerialDisposition,
  string
> = {
  in_transit: "In Transit",
  received_good: "Received (Good)",
  damaged_in_transit: "Damaged in Transit",
  cancelled_returned: "Returned on Cancel",
};

export const DAMAGE_RECOVERY_STATUS_LABELS: Record<
  DamageRecoveryRequestStatus,
  string
> = {
  pending: "Pending Review",
  approved: "Approved",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

/**
 * Parses a decimal number or numeric string into signed integer milli-units (10^-3)
 * using exact decimal shifting to avoid IEEE-754 floating-point drift.
 */
export function decimalToScaledInt(
  value: number | string,
  decimals: number
): bigint {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Value must be a finite number.");
    }
  }
  const raw =
    typeof value === "number" ? value.toFixed(decimals + 4) : value.trim();

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
    throw new Error("Value must be a valid decimal number.");
  }

  const negative = raw.startsWith("-");
  const unsigned = raw.replace(/^[+-]/, "");
  const [intPart = "0", fracPartRaw = ""] = unsigned.split(".");
  const padded = fracPartRaw.padEnd(decimals + 1, "0");
  const mainDigits = padded.slice(0, decimals);
  const roundDigit = Number(padded[decimals] ?? "0");

  let scaled = BigInt(`${intPart}${mainDigits}`);
  if (roundDigit >= 5) {
    scaled += 1n;
  }

  return negative ? -scaled : scaled;
}

export function qtyToMilliUnits(qty: number | string): bigint {
  if (typeof qty === "number") {
    if (!Number.isFinite(qty)) {
      throw new Error("Value must be a finite number.");
    }
    if (qty < 0) {
      throw new Error("Quantity cannot be negative.");
    }
  } else if (typeof qty === "string") {
    const trimmed = qty.trim();
    if (trimmed.startsWith("-") && !/^-\s*0+(?:\.0+)?$/.test(trimmed)) {
      throw new Error("Quantity cannot be negative.");
    }
  }
  const milli = decimalToScaledInt(qty, 3);
  if (milli < 0n || milli > MAX_QTY_MILLI) {
    throw new Error("Quantity must be between 0 and 999,999,999.999.");
  }
  return milli;
}

export function milliUnitsToNumber(milli: bigint): number {
  const abs = milli < 0n ? -milli : milli;
  if (abs > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error("Quantity exceeds safe numeric precision range.");
  }
  return Number(milli) / Number(QTY_SCALE);
}

export function inrToSignedPaise(amountInr: number | string): bigint {
  if (typeof amountInr === "number" && Math.abs(amountInr) > MAX_SAFE_INR_NUMBER) {
    throw new Error(
      "High-value INR amounts above ₹90,071,992,547,409.91 must be supplied as decimal strings to preserve paise precision."
    );
  }
  const paise = decimalToScaledInt(amountInr, 2);
  const abs = paise < 0n ? -paise : paise;
  if (abs > MAX_SAFE_INR_PAISE) {
    throw new Error("Currency amount exceeds supported precision range.");
  }
  return paise;
}

export function paiseToInrNumber(paise: bigint): number {
  const abs = paise < 0n ? -paise : paise;
  if (abs > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error("Currency amount exceeds safe presentation precision range.");
  }
  return Number(paise) / Number(PAISE_SCALE);
}

function computeAvailableFromMilli(
  onHandMilli: bigint,
  reservedMilli: bigint
): {
  availableQty: number;
  availableMilli: bigint;
  hasReservationOverflow: boolean;
} {
  if (reservedMilli > onHandMilli) {
    return {
      availableQty: 0,
      availableMilli: 0n,
      hasReservationOverflow: true,
    };
  }

  const availableMilli = onHandMilli - reservedMilli;
  return {
    availableQty: milliUnitsToNumber(availableMilli),
    availableMilli,
    hasReservationOverflow: false,
  };
}

/**
 * Computes exact operational `available_qty = on_hand_qty - reserved_qty`
 * using integer milli-unit arithmetic. Rejects negative or non-finite inputs
 * and flags `hasReservationOverflow` when reserved exceeds on-hand.
 */
export function computeAvailableQuantity(input: {
  onHandQty: number;
  reservedQty: number;
}): {
  availableQty: number;
  availableMilli: bigint;
  hasReservationOverflow: boolean;
} {
  const onHandMilli = qtyToMilliUnits(input.onHandQty);
  const reservedMilli = qtyToMilliUnits(input.reservedQty);
  return computeAvailableFromMilli(onHandMilli, reservedMilli);
}

export function isOutOfStock(input: {
  onHandQty: number;
  reservedQty: number;
}): boolean {
  return computeAvailableQuantity(input).availableMilli === 0n;
}

/**
 * A balance triggers a low-stock warning when a positive `reorderLevel` (> 0)
 * is configured and `availableQty <= reorderLevel`.
 */
export function isLowStock(input: {
  onHandQty: number;
  reservedQty: number;
  reorderLevel: number | null;
}): boolean {
  const { availableMilli } = computeAvailableQuantity(input);
  if (input.reorderLevel === null) {
    return false;
  }
  const reorderMilli = qtyToMilliUnits(input.reorderLevel);
  if (reorderMilli === 0n) {
    return false;
  }
  return availableMilli <= reorderMilli;
}

export function hasDamagedStock(damagedQty: number): boolean {
  return qtyToMilliUnits(damagedQty) > 0n;
}

export function classifyStockHealth(input: {
  onHandQty: number;
  reservedQty: number;
  reorderLevel: number | null;
}): StockHealthStatus {
  if (isOutOfStock(input)) {
    return "out_of_stock";
  }
  if (isLowStock(input)) {
    return "low_stock";
  }
  return "in_stock";
}

export function formatStockHealthLabel(status: StockHealthStatus): string {
  switch (status) {
    case "out_of_stock":
      return "Out of Stock";
    case "low_stock":
      return "Low Stock";
    default:
      return "In Stock";
  }
}

export interface WarehouseBalanceQuantitiesInput {
  onHandQty: number;
  reservedQty: number;
  damagedQty: number;
  reorderLevel?: number | null;
}

export interface AggregatedProductQuantities {
  totalOnHandQty: number;
  totalReservedQty: number;
  totalAvailableQty: number;
  totalDamagedQty: number;
  warehouseCount: number;
  lowStockWarehouseCount: number;
  outOfStockWarehouseCount: number;
  damagedWarehouseCount: number;
  reservationOverflowWarehouseCount: number;
}

/**
 * Aggregates operational stock quantities across multiple warehouses without
 * floating-point accumulation drift. Strictly validates every warehouse row
 * and deducts reserved stock exactly once per warehouse.
 */
export function aggregateWarehouseQuantities(
  rows: readonly WarehouseBalanceQuantitiesInput[]
): AggregatedProductQuantities {
  let onHandSum = 0n;
  let reservedSum = 0n;
  let availableSum = 0n;
  let damagedSum = 0n;
  let lowStockWarehouseCount = 0;
  let outOfStockWarehouseCount = 0;
  let damagedWarehouseCount = 0;
  let reservationOverflowWarehouseCount = 0;

  for (const row of rows) {
    const onHandMilli = qtyToMilliUnits(row.onHandQty);
    const reservedMilli = qtyToMilliUnits(row.reservedQty);
    const damagedMilli = qtyToMilliUnits(row.damagedQty);
    const reorderMilli =
      row.reorderLevel === undefined || row.reorderLevel === null
        ? null
        : qtyToMilliUnits(row.reorderLevel);

    const { availableMilli, hasReservationOverflow } =
      computeAvailableFromMilli(onHandMilli, reservedMilli);

    onHandSum += onHandMilli;
    reservedSum += reservedMilli;
    availableSum += availableMilli;
    damagedSum += damagedMilli;

    if (hasReservationOverflow) {
      reservationOverflowWarehouseCount += 1;
    }

    if (availableMilli === 0n) {
      outOfStockWarehouseCount += 1;
    } else if (reorderMilli !== null && reorderMilli > 0n && availableMilli <= reorderMilli) {
      lowStockWarehouseCount += 1;
    }

    if (damagedMilli > 0n) {
      damagedWarehouseCount += 1;
    }
  }

  return {
    totalOnHandQty: milliUnitsToNumber(onHandSum),
    totalReservedQty: milliUnitsToNumber(reservedSum),
    totalAvailableQty: milliUnitsToNumber(availableSum),
    totalDamagedQty: milliUnitsToNumber(damagedSum),
    warehouseCount: rows.length,
    lowStockWarehouseCount,
    outOfStockWarehouseCount,
    damagedWarehouseCount,
    reservationOverflowWarehouseCount,
  };
}

/**
 * Computes exact average unit cost (`usableValueInr / onHandQty`) in INR with
 * half-away-from-zero 4-decimal rounding matching PostgreSQL `numeric(16,4)`.
 * Returns 0 when both on-hand stock and usable value are zero; rejects negative
 * usable value, non-zero value with zero stock, or precision overflow.
 */
export function computeAvgUnitCostInr(input: {
  usableValueInr: number | string;
  onHandQty: number | string;
}): number {
  const onHandMilli = qtyToMilliUnits(input.onHandQty);
  const paise = inrToSignedPaise(input.usableValueInr);
  if (paise < 0n) {
    throw new Error("Usable inventory value cannot be negative.");
  }
  if (onHandMilli === 0n) {
    if (paise > 0n) {
      throw new Error(
        "Usable inventory value must be zero when on-hand quantity is zero."
      );
    }
    return 0;
  }
  // (paise / 100) / (milli / 1000) = (paise * 10) / milli
  // Scaled by 10_000 for 4 decimal places => (paise * 100_000) / milli
  const scaled4 = divRoundHalfUp(paise * 100_000n, onHandMilli);
  if (scaled4 > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error("Average unit cost exceeds safe numeric precision range.");
  }
  return Number(scaled4) / 10_000;
}

export function sumInventoryCurrencyInr(
  values: readonly (number | string)[]
): number {
  let totalPaise = 0n;
  for (const val of values) {
    totalPaise += inrToSignedPaise(val);
  }
  return paiseToInrNumber(totalPaise);
}

function formatIndianIntegerDigits(intDigits: string): string {
  if (intDigits.length <= 3) {
    return intDigits;
  }
  const lastThree = intDigits.slice(-3);
  const rest = intDigits.slice(0, -3);
  const groupedRest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ",");
  return `${groupedRest},${lastThree}`;
}

function formatPaiseAsInrDisplay(
  paise: bigint,
  options: { decimals?: number } = {}
): string {
  const negative = paise < 0n;
  const absPaise = negative ? -paise : paise;
  if (absPaise <= MAX_SAFE_INTEGER_BIGINT) {
    return formatINRCurrency(paiseToInrNumber(paise), options);
  }
  const whole = (absPaise / 100n).toString();
  const frac = (absPaise % 100n).toString().padStart(2, "0");
  const groupedWhole = formatIndianIntegerDigits(whole);
  const sign = negative ? "-" : "";
  if (options.decimals === 0 || (options.decimals === undefined && frac === "00")) {
    return `${sign}₹${groupedWhole}`;
  }
  return `${sign}₹${groupedWhole}.${frac}`;
}

function parseExactInrToPaiseStrict(value: number | string): bigint {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Currency amount must be a finite number.");
    }
    if (Math.abs(value) > MAX_SAFE_INR_NUMBER) {
      throw new Error(
        "High-value INR amounts above ₹90,071,992,547,409.91 must be supplied as decimal strings to preserve paise precision."
      );
    }
    const scaled = Math.round((value + Number.EPSILON) * 100);
    if (Math.abs(value * 100 - scaled) >= 1e-6) {
      throw new Error("Currency amount supports at most 2 decimal places.");
    }
    return BigInt(scaled);
  }

  const trimmed = value.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    throw new Error("Currency amount must be a valid decimal string.");
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  if (fracPart.length > 2) {
    throw new Error("Currency amount supports at most 2 decimal places.");
  }
  const paise = sign * BigInt(`${intPart}${fracPart.padEnd(2, "0")}`);
  const abs = paise < 0n ? -paise : paise;
  if (abs > MAX_SAFE_INR_PAISE) {
    throw new Error("Currency amount exceeds supported precision range.");
  }
  return paise;
}

export function formatInventoryCurrency(
  valueInr: number | string,
  options: { decimals?: number } = {}
): string {
  if (typeof valueInr === "number") {
    if (!Number.isFinite(valueInr)) {
      return INVALID_INVENTORY_DISPLAY;
    }
  } else if (typeof valueInr !== "string") {
    return INVALID_INVENTORY_DISPLAY;
  }
  try {
    const paise = inrToSignedPaise(valueInr);
    return formatPaiseAsInrDisplay(paise, options);
  } catch {
    return INVALID_INVENTORY_DISPLAY;
  }
}

export function formatInventoryUnitCost(unitCostInr: number): string {
  if (typeof unitCostInr !== "number" || !Number.isFinite(unitCostInr)) {
    return INVALID_INVENTORY_DISPLAY;
  }
  try {
    inrToSignedPaise(unitCostInr);
    const absScaled4 = decimalToScaledInt(Math.abs(unitCostInr), 4);
    if (absScaled4 > MAX_SAFE_INTEGER_BIGINT) {
      return INVALID_INVENTORY_DISPLAY;
    }
    if (absScaled4 === 0n) {
      return "₹0";
    }
    const hasSubPaisa = absScaled4 % 100n !== 0n;
    if (!hasSubPaisa) {
      return formatInventoryCurrency(unitCostInr);
    }
    const absVal = Number(absScaled4) / 10_000;
    const formatted = new Intl.NumberFormat("en-IN", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    }).format(absVal);
    return unitCostInr < 0 ? `-₹${formatted}` : `₹${formatted}`;
  } catch {
    return INVALID_INVENTORY_DISPLAY;
  }
}

export function formatInventoryQuantity(
  quantity: number,
  unitOfMeasure?: ProductUnitOfMeasure
): string {
  if (typeof quantity !== "number" || !Number.isFinite(quantity)) {
    return INVALID_INVENTORY_DISPLAY;
  }
  let normalized: number;
  try {
    const scaled = decimalToScaledInt(quantity, 3);
    const abs = scaled < 0n ? -scaled : scaled;
    if (abs > MAX_QTY_MILLI) {
      return INVALID_INVENTORY_DISPLAY;
    }
    normalized = milliUnitsToNumber(scaled);
  } catch {
    return INVALID_INVENTORY_DISPLAY;
  }
  const formatted = new Intl.NumberFormat("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 3,
  }).format(normalized);

  if (!unitOfMeasure) {
    return formatted;
  }
  return `${formatted} ${formatUnitLabel(unitOfMeasure)}`;
}

export function formatWarehouseType(type: string): string {
  return (
    WAREHOUSE_TYPE_LABELS[type as WarehouseType] ?? type.replace(/_/g, " ")
  );
}

export function formatMovementType(type: string): string {
  return (
    INVENTORY_MOVEMENT_TYPE_LABELS[type as InventoryMovementType] ??
    type.replace(/_/g, " ")
  );
}

export function getMovementDirection(
  movementType: InventoryMovementType
): MovementDirection {
  switch (movementType) {
    case "opening_stock":
    case "grn_receipt":
    case "project_return_good":
    case "project_return_damaged":
    case "warehouse_transfer_in":
    case "stock_adjustment_in":
    case "damage_recovery":
      return "in";
    case "project_issue":
    case "supplier_return_usable":
    case "supplier_return_damaged":
    case "warehouse_transfer_out":
    case "stock_adjustment_out":
    case "damage_writeoff":
      return "out";
    default:
      return "internal";
  }
}

export function formatInventoryTransferMode(mode: string): string {
  return (
    INVENTORY_TRANSFER_MODE_LABELS[mode as InventoryTransferMode] ??
    mode.replace(/_/g, " ")
  );
}

export function formatInventoryTransferStatus(status: string): string {
  return (
    INVENTORY_TRANSFER_STATUS_LABELS[status as InventoryTransferStatus] ??
    status.replace(/_/g, " ")
  );
}

export function formatInventoryTransferSerialDisposition(
  disposition: string
): string {
  return (
    INVENTORY_TRANSFER_SERIAL_DISPOSITION_LABELS[
      disposition as InventoryTransferSerialDisposition
    ] ?? disposition.replace(/_/g, " ")
  );
}

export function formatDamageRecoveryRequestStatus(status: string): string {
  return (
    DAMAGE_RECOVERY_STATUS_LABELS[status as DamageRecoveryRequestStatus] ??
    status.replace(/_/g, " ")
  );
}

export function computeTransferLineSettlement(input: {
  dispatchedQty: number | string;
  receivedGoodQty: number | string;
  damagedInTransitQty: number | string;
}) {
  const dispatchedMilli = qtyToMilliUnits(input.dispatchedQty);
  const receivedGoodMilli = qtyToMilliUnits(input.receivedGoodQty);
  const damagedMilli = qtyToMilliUnits(input.damagedInTransitQty);

  if (dispatchedMilli <= 0n) {
    throw new Error("Dispatched transfer line quantity must be greater than zero.");
  }
  if (receivedGoodMilli < 0n || damagedMilli < 0n) {
    throw new Error("Transfer receipt quantities cannot be negative.");
  }

  const settledMilli = receivedGoodMilli + damagedMilli;
  const rawRemainingMilli = dispatchedMilli - settledMilli;
  const hasSettlementOverflow = rawRemainingMilli < 0n;
  const remainingMilli = hasSettlementOverflow ? 0n : rawRemainingMilli;

  return {
    dispatchedQty: milliUnitsToNumber(dispatchedMilli),
    receivedGoodQty: milliUnitsToNumber(receivedGoodMilli),
    damagedInTransitQty: milliUnitsToNumber(damagedMilli),
    settledQty: milliUnitsToNumber(settledMilli),
    remainingQty: milliUnitsToNumber(remainingMilli),
    isFullySettled: remainingMilli === 0n && !hasSettlementOverflow,
    hasSettlementOverflow,
  };
}

export function computeAvailableDamagedQuantity(input: {
  damagedQty: number | string;
  pendingRecoveryRequestedQty: number | string;
}) {
  const damagedMilli = qtyToMilliUnits(input.damagedQty);
  const pendingMilli = qtyToMilliUnits(input.pendingRecoveryRequestedQty);

  if (damagedMilli < 0n || pendingMilli < 0n) {
    throw new Error("Damaged stock quantities cannot be negative.");
  }

  const rawAvailableMilli = damagedMilli - pendingMilli;
  const hasReservationOverflow = rawAvailableMilli < 0n;
  const availableMilli = hasReservationOverflow ? 0n : rawAvailableMilli;

  return {
    damagedQty: milliUnitsToNumber(damagedMilli),
    pendingRecoveryRequestedQty: milliUnitsToNumber(pendingMilli),
    availableDamagedQty: milliUnitsToNumber(availableMilli),
    hasReservationOverflow,
  };
}

export interface DamageRecoveryFinancialSummary {
  visible: boolean;
  carryingCostDisplay: string | null;
  recoveredValueDisplay: string | null;
  netImpairmentInr: number | null;
  netImpairmentDisplay: string | null;
}

export function formatDamageRecoveryFinancialSummary(input: {
  canReadValuation: boolean;
  carryingCostInr?: number | string | null;
  recoveredValueInr?: number | string | null;
}): DamageRecoveryFinancialSummary {
  if (input.canReadValuation !== true) {
    return {
      visible: false,
      carryingCostDisplay: null,
      recoveredValueDisplay: null,
      netImpairmentInr: null,
      netImpairmentDisplay: null,
    };
  }

  const carryingPaise =
    input.carryingCostInr !== null && input.carryingCostInr !== undefined
      ? parseExactInrToPaiseStrict(input.carryingCostInr)
      : null;
  const recoveredPaise =
    input.recoveredValueInr !== null && input.recoveredValueInr !== undefined
      ? parseExactInrToPaiseStrict(input.recoveredValueInr)
      : null;

  if (carryingPaise !== null && carryingPaise < 0n) {
    throw new Error("Damaged carrying cost cannot be negative.");
  }
  if (recoveredPaise !== null && recoveredPaise < 0n) {
    throw new Error("Recovered value cannot be negative.");
  }

  const netImpairmentPaise =
    carryingPaise !== null && recoveredPaise !== null
      ? carryingPaise - recoveredPaise
      : null;
  const absNetPaise =
    netImpairmentPaise === null
      ? 0n
      : netImpairmentPaise < 0n
        ? -netImpairmentPaise
        : netImpairmentPaise;
  const netImpairmentInr =
    netImpairmentPaise !== null && absNetPaise <= MAX_SAFE_INTEGER_BIGINT
      ? paiseToInrNumber(netImpairmentPaise)
      : null;

  return {
    visible: true,
    carryingCostDisplay:
      carryingPaise !== null ? formatPaiseAsInrDisplay(carryingPaise) : null,
    recoveredValueDisplay:
      recoveredPaise !== null ? formatPaiseAsInrDisplay(recoveredPaise) : null,
    netImpairmentInr,
    netImpairmentDisplay:
      netImpairmentPaise !== null
        ? formatPaiseAsInrDisplay(netImpairmentPaise)
        : null,
  };
}

const RESTRICTED_INVENTORY_FINANCIAL_FIELDS = new Set<string>([
  "damaged_carrying_cost_inr",
  "damaged_cost_basis_inr",
  "damaged_basis_before_inr",
  "damaged_basis_after_inr",
  "damaged_basis_delta_inr",
  "recovered_value_inr",
  "impairment_loss_inr",
  "writeoff_expense_inr",
  "cumulative_impairment_inr",
  "cumulative_writeoff_inr",
  "usable_value_before_inr",
  "usable_value_after_inr",
  "usable_value_delta_inr",
  "unit_cost_inr",
  "total_cost_inr",
  "avg_unit_cost_inr",
  "usable_value_inr",
  "unitCostInr",
  "unitCostAppliedInr",
  "totalCostInr",
  "avgUnitCostInr",
  "avgUnitCostAfterInr",
  "usableValueInr",
  "usableValueBeforeInr",
  "usableValueAfterInr",
  "usableValueDeltaInr",
  "carryingCostInr",
  "recoveredValueInr",
  "impairmentLossInr",
  "writeoffExpenseInr",
  "damagedBasisBeforeInr",
  "damagedBasisAfterInr",
  "damagedBasisRemovedInr",
  "damagedBasisDeltaInr",
  "cumulativeImpairmentInr",
  "cumulativeWriteoffAfterInr",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function redactRecursive(
  value: unknown,
  seen: WeakMap<object, unknown>
): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return seen.get(value);
  }

  if (Array.isArray(value)) {
    const clonedArray: unknown[] = [];
    seen.set(value, clonedArray);
    for (let i = 0; i < value.length; i++) {
      clonedArray.push(redactRecursive(value[i], seen));
    }
    return clonedArray;
  }

  if (!isPlainRecord(value)) {
    return value;
  }

  const clonedObj: Record<string, unknown> = {};
  seen.set(value, clonedObj);

  for (const key of Object.keys(value)) {
    const nextValue = RESTRICTED_INVENTORY_FINANCIAL_FIELDS.has(key)
      ? null
      : redactRecursive(value[key], seen);
    Object.defineProperty(clonedObj, key, {
      value: nextValue,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return clonedObj;
}

export function redactFinancialDamageFields<T extends Record<string, unknown>>(
  record: T,
  canReadValuation: boolean
): T {
  if (canReadValuation === true) {
    return record;
  }
  if (!record || typeof record !== "object") {
    return record;
  }

  return redactRecursive(record, new WeakMap<object, unknown>()) as T;
}
