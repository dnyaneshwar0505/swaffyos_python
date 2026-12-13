"use client";

import { useRouter } from "next/navigation";
import { useCallback, useRef, useState } from "react";
import type { z } from "zod";
import {
  DamageSerialSelector,
  formatDamageInventoryQuantity,
  formatDamageProductUnitLabel,
  formatDamageZodIssues,
  validateDamageQuantityAndSerials,
  type DamageFormValidationResult,
  type DamageSerialPickerSummary,
} from "@/components/inventory/damage/DamageSerialSelector";
import { StockOperationConfirmation } from "@/components/inventory/StockOperationConfirmation";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import {
  requestDamageRecoveryReviewAction,
  type RequestDamageRecoveryReviewActionData,
} from "@/lib/inventory/damageActions";
import type { DamageOperationContextResult } from "@/lib/inventory/damageQueries";
import {
  executeDamageOperationWithLifecycle,
  getAvailableDamageBalanceActions,
} from "@/lib/inventory/damageUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { requestDamageRecoveryReviewSchema } from "@/schemas/inventory";

export type ValidatedRequestRecoveryReviewPayload = Omit<
  z.output<typeof requestDamageRecoveryReviewSchema>,
  "submissionToken"
>;

export function validateRequestRecoveryReviewFormInput(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  reason: string;
  notes: string;
  selectedSerials: readonly string[];
  isSerialTracked: boolean;
  availableDamagedQty: number;
  unitLabel: string;
  warehouseIsActive: boolean;
  hasReservationOverflow: boolean;
  eligibleSerialCount: number | null;
  eligibleSerialNumbers?: readonly string[];
  serialsLoading: boolean;
  serialsLoadError: string | null;
}): DamageFormValidationResult<ValidatedRequestRecoveryReviewPayload> {
  if (!input.warehouseId) {
    return {
      ok: false,
      message: "Select an active warehouse.",
      fieldErrors: { warehouseId: "Warehouse is required." },
    };
  }
  if (!input.warehouseIsActive) {
    return {
      ok: false,
      message:
        "Recovery review requests can only be submitted for active warehouses.",
      fieldErrors: { warehouseId: "Select an active warehouse." },
    };
  }
  if (!input.companyProductId) {
    return {
      ok: false,
      message: "Select a company product.",
      fieldErrors: { companyProductId: "Product is required." },
    };
  }
  if (input.hasReservationOverflow) {
    return {
      ok: false,
      message:
        "Pending recovery reservations exceed total damaged stock. Resolve existing pending requests first.",
      fieldErrors: {
        quantity: "Damaged pool has a pending reservation overflow.",
      },
    };
  }

  const qtyAndSerials = validateDamageQuantityAndSerials({
    quantityText: input.quantityText,
    maxBalanceQty: input.availableDamagedQty,
    unitLabel: input.unitLabel,
    isSerialTracked: input.isSerialTracked,
    selectedSerials: input.selectedSerials,
    eligibleSerialCount: input.eligibleSerialCount,
    eligibleSerialNumbers: input.eligibleSerialNumbers,
    serialsLoading: input.serialsLoading,
    serialsLoadError: input.serialsLoadError,
    quantityLabel: "Requested recovery quantity",
  });
  if (!qtyAndSerials.ok) {
    return {
      ok: false,
      message: qtyAndSerials.message,
      fieldErrors: { [qtyAndSerials.field]: qtyAndSerials.message },
    };
  }

  const parsed = requestDamageRecoveryReviewSchema.safeParse({
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: qtyAndSerials.quantity,
    reason: input.reason,
    notes: input.notes,
    serialNumbers: qtyAndSerials.serialNumbers,
  });

  if (!parsed.success) {
    return {
      ok: false,
      ...formatDamageZodIssues(parsed.error.issues),
    };
  }

  return {
    ok: true,
    data: {
      warehouseId: parsed.data.warehouseId,
      companyProductId: parsed.data.companyProductId,
      quantity: parsed.data.quantity,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
      serialNumbers: input.isSerialTracked ? parsed.data.serialNumbers ?? [] : null,
    },
  };
}

export interface RequestRecoveryReviewFormProps {
  context: DamageOperationContextResult;
  initialWarehouseId?: string;
  initialProductId?: string;
  onSuccess?: (data: RequestDamageRecoveryReviewActionData) => void;
}

export function RequestRecoveryReviewForm({
  context,
  initialWarehouseId = "",
  initialProductId = "",
  onSuccess,
}: RequestRecoveryReviewFormProps) {
  const router = useRouter();
  const basePermissions = getAvailableDamageBalanceActions(context.capabilities);

  const activeWarehouses = context.data.warehouses.filter((w) => w.isActive);
  const eligibleDamagedPairs = context.data.damagedBalances.filter(
    (b) => b.warehouseIsActive && b.availableDamagedQty > 0
  );

  const defaultPair =
    eligibleDamagedPairs.find(
      (b) =>
        (!initialWarehouseId || b.warehouseId === initialWarehouseId) &&
        (!initialProductId || b.companyProductId === initialProductId)
    ) ?? eligibleDamagedPairs[0];

  const resolvedInitialWh =
    initialWarehouseId &&
    activeWarehouses.some((w) => w.id === initialWarehouseId)
      ? initialWarehouseId
      : (defaultPair?.warehouseId ?? activeWarehouses[0]?.id ?? "");

  const resolvedInitialProd =
    initialProductId &&
    context.data.products.some((p) => p.id === initialProductId)
      ? initialProductId
      : (defaultPair?.companyProductId ??
        context.data.products[0]?.id ??
        "");

  const [warehouseId, setWarehouseId] = useState(resolvedInitialWh);
  const [companyProductId, setCompanyProductId] = useState(resolvedInitialProd);
  const [quantityText, setQuantityText] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [selectedSerials, setSelectedSerials] = useState<string[]>([]);
  const [serialSummary, setSerialSummary] = useState<DamageSerialPickerSummary>({
    loading: false,
    errorMessage: null,
    schemaPending: false,
    totalCount: 0,
    eligibleCount: 0,
    eligibleSerialNumbers: [],
  });
  const [pendingConfirmation, setPendingConfirmation] =
    useState<ValidatedRequestRecoveryReviewPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: RequestDamageRecoveryReviewActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

  const handleSerialsStateChange = useCallback(
    (summary: DamageSerialPickerSummary) => {
      setSerialSummary(summary);
    },
    []
  );

  if (!basePermissions.canRequestRecoveryReview) {
    return (
      <Alert tone="info" title="Damage workflow permission required">
        Your workspace role does not include permission to request damage
        recovery reviews.
      </Alert>
    );
  }

  const selectedWarehouse =
    activeWarehouses.find((w) => w.id === warehouseId) ?? null;
  const selectedProduct =
    context.data.products.find((p) => p.id === companyProductId) ?? null;
  const selectedDamagedBalance =
    context.data.damagedBalances.find(
      (b) =>
        b.warehouseId === warehouseId && b.companyProductId === companyProductId
    ) ?? null;

  const damagedQty = selectedDamagedBalance?.damagedQty ?? 0;
  const pendingReservedQty =
    selectedDamagedBalance?.pendingRecoveryRequestedQty ?? 0;
  const availableDamagedQty = selectedDamagedBalance?.availableDamagedQty ?? 0;
  const hasReservationOverflow =
    selectedDamagedBalance?.hasReservationOverflow ?? false;
  const unitLabel = selectedProduct
    ? formatDamageProductUnitLabel(selectedProduct.unitOfMeasure)
    : "units";
  const isSerialTracked = Boolean(selectedProduct?.isSerialTracked);

  function handleSelectionChange(nextWarehouseId: string, nextProductId: string) {
    setWarehouseId(nextWarehouseId);
    setCompanyProductId(nextProductId);
    setSelectedSerials([]);
    setPendingConfirmation(null);
    setFieldErrors({});
    setFeedback(null);
  }

  function handlePrepareReview(e: React.FormEvent) {
    e.preventDefault();
    const validation = validateRequestRecoveryReviewFormInput({
      warehouseId,
      companyProductId,
      quantityText,
      reason,
      notes,
      selectedSerials,
      isSerialTracked,
      availableDamagedQty,
      unitLabel,
      warehouseIsActive: Boolean(selectedWarehouse?.isActive),
      hasReservationOverflow,
      eligibleSerialCount: isSerialTracked ? serialSummary.eligibleCount : null,
      eligibleSerialNumbers: isSerialTracked
        ? serialSummary.eligibleSerialNumbers
        : undefined,
      serialsLoading: serialSummary.loading,
      serialsLoadError: serialSummary.errorMessage,
    });

    if (!validation.ok) {
      setPendingConfirmation(null);
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Review recovery request details",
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
      const outcome = await executeDamageOperationWithLifecycle({
        tokenRef,
        inFlightRef,
        actionName: "damage_recovery_request",
        payloadBody: pendingConfirmation,
        invokeAction: requestDamageRecoveryReviewAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network error while submitting recovery request",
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
            : "Could not submit recovery review request",
          message: res.message,
        });
        if (res.errorCode === "conflict" || res.errorCode === "not_found") {
          router.refresh();
        }
        return;
      }

      setPendingConfirmation(null);
      setQuantityText("");
      setReason("");
      setNotes("");
      setSelectedSerials([]);
      setFieldErrors({});
      setFeedback({
        tone: "success",
        title: res.alreadyApplied
          ? "Request already submitted"
          : "Recovery review requested",
        message: res.message,
        data: res.data,
      });
      router.refresh();
      onSuccess?.(res.data);
    } finally {
      setIsSubmitting(false);
    }
  }

  const parsedTargetQty = Number(quantityText.trim());
  const requiredSerialCount =
    Number.isInteger(parsedTargetQty) && parsedTargetQty > 0
      ? parsedTargetQty
      : null;

  return (
    <form onSubmit={handlePrepareReview} className="space-y-4">
      {activeWarehouses.length === 0 ? (
        <Alert tone="info" title="No active warehouses available">
          Recovery review requests require an active warehouse.
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="request-recovery-warehouse"
          label="Active warehouse"
          value={warehouseId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.warehouseId}
          onChange={(e) =>
            handleSelectionChange(e.target.value, companyProductId)
          }
        >
          <option value="">Select warehouse...</option>
          {activeWarehouses.map((wh) => (
            <option key={wh.id} value={wh.id}>
              {wh.name}
              {wh.code ? ` (${wh.code})` : ""}
            </option>
          ))}
        </Select>

        <Select
          id="request-recovery-product"
          label="Product"
          value={companyProductId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.companyProductId}
          onChange={(e) => handleSelectionChange(warehouseId, e.target.value)}
        >
          <option value="">Select product...</option>
          {context.data.products.map((prod) => (
            <option key={prod.id} value={prod.id}>
              {prod.name}
              {prod.sku ? ` (${prod.sku})` : ""}
              {prod.isSerialTracked ? " · Serial-tracked" : ""}
              {prod.isArchived ? " [Archived]" : ""}
            </option>
          ))}
        </Select>
      </div>

      {selectedWarehouse && selectedProduct ? (
        <div className="space-y-2 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <p className="text-[#6B706B]">Total Damaged Stock</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                {formatDamageInventoryQuantity(
                  damagedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Pending Review (Reserved)</p>
              <p className="mt-0.5 text-sm font-semibold text-[#8A4B08] tabular-nums">
                {formatDamageInventoryQuantity(
                  pendingReservedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Available Damaged Stock</p>
              <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                {formatDamageInventoryQuantity(
                  availableDamagedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
              <p className="text-[11px] text-[#6B706B]">
                Unreserved pool eligible for review
              </p>
            </div>
          </div>
          {hasReservationOverflow ? (
            <Alert tone="error" title="Pending reservation overflow">
              Pending recovery reservations exceed total damaged quantity for this
              location. Cancel or resolve stale pending requests before creating
              another request.
            </Alert>
          ) : availableDamagedQty <= 0 ? (
            <p className="text-xs text-[#6B706B]">
              No unreserved damaged stock is available to request recovery in{" "}
              {selectedWarehouse.name}.
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="request-recovery-quantity"
          label={`Requested recovery quantity (${unitLabel})`}
          type="text"
          inputMode={isSerialTracked ? "numeric" : "decimal"}
          value={quantityText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          hint={
            selectedProduct
              ? `Max ${formatDamageInventoryQuantity(
                  availableDamagedQty,
                  selectedProduct.unitOfMeasure
                )}`
              : undefined
          }
          placeholder={isSerialTracked ? "Whole number (e.g. 2)" : "e.g. 2"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        <Input
          id="request-recovery-reason"
          label="Recovery request reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. OEM repair or warranty replacement approved"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <Textarea
        id="request-recovery-notes"
        label="Detailed inspection & recovery notes"
        rows={2}
        value={notes}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        maxLength={2000}
        placeholder="Document technician findings, service ticket, or OEM RMA reference for finance review"
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      <DamageSerialSelector
        mode="damaged"
        warehouseId={warehouseId}
        companyProductId={companyProductId}
        warehouseName={selectedWarehouse?.name}
        isSerialTracked={isSerialTracked}
        allowReservedSelection={false}
        selectedSerials={selectedSerials}
        onChangeSelectedSerials={(next) => {
          setSelectedSerials(next);
          if (fieldErrors.serialNumbers) {
            setFieldErrors((prev) => ({ ...prev, serialNumbers: "" }));
          }
        }}
        requiredQuantity={requiredSerialCount}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        error={fieldErrors.serialNumbers}
        onSerialsStateChange={handleSerialsStateChange}
      />

      {pendingConfirmation ? (
        <StockOperationConfirmation
          tone="warning"
          title="Confirm financial recovery review request"
          description="Submitting this request reserves the requested damaged units (and selected serials) until a finance or admin reviewer approves, rejects, or cancels the request."
          details={[
            {
              label: "Warehouse",
              value: selectedWarehouse?.name ?? pendingConfirmation.warehouseId,
            },
            {
              label: "Product",
              value:
                selectedProduct?.name ?? pendingConfirmation.companyProductId,
            },
            {
              label: "Requested Quantity",
              value: formatDamageInventoryQuantity(
                pendingConfirmation.quantity,
                selectedProduct?.unitOfMeasure
              ),
            },
            {
              label: "Unreserved Damaged After",
              value: formatDamageInventoryQuantity(
                Math.max(0, availableDamagedQty - pendingConfirmation.quantity),
                selectedProduct?.unitOfMeasure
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
                    label: "Reserved Serials",
                    value: pendingConfirmation.serialNumbers.join(", "),
                  },
                ]
              : []),
          ]}
          confirmLabel="Submit Recovery Request"
          loadingText="Submitting request..."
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
            <p className="mt-1.5 text-xs tabular-nums">
              Requested quantity:{" "}
              <strong>
                {formatDamageInventoryQuantity(
                  feedback.data.requestedQty,
                  selectedProduct?.unitOfMeasure
                )}
              </strong>{" "}
              · Status: Pending Review
            </p>
          ) : null}
        </Alert>
      ) : null}

      {!pendingConfirmation ? (
        <div className="flex items-center justify-end">
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={
              !selectedWarehouse ||
              !selectedProduct ||
              availableDamagedQty <= 0 ||
              hasReservationOverflow
            }
          >
            Review Recovery Request
          </Button>
        </div>
      ) : null}
    </form>
  );
}
