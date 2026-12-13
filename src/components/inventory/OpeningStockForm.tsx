"use client";

import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  recordOpeningStockAction,
  type OpeningStockActionData,
} from "@/lib/inventory/actions";
import {
  formatInventoryCurrency,
  formatInventoryQuantity,
  formatInventoryUnitCost,
} from "@/lib/inventory/presentation";
import type {
  OpeningStockEligibilityResult,
  StockOperationsContextResult,
} from "@/lib/inventory/queries";
import {
  canDisplayValuationUi,
  evaluateOpeningStockEligibility,
  executeStockOperationWithLifecycle,
  parseSerialNumbersText,
  resolveSelectedStockContext,
  validateOpeningStockForm,
  type OpeningStockEligibilityFetchState,
} from "@/lib/inventory/stockOperationsUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { formatUnitLabel } from "@/schemas/products";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface OpeningStockFormProps {
  context: StockOperationsContextResult;
  initialWarehouseId: string;
  initialProductId: string;
  onSwitchToPositiveAdjustment: (
    warehouseId: string,
    companyProductId: string
  ) => void;
  onSuccess: () => void;
}

export function OpeningStockForm({
  context,
  initialWarehouseId,
  initialProductId,
  onSwitchToPositiveAdjustment,
  onSuccess,
}: OpeningStockFormProps) {
  const [warehouseId, setWarehouseId] = useState(initialWarehouseId);
  const [companyProductId, setCompanyProductId] = useState(initialProductId);
  const [quantityText, setQuantityText] = useState("");
  const [unitCostInrText, setUnitCostInrText] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [serialsText, setSerialsText] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: OpeningStockActionData;
  } | null>(null);

  const [eligibilityFetchState, setEligibilityFetchState] =
    useState<OpeningStockEligibilityFetchState>({
      phase: "idle",
      warehouseId: "",
      companyProductId: "",
      result: null,
      fetchError: null,
    });

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);
  const eligibilitySeqRef = useRef(0);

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

  useEffect(() => {
    if (!UUID_REGEX.test(warehouseId) || !UUID_REGEX.test(companyProductId)) {
      return;
    }

    const reqSeq = ++eligibilitySeqRef.current;
    const controller = new AbortController();

    async function loadEligibility() {
      setEligibilityFetchState({
        phase: "loading",
        warehouseId,
        companyProductId,
        result: null,
        fetchError: null,
      });

      try {
        const params = new URLSearchParams({
          warehouseId,
          companyProductId,
        });
        const response = await fetch(
          `/api/inventory/opening-stock-eligibility?${params.toString()}`,
          {
            method: "GET",
            cache: "no-store",
            signal: controller.signal,
          }
        );

        if (reqSeq !== eligibilitySeqRef.current) {
          return;
        }

        if (!response.ok) {
          let errMsg = "Could not verify opening-stock eligibility.";
          try {
            const errJson = (await response.json()) as { error?: string };
            if (errJson?.error) {
              errMsg = errJson.error;
            }
          } catch {
            // Keep safe default message
          }
          setEligibilityFetchState({
            phase: "resolved",
            warehouseId,
            companyProductId,
            result: null,
            fetchError: errMsg,
          });
          return;
        }

        const data = (await response.json()) as OpeningStockEligibilityResult;
        if (reqSeq !== eligibilitySeqRef.current) {
          return;
        }

        setEligibilityFetchState({
          phase: "resolved",
          warehouseId,
          companyProductId,
          result: data,
          fetchError: null,
        });
      } catch (err) {
        if (
          controller.signal.aborted ||
          reqSeq !== eligibilitySeqRef.current
        ) {
          return;
        }
        setEligibilityFetchState({
          phase: "resolved",
          warehouseId,
          companyProductId,
          result: null,
          fetchError:
            err instanceof Error && err.message
              ? "Unable to reach the server for eligibility verification."
              : "Eligibility verification failed.",
        });
      }
    }

    void loadEligibility();

    return () => {
      controller.abort();
    };
  }, [warehouseId, companyProductId]);

  const evaluatedEligibility = evaluateOpeningStockEligibility(
    eligibilityFetchState,
    warehouseId,
    companyProductId
  );

  function handleSelectionChange(nextWarehouseId: string, nextProductId: string) {
    setWarehouseId(nextWarehouseId);
    setCompanyProductId(nextProductId);
    setSerialsText("");
    setFieldErrors({});
    setFeedback(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (inFlightRef.current || !evaluatedEligibility.canSubmit) {
      return;
    }

    const validation = validateOpeningStockForm({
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
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Check opening stock details",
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
        actionName: "opening_stock",
        payloadBody: validation.data,
        invokeAction: recordOpeningStockAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network issue while recording opening stock",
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
            : "Could not record opening stock",
          message: res.message,
        });
        return;
      }

      setQuantityText("");
      setUnitCostInrText("");
      setReason("");
      setNotes("");
      setSerialsText("");
      setFeedback({
        tone: "success",
        title: res.alreadyApplied ? "Already recorded" : "Opening stock recorded",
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
      id="stock-op-panel-opening_stock"
      role="tabpanel"
      aria-labelledby="stock-op-tab-opening_stock"
      onSubmit={(e) => void handleSubmit(e)}
      className="space-y-4"
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="opening-warehouse"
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
          id="opening-product"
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
              {prod.isSerialTracked ? " · Serial-tracked" : ""}
              {prod.isArchived ? " [Archived]" : ""}
            </option>
          ))}
        </Select>
      </div>

      {/* Explicit three-state advisory eligibility banner */}
      {evaluatedEligibility.state === "loading" ? (
        <Alert tone="info" title={evaluatedEligibility.headline}>
          Verifying warehouse balance and prior movement history on the server.
        </Alert>
      ) : evaluatedEligibility.state === "eligible" ? (
        <Alert tone="success" title={evaluatedEligibility.headline}>
          {evaluatedEligibility.detail}
        </Alert>
      ) : evaluatedEligibility.state === "ineligible" ? (
        <Alert tone="warning" title={evaluatedEligibility.headline}>
          <p>{evaluatedEligibility.detail}</p>
          {evaluatedEligibility.suggestPositiveAdjustment ? (
            <div className="mt-2.5">
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  onSwitchToPositiveAdjustment(warehouseId, companyProductId)
                }
              >
                Use Positive Stock Adjustment Instead
              </Button>
            </div>
          ) : null}
        </Alert>
      ) : evaluatedEligibility.state === "unknown" ? (
        <Alert
          tone={evaluatedEligibility.migrationPending ? "error" : "warning"}
          title={evaluatedEligibility.headline}
        >
          {evaluatedEligibility.detail}
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="opening-quantity"
          label={`Initial quantity (${unitLabel})`}
          type="text"
          inputMode={isSerialTracked ? "numeric" : "decimal"}
          value={quantityText}
          disabled={isSubmitting || !evaluatedEligibility.canSubmit}
          placeholder={isSerialTracked ? "Whole number (e.g. 5)" : "e.g. 10"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        {canViewValuation ? (
          <Input
            id="opening-unit-cost"
            label="Opening unit cost (INR)"
            type="text"
            inputMode="decimal"
            value={unitCostInrText}
            disabled={isSubmitting || !evaluatedEligibility.canSubmit}
            placeholder="Enter explicit INR unit cost"
            error={fieldErrors.unitCostInr}
            onChange={(e) => setUnitCostInrText(e.target.value)}
          />
        ) : (
          <Alert tone="info" title="Valuation permission required">
            Recording opening stock valuation requires{" "}
            <code className="font-mono text-xs">inventory:read_valuation</code>.
          </Alert>
        )}
      </div>

      {isSerialTracked ? (
        <Textarea
          id="opening-serials"
          label="Serial numbers"
          hint={`${parsedSerials.length} entered`}
          rows={3}
          value={serialsText}
          disabled={isSubmitting || !evaluatedEligibility.canSubmit}
          placeholder="Enter one serial number per line or comma-separated (count must match initial quantity)"
          error={fieldErrors.serialNumbers}
          onChange={(e) => setSerialsText(e.target.value)}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="opening-reason"
          label="Reason (optional)"
          type="text"
          value={reason}
          disabled={isSubmitting || !evaluatedEligibility.canSubmit}
          maxLength={300}
          placeholder="Defaults to Opening stock balance if blank"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />

        <Input
          id="opening-notes"
          label="Notes (optional)"
          type="text"
          value={notes}
          disabled={isSubmitting || !evaluatedEligibility.canSubmit}
          maxLength={2000}
          placeholder="Reference physical count sheet or handover note"
          error={fieldErrors.notes}
          onChange={(e) => setNotes(e.target.value)}
        />
      </div>

      {feedback ? (
        <Alert tone={feedback.tone} title={feedback.title}>
          <p>{feedback.message}</p>
          {feedback.data ? (
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs tabular-nums">
              <span>
                Recorded:{" "}
                <strong>
                  {formatInventoryQuantity(
                    feedback.data.quantity,
                    selected.product?.unitOfMeasure
                  )}
                </strong>
              </span>
              {canViewValuation && feedback.data.unitCostInr !== null ? (
                <span>
                  Unit cost:{" "}
                  <strong>
                    {formatInventoryUnitCost(feedback.data.unitCostInr)}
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

      <div className="flex items-center justify-end">
        <Button
          type="submit"
          variant="primary"
          size="sm"
          disabled={
            !canViewValuation ||
            !warehouseId ||
            !companyProductId ||
            !evaluatedEligibility.canSubmit
          }
          isLoading={isSubmitting}
          loadingText="Recording opening stock..."
        >
          Record Opening Stock
        </Button>
      </div>
    </form>
  );
}
