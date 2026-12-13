"use client";

import { useRef, useState } from "react";
import { StockOperationConfirmation } from "@/components/inventory/StockOperationConfirmation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  recordPositiveStockAdjustmentAction,
  type PositiveStockAdjustmentActionData,
} from "@/lib/inventory/actions";
import {
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
} from "@/lib/inventory/presentation";
import type { StockOperationsContextResult } from "@/lib/inventory/queries";
import {
  canDisplayValuationUi,
  executeStockOperationWithLifecycle,
  parseSerialNumbersText,
  resolveSelectedStockContext,
  validatePositiveAdjustmentForm,
  type ValidatedPositiveAdjustmentPayload,
} from "@/lib/inventory/stockOperationsUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { formatUnitLabel } from "@/schemas/products";

interface PositiveStockAdjustmentFormProps {
  context: StockOperationsContextResult;
  initialWarehouseId: string;
  initialProductId: string;
  onSuccess: () => void;
}

export function PositiveStockAdjustmentForm({
  context,
  initialWarehouseId,
  initialProductId,
  onSuccess,
}: PositiveStockAdjustmentFormProps) {
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId);
  const [companyProductId, setCompanyProductId] = useState(initialProductId);
  const [quantityText, setQuantityText] = useState("");
  const [unitCostInrText, setUnitCostInrText] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [serialsText, setSerialsText] = useState("");
  const [pendingConfirmation, setPendingConfirmation] =
    useState<ValidatedPositiveAdjustmentPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: PositiveStockAdjustmentActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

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
  const parsedSerials = parseSerialNumbersText(serialsText);

  function handleSelectionChange(nextWarehouseId: string, nextProductId: string) {
    setWarehouseId(nextWarehouseId);
    setCompanyProductId(nextProductId);
    setSerialsText("");
    setPendingConfirmation(null);
    setFieldErrors({});
    setFeedback(null);
  }

  function handlePrepareReview(e: React.FormEvent) {
    e.preventDefault();
    const validation = validatePositiveAdjustmentForm({
      warehouseId,
      companyProductId,
      quantityText,
      unitCostInrText,
      reason,
      notes,
      serialsText,
      isSerialTracked,
    });

    if (!validation.ok) {
      setPendingConfirmation(null);
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Check positive adjustment details",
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
        actionName: "stock_adjustment_in",
        payloadBody: pendingConfirmation,
        invokeAction: recordPositiveStockAdjustmentAction,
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
            : "Could not record positive adjustment",
          message: res.message,
        });
        return;
      }

      setPendingConfirmation(null);
      setQuantityText("");
      setUnitCostInrText("");
      setReason("");
      setNotes("");
      setSerialsText("");
      setFeedback({
        tone: "success",
        title: res.alreadyApplied
          ? "Already recorded"
          : "Positive stock adjustment recorded",
        message: res.message,
        data: res.data,
      });
      onSuccess();
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form
      id="stock-op-panel-stock_adjustment_in"
      role="tabpanel"
      aria-labelledby="stock-op-tab-stock_adjustment_in"
      onSubmit={handlePrepareReview}
      className="space-y-4"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="adj-in-warehouse"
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
          id="adj-in-product"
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

      {selected.warehouse && selected.product ? (
        <div className="grid grid-cols-3 gap-3 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs">
          <div>
            <p className="text-[#6B706B]">Current On Hand</p>
            <p className="mt-0.5 font-semibold text-[#1A1D1B] tabular-nums">
              {formatInventoryQuantity(
                selected.onHandQty,
                selected.product.unitOfMeasure
              )}
            </p>
          </div>
          <div>
            <p className="text-[#6B706B]">Reserved</p>
            <p className="mt-0.5 font-semibold text-[#353A36] tabular-nums">
              {formatInventoryQuantity(
                selected.reservedQty,
                selected.product.unitOfMeasure
              )}
            </p>
          </div>
          <div>
            <p className="text-[#6B706B]">Available</p>
            <p className="mt-0.5 font-semibold text-[#164E33] tabular-nums">
              {formatInventoryQuantity(
                selected.availableQty,
                selected.product.unitOfMeasure
              )}
            </p>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="adj-in-quantity"
          label={`Quantity to add (${unitLabel})`}
          type="text"
          inputMode={isSerialTracked ? "numeric" : "decimal"}
          value={quantityText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          placeholder={isSerialTracked ? "Whole number (e.g. 4)" : "e.g. 5"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        {canViewValuation ? (
          <Input
            id="adj-in-unit-cost"
            label="Unit cost (INR)"
            type="text"
            inputMode="decimal"
            value={unitCostInrText}
            disabled={isSubmitting || Boolean(pendingConfirmation)}
            placeholder="Enter explicit INR unit cost"
            error={fieldErrors.unitCostInr}
            onChange={(e) => setUnitCostInrText(e.target.value)}
          />
        ) : (
          <Alert tone="info" title="Valuation permission required">
            Positive stock adjustments require{" "}
            <code className="font-mono text-xs">inventory:read_valuation</code>.
          </Alert>
        )}
      </div>

      {isSerialTracked ? (
        <Textarea
          id="adj-in-serials"
          label="Serial numbers to add"
          hint={`${parsedSerials.length} entered`}
          rows={3}
          value={serialsText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          placeholder="Enter one serial number per line or comma-separated"
          error={fieldErrors.serialNumbers}
          onChange={(e) => setSerialsText(e.target.value)}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="adj-in-reason"
          label="Adjustment reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. Physical cycle count surplus"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />

        <Textarea
          id="adj-in-notes"
          label="Audit notes"
          rows={2}
          value={notes}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={2000}
          placeholder="Document count sheet reference, bay location, and verification details"
          error={fieldErrors.notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>

      {pendingConfirmation ? (
        <StockOperationConfirmation
          tone="warning"
          title="Review positive stock adjustment before posting"
          description="Confirm the warehouse, product, quantity, and unit cost below. Posting updates inventory valuation and writes an immutable movement entry."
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
              label: "Quantity to Add",
              value: formatInventoryQuantity(
                pendingConfirmation.quantity,
                selected.product?.unitOfMeasure
              ),
            },
            ...(canViewValuation
              ? [
                  {
                    label: "Unit Cost (INR)",
                    value: formatInventoryUnitCost(
                      pendingConfirmation.unitCostInr
                    ),
                  },
                ]
              : []),
            {
              label: "Reason",
              value: pendingConfirmation.reason,
            },
            ...(pendingConfirmation.serialNumbers &&
            pendingConfirmation.serialNumbers.length > 0
              ? [
                  {
                    label: "Serial Numbers",
                    value: `${pendingConfirmation.serialNumbers.length} serials`,
                  },
                ]
              : []),
          ]}
          confirmLabel="Confirm & Add Stock"
          loadingText="Recording adjustment..."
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
                New on-hand:{" "}
                <strong>
                  {formatInventoryQuantity(
                    feedback.data.qtyAfter,
                    selected.product?.unitOfMeasure
                  )}
                </strong>
              </span>
              {canViewValuation && feedback.data.avgUnitCostAfterInr !== null ? (
                <span>
                  Updated WAC:{" "}
                  <strong>
                    {formatInventoryUnitCost(feedback.data.avgUnitCostAfterInr)}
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
            variant="primary"
            size="sm"
            disabled={!canViewValuation || !warehouseId || !companyProductId}
          >
            Review Positive Adjustment
          </Button>
        </div>
      ) : null}
    </form>
  );
}
