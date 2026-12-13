import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { revalidatePath } from "next/cache";
import type { z } from "zod";
import type { InventoryActionResult } from "@/lib/inventory/actions";
import {
  classifyInventoryDbError,
  type InventoryErrorCode,
} from "@/lib/inventory/errors";
import type { ExactNumericInrValue } from "@/lib/inventory/migration0021Types";
import type { InventoryCapabilities } from "@/lib/inventory/queries";
import { resolveTransferDamageCapabilities } from "@/lib/inventory/queryHelpers";
import { getActiveModuleContext } from "@/lib/leads/queries";
import type { Permission } from "@/lib/permissions";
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
import type { Database } from "@/types/database";

export const STAGE2H_REVALIDATE_PATHS = [
  "/workspace",
  "/inventory",
  "/inventory/warehouses",
  "/inventory/movements",
  "/inventory/transfers",
  "/inventory/damage",
] as const;

const MAX_SAFE_INR_2_DEC_NUMBER = 90_071_992_547_409.91; // Number.MAX_SAFE_INTEGER / 100
const MAX_SAFE_INR_4_DEC_NUMBER = 900_719_925_474.0991; // Number.MAX_SAFE_INTEGER / 10_000
const MAX_SAFE_INR_SCALED_DB = 9_999_999_999_999_999n; // numeric(16,2) & numeric(16,4) scaled ceiling
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AuthorizedInventoryActionContextResult =
  | {
      ok: true;
      authContext: WorkspaceAuthorizationContext;
      supabase: SupabaseClient<Database>;
      capabilities: InventoryCapabilities;
    }
  | {
      ok: false;
      result: {
        status: "error";
        errorCode: InventoryErrorCode;
        isMigrationPending: boolean;
        message: string;
      };
    };

/**
 * Resolves authenticated user, active workspace context, and ALL required
 * permissions purely from cookie-bound SSR auth (`createSupabaseServerClient`).
 * Never accepts client-supplied user ID, company ID, role, or auth context.
 */
export async function resolveAuthorizedStage2HActionContext(
  requiredPermissions: readonly Permission[],
  deniedMessage: string
): Promise<AuthorizedInventoryActionContextResult> {
  if (requiredPermissions.length === 0) {
    throw new Error("At least one required permission must be specified.");
  }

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

  const moduleCtx = await getActiveModuleContext(user);
  if (moduleCtx.status !== "ready") {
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

  const { authContext } = moduleCtx;

  try {
    for (const permission of requiredPermissions) {
      requireActiveWorkspacePermission(authContext, permission);
    }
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

  return {
    ok: true,
    authContext,
    supabase,
    capabilities: resolveTransferDamageCapabilities(authContext),
  };
}

export function buildZodActionValidationResult<TData>(
  issues: z.core.$ZodIssue[],
  fallbackMessage: string
): Extract<InventoryActionResult<TData>, { status: "validation_error" }> {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }

  return {
    status: "validation_error",
    message: issues[0]?.message ?? fallbackMessage,
    fieldErrors,
  };
}

export function mapStage2HDbErrorResult<TData>(dbError: {
  message?: string;
  code?: string;
}): Extract<InventoryActionResult<TData>, { status: "error" }> {
  const classified = classifyInventoryDbError(dbError.message, dbError.code);
  return {
    status: "error",
    errorCode: classified.code,
    isMigrationPending: classified.isMigrationPending,
    message: classified.message,
  };
}

/**
 * Resolves the idempotency submission token sent to Migration 0021 RPCs.
 *
 * Interactive UI callers supply a caller-managed `submissionToken` backed by
 * `StableSubmissionTokenState` (`resolveStableSubmissionToken` +
 * `buildSubmissionTokenSignature`): retain the same token across failed retries,
 * rotate whenever meaningful payload parameters change, and clear only after a
 * confirmed `status === "ok"` response. Programmatic callers omitting
 * `submissionToken` receive a deterministic-signature per-invocation UUID.
 */
export function resolveStage2HActionSubmissionToken(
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
 * Revalidates affected inventory routes after a committed RPC mutation.
 * Failures inside `revalidatePath` are intentionally swallowed so an already
 * committed database mutation never returns a false error to the caller.
 */
export function safeRevalidateStage2HInventoryPaths(
  paths: readonly string[] = STAGE2H_REVALIDATE_PATHS
): { failedPaths: string[] } {
  const failedPaths: string[] = [];
  for (const routePath of paths) {
    try {
      revalidatePath(routePath);
    } catch {
      failedPaths.push(routePath);
    }
  }
  return { failedPaths };
}

export function asRpcPayloadRecord(
  raw: unknown
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  return raw as Record<string, unknown>;
}

export function readRequiredRpcUuid(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return UUID_PATTERN.test(trimmed) ? trimmed : null;
}

export function readOptionalRpcUuid(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return readRequiredRpcUuid(value);
}

export function readRequiredRpcFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

/**
 * Reads an INR amount (`numeric(16,2)` or `numeric(16,4)`) from an RPC JSON
 * response without silently rounding or coercing high-value decimal strings above
 * `₹90,071,992,547,409.91` into unsafe IEEE-754 numbers.
 */
export function readExactRpcInrAmount(
  value: unknown,
  options: { maxDecimals?: 2 | 4; allowNegative?: boolean } = {}
): ExactNumericInrValue | null {
  const maxDecimals = options.maxDecimals ?? 2;
  const allowNegative = options.allowNegative ?? false;
  const maxSafeNumber =
    maxDecimals === 4 ? MAX_SAFE_INR_4_DEC_NUMBER : MAX_SAFE_INR_2_DEC_NUMBER;

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return null;
    }
    if (!allowNegative && value < 0) {
      return null;
    }
    if (Math.abs(value) > maxSafeNumber) {
      return null;
    }
    const factor = maxDecimals === 4 ? 10_000 : 100;
    const scaled = Math.round((value + Number.EPSILON) * factor);
    if (Math.abs(value * factor - scaled) >= 1e-5) {
      return null;
    }
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    return null;
  }
  const isNegative = match[1] === "-";
  if (isNegative && !allowNegative) {
    return null;
  }
  const intPart = match[2] ?? "0";
  const fracPart = match[3] ?? "";
  if (fracPart.length > maxDecimals) {
    return null;
  }

  const scaledUnits = BigInt(`${intPart}${fracPart.padEnd(maxDecimals, "0")}`);
  if (scaledUnits > MAX_SAFE_INR_SCALED_DB) {
    return null;
  }

  if (scaledUnits <= MAX_SAFE_INTEGER_BIGINT) {
    return (isNegative ? -1 : 1) * Number(trimmed.replace(/^[+-]/, ""));
  }

  // Preserve exact canonical decimal string when above MAX_SAFE_INTEGER scaled units
  const normalizedInt = intPart.replace(/^0+/, "") || "0";
  const signPrefix = isNegative && normalizedInt !== "0" ? "-" : "";
  return fracPart.length > 0
    ? `${signPrefix}${normalizedInt}.${fracPart}`
    : `${signPrefix}${normalizedInt}`;
}

export function projectFinanceGatedField<T>(
  capabilities: Pick<InventoryCapabilities, "canReadValuation">,
  readValue: () => T | null
): T | null {
  if (capabilities.canReadValuation !== true) {
    return null;
  }
  return readValue();
}
