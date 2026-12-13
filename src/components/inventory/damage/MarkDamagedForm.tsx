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
  markInventoryDamagedAction,
  type MarkInventoryDamagedActionData,
} from "@/lib/inventory/damageActions";
import type { DamageOperationContextResult } from "@/lib/inventory/damageQueries";
import {
  executeDamageOperationWithLifecycle,
  getAvailableDamageBalanceActions,
} from "@/lib/inventory/damageUi";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { markInventoryDamagedSchema } from "@/schemas/inventory";

export type ValidatedMarkDamagedPayload = Omit<
  z.output<typeof markInventoryDamagedSchema>,
  "submissionToken"
>;

export function validateMarkDamagedFormInput(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  reason: string;
  notes: string;
  selectedSerials: readonly string[];
  isSerialTracked: boolean;
  availableUsableQty: number;
  unitLabel: string;
  warehouseIsActive: boolean;
  hasReservationOverflow: boolean;
  eligibleSerialCount: number | null;
  eligibleSerialNumbers?: readonly string[];
  serialsLoading: boolean;
  serialsLoadError: string | null;
}): DamageFormValidationResult<ValidatedMarkDamagedPayload> {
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
      message: "Usable stock cannot be marked damaged in an inactive warehouse.",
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
        "Reserved stock exceeds on-hand balance for this selection. Resolve reservations first.",
      fieldErrors: { quantity: "Usable balance has a reservation overflow." },
    };
  }

  const qtyAndSerials = validateDamageQuantityAndSerials({
    quantityText: input.quantityText,
    maxBalanceQty: input.availableUsableQty,
    unitLabel: input.unitLabel,
    isSerialTracked: input.isSerialTracked,
    selectedSerials: input.selectedSerials,
    eligibleSerialCount: input.eligibleSerialCount,
    eligibleSerialNumbers: input.eligibleSerialNumbers,
    serialsLoading: input.serialsLoading,
    serialsLoadError: input.serialsLoadError,
    quantityLabel: "Quarantine quantity",
  });
  if (!qtyAndSerials.ok) {
    return {
      ok: false,
      message: qtyAndSerials.message,
      fieldErrors: { [qtyAndSerials.field]: qtyAndSerials.message },
    };
  }

  const parsed = markInventoryDamagedSchema.safeParse({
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

export interface MarkDamagedFormProps {
  context: DamageOperationContextResult;
  initialWarehouseId?: string;
  initialProductId?: string;
  onSuccess?: (data: MarkInventoryDamagedActionData) => void;
}

export function MarkDamagedForm({
  context,
  initialWarehouseId = "",
  initialProductId = "",
  onSuccess,
}: MarkDamagedFormProps) {
  const router = useRouter();
  const basePermissions = getAvailableDamageBalanceActions(context.capabilities);

  const activeWarehouses = context.data.warehouses.filter((w) => w.isActive);
  const eligibleProducts = context.data.products.filter((p) => !p.isArchived);

  const resolvedInitialWh =
    initialWarehouseId &&
    activeWarehouses.some((w) => w.id === initialWarehouseId)
      ? initialWarehouseId
      : (activeWarehouses.find((w) => w.isDefault)?.id ??
        activeWarehouses[0]?.id ??
        "");

  const resolvedInitialProd =
    initialProductId && eligibleProducts.some((p) => p.id === initialProductId)
      ? initialProductId
      : (eligibleProducts[0]?.id ?? "");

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
    useState<ValidatedMarkDamagedPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: MarkInventoryDamagedActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

  const handleSerialsStateChange = useCallback(
    (summary: DamageSerialPickerSummary) => {
      setSerialSummary(summary);
    },
    []
  );

  if (!basePermissions.canMarkDamaged) {
    return (
      <Alert tone="info" title="Damage quarantine permission required">
        Your workspace role does not include permission to mark inventory as
        damaged.
      </Alert>
    );
  }

  const selectedWarehouse =
    activeWarehouses.find((w) => w.id === warehouseId) ?? null;
  const selectedProduct =
    eligibleProducts.find((p) => p.id === companyProductId) ?? null;
  const selectedBalance =
    context.data.usableBalances.find(
      (b) =>
        b.warehouseId === warehouseId && b.companyProductId === companyProductId
    ) ?? null;

  const availableQty = selectedBalance?.availableQty ?? 0;
  const onHandQty = selectedBalance?.onHandQty ?? 0;
  const reservedQty = selectedBalance?.reservedQty ?? 0;
  const damagedQty = selectedBalance?.damagedQty ?? 0;
  const hasReservationOverflow = selectedBalance?.hasReservationOverflow ?? false;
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
    const validation = validateMarkDamagedFormInput({
      warehouseId,
      companyProductId,
      quantityText,
      reason,
      notes,
      selectedSerials,
      isSerialTracked,
      availableUsableQty: availableQty,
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
        title: "Review damage quarantine details",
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
        actionName: "damage_mark",
        payloadBody: pendingConfirmation,
        invokeAction: markInventoryDamagedAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network error while marking stock damaged",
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
            : "Could not mark stock damaged",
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
          ? "Already recorded"
          : "Stock quarantined as damaged",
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
          Activate a warehouse before quarantining usable stock as damaged.
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="mark-damaged-warehouse"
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
          id="mark-damaged-product"
          label="Product"
          value={companyProductId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.companyProductId}
          onChange={(e) => handleSelectionChange(warehouseId, e.target.value)}
        >
          <option value="">Select product...</option>
          {eligibleProducts.map((prod) => (
            <option key={prod.id} value={prod.id}>
              {prod.name}
              {prod.sku ? ` (${prod.sku})` : ""}
              {prod.isSerialTracked ? " · Serial-tracked" : ""}
            </option>
          ))}
        </Select>
      </div>

      {selectedWarehouse && selectedProduct ? (
        <div className="space-y-2 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div>
              <p className="text-[#6B706B]">On-Hand Usable</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                {formatDamageInventoryQuantity(
                  onHandQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Reserved (Locked)</p>
              <p className="mt-0.5 text-sm font-semibold text-[#8A4B08] tabular-nums">
                {formatDamageInventoryQuantity(
                  reservedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Available to Quarantine</p>
              <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                {formatDamageInventoryQuantity(
                  availableQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Already Damaged</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                {formatDamageInventoryQuantity(
                  damagedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
          </div>
          {hasReservationOverflow ? (
            <Alert tone="error" title="Reservation overflow detected">
              Reserved stock exceeds usable on-hand stock. Resolve active
              reservations before marking units damaged.
            </Alert>
          ) : availableQty <= 0 ? (
            <p className="text-xs text-[#6B706B]">
              No unreserved usable stock is currently available to mark damaged
              at {selectedWarehouse.name}.
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="mark-damaged-quantity"
          label={`Quarantine quantity (${unitLabel})`}
          type="text"
          inputMode={isSerialTracked ? "numeric" : "decimal"}
          value={quantityText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          hint={
            selectedProduct
              ? `Max ${formatDamageInventoryQuantity(
                  availableQty,
                  selectedProduct.unitOfMeasure
                )}`
              : undefined
          }
          placeholder={isSerialTracked ? "Whole number (e.g. 2)" : "e.g. 2"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        <Input
          id="mark-damaged-reason"
          label="Damage reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. Cracked junction box during handling"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <Textarea
        id="mark-damaged-notes"
        label="Detailed damage notes"
        rows={2}
        value={notes}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        maxLength={2000}
        placeholder="Describe condition, inspection findings, and storage bin location"
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      <DamageSerialSelector
        mode="usable"
        warehouseId={warehouseId}
        companyProductId={companyProductId}
        warehouseName={selectedWarehouse?.name}
        isSerialTracked={isSerialTracked}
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
          title="Confirm damaged stock quarantine"
          description="Moving usable units to damaged stock reduces available inventory and places those units under quarantine."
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
              label: "Quantity to Quarantine",
              value: formatDamageInventoryQuantity(
                pendingConfirmation.quantity,
                selectedProduct?.unitOfMeasure
              ),
            },
            {
              label: "Usable Available After",
              value: formatDamageInventoryQuantity(
                Math.max(0, availableQty - pendingConfirmation.quantity),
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
                    label: "Selected Serials",
                    value: pendingConfirmation.serialNumbers.join(", "),
                  },
                ]
              : []),
          ]}
          confirmLabel="Confirm Quarantine"
          loadingText="Quarantining..."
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
                Usable on-hand after:{" "}
                <strong>
                  {formatDamageInventoryQuantity(
                    feedback.data.onHandQtyAfter,
                    selectedProduct?.unitOfMeasure
                  )}
                </strong>
              </span>
              <span>
                Total damaged after:{" "}
                <strong>
                  {formatDamageInventoryQuantity(
                    feedback.data.damagedQtyAfter,
                    selectedProduct?.unitOfMeasure
                  )}
                </strong>
              </span>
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
            disabled={
              !selectedWarehouse ||
              !selectedProduct ||
              availableQty <= 0 ||
              hasReservationOverflow
            }
          >
            Review Quarantine
          </Button>
        </div>
      ) : null}
    </form>
  );
}
