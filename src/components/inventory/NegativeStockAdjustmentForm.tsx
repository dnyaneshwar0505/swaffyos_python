"use client";

import { useEffect, useRef, useState } from "react";
import { StockOperationConfirmation } from "@/components/inventory/StockOperationConfirmation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  recordNegativeStockAdjustmentAction,
  type NegativeStockAdjustmentActionData,
} from "@/lib/inventory/actions";
import {
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
} from "@/lib/inventory/presentation";
import type {
  StockOperationSerialListResult,
  StockOperationSerialOption,
  StockOperationsContextResult,
} from "@/lib/inventory/queries";
import {
  canDisplayValuationUi,
  executeStockOperationWithLifecycle,
  resolveSelectedStockContext,
  validateNegativeAdjustmentForm,
  type ValidatedNegativeAdjustmentPayload,
} from "@/lib/inventory/stockOperationsUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { formatUnitLabel } from "@/schemas/products";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface NegativeStockAdjustmentFormProps {
  context: StockOperationsContextResult;
  initialWarehouseId: string;
  initialProductId: string;
  onSuccess: () => void;
}

export function NegativeStockAdjustmentForm({
  context,
  initialWarehouseId,
  initialProductId,
  onSuccess,
}: NegativeStockAdjustmentFormProps) {
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId);
  const [companyProductId, setCompanyProductId] = useState(initialProductId);
  const [quantityText, setQuantityText] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [selectedSerials, setSelectedSerials] = useState<string[]>([]);
  const [serialFilter, setSerialFilter] = useState("");
  const [serialFetchState, setSerialFetchState] = useState<{
    phase: "idle" | "loading" | "resolved";
    serials: StockOperationSerialOption[];
    migrationPending: boolean;
    errorMessage: string | null;
  }>({
    phase: "idle",
    serials: [],
    migrationPending: false,
    errorMessage: null,
  });

  const [pendingConfirmation, setPendingConfirmation] =
    useState<ValidatedNegativeAdjustmentPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: NegativeStockAdjustmentActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);
  const serialSeqRef = useRef(0);

  const canViewValuation = canDisplayValuationUi(context.capabilities);
  const selected = resolveSelectedStockContext(
    context,
    warehouseId,
    companyProductId
  );
  const unitLabel = selected.product
    ? formatUnitLabel(selected.product.unitOfMeasure)
    : "units";
  const isSerialTracked = Boolean(selected.product?.isSerialTracked);

  useEffect(() => {
    if (
      !isSerialTracked ||
      !UUID_REGEX.test(warehouseId) ||
      !UUID_REGEX.test(companyProductId)
    ) {
      return;
    }

    const reqSeq = ++serialSeqRef.current;
    const controller = new AbortController();

    async function loadSerials() {
      setSerialFetchState({
        phase: "loading",
        serials: [],
        migrationPending: false,
        errorMessage: null,
      });

      try {
        const params = new URLSearchParams({
          warehouseId,
          companyProductId,
        });
        const response = await fetch(
          `/api/inventory/available-serials?${params.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          }
        );

        if (reqSeq !== serialSeqRef.current) {
          return;
        }

        if (!response.ok) {
          let errMsg = "Could not load available serial numbers.";
          try {
            const errJson = (await response.json()) as { error?: string };
            if (errJson?.error) {
              errMsg = errJson.error;
            }
          } catch {
            // Keep safe message
          }
          setSerialFetchState({
            phase: "resolved",
            serials: [],
            migrationPending: false,
            errorMessage: errMsg,
          });
          return;
        }

        const data = (await response.json()) as StockOperationSerialListResult;
        if (reqSeq !== serialSeqRef.current) {
          return;
        }

        setSerialFetchState({
          phase: "resolved",
          serials: data.serials ?? [],
          migrationPending: Boolean(data.migrationPending),
          errorMessage: data.errorMessage ?? null,
        });
      } catch (err) {
        if (controller.signal.aborted || reqSeq !== serialSeqRef.current) {
          return;
        }
        setSerialFetchState({
          phase: "resolved",
          serials: [],
          migrationPending: false,
          errorMessage:
            err instanceof Error && err.message
              ? "Unable to reach the server to load available serial numbers."
              : "Failed to load available serial numbers.",
        });
      }
    }

    void loadSerials();

    return () => {
      controller.abort();
    };
  }, [isSerialTracked, warehouseId, companyProductId]);

  function handleSelectionChange(nextWarehouseId: string, nextProductId: string) {
    setWarehouseId(nextWarehouseId);
    setCompanyProductId(nextProductId);
    setSelectedSerials([]);
    setSerialFilter("");
    setPendingConfirmation(null);
    setFieldErrors({});
    setFeedback(null);
  }

  function toggleSerial(serialNumber: string) {
    setSelectedSerials((prev) =>
      prev.includes(serialNumber)
        ? prev.filter((item) => item !== serialNumber)
        : [...prev, serialNumber]
    );
    if (fieldErrors.serialNumbers) {
      setFieldErrors((prev) => ({ ...prev, serialNumbers: "" }));
    }
  }

  function handlePrepareReview(e: React.FormEvent) {
    e.preventDefault();
    const validation = validateNegativeAdjustmentForm({
      warehouseId,
      companyProductId,
      quantityText,
      reason,
      notes,
      selectedSerials,
      isSerialTracked,
      availableQty: selected.availableQty,
      unitLabel,
    });

    if (!validation.ok) {
      setPendingConfirmation(null);
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Check negative adjustment details",
        message: validation.message,
      });
      return;
    }

    setFieldErrors({});
    setFeedback(null);
    setPendingConfirmation(validation.data);
  }

  async function handleConfirmSubmit() {
    if (!pendingConfirmation || inFlightRef.current) {
      return;
    }

    setIsSubmitting(true);
    setFeedback(null);

    try {
      const outcome = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "stock_adjustment_out",
        payloadBody: pendingConfirmation,
        invokeAction: recordNegativeStockAdjustmentAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network issue while recording adjustment",
          message: outcome.networkError,
        });
        return;
      }

      const res = outcome.result;
      if (res.status === "validation_error") {
        setPendingConfirmation(null);
        setFieldErrors(res.fieldErrors);
        setFeedback({
          tone: "error",
          title: "Validation failed",
          message: res.message,
        });
        return;
      }

      if (res.status === "error") {
        setFeedback({
          tone: "error",
          title: res.isMigrationPending
            ? "Database update pending"
            : "Could not record negative adjustment",
          message: res.message,
        });
        return;
      }

      setPendingConfirmation(null);
      setQuantityText("");
      setReason("");
      setNotes("");
      setSelectedSerials([]);
      setFeedback({
        tone: "success",
        title: res.alreadyApplied
          ? "Already recorded"
          : "Negative stock adjustment recorded",
        message: res.message,
        data: res.data,
      });
      onSuccess();
    } finally {
      setIsSubmitting(false);
    }
  }

  const normalizedSerialFilter = serialFilter.trim().toLowerCase();
  const visibleSerials = normalizedSerialFilter
    ? serialFetchState.serials.filter((s) =>
        s.serialNumber.toLowerCase().includes(normalizedSerialFilter)
      )
    : serialFetchState.serials;

  const parsedTargetQty = Number(quantityText.trim());
  const requiredSerialCount =
    Number.isInteger(parsedTargetQty) && parsedTargetQty > 0
      ? parsedTargetQty
      : null;

  return (
    <form
      id="stock-op-panel-stock_adjustment_out"
      role="tabpanel"
      aria-labelledby="stock-op-tab-stock_adjustment_out"
      onSubmit={handlePrepareReview}
      className="space-y-4"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="adj-out-warehouse"
          label="Warehouse"
          value={warehouseId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.warehouseId}
          onChange={(e) => handleSelectionChange(e.target.value, companyProductId)}
        >
          <option value="">Select warehouse...</option>
          {context.warehouses.map((wh) => (
            <option key={wh.id} value={wh.id}>
              {wh.name}
              {wh.code ? ` (${wh.code})` : ""}
              {!wh.isActive ? " [Inactive]" : ""}
            </option>
          ))}
        </Select>

        <Select
          id="adj-out-product"
          label="Product"
          value={companyProductId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.companyProductId}
          onChange={(e) => handleSelectionChange(warehouseId, e.target.value)}
        >
          <option value="">Select product...</option>
          {context.products.map((prod) => (
            <option key={prod.id} value={prod.id}>
              {prod.name}
              {prod.sku ? ` (${prod.sku})` : ""}
              {prod.isSerialTracked ? " · Serial-tracked" : ""}
              {prod.isArchived ? " [Archived]" : ""}
            </option>
          ))}
        </Select>
      </div>

      {/* Explicit On-Hand vs Reserved vs Available breakdown */}
      {selected.warehouse && selected.product ? (
        <div className="space-y-2 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <p className="text-[#6B706B]">On-Hand Quantity</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                {formatInventoryQuantity(
                  selected.onHandQty,
                  selected.product.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Reserved (Locked)</p>
              <p className="mt-0.5 text-sm font-semibold text-[#8A4B08] tabular-nums">
                {formatInventoryQuantity(
                  selected.reservedQty,
                  selected.product.unitOfMeasure
                )}
              </p>
              <p className="text-[11px] text-[#6B706B]">
                Cannot be adjusted out
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Available to Remove</p>
              <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                {formatInventoryQuantity(
                  selected.availableQty,
                  selected.product.unitOfMeasure
                )}
              </p>
              <p className="text-[11px] text-[#6B706B]">
                Maximum removable limit
              </p>
            </div>
          </div>
          {selected.hasReservationOverflow ? (
            <Alert tone="error" title="Reservation overflow detected">
              Reserved quantity exceeds on-hand stock for this balance. Resolve
              reservations before adjusting stock out.
            </Alert>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="adj-out-quantity"
          label={`Quantity to remove (${unitLabel})`}
          type="text"
          inputMode={isSerialTracked ? "numeric" : "decimal"}
          value={quantityText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          hint={
            selected.product
              ? `Max ${formatInventoryQuantity(
                  selected.availableQty,
                  selected.product.unitOfMeasure
                )}`
              : undefined
          }
          placeholder={isSerialTracked ? "Whole number (e.g. 2)" : "e.g. 2"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        <Input
          id="adj-out-reason"
          label="Adjustment reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. Physical count shrinkage"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <Textarea
        id="adj-out-notes"
        label="Audit notes"
        rows={2}
        value={notes}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        maxLength={2000}
        placeholder="Explain root cause, audit sign-off, and verification notes"
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      {isSerialTracked && selected.warehouse && selected.product ? (
        <div className="space-y-2.5 rounded-lg border border-[#E4E0D6] bg-white p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-sm font-medium text-[#1A1D1B]">
                Select available serial numbers
              </p>
              <p className="text-xs text-[#6B706B] tabular-nums">
                Selected {selectedSerials.length}
                {requiredSerialCount !== null
                  ? ` of ${requiredSerialCount} required`
                  : ""}
              </p>
            </div>
            {serialFetchState.serials.length > 6 ? (
              <input
                type="search"
                aria-label="Filter available serial numbers"
                value={serialFilter}
                disabled={isSubmitting || Boolean(pendingConfirmation)}
                onChange={(e) => setSerialFilter(e.target.value)}
                placeholder="Filter serials..."
                className="h-8 rounded-lg border border-[#D4CFC3] px-2.5 text-xs text-[#1A1D1B] placeholder:text-[#8C918C] focus:border-[#164E33] focus:outline-none"
              />
            ) : null}
          </div>

          {serialFetchState.phase === "loading" ? (
            <p className="text-xs text-[#6B706B]">
              Loading available serial numbers from this warehouse...
            </p>
          ) : serialFetchState.errorMessage ? (
            <Alert tone="error" title="Could not load available serials">
              {serialFetchState.errorMessage}
            </Alert>
          ) : serialFetchState.migrationPending ? (
            <Alert tone="info" title="Serial registry pending migration">
              Apply Migrations 0019–0020 to manage serial-tracked stock.
            </Alert>
          ) : visibleSerials.length === 0 ? (
            <p className="text-xs text-[#6B706B]">
              No available serial numbers found in {selected.warehouse.name}.
            </p>
          ) : (
            <div className="grid max-h-48 grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
              {visibleSerials.map((item) => {
                const checked = selectedSerials.includes(item.serialNumber);
                return (
                  <label
                    key={item.id}
                    className="flex cursor-pointer items-center gap-2 rounded-md border border-[#E4E0D6] px-2.5 py-1.5 text-xs text-[#1A1D1B] hover:bg-[#FAF9F5]"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={isSubmitting || Boolean(pendingConfirmation)}
                      onChange={() => toggleSerial(item.serialNumber)}
                      className="h-3.5 w-3.5 accent-[#164E33]"
                    />
                    <span className="truncate font-mono">
                      {item.serialNumber}
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          {fieldErrors.serialNumbers ? (
            <p className="text-xs font-medium text-rose-700">
              {fieldErrors.serialNumbers}
            </p>
          ) : null}
        </div>
      ) : null}

      {pendingConfirmation ? (
        <StockOperationConfirmation
          tone="destructive"
          title="Confirm permanent stock reduction"
          description="Removing stock is permanent and writes off inventory cost at the warehouse weighted average cost. Verify the product, warehouse, and quantity below."
          details={[
            {
              label: "Warehouse",
              value: selected.warehouse?.name ?? pendingConfirmation.warehouseId,
            },
            {
              label: "Product",
              value: selected.product?.name ?? pendingConfirmation.companyProductId,
            },
            {
              label: "Quantity to Remove",
              value: formatInventoryQuantity(
                pendingConfirmation.quantity,
                selected.product?.unitOfMeasure
              ),
            },
            {
              label: "Available After",
              value: formatInventoryQuantity(
                Math.max(0, selected.availableQty - pendingConfirmation.quantity),
                selected.product?.unitOfMeasure
              ),
            },
            {
              label: "Reason",
              value: pendingConfirmation.reason,
            },
            ...(pendingConfirmation.serialNumbers &&
            pendingConfirmation.serialNumbers.length > 0
              ? [
                  {
                    label: "Selected Serials",
                    value: pendingConfirmation.serialNumbers.join(", "),
                  },
                ]
              : []),
          ]}
          confirmLabel="Confirm & Remove Stock"
          loadingText="Removing stock..."
          isSubmitting={isSubmitting}
          onConfirm={() => void handleConfirmSubmit()}
          onCancel={() => {
            if (!isSubmitting) {
              setPendingConfirmation(null);
            }
          }}
        />
      ) : null}

      {feedback ? (
        <Alert tone={feedback.tone} title={feedback.title}>
          <p>{feedback.message}</p>
          {feedback.data ? (
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums">
              <span>
                Remaining on-hand:{" "}
                <strong>
                  {formatInventoryQuantity(
                    feedback.data.qtyAfter,
                    selected.product?.unitOfMeasure
                  )}
                </strong>
              </span>
              {canViewValuation &&
              feedback.data.writeoffExpenseInr !== null ? (
                <span>
                  Write-off expense:{" "}
                  <strong>
                    {formatInventoryCurrency(feedback.data.writeoffExpenseInr)}
                  </strong>
                </span>
              ) : null}
              {canViewValuation &&
              feedback.data.unitCostAppliedInr !== null ? (
                <span>
                  Applied WAC:{" "}
                  <strong>
                    {formatInventoryUnitCost(feedback.data.unitCostAppliedInr)}
                  </strong>
                </span>
              ) : null}
              {canViewValuation &&
              feedback.data.usableValueAfterInr !== null ? (
                <span>
                  Usable value after:{" "}
                  <strong>
                    {formatInventoryCurrency(feedback.data.usableValueAfterInr)}
                  </strong>
                </span>
              ) : null}
            </div>
          ) : null}
        </Alert>
      ) : null}

      {!pendingConfirmation ? (
        <div className="flex items-center justify-end">
          <Button
            type="submit"
            variant="destructive"
            size="sm"
            disabled={
              !warehouseId ||
              !companyProductId ||
              selected.availableQty <= 0 ||
              selected.hasReservationOverflow
            }
          >
            Review Negative Adjustment
          </Button>
        </div>
      ) : null}
    </form>
  );
}
