"use server";

import {
  TRANSFER_AND_DAMAGE_PERMISSION_MATRIX,
  cancelDamageRecoveryRequestSchema,
  markInventoryDamagedSchema,
  recoverDamagedInventorySchema,
  rejectDamageRecoveryRequestSchema,
  requestDamageRecoveryReviewSchema,
  writeOffDamagedInventorySchema,
  type CancelDamageRecoveryRequestInput,
  type MarkInventoryDamagedInput,
  type RecoverDamagedInventoryInput,
  type RejectDamageRecoveryRequestInput,
  type RequestDamageRecoveryReviewInput,
  type WriteOffDamagedInventoryInput,
} from "@/schemas/inventory";
import { type InventoryActionResult } from "@/lib/inventory/actions";
import {
  STAGE2H_REVALIDATE_PATHS,
  asRpcPayloadRecord,
  buildZodActionValidationResult,
  mapStage2HDbErrorResult,
  readExactRpcInrAmount,
  readOptionalRpcUuid,
  readRequiredRpcFiniteNumber,
  readRequiredRpcUuid,
  resolveAuthorizedStage2HActionContext,
  resolveStage2HActionSubmissionToken,
  safeRevalidateStage2HInventoryPaths,
} from "@/lib/inventory/actionHelpers";
import {
  callMigration0021Rpc,
  type CancelDamageRecoveryRequestRpcResponse,
  type MarkInventoryDamagedRpcResponse,
  type RecoverDamagedInventoryRpcResponse,
  type RejectDamageRecoveryRequestRpcResponse,
  type RequestDamageRecoveryReviewRpcResponse,
  type WriteOffDamagedInventoryRpcResponse,
} from "@/lib/inventory/migration0021Types";

export type MarkInventoryDamagedActionData = MarkInventoryDamagedRpcResponse;
export type RequestDamageRecoveryReviewActionData =
  RequestDamageRecoveryReviewRpcResponse;
export type CancelDamageRecoveryRequestActionData =
  CancelDamageRecoveryRequestRpcResponse;
export type RejectDamageRecoveryRequestActionData =
  RejectDamageRecoveryRequestRpcResponse;
export type RecoverDamagedInventoryActionData =
  RecoverDamagedInventoryRpcResponse;
export type WriteOffDamagedInventoryActionData =
  WriteOffDamagedInventoryRpcResponse;

const OPERATIONAL_DAMAGE_DENIED_MESSAGE =
  "Only company owners, company admins, operations users, or finance users can manage inventory damage workflows.";

const FINANCIAL_DAMAGE_DENIED_MESSAGE =
  "Only company owners, company admins, or finance users can authorize financial damage recovery, rejection, or write-offs.";

function revalidateDamagePaths(requestId?: string | null) {
  const validDetailId = readOptionalRpcUuid(requestId);
  const paths = validDetailId
    ? [...STAGE2H_REVALIDATE_PATHS, `/inventory/damage/${validDetailId}`]
    : STAGE2H_REVALIDATE_PATHS;
  safeRevalidateStage2HInventoryPaths(paths);
}

function parseMarkInventoryDamagedRpcResponse(
  raw: unknown
): MarkInventoryDamagedActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const balanceId = readRequiredRpcUuid(rec.balanceId);
  const movementId = readRequiredRpcUuid(rec.movementId);
  const quantity = readRequiredRpcFiniteNumber(rec.quantity);
  const onHandQtyAfter = readRequiredRpcFiniteNumber(rec.onHandQtyAfter);
  const damagedQtyAfter = readRequiredRpcFiniteNumber(rec.damagedQtyAfter);

  if (
    !balanceId ||
    !movementId ||
    rec.movementType !== "damage_mark" ||
    quantity === null ||
    quantity <= 0 ||
    onHandQtyAfter === null ||
    onHandQtyAfter < 0 ||
    damagedQtyAfter === null ||
    damagedQtyAfter <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    balanceId,
    movementId,
    movementType: "damage_mark",
    quantity,
    onHandQtyAfter,
    damagedQtyAfter,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseRequestDamageRecoveryReviewRpcResponse(
  raw: unknown
): RequestDamageRecoveryReviewActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const requestId = readRequiredRpcUuid(rec.requestId);
  const requestedQty = readRequiredRpcFiniteNumber(rec.requestedQty);

  if (
    !requestId ||
    rec.status !== "pending" ||
    requestedQty === null ||
    requestedQty <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    requestId,
    status: "pending",
    requestedQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseCancelDamageRecoveryRequestRpcResponse(
  raw: unknown
): CancelDamageRecoveryRequestActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const requestId = readRequiredRpcUuid(rec.requestId);
  const releasedQty = readRequiredRpcFiniteNumber(rec.releasedQty);

  if (
    !requestId ||
    rec.status !== "cancelled" ||
    releasedQty === null ||
    releasedQty <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    requestId,
    status: "cancelled",
    releasedQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseRejectDamageRecoveryRequestRpcResponse(
  raw: unknown
): RejectDamageRecoveryRequestActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const requestId = readRequiredRpcUuid(rec.requestId);
  const releasedQty = readRequiredRpcFiniteNumber(rec.releasedQty);

  if (
    !requestId ||
    rec.status !== "rejected" ||
    releasedQty === null ||
    releasedQty <= 0 ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    requestId,
    status: "rejected",
    releasedQty,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseRecoverDamagedInventoryRpcResponse(
  raw: unknown,
  expectedRequestId: string | null
): RecoverDamagedInventoryActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const balanceId = readRequiredRpcUuid(rec.balanceId);
  const movementId = readRequiredRpcUuid(rec.movementId);
  const quantity = readRequiredRpcFiniteNumber(rec.quantity);
  const recoveredValueInr = readExactRpcInrAmount(rec.recoveredValueInr, {
    maxDecimals: 2,
    allowNegative: false,
  });
  const impairmentLossInr = readExactRpcInrAmount(rec.impairmentLossInr, {
    maxDecimals: 2,
    allowNegative: false,
  });
  const damagedBasisRemovedInr = readExactRpcInrAmount(
    rec.damagedBasisRemovedInr,
    { maxDecimals: 2, allowNegative: false }
  );
  const onHandQtyAfter = readRequiredRpcFiniteNumber(rec.onHandQtyAfter);
  const damagedQtyAfter = readRequiredRpcFiniteNumber(rec.damagedQtyAfter);
  const usableValueAfterInr = readExactRpcInrAmount(rec.usableValueAfterInr, {
    maxDecimals: 2,
    allowNegative: false,
  });
  const avgUnitCostAfterInr = readExactRpcInrAmount(rec.avgUnitCostAfterInr, {
    maxDecimals: 4,
    allowNegative: false,
  });
  const recoveryRequestId = readOptionalRpcUuid(rec.recoveryRequestId);

  if (
    !balanceId ||
    !movementId ||
    rec.movementType !== "damage_recovery" ||
    quantity === null ||
    quantity <= 0 ||
    recoveredValueInr === null ||
    impairmentLossInr === null ||
    damagedBasisRemovedInr === null ||
    onHandQtyAfter === null ||
    onHandQtyAfter <= 0 ||
    damagedQtyAfter === null ||
    damagedQtyAfter < 0 ||
    usableValueAfterInr === null ||
    avgUnitCostAfterInr === null ||
    (rec.recoveryRequestId !== null &&
      rec.recoveryRequestId !== undefined &&
      !recoveryRequestId) ||
    (expectedRequestId &&
      recoveryRequestId?.toLowerCase() !== expectedRequestId.toLowerCase()) ||
    (!expectedRequestId && recoveryRequestId !== null) ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    balanceId,
    movementId,
    movementType: "damage_recovery",
    quantity,
    recoveredValueInr,
    impairmentLossInr,
    damagedBasisRemovedInr,
    onHandQtyAfter,
    damagedQtyAfter,
    usableValueAfterInr,
    avgUnitCostAfterInr,
    recoveryRequestId,
    alreadyApplied: rec.alreadyApplied,
  };
}

function parseWriteOffDamagedInventoryRpcResponse(
  raw: unknown
): WriteOffDamagedInventoryActionData | null {
  const rec = asRpcPayloadRecord(raw);
  if (!rec) {
    return null;
  }

  const balanceId = readRequiredRpcUuid(rec.balanceId);
  const movementId = readRequiredRpcUuid(rec.movementId);
  const quantity = readRequiredRpcFiniteNumber(rec.quantity);
  const writeoffExpenseInr = readExactRpcInrAmount(rec.writeoffExpenseInr, {
    maxDecimals: 2,
    allowNegative: false,
  });
  const damagedQtyAfter = readRequiredRpcFiniteNumber(rec.damagedQtyAfter);
  const damagedBasisAfterInr = readExactRpcInrAmount(rec.damagedBasisAfterInr, {
    maxDecimals: 2,
    allowNegative: false,
  });
  const cumulativeWriteoffAfterInr = readExactRpcInrAmount(
    rec.cumulativeWriteoffAfterInr,
    { maxDecimals: 2, allowNegative: false }
  );

  if (
    !balanceId ||
    !movementId ||
    rec.movementType !== "damage_writeoff" ||
    quantity === null ||
    quantity <= 0 ||
    writeoffExpenseInr === null ||
    damagedQtyAfter === null ||
    damagedQtyAfter < 0 ||
    damagedBasisAfterInr === null ||
    cumulativeWriteoffAfterInr === null ||
    typeof rec.alreadyApplied !== "boolean"
  ) {
    return null;
  }

  return {
    balanceId,
    movementId,
    movementType: "damage_writeoff",
    quantity,
    writeoffExpenseInr,
    damagedQtyAfter,
    damagedBasisAfterInr,
    cumulativeWriteoffAfterInr,
    alreadyApplied: rec.alreadyApplied,
  };
}

/**
 * Quarantines unreserved available stock from usable on-hand stock into damaged
 * stock via `public.mark_inventory_damaged_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`, `finance`.
 */
export async function markInventoryDamagedAction(
  rawInput: MarkInventoryDamagedInput
): Promise<InventoryActionResult<MarkInventoryDamagedActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_mark.requiredPermissions,
    OPERATIONAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = markInventoryDamagedSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review damaged stock quarantine details and try again."
    );
  }

  const d = parsed.data;
  const quantity = Number(d.quantity);
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_mark",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "mark_inventory_damaged_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: quantity,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseMarkInventoryDamagedRpcResponse(rpcRaw);
  if (!data) {
    revalidateDamagePaths();
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Damage quarantine completed with an unexpected response shape. Refresh and verify stock balances before retrying.",
    };
  }

  revalidateDamagePaths();

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Damage quarantine (${data.quantity}) was already recorded for this submission.`
      : `Marked ${data.quantity} damaged (${data.damagedQtyAfter} total damaged).`,
  };
}

/**
 * Creates a pending financial recovery review request reserving damaged stock
 * and optional damaged serials via `public.request_damage_recovery_review_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`, `finance`.
 */
export async function requestDamageRecoveryReviewAction(
  rawInput: RequestDamageRecoveryReviewInput
): Promise<InventoryActionResult<RequestDamageRecoveryReviewActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_recovery_request
      .requiredPermissions,
    OPERATIONAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = requestDamageRecoveryReviewSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review recovery review request details and try again."
    );
  }

  const d = parsed.data;
  const quantity = Number(d.quantity);
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_recovery_request",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "request_damage_recovery_review_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: quantity,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseRequestDamageRecoveryReviewRpcResponse(rpcRaw);
  if (!data) {
    const rawRequestId = readOptionalRpcUuid(
      asRpcPayloadRecord(rpcRaw)?.requestId
    );
    revalidateDamagePaths(rawRequestId);
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Recovery review request completed with an unexpected response shape. Refresh and verify pending requests before retrying.",
    };
  }

  revalidateDamagePaths(data.requestId);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? "Recovery review request was already submitted for this token."
      : `Submitted recovery review request for ${data.requestedQty} damaged unit${data.requestedQty === 1 ? "" : "s"}.`,
  };
}

/**
 * Cancels a pending recovery review request and releases reserved damaged
 * stock/serials via `public.cancel_damage_recovery_request_atomic`.
 * Permitted roles: `owner`, `company_admin`, `operations`, `finance`
 * (preserving Migration 0021 without requester-only restriction).
 */
export async function cancelDamageRecoveryRequestAction(
  rawInput: CancelDamageRecoveryRequestInput
): Promise<InventoryActionResult<CancelDamageRecoveryRequestActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_recovery_cancel
      .requiredPermissions,
    OPERATIONAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = cancelDamageRecoveryRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review cancellation details and try again."
    );
  }

  const d = parsed.data;
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_recovery_cancel",
    {
      requestId: d.requestId,
      notes: d.notes ?? null,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "cancel_damage_recovery_request_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_request_id: d.requestId,
      p_notes: d.notes ?? null,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseCancelDamageRecoveryRequestRpcResponse(rpcRaw);
  if (!data) {
    revalidateDamagePaths(d.requestId);
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Recovery request cancellation completed with an unexpected response shape. Refresh and verify request state before retrying.",
    };
  }

  revalidateDamagePaths(data.requestId);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? "Recovery request cancellation was already recorded for this submission."
      : `Cancelled recovery request (${data.releasedQty} released back to unreserved damaged stock).`,
  };
}

/**
 * Rejects a pending recovery review request and releases reserved damaged
 * stock/serials via `public.reject_damage_recovery_request_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance` ONLY (`operations` denied).
 */
export async function rejectDamageRecoveryRequestAction(
  rawInput: RejectDamageRecoveryRequestInput
): Promise<InventoryActionResult<RejectDamageRecoveryRequestActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_recovery_reject
      .requiredPermissions,
    FINANCIAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = rejectDamageRecoveryRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Provide valid review notes and try again."
    );
  }

  const d = parsed.data;
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_recovery_reject",
    {
      requestId: d.requestId,
      reviewNotes: d.reviewNotes,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "reject_damage_recovery_request_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_request_id: d.requestId,
      p_review_notes: d.reviewNotes,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseRejectDamageRecoveryRequestRpcResponse(rpcRaw);
  if (!data) {
    revalidateDamagePaths(d.requestId);
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Recovery request rejection completed with an unexpected response shape. Refresh and verify request state before retrying.",
    };
  }

  revalidateDamagePaths(data.requestId);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? "Recovery request rejection was already recorded for this submission."
      : `Rejected recovery request (${data.releasedQty} released back to unreserved damaged stock).`,
  };
}

/**
 * Recovers damaged inventory into usable stock with explicit INR recovered value
 * (standalone or atomically approving a pending request) via
 * `public.recover_damaged_inventory_atomic`.
 * Permitted roles: `owner`, `company_admin`, `finance` ONLY (`operations` denied).
 */
export async function recoverDamagedInventoryAction(
  rawInput: RecoverDamagedInventoryInput
): Promise<InventoryActionResult<RecoverDamagedInventoryActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_recovery.requiredPermissions,
    FINANCIAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = recoverDamagedInventorySchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review damaged stock recovery details and try again."
    );
  }

  const d = parsed.data;
  const quantity = Number(d.quantity);
  const recoveryRequestId = d.recoveryRequestId ?? null;
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_recovery",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity,
      recoveredValueInr: d.recoveredValueInr,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
      recoveryRequestId,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "recover_damaged_inventory_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: quantity,
      p_recovered_value_inr: d.recoveredValueInr,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_recovery_request_id: recoveryRequestId,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseRecoverDamagedInventoryRpcResponse(
    rpcRaw,
    recoveryRequestId
  );
  if (!data) {
    revalidateDamagePaths(recoveryRequestId);
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Damaged stock recovery completed with an unexpected response shape. Refresh and verify stock, valuation, and request state before retrying.",
    };
  }

  revalidateDamagePaths(data.recoveryRequestId);

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Damage recovery (${data.quantity}) was already recorded for this submission.`
      : `Recovered ${data.quantity} damaged unit${data.quantity === 1 ? "" : "s"} into usable stock.`,
  };
}

/**
 * Permanently writes off unreserved damaged stock/serials to expense via
 * `public.write_off_damaged_inventory_atomic` (supported even if warehouse is inactive).
 * Permitted roles: `owner`, `company_admin`, `finance` ONLY (`operations` denied).
 */
export async function writeOffDamagedInventoryAction(
  rawInput: WriteOffDamagedInventoryInput
): Promise<InventoryActionResult<WriteOffDamagedInventoryActionData>> {
  const ctx = await resolveAuthorizedStage2HActionContext(
    TRANSFER_AND_DAMAGE_PERMISSION_MATRIX.damage_writeoff.requiredPermissions,
    FINANCIAL_DAMAGE_DENIED_MESSAGE
  );
  if (!ctx.ok) {
    return ctx.result;
  }

  const parsed = writeOffDamagedInventorySchema.safeParse(rawInput);
  if (!parsed.success) {
    return buildZodActionValidationResult(
      parsed.error.issues,
      "Review damaged stock write-off details and try again."
    );
  }

  const d = parsed.data;
  const quantity = Number(d.quantity);
  const referenceType = d.referenceType ?? null;
  const referenceId = d.referenceId ?? null;
  const submissionToken = resolveStage2HActionSubmissionToken(
    d.submissionToken,
    "damage_writeoff",
    {
      warehouseId: d.warehouseId,
      companyProductId: d.companyProductId,
      quantity,
      reason: d.reason,
      notes: d.notes,
      serialNumbers: d.serialNumbers ?? null,
      referenceType,
      referenceId,
    }
  );

  const { data: rpcRaw, error: rpcError } = await callMigration0021Rpc(
    ctx.supabase,
    "write_off_damaged_inventory_atomic",
    {
      p_company_id: ctx.authContext.companyId,
      p_warehouse_id: d.warehouseId,
      p_company_product_id: d.companyProductId,
      p_quantity: quantity,
      p_reason: d.reason,
      p_notes: d.notes,
      p_serial_numbers: d.serialNumbers ?? null,
      p_reference_type: referenceType,
      p_reference_id: referenceId,
      p_submission_token: submissionToken,
    }
  );

  if (rpcError) {
    return mapStage2HDbErrorResult(rpcError);
  }

  const data = parseWriteOffDamagedInventoryRpcResponse(rpcRaw);
  if (!data) {
    revalidateDamagePaths();
    return {
      status: "error",
      errorCode: "unexpected",
      isMigrationPending: false,
      message:
        "Damaged stock write-off completed with an unexpected response shape. Refresh and verify damaged stock and valuation before retrying.",
    };
  }

  revalidateDamagePaths();

  return {
    status: "ok",
    data,
    alreadyApplied: data.alreadyApplied,
    message: data.alreadyApplied
      ? `Damage write-off (${data.quantity}) was already recorded for this submission.`
      : `Wrote off ${data.quantity} damaged unit${data.quantity === 1 ? "" : "s"}.`,
  };
}
