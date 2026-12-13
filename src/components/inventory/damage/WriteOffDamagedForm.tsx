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
  writeOffDamagedInventoryAction,
  type WriteOffDamagedInventoryActionData,
} from "@/lib/inventory/damageActions";
import type { DamageOperationContextResult } from "@/lib/inventory/damageQueries";
import {
  executeDamageOperationWithLifecycle,
  getAvailableDamageBalanceActions,
} from "@/lib/inventory/damageUi";
import { formatInventoryCurrency } from "@/lib/inventory/presentation";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { writeOffDamagedInventorySchema } from "@/schemas/inventory";

export type ValidatedWriteOffDamagedPayload = Omit<
  z.output<typeof writeOffDamagedInventorySchema>,
  "submissionToken"
>;

export function validateWriteOffDamagedFormInput(input: {
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  reason: string;
  notes: string;
  referenceTypeText?: string;
  referenceIdText?: string;
  selectedSerials: readonly string[];
  isSerialTracked: boolean;
  availableDamagedQty: number;
  unitLabel: string;
  hasReservationOverflow: boolean;
  eligibleSerialCount: number | null;
  eligibleSerialNumbers?: readonly string[];
  serialsLoading: boolean;
  serialsLoadError: string | null;
}): DamageFormValidationResult<ValidatedWriteOffDamagedPayload> {
  if (!input.warehouseId) {
    return {
      ok: false,
      message: "Select a warehouse.",
      fieldErrors: { warehouseId: "Warehouse is required." },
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
        "Pending recovery reservations exceed total damaged stock. Cancel or resolve stale pending requests before writing off stock.",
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
    quantityLabel: "Write-off quantity",
  });
  if (!qtyAndSerials.ok) {
    return {
      ok: false,
      message: qtyAndSerials.message,
      fieldErrors: { [qtyAndSerials.field]: qtyAndSerials.message },
    };
  }

  const trimmedRefType = input.referenceTypeText?.trim() ?? "";
  const trimmedRefId = input.referenceIdText?.trim() ?? "";

  const parsed = writeOffDamagedInventorySchema.safeParse({
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: qtyAndSerials.quantity,
    reason: input.reason,
    notes: input.notes,
    serialNumbers: qtyAndSerials.serialNumbers,
    referenceType: trimmedRefType || null,
    referenceId: trimmedRefId || null,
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
      serialNumbers: input.isSerialTracked
        ? parsed.data.serialNumbers ?? []
        : null,
      referenceType: parsed.data.referenceType ?? null,
      referenceId: parsed.data.referenceId ?? null,
    },
  };
}

export interface WriteOffDamagedFormProps {
  context: DamageOperationContextResult;
  initialWarehouseId?: string;
  initialProductId?: string;
  onSuccess?: (data: WriteOffDamagedInventoryActionData) => void;
}

export function WriteOffDamagedForm({
  context,
  initialWarehouseId = "",
  initialProductId = "",
  onSuccess,
}: WriteOffDamagedFormProps) {
  const router = useRouter();
  const basePermissions = getAvailableDamageBalanceActions(context.capabilities);

  // Migration 0021 explicitly permits write-offs on inactive warehouses.
  const allWarehouses = context.data.warehouses;
  const eligibleDamagedPairs = context.data.damagedBalances.filter(
    (b) => b.availableDamagedQty > 0
  );

  const defaultPair =
    eligibleDamagedPairs.find(
      (b) =>
        (!initialWarehouseId || b.warehouseId === initialWarehouseId) &&
        (!initialProductId || b.companyProductId === initialProductId)
    ) ?? eligibleDamagedPairs[0];

  const resolvedInitialWh =
    initialWarehouseId && allWarehouses.some((w) => w.id === initialWarehouseId)
      ? initialWarehouseId
      : (defaultPair?.warehouseId ?? allWarehouses[0]?.id ?? "");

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
  const [referenceTypeText, setReferenceTypeText] = useState("");
  const [referenceIdText, setReferenceIdText] = useState("");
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
    useState<ValidatedWriteOffDamagedPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: WriteOffDamagedInventoryActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

  const handleSerialsStateChange = useCallback(
    (summary: DamageSerialPickerSummary) => {
      setSerialSummary(summary);
    },
    []
  );

  // Fail closed for roles without financial write-off permissions (e.g., operations)
  if (!basePermissions.canWriteOff) {
    return (
      <Alert tone="info" title="Financial write-off authorization required">
        Only authorized Owner, Company Admin, or Finance users can permanently
        write off damaged stock and post write-off expense.
      </Alert>
    );
  }

  const selectedWarehouse =
    allWarehouses.find((w) => w.id === warehouseId) ?? null;
  const selectedProduct =
    context.data.products.find((p) => p.id === companyProductId) ?? null;
  const selectedBalance =
    context.data.damagedBalances.find(
      (b) =>
        b.warehouseId === warehouseId && b.companyProductId === companyProductId
    ) ?? null;

  const damagedQty = selectedBalance?.damagedQty ?? 0;
  const pendingReservedQty = selectedBalance?.pendingRecoveryRequestedQty ?? 0;
  const availableDamagedQty = selectedBalance?.availableDamagedQty ?? 0;
  const hasReservationOverflow =
    selectedBalance?.hasReservationOverflow ?? false;
  const unitLabel = selectedProduct
    ? formatDamageProductUnitLabel(selectedProduct.unitOfMeasure)
    : "units";
  const isSerialTracked = Boolean(selectedProduct?.isSerialTracked);

  const visibleDamagedCostBasis =
    basePermissions.canViewFinancials &&
    selectedBalance?.financial?.damagedCostBasisInr !== undefined
      ? selectedBalance.financial.damagedCostBasisInr
      : null;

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
    const validation = validateWriteOffDamagedFormInput({
      warehouseId,
      companyProductId,
      quantityText,
      reason,
      notes,
      referenceTypeText,
      referenceIdText,
      selectedSerials,
      isSerialTracked,
      availableDamagedQty,
      unitLabel,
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
        title: "Review damaged stock write-off details",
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
        actionName: "damage_writeoff",
        payloadBody: pendingConfirmation,
        invokeAction: writeOffDamagedInventoryAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network error while recording write-off",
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
            : "Could not write off damaged stock",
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
      setReferenceTypeText("");
      setReferenceIdText("");
      setSelectedSerials([]);
      setFieldErrors({});
      setFeedback({
        tone: "success",
        title: res.alreadyApplied
          ? "Write-off already recorded"
          : "Damaged stock permanently written off",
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
      {allWarehouses.length === 0 ? (
        <Alert tone="info" title="No warehouses available">
          No company warehouses found for damaged inventory write-off.
        </Alert>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Select
          id="writeoff-damaged-warehouse"
          label="Warehouse (active or inactive)"
          value={warehouseId}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          error={fieldErrors.warehouseId}
          onChange={(e) =>
            handleSelectionChange(e.target.value, companyProductId)
          }
        >
          <option value="">Select warehouse...</option>
          {allWarehouses.map((wh) => (
            <option key={wh.id} value={wh.id}>
              {wh.name}
              {wh.code ? ` (${wh.code})` : ""}
              {!wh.isActive ? " (Inactive)" : ""}
            </option>
          ))}
        </Select>

        <Select
          id="writeoff-damaged-product"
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

      {selectedWarehouse && !selectedWarehouse.isActive ? (
        <Alert tone="info" title="Inactive warehouse selected">
          {selectedWarehouse.name} (Inactive) is inactive, so remaining unreserved
          damaged stock can still be permanently written off here.
        </Alert>
      ) : null}

      {selectedWarehouse && selectedProduct ? (
        <div className="space-y-2 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5 text-xs">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
            <div>
              <p className="text-[#6B706B]">Total Damaged</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                {formatDamageInventoryQuantity(
                  damagedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Pending Review (Locked)</p>
              <p className="mt-0.5 text-sm font-semibold text-[#8A4B08] tabular-nums">
                {formatDamageInventoryQuantity(
                  pendingReservedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Available to Write Off</p>
              <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                {formatDamageInventoryQuantity(
                  availableDamagedQty,
                  selectedProduct.unitOfMeasure
                )}
              </p>
            </div>
            {visibleDamagedCostBasis !== null ? (
              <div>
                <p className="text-[#6B706B]">Damaged Cost Basis</p>
                <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                  {formatInventoryCurrency(visibleDamagedCostBasis)}
                </p>
              </div>
            ) : null}
          </div>
          {hasReservationOverflow ? (
            <Alert tone="error" title="Pending reservation overflow">
              Pending recovery reservations exceed total damaged stock. Cancel or
              resolve stale pending requests before writing off damaged stock.
            </Alert>
          ) : availableDamagedQty <= 0 ? (
            <p className="text-xs text-[#6B706B]">
              No unreserved damaged stock is available to write off in{" "}
              {selectedWarehouse.name}
              {!selectedWarehouse.isActive ? " (Inactive)" : ""}.
            </p>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="writeoff-damaged-quantity"
          label={`Write-off quantity (${unitLabel})`}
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
          placeholder={isSerialTracked ? "Whole number (e.g. 1)" : "e.g. 1"}
          error={fieldErrors.quantity}
          onChange={(e) => setQuantityText(e.target.value)}
        />

        <Input
          id="writeoff-damaged-reason"
          label="Write-off reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. Shattered glass beyond economical repair"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <Textarea
        id="writeoff-damaged-notes"
        label="Detailed disposal & audit notes"
        rows={2}
        value={notes}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        maxLength={2000}
        placeholder="Document disposal certificate, insurance settlement ref, and finance approval"
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Input
          id="writeoff-damaged-ref-type"
          label="Audit reference type (optional)"
          type="text"
          value={referenceTypeText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={64}
          placeholder="e.g. insurance_claim"
          error={fieldErrors.referenceType}
          onChange={(e) => setReferenceTypeText(e.target.value)}
        />

        <Input
          id="writeoff-damaged-ref-id"
          label="Audit reference ID (optional UUID)"
          type="text"
          value={referenceIdText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          placeholder="Optional UUID"
          error={fieldErrors.referenceId}
          onChange={(e) => setReferenceIdText(e.target.value)}
        />
      </div>

      <DamageSerialSelector
        mode="damaged"
        warehouseId={warehouseId}
        companyProductId={companyProductId}
        warehouseName={
          selectedWarehouse
            ? `${selectedWarehouse.name}${!selectedWarehouse.isActive ? " (Inactive)" : ""}`
            : undefined
        }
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
          tone="destructive"
          title="Confirm permanent damaged stock write-off"
          description="Writing off damaged stock permanently removes the selected units from inventory and posts the carrying basis as write-off expense. This action cannot be undone."
          details={[
            {
              label: "Warehouse",
              value: `${selectedWarehouse?.name ?? pendingConfirmation.warehouseId}${
                selectedWarehouse && !selectedWarehouse.isActive
                  ? " (Inactive)"
                  : ""
              }`,
            },
            {
              label: "Product",
              value:
                selectedProduct?.name ?? pendingConfirmation.companyProductId,
            },
            {
              label: "Quantity to Write Off",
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
                    label: "Written-Off Serials",
                    value: pendingConfirmation.serialNumbers.join(", "),
                  },
                ]
              : []),
          ]}
          confirmLabel="Confirm & Write Off Stock"
          loadingText="Writing off stock..."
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
                Damaged after:{" "}
                <strong>
                  {formatDamageInventoryQuantity(
                    feedback.data.damagedQtyAfter,
                    selectedProduct?.unitOfMeasure
                  )}
                </strong>
              </span>
              {basePermissions.canViewFinancials ? (
                <>
                  <span>
                    Write-off expense:{" "}
                    <strong>
                      {formatInventoryCurrency(
                        feedback.data.writeoffExpenseInr
                      )}
                    </strong>
                  </span>
                  <span>
                    Damaged cost basis after:{" "}
                    <strong>
                      {formatInventoryCurrency(
                        feedback.data.damagedBasisAfterInr
                      )}
                    </strong>
                  </span>
                </>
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
              !selectedWarehouse ||
              !selectedProduct ||
              availableDamagedQty <= 0 ||
              hasReservationOverflow
            }
          >
            Review Write-Off
          </Button>
        </div>
      ) : null}
    </form>
  );
}
