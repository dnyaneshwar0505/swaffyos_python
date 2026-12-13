"use client";

import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import {
  formatInventoryQuantity,
  qtyToMilliUnits,
} from "@/lib/inventory/presentation";
import { formatUnitLabel, PRODUCT_UNITS } from "@/schemas/products";
import type { ProductUnitOfMeasure } from "@/types/database";

export function toProductUnitOfMeasure(
  unit: string | null | undefined
): ProductUnitOfMeasure | undefined {
  if (!unit) {
    return undefined;
  }
  return (PRODUCT_UNITS as readonly string[]).includes(unit)
    ? (unit as ProductUnitOfMeasure)
    : undefined;
}

export function formatDamageProductUnitLabel(
  unit: string | null | undefined
): string {
  const known = toProductUnitOfMeasure(unit);
  if (known) {
    return formatUnitLabel(known);
  }
  return unit && unit.trim() ? unit.trim() : "units";
}

export function formatDamageInventoryQuantity(
  quantity: number,
  unit: string | null | undefined
): string {
  const known = toProductUnitOfMeasure(unit);
  if (known) {
    return formatInventoryQuantity(quantity, known);
  }
  const base = formatInventoryQuantity(quantity);
  if (unit && unit.trim()) {
    return `${base} ${unit.trim()}`;
  }
  return base;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DamageSerialPickerMode = "usable" | "damaged";

export interface DamageSerialPickerItem {
  id: string;
  serialNumber: string;
  status: string;
  notes: string | null;
  isReservedByPendingRequest: boolean;
  pendingRequestId: string | null;
}

export interface DamageSerialPickerSummary {
  loading: boolean;
  errorMessage: string | null;
  schemaPending: boolean;
  totalCount: number;
  eligibleCount: number;
  eligibleSerialNumbers: string[];
}

export interface DamageSerialFetchOutcome {
  ok: boolean;
  schemaPending: boolean;
  errorMessage: string | null;
  items: DamageSerialPickerItem[];
}

export interface DamageZodIssueLike {
  path: PropertyKey[];
  message: string;
}

export type DamageFormValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; fieldErrors: Record<string, string> };

export function formatDamageZodIssues(
  issues: readonly DamageZodIssueLike[]
): { message: string; fieldErrors: Record<string, string> } {
  const fieldErrors: Record<string, string> = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join(".") || "form";
    if (!fieldErrors[key]) {
      fieldErrors[key] = issue.message;
    }
  }
  return {
    message: issues[0]?.message ?? "Review the highlighted fields and try again.",
    fieldErrors,
  };
}

export function dedupeSerialSelection(
  serials: readonly string[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of serials) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(trimmed);
  }
  return out;
}

export function filterSelectableSerialNumbers(
  items: readonly DamageSerialPickerItem[],
  allowReservedSelection = false
): string[] {
  return dedupeSerialSelection(
    items
      .filter((item) => allowReservedSelection || !item.isReservedByPendingRequest)
      .map((item) => item.serialNumber)
  );
}

export function toggleDamageSerialSelection(params: {
  currentSelected: readonly string[];
  serialNumber: string;
  items: readonly DamageSerialPickerItem[];
  allowReservedSelection?: boolean;
}): string[] {
  const target = params.serialNumber.trim();
  const targetLower = target.toLowerCase();
  const existing = dedupeSerialSelection(params.currentSelected);

  if (existing.some((s) => s.toLowerCase() === targetLower)) {
    return existing.filter((s) => s.toLowerCase() !== targetLower);
  }

  const matchedItem = params.items.find(
    (item) => item.serialNumber.trim().toLowerCase() === targetLower
  );
  if (!matchedItem) {
    return existing;
  }
  if (!params.allowReservedSelection && matchedItem.isReservedByPendingRequest) {
    return existing;
  }

  return [...existing, matchedItem.serialNumber];
}

export function validateDamageQuantityAndSerials(input: {
  quantityText: string;
  maxBalanceQty: number;
  unitLabel: string;
  isSerialTracked: boolean;
  selectedSerials: readonly string[];
  eligibleSerialCount: number | null;
  eligibleSerialNumbers?: readonly string[];
  serialsLoading: boolean;
  serialsLoadError: string | null;
  quantityLabel?: string;
}):
  | { ok: true; quantity: number; serialNumbers: string[] | null }
  | { ok: false; field: "quantity" | "serialNumbers"; message: string } {
  const qtyLabel = input.quantityLabel ?? "Quantity";
  const trimmedQty = input.quantityText.trim();
  if (!trimmedQty) {
    return { ok: false, field: "quantity", message: `${qtyLabel} is required.` };
  }

  if (!/^\d+(?:\.\d{1,3})?$/.test(trimmedQty)) {
    return {
      ok: false,
      field: "quantity",
      message: `${qtyLabel} must be a positive number with up to 3 decimal places.`,
    };
  }

  const parsedQty = Number(trimmedQty);
  if (!Number.isFinite(parsedQty) || parsedQty <= 0) {
    return {
      ok: false,
      field: "quantity",
      message: `${qtyLabel} must be greater than zero.`,
    };
  }

  let parsedMilli: bigint;
  let maxMilli: bigint;
  try {
    parsedMilli = qtyToMilliUnits(trimmedQty);
    maxMilli = qtyToMilliUnits(Math.max(0, input.maxBalanceQty));
  } catch {
    return {
      ok: false,
      field: "quantity",
      message: `${qtyLabel} exceeds supported precision limits.`,
    };
  }

  if (parsedMilli <= 0n) {
    return {
      ok: false,
      field: "quantity",
      message: `${qtyLabel} must be greater than zero.`,
    };
  }

  if (parsedMilli > maxMilli) {
    return {
      ok: false,
      field: "quantity",
      message: `${qtyLabel} cannot exceed eligible stock (${input.maxBalanceQty} ${input.unitLabel}).`,
    };
  }

  if (!input.isSerialTracked) {
    return {
      ok: true,
      quantity: parsedQty,
      serialNumbers: null,
    };
  }

  if (parsedMilli % 1000n !== 0n || !Number.isInteger(parsedQty)) {
    return {
      ok: false,
      field: "quantity",
      message: "Serial-tracked products require a whole-number quantity.",
    };
  }

  if (input.serialsLoading) {
    return {
      ok: false,
      field: "serialNumbers",
      message: "Wait for eligible serial numbers to finish loading before continuing.",
    };
  }

  if (input.serialsLoadError) {
    return {
      ok: false,
      field: "serialNumbers",
      message: "Retry loading eligible serial numbers before submitting.",
    };
  }

  if (input.eligibleSerialCount !== null) {
    if (input.eligibleSerialCount === 0) {
      return {
        ok: false,
        field: "serialNumbers",
        message: "No eligible serial numbers are available for this selection.",
      };
    }
    if (parsedQty > input.eligibleSerialCount) {
      return {
        ok: false,
        field: "quantity",
        message: `Only ${input.eligibleSerialCount} eligible serial ${
          input.eligibleSerialCount === 1 ? "number is" : "numbers are"
        } available; reduce quantity.`,
      };
    }
  }

  const deduped = dedupeSerialSelection(input.selectedSerials);
  if (input.eligibleSerialNumbers) {
    const allowedSet = new Set(
      input.eligibleSerialNumbers.map((sn) => sn.trim().toLowerCase())
    );
    const invalidSerial = deduped.find(
      (sn) => !allowedSet.has(sn.trim().toLowerCase())
    );
    if (invalidSerial) {
      return {
        ok: false,
        field: "serialNumbers",
        message: `Serial number ${invalidSerial} is no longer eligible or is reserved by a pending review.`,
      };
    }
  }

  if (deduped.length !== parsedQty) {
    return {
      ok: false,
      field: "serialNumbers",
      message: `Select exactly ${parsedQty} serial ${
        parsedQty === 1 ? "number" : "numbers"
      } to match the quantity (${deduped.length} selected).`,
    };
  }

  return {
    ok: true,
    quantity: parsedQty,
    serialNumbers: deduped,
  };
}

export async function fetchDamageSerialsForPicker(params: {
  mode: DamageSerialPickerMode;
  warehouseId: string;
  companyProductId: string;
  signal?: AbortSignal;
}): Promise<DamageSerialFetchOutcome> {
  if (
    !UUID_PATTERN.test(params.warehouseId) ||
    !UUID_PATTERN.test(params.companyProductId)
  ) {
    return {
      ok: false,
      schemaPending: false,
      errorMessage: "Select a valid warehouse and product.",
      items: [],
    };
  }

  const endpoint =
    params.mode === "usable"
      ? "/api/inventory/damage/usable-serials"
      : "/api/inventory/damage/damaged-serials";

  const query = new URLSearchParams({
    warehouseId: params.warehouseId,
    companyProductId: params.companyProductId,
  });

  const response = await fetch(`${endpoint}?${query.toString()}`, {
    method: "GET",
    cache: "no-store",
    signal: params.signal,
  });

  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }

  const record =
    typeof payload === "object" && payload !== null
      ? (payload as Record<string, unknown>)
      : null;

  if (!response.ok) {
    const schemaPending = Boolean(record?.schemaPending);
    const msg =
      typeof record?.error === "string" && record.error.trim()
        ? record.error.trim()
        : params.mode === "usable"
          ? "Could not load usable serial numbers."
          : "Could not load damaged serial numbers.";
    return {
      ok: false,
      schemaPending,
      errorMessage: msg,
      items: [],
    };
  }

  const rawItems = Array.isArray(record?.items) ? record.items : [];
  const items: DamageSerialPickerItem[] = [];
  for (const raw of rawItems) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.id !== "string" ||
      typeof entry.serialNumber !== "string" ||
      typeof entry.status !== "string"
    ) {
      continue;
    }
    items.push({
      id: entry.id,
      serialNumber: entry.serialNumber,
      status: entry.status,
      notes: typeof entry.notes === "string" ? entry.notes : null,
      isReservedByPendingRequest: entry.isReservedByPendingRequest === true,
      pendingRequestId:
        typeof entry.pendingRequestId === "string" ? entry.pendingRequestId : null,
    });
  }

  return {
    ok: true,
    schemaPending: Boolean(record?.schemaPending),
    errorMessage: null,
    items,
  };
}

export interface DamageSerialSelectorProps {
  mode: DamageSerialPickerMode;
  warehouseId: string;
  companyProductId: string;
  warehouseName?: string;
  isSerialTracked: boolean;
  selectedSerials: string[];
  onChangeSelectedSerials: (nextSerials: string[]) => void;
  requiredQuantity: number | null;
  disabled?: boolean;
  error?: string;
  allowReservedSelection?: boolean;
  onSerialsStateChange?: (summary: DamageSerialPickerSummary) => void;
}

export function DamageSerialSelector({
  mode,
  warehouseId,
  companyProductId,
  warehouseName,
  isSerialTracked,
  selectedSerials,
  onChangeSelectedSerials,
  requiredQuantity,
  disabled = false,
  error,
  allowReservedSelection = false,
  onSerialsStateChange,
}: DamageSerialSelectorProps) {
  const pairKey = `${mode}:${warehouseId}:${companyProductId}`;
  const [searchState, setSearchState] = useState<{
    pairKey: string;
    query: string;
  }>({ pairKey: "", query: "" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [fetchState, setFetchState] = useState<{
    pairKey: string;
    phase: "idle" | "loading" | "resolved";
    items: DamageSerialPickerItem[];
    schemaPending: boolean;
    errorMessage: string | null;
  }>({
    pairKey: "",
    phase: "idle",
    items: [],
    schemaPending: false,
    errorMessage: null,
  });

  const seqRef = useRef(0);
  const previousPairRef = useRef<string>("");
  const onChangeRef = useRef(onChangeSelectedSerials);
  const onSummaryRef = useRef(onSerialsStateChange);

  useEffect(() => {
    onChangeRef.current = onChangeSelectedSerials;
    onSummaryRef.current = onSerialsStateChange;
  }, [onChangeSelectedSerials, onSerialsStateChange]);

  const hasValidPair =
    isSerialTracked &&
    UUID_PATTERN.test(warehouseId) &&
    UUID_PATTERN.test(companyProductId);

  useEffect(() => {
    if (previousPairRef.current && previousPairRef.current !== pairKey) {
      onChangeRef.current([]);
    }
    previousPairRef.current = pairKey;
  }, [pairKey]);

  useEffect(() => {
    if (!hasValidPair) {
      seqRef.current += 1;
      onSummaryRef.current?.({
        loading: false,
        errorMessage: null,
        schemaPending: false,
        totalCount: 0,
        eligibleCount: 0,
        eligibleSerialNumbers: [],
      });
      return;
    }

    const reqSeq = ++seqRef.current;
    const controller = new AbortController();

    async function load() {
      setFetchState({
        pairKey,
        phase: "loading",
        items: [],
        schemaPending: false,
        errorMessage: null,
      });
      onSummaryRef.current?.({
        loading: true,
        errorMessage: null,
        schemaPending: false,
        totalCount: 0,
        eligibleCount: 0,
        eligibleSerialNumbers: [],
      });

      try {
        const outcome = await fetchDamageSerialsForPicker({
          mode,
          warehouseId,
          companyProductId,
          signal: controller.signal,
        });

        if (controller.signal.aborted || reqSeq !== seqRef.current) {
          return;
        }

        const eligibleList = outcome.ok
          ? filterSelectableSerialNumbers(outcome.items, allowReservedSelection)
          : [];

        setFetchState({
          pairKey,
          phase: "resolved",
          items: outcome.items,
          schemaPending: outcome.schemaPending,
          errorMessage: outcome.errorMessage,
        });
        onSummaryRef.current?.({
          loading: false,
          errorMessage: outcome.errorMessage,
          schemaPending: outcome.schemaPending,
          totalCount: outcome.items.length,
          eligibleCount: eligibleList.length,
          eligibleSerialNumbers: eligibleList,
        });
      } catch {
        if (controller.signal.aborted || reqSeq !== seqRef.current) {
          return;
        }
        const msg =
          mode === "usable"
            ? "Unable to reach the server to load usable serial numbers."
            : "Unable to reach the server to load damaged serial numbers.";
        setFetchState({
          pairKey,
          phase: "resolved",
          items: [],
          schemaPending: false,
          errorMessage: msg,
        });
        onSummaryRef.current?.({
          loading: false,
          errorMessage: msg,
          schemaPending: false,
          totalCount: 0,
          eligibleCount: 0,
          eligibleSerialNumbers: [],
        });
      }
    }

    void load();

    return () => {
      controller.abort();
    };
  }, [
    hasValidPair,
    pairKey,
    mode,
    warehouseId,
    companyProductId,
    allowReservedSelection,
    reloadNonce,
  ]);

  if (!hasValidPair) {
    return null;
  }

  const searchFilter = searchState.pairKey === pairKey ? searchState.query : "";
  const activeFetchState =
    fetchState.pairKey === pairKey
      ? fetchState
      : {
          pairKey,
          phase: "loading" as const,
          items: [] as DamageSerialPickerItem[],
          schemaPending: false,
          errorMessage: null,
        };

  const eligibleSerials = filterSelectableSerialNumbers(
    activeFetchState.items,
    allowReservedSelection
  );
  const reservedCount = activeFetchState.items.filter(
    (i) => i.isReservedByPendingRequest
  ).length;
  const normalizedFilter = searchFilter.trim().toLowerCase();
  const visibleItems = normalizedFilter
    ? activeFetchState.items.filter((item) =>
        item.serialNumber.toLowerCase().includes(normalizedFilter)
      )
    : activeFetchState.items;
  const dedupedSelected = dedupeSerialSelection(selectedSerials);
  const headingText =
    mode === "usable"
      ? "Select usable serial numbers to quarantine"
      : "Select unreserved damaged serial numbers";

  function handleToggle(serialNumber: string) {
    const next = toggleDamageSerialSelection({
      currentSelected: dedupedSelected,
      serialNumber,
      items: activeFetchState.items,
      allowReservedSelection,
    });
    onChangeSelectedSerials(next);
  }

  return (
    <div className="space-y-2.5 rounded-lg border border-[#E4E0D6] bg-white p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium text-[#1A1D1B]">{headingText}</p>
          <p className="text-xs text-[#6B706B] tabular-nums">
            Selected {dedupedSelected.length}
            {requiredQuantity !== null ? ` of ${requiredQuantity} required` : ""}
            {activeFetchState.phase === "resolved" &&
            !activeFetchState.errorMessage
              ? ` · ${eligibleSerials.length} eligible`
              : ""}
            {mode === "damaged" && reservedCount > 0
              ? ` · ${reservedCount} reserved in pending review`
              : ""}
          </p>
        </div>
        {activeFetchState.items.length > 6 ? (
          <input
            type="search"
            aria-label="Filter serial numbers"
            value={searchFilter}
            disabled={disabled}
            onChange={(e) =>
              setSearchState({ pairKey, query: e.target.value })
            }
            placeholder="Filter serials..."
            className="h-8 rounded-lg border border-[#D4CFC3] px-2.5 text-xs text-[#1A1D1B] placeholder:text-[#8C918C] focus:border-[#164E33] focus:outline-none"
          />
        ) : null}
      </div>

      {activeFetchState.phase === "loading" ? (
        <p className="text-xs text-[#6B706B]" role="status">
          Loading {mode === "usable" ? "usable" : "damaged"} serial numbers
          {warehouseName ? ` from ${warehouseName}` : ""}...
        </p>
      ) : activeFetchState.schemaPending ? (
        <Alert tone="info" title="Damage serial registry pending deployment">
          Apply Migrations 0018–0021 before selecting serial numbers for damage
          operations.
        </Alert>
      ) : activeFetchState.errorMessage ? (
        <Alert tone="error" title="Could not load serial numbers">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{activeFetchState.errorMessage}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => setReloadNonce((n) => n + 1)}
            >
              Retry
            </Button>
          </div>
        </Alert>
      ) : activeFetchState.items.length === 0 ? (
        <p className="text-xs text-[#6B706B]">
          No {mode === "usable" ? "available usable" : "damaged"} serial numbers
          found{warehouseName ? ` in ${warehouseName}` : ""}.
        </p>
      ) : (
        <>
          {mode === "damaged" && reservedCount > 0 && eligibleSerials.length === 0 ? (
            <Alert tone="warning" title="All damaged serials are currently reserved">
              Every damaged serial at this location is locked by an active pending
              recovery review request. Cancel or resolve that request before
              selecting those serials.
            </Alert>
          ) : null}

          {visibleItems.length === 0 ? (
            <p className="text-xs text-[#6B706B]">
              No serial numbers match &ldquo;{searchFilter.trim()}&rdquo;.
            </p>
          ) : (
            <div className="grid max-h-52 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
              {visibleItems.map((item) => {
                const isLockedReserved =
                  item.isReservedByPendingRequest && !allowReservedSelection;
                const checked = dedupedSelected.some(
                  (s) => s.toLowerCase() === item.serialNumber.trim().toLowerCase()
                );

                return (
                  <label
                    key={item.id}
                    title={
                      isLockedReserved
                        ? "Reserved by an active pending recovery review request"
                        : item.notes ?? undefined
                    }
                    className={
                      isLockedReserved
                        ? "flex cursor-not-allowed items-center justify-between gap-2 rounded-md border border-amber-300/80 bg-[#FEF6E6]/60 px-2.5 py-1.5 text-xs text-[#6B706B]"
                        : "flex cursor-pointer items-center justify-between gap-2 rounded-md border border-[#E4E0D6] px-2.5 py-1.5 text-xs text-[#1A1D1B] hover:bg-[#FAF9F5]"
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled || isLockedReserved}
                        aria-label={
                          isLockedReserved
                            ? `${item.serialNumber} (reserved by pending review)`
                            : item.serialNumber
                        }
                        onChange={() => handleToggle(item.serialNumber)}
                        className="h-3.5 w-3.5 shrink-0 accent-[#164E33] disabled:cursor-not-allowed"
                      />
                      <span className="truncate font-mono">{item.serialNumber}</span>
                    </span>
                    {isLockedReserved ? (
                      <span className="shrink-0 rounded border border-amber-300 bg-[#FEF6E6] px-1.5 py-0.5 text-[10px] font-medium text-[#8A4B08]">
                        Reserved
                      </span>
                    ) : (
                      <span className="shrink-0 text-[10px] uppercase tracking-wide text-[#6B706B]">
                        {item.status}
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          )}
        </>
      )}

      {error ? (
        <p role="alert" className="text-xs font-medium text-rose-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}
