"use client";

import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { setInventoryReorderLevelAction } from "@/lib/inventory/actions";
import { formatInventoryQuantity } from "@/lib/inventory/presentation";
import type { StockOperationsContextResult } from "@/lib/inventory/queries";
import {
  executeStockOperationWithLifecycle,
  resolveSelectedStockContext,
  validateReorderLevelForm,
} from "@/lib/inventory/stockOperationsUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { formatUnitLabel } from "@/schemas/products";

interface ReorderLevelFormProps {
  context: StockOperationsContextResult;
  initialWarehouseId: string;
  initialProductId: string;
  onSuccess: () => void;
}

export function ReorderLevelForm({
  context,
  initialWarehouseId,
  initialProductId,
  onSuccess,
}: ReorderLevelFormProps) {
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId);
  const [companyProductId, setCompanyProductId] = useState(initialProductId);

  const initialPair = resolveSelectedStockContext(
    context,
    initialWarehouseId,
    initialProductId
  );
  const [reorderLevelText, setReorderLevelText] = useState(
    initialPair.reorderLevel !== null ? String(initialPair.reorderLevel) : ""
  );
  const [reason, setReason] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

  const selected = resolveSelectedStockContext(
    context,
    warehouseId,
    companyProductId
  );
  const unitLabel = selected.product
    ? formatUnitLabel(selected.product.unitOfMeasure)
    : "units";

  function handleSelectionChange(nextWarehouseId: string, nextProductId: string) {
    setWarehouseId(nextWarehouseId);
    setCompanyProductId(nextProductId);
    const nextPair = resolveSelectedStockContext(
      context,
      nextWarehouseId,
      nextProductId
    );
    setReorderLevelText(
      nextPair.reorderLevel !== null ? String(nextPair.reorderLevel) : ""
    );
    setFieldErrors({});
    setFeedback(null);
  }

  async function runSubmission(overrideReorderText?: string) {
    if (inFlightRef.current) {
      return;
    }

    const effectiveReorderText =
      overrideReorderText !== undefined ? overrideReorderText : reorderLevelText;
    const validation = validateReorderLevelForm({
      warehouseId,
      companyProductId,
      reorderLevelText: effectiveReorderText,
      reason,
    });

    if (!validation.ok) {
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Check reorder threshold details",
        message: validation.message,
      });
      return;
    }

    setFieldErrors({});
    setFeedback(null);
    setIsSubmitting(true);

    try {
      const outcome = await executeStockOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "set_reorder_level",
        payloadBody: validation.data,
        invokeAction: setInventoryReorderLevelAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network issue while updating reorder threshold",
          message: outcome.networkError,
        });
        return;
      }

      const res = outcome.result;
      if (res.status === "validation_error") {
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
            : "Could not update reorder threshold",
          message: res.message,
        });
        return;
      }

      setReorderLevelText(
        res.data.newReorderLevel !== null ? String(res.data.newReorderLevel) : ""
      );
      setReason("");
      setFeedback({
        tone: "success",
        title: res.alreadyApplied ? "Already recorded" : "Reorder threshold saved",
        message: `${res.message}${
          selected.product && selected.warehouse
            ? ` (${selected.product.name} at ${selected.warehouse.name})`
            : ""
        }`,
      });
      onSuccess();
    } finally {
      setIsSubmitting(false);
    }
  }

  const isPairInactiveOrArchived = Boolean(
    (selected.warehouse && !selected.warehouse.isActive) ||
      selected.product?.isArchived
  );

  return (
    <form
      id="stock-op-panel-set_reorder_level"
      role="tabpanel"
      aria-labelledby="stock-op-tab-set_reorder_level"
      onSubmit={(e) => {
        e.preventDefault();
        void runSubmission();
      }}
      className="space-y-4"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="reorder-warehouse"
          label="Warehouse"
          value={warehouseId}
          disabled={isSubmitting}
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
          id="reorder-product"
          label="Product"
          value={companyProductId}
          disabled={isSubmitting}
          error={fieldErrors.companyProductId}
          onChange={(e) => handleSelectionChange(warehouseId, e.target.value)}
        >
          <option value="">Select product...</option>
          {context.products.map((prod) => (
            <option key={prod.id} value={prod.id}>
              {prod.name}
              {prod.sku ? ` (${prod.sku})` : ""}
              {prod.isArchived ? " [Archived]" : ""}
            </option>
          ))}
        </Select>
      </div>

      {selected.warehouse && selected.product ? (
        <div className="grid grid-cols-2 gap-3 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs sm:grid-cols-4">
          <div>
            <p className="text-[#6B706B]">Current Threshold</p>
            <p className="mt-0.5 font-semibold text-[#1A1D1B] tabular-nums">
              {selected.reorderLevel !== null
                ? formatInventoryQuantity(
                    selected.reorderLevel,
                    selected.product.unitOfMeasure
                  )
                : "Not set"}
            </p>
          </div>
          <div>
            <p className="text-[#6B706B]">On Hand</p>
            <p className="mt-0.5 font-semibold text-[#1A1D1B] tabular-nums">
              {formatInventoryQuantity(
                selected.onHandQty,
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
          <div>
            <p className="text-[#6B706B]">Balance Status</p>
            <p className="mt-0.5 font-semibold text-[#1A1D1B]">
              {selected.hasBalanceRecord ? "Tracked" : "Unstocked pair"}
            </p>
          </div>
        </div>
      ) : null}

      {isPairInactiveOrArchived ? (
        <Alert tone="warning" title="Inactive or archived selection">
          Positive reorder thresholds require an active warehouse and active
          product. Clearing an existing threshold remains permitted.
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="reorder-threshold"
          label={`Reorder threshold (${unitLabel})`}
          type="text"
          inputMode="decimal"
          value={reorderLevelText}
          disabled={isSubmitting}
          hint="Leave blank to clear"
          placeholder="e.g. 10 (or leave blank to clear)"
          error={fieldErrors.reorderLevel}
          onChange={(e) => {
            setReorderLevelText(e.target.value);
            if (fieldErrors.reorderLevel) {
              setFieldErrors((prev) => ({ ...prev, reorderLevel: "" }));
            }
          }}
        />

        <Input
          id="reorder-reason"
          label="Reason (optional)"
          type="text"
          value={reason}
          disabled={isSubmitting}
          maxLength={300}
          placeholder="e.g. Q4 installation pipeline safety stock"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      {feedback ? (
        <Alert tone={feedback.tone} title={feedback.title}>
          {feedback.message}
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {selected.reorderLevel !== null ? (
          <Button
            variant="outline"
            size="sm"
            disabled={isSubmitting || !warehouseId || !companyProductId}
            onClick={() => {
              setReorderLevelText("");
              void runSubmission("");
            }}
          >
            Clear Threshold
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={!warehouseId || !companyProductId}
          isLoading={isSubmitting}
          loadingText="Saving threshold..."
        >
          {reorderLevelText.trim() === ""
            ? "Save Cleared Threshold"
            : "Save Reorder Threshold"}
        </Button>
      </div>
    </form>
  );
}
