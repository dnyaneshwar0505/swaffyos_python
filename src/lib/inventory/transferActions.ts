"use server";

import {
  cancelWarehouseTransferSchema,
  directWarehouseTransferSchema,
  dispatchWarehouseTransferSchema,
  receiveWarehouseTransferSchema,
  type CancelWarehouseTransferInput,
  type DirectWarehouseTransferInput,
  type DispatchWarehouseTransferInput,
  type ReceiveWarehouseTransferInput,
} from "@/schemas/inventory";
import { type InventoryActionResult } from "@/lib/inventory/actions";
import {
  STAGE2H_REVALIDATE_PATHS,
  asRpcPayloadRecord,
  buildZodActionValidationResult,
  mapStage2HDbErrorResult,
  readOptionalRpcUuid,
  readRequiredRpcFiniteNumber,
  readRequiredRpcUuid,
  resolveAuthorizedStage2HActionContext,
  resolveStage2HActionSubmissionToken,
  safeRevalidateStage2HInventoryPaths,
} from "@/lib/inventory/actionHelpers";
import {
  callMigration0021Rpc,
  type CancelWarehouseTransferRpcResponse,
  type DirectTransferSettledLineRpcItem,
  type DirectWarehouseTransferRpcResponse,
  type DispatchWarehouseTransferRpcResponse,
  type ReceiveTransferSettledLineRpcItem,
  type ReceiveWarehouseTransferRpcResponse,
} from "@/lib/inventory/migration0021Types";

export type DispatchWarehouseTransferActionData =
  DispatchWarehouseTransferRpcResponse;
export type DirectWarehouseTransferActionData =
  DirectWarehouseTransferRpcResponse;
export type ReceiveWarehouseTransferActionData =
  ReceiveWarehouseTransferRpcResponse;
export type CancelWarehouseTransferActionData =
  CancelWarehouseTransferRpcResponse;

const MANAGE_TRANSFERS_DENIED_MESSAGE =
  "Only company owners, company admins, or operations users can manage warehouse transfers.";

function readRequiredRpcNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function serializeTransferLinesForRpc(
  lines: ReadonlyArray<{
    companyProductId: string;
    quantity: unknown;
    serialNumbers?: string[] | null;
    notes?: unknown;
  }>
) {
  return lines.map((line) => ({
    companyProductId: line.companyProductId,
    quantity: Number(line.quantity),
    serialNumbers: line.serialNumbers ?? null,
    notes: typeof line.notes === "string" ? line.notes : null,
  }));
}

function parseDispatchTransferRpcResponse(
  raw: unknown
): DispatchWarehouseTransferActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const transferId = readRequiredRpcUuid(rec.transferId);
  const transferNumber = readRequiredRpcNonEmptyString(rec.transferNumber);
  const lineCount = readRequiredRpcFiniteNumber(rec.lineCount);
  const totalDispatchedQty = readRequiredRpcFiniteNumber(rec.totalDispatchedQty);

  if (
    !transferId ||
    !transferNumber ||
    rec.status !== "dispatched" ||
    rec.transferMode !== "two_step" ||
    lineCount === null ||
    !Number.isInteger(lineCount) ||
    lineCount <= 0 ||
    totalDispatchedQty === null ||
    totalDispatchedQty <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    transferId,
    transferNumber,
    status: "dispatched",
    transferMode: "two_step",
    lineCount,
    totalDispatchedQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseDirectTransferRpcResponse(
  raw: unknown
): DirectWarehouseTransferActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec || !Array.isArray(rec.settledLines) || rec.settledLines.length === 0) {
    return null;
  }

  const transferId = readRequiredRpcUuid(rec.transferId);
  const transferNumber = readRequiredRpcNonEmptyString(rec.transferNumber);
  if (
    !transferId ||
    !transferNumber ||
    rec.status !== "received" ||
    rec.transferMode !== "direct" ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  const settledLines: DirectTransferSettledLineRpcItem[] = [];
  for (const rawLine of rec.settledLines) {
    const lineRec = asRpcPayloadRecord(rawLine);
    if (!lineRec) {
      return null;
    }
    const transferLineId = readRequiredRpcUuid(lineRec.transferLineId);
    const companyProductId = readRequiredRpcUuid(lineRec.companyProductId);
    const quantity = readRequiredRpcFiniteNumber(lineRec.quantity);
    const movementOutId = readRequiredRpcUuid(lineRec.movementOutId);
    const movementInId = readRequiredRpcUuid(lineRec.movementInId);
    if (
      !transferLineId ||
      !companyProductId ||
      quantity === null ||
      quantity <= 0 ||
      !movementOutId ||
      !movementInId
    ) {
      return null;
    }
    settledLines.push({
      transferLineId,
      companyProductId,
      quantity,
      movementOutId,
      movementInId,
    });
  }

  return {
    transferId,
    transferNumber,
    status: "received",
    transferMode: "direct",
    settledLines,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseReceiveTransferRpcResponse(
  raw: unknown
): ReceiveWarehouseTransferActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec || !Array.isArray(rec.settledLines) || rec.settledLines.length === 0) {
    return null;
  }

  const transferId = readRequiredRpcUuid(rec.transferId);
  const transferNumber = readRequiredRpcNonEmptyString(rec.transferNumber);
  const remainingTotalQty = readRequiredRpcFiniteNumber(rec.remainingTotalQty);

  if (
    !transferId ||
    !transferNumber ||
    (rec.status !== "partially_received" && rec.status !== "received") ||
    remainingTotalQty === null ||
    remainingTotalQty < 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  const settledLines: ReceiveTransferSettledLineRpcItem[] = [];
  for (const rawLine of rec.settledLines) {
    const lineRec = asRpcPayloadRecord(rawLine);
    if (!lineRec) {
      return null;
    }
    const transferLineId = readRequiredRpcUuid(lineRec.transferLineId);
    const receivedGoodQty = readRequiredRpcFiniteNumber(lineRec.receivedGoodQty);
    const damagedInTransitQty = readRequiredRpcFiniteNumber(
      lineRec.damagedInTransitQty
    );
    const movementOutId = readRequiredRpcUuid(lineRec.movementOutId);
    const movementInId = readRequiredRpcUuid(lineRec.movementInId);
    const damageMovementId = readOptionalRpcUuid(lineRec.damageMovementId);
    if (
      !transferLineId ||
      receivedGoodQty === null ||
      receivedGoodQty < 0 ||
      damagedInTransitQty === null ||
      damagedInTransitQty < 0 ||
      receivedGoodQty + damagedInTransitQty <= 0 ||
      !movementOutId ||
      !movementInId ||
      (lineRec.damageMovementId !== null &&
        lineRec.damageMovementId !== undefined &&
        !damageMovementId) ||
      (damagedInTransitQty > 0 && !damageMovementId)
    ) {
      return null;
    }
    settledLines.push({
      transferLineId,
      receivedGoodQty,
      damagedInTransitQty,
      movementOutId,
      movementInId,
      damageMovementId,
    });
  }

  return {
    transferId,
    transferNumber,
    status: rec.status,
    settledLines,
    remainingTotalQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseCancelTransferRpcResponse(
  raw: unknown
): CancelWarehouseTransferActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const transferId = readRequiredRpcUuid(rec.transferId);
  const transferNumber = readRequiredRpcNonEmptyString(rec.transferNumber);
  const releasedQty = readRequiredRpcFiniteNumber(rec.releasedQty);

  if (
    !transferId ||
    !transferNumber ||
    (rec.status !== "cancelled" && rec.status !== "closed_short") ||
    releasedQty === null ||
    releasedQty <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    transferId,
    transferNumber,
    status: rec.status,
    releasedQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

/**
 * Dispatches a two-step warehouse transfer (Step 1: reserves available stock
 * and marks serials `in_transit`) via `public.dispatch_warehouse_transfer_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`.
 */
export async function dispatchWarehouseTransferAction(
  rawInput: DispatchWarehouseTransferInput
): Promise<InventoryActionResult<DispatchWarehouseTransferActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    ["inventory:manage_transfers"],
    MANAGE_TRANSFERS_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = dispatchWarehouseTransferSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review transfer dispatch details and try again."
    );
  }

  const d = parsed.data;
  const serializedLines = serializeTransferLinesForRpc(d.lines);
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "dispatch_transfer",
    {
      sourceWarehouseId: d.sourceWarehouseId,
      destinationWarehouseId: d.destinationWarehouseId,
      lines: serializedLines,
      reason: d.reason,
      notes: d.notes ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "dispatch_warehouse_transfer_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_source_warehouse_id: d.sourceWarehouseId,
      p_destination_warehouse_id: d.destinationWarehouseId,
      p_lines: serializedLines,
      p_reason: d.reason,
      p_notes: d.notes ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseDispatchTransferRpcResponse(rpcRaw);
  if (!data) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Transfer dispatch completed with an unexpected response shape. Refresh and verify stock before retrying.",
    };
  }

  safeRevalidateStage2HInventoryPaths([
    ...STAGE2H_REVALIDATE_PATHS,
    `/inventory/transfers/${data.transferId}`,
  ]);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Transfer ${data.transferNumber} was already dispatched for this submission.`
      : `Transfer ${data.transferNumber} dispatched (${data.lineCount} line${data.lineCount === 1 ? "" : "s"}).`,
  };
}

/**
 * Executes an atomic immediate warehouse transfer (`transfer_inventory_direct_atomic`)
 * in a single transaction without staging an open dispatch first.
 * Permitted roles: `owner`, `company_admin`, `operations`.
 */
export async function transferInventoryDirectAction(
  rawInput: DirectWarehouseTransferInput
): Promise<InventoryActionResult<DirectWarehouseTransferActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    ["inventory:manage_transfers"],
    MANAGE_TRANSFERS_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = directWarehouseTransferSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review direct transfer details and try again."
    );
  }

  const d = parsed.data;
  const serializedLines = serializeTransferLinesForRpc(d.lines);
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "direct_transfer",
    {
      sourceWarehouseId: d.sourceWarehouseId,
      destinationWarehouseId: d.destinationWarehouseId,
      lines: serializedLines,
      reason: d.reason,
      notes: d.notes ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "transfer_inventory_direct_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_source_warehouse_id: d.sourceWarehouseId,
      p_destination_warehouse_id: d.destinationWarehouseId,
      p_lines: serializedLines,
      p_reason: d.reason,
      p_notes: d.notes ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseDirectTransferRpcResponse(rpcRaw);
  if (!data) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Direct transfer completed with an unexpected response shape. Refresh and verify stock before retrying.",
    };
  }

  safeRevalidateStage2HInventoryPaths([
    ...STAGE2H_REVALIDATE_PATHS,
    `/inventory/transfers/${data.transferId}`,
  ]);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Direct transfer ${data.transferNumber} was already recorded for this submission.`
      : `Direct transfer ${data.transferNumber} completed across ${data.settledLines.length} line${data.settledLines.length === 1 ? "" : "s"}.`,
  };
}

/**
 * Receives good and/or damaged-in-transit quantities (full or partial) on a
 * dispatched transfer via `public.receive_warehouse_transfer_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`.
 */
export async function receiveWarehouseTransferAction(
  rawInput: ReceiveWarehouseTransferInput
): Promise<InventoryActionResult<ReceiveWarehouseTransferActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    ["inventory:manage_transfers"],
    MANAGE_TRANSFERS_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = receiveWarehouseTransferSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review transfer receipt quantities and try again."
    );
  }

  const d = parsed.data;
  const serializedReceipts = d.lineReceipts.map((line) => ({
    transferLineId: line.transferLineId,
    receivedGoodQty: Number(line.receivedGoodQty),
    damagedInTransitQty: Number(line.damagedInTransitQty),
    goodSerialNumbers: line.goodSerialNumbers ?? null,
    damagedSerialNumbers: line.damagedSerialNumbers ?? null,
  }));

  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "receive_transfer",
    {
      transferId: d.transferId,
      lineReceipts: serializedReceipts,
      notes: d.notes ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "receive_warehouse_transfer_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_transfer_id: d.transferId,
      p_line_receipts: serializedReceipts,
      p_notes: d.notes ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseReceiveTransferRpcResponse(rpcRaw);
  if (!data) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Transfer receipt completed with an unexpected response shape. Refresh and verify transfer state before retrying.",
    };
  }

  safeRevalidateStage2HInventoryPaths([
    ...STAGE2H_REVALIDATE_PATHS,
    `/inventory/transfers/${data.transferId}`,
  ]);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Transfer ${data.transferNumber} receipt was already recorded for this submission.`
      : data.status === "received"
        ? `Transfer ${data.transferNumber} fully received.`
        : `Transfer ${data.transferNumber} partially received (${data.remainingTotalQty} remaining).`,
  };
}

/**
 * Cancels an unreceived transfer (`cancelled`) or short-closes a partially
 * received transfer (`closed_short`) via `public.cancel_warehouse_transfer_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`.
 */
export async function cancelWarehouseTransferAction(
  rawInput: CancelWarehouseTransferInput
): Promise<InventoryActionResult<CancelWarehouseTransferActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    ["inventory:manage_transfers"],
    MANAGE_TRANSFERS_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = cancelWarehouseTransferSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Provide a valid cancellation reason and try again."
    );
  }

  const d = parsed.data;
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "cancel_transfer",
    {
      transferId: d.transferId,
      reason: d.reason,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "cancel_warehouse_transfer_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_transfer_id: d.transferId,
      p_reason: d.reason,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseCancelTransferRpcResponse(rpcRaw);
  if (!data) {
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Transfer cancellation completed with an unexpected response shape. Refresh and verify transfer state before retrying.",
    };
  }

  safeRevalidateStage2HInventoryPaths([
    ...STAGE2H_REVALIDATE_PATHS,
    `/inventory/transfers/${data.transferId}`,
  ]);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Transfer ${data.transferNumber} cancellation was already recorded for this submission.`
      : data.status === "closed_short"
        ? `Transfer ${data.transferNumber} closed short (${data.releasedQty} released).`
        : `Transfer ${data.transferNumber} cancelled (${data.releasedQty} released).`,
  };
}
