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
  recoverDamagedInventoryAction,
  type RecoverDamagedInventoryActionData,
} from "@/lib/inventory/damageActions";
import type {
  DamageOperationContextResult,
  DamageRecoveryRequestListItem,
} from "@/lib/inventory/damageQueries";
import {
  executeDamageOperationWithLifecycle,
  getAvailableDamageBalanceActions,
  getAvailableRecoveryRequestActions,
  normalizeDamageInrInput,
} from "@/lib/inventory/damageUi";
import { formatInventoryCurrency } from "@/lib/inventory/presentation";
import type { InventoryCapabilities } from "@/lib/inventory/queries";
import type { StableSubmissionTokenState } from "@/lib/utils/submissionToken";
import { recoverDamagedInventorySchema } from "@/schemas/inventory";

export type ValidatedRecoverDamagedPayload = Omit<
  z.output<typeof recoverDamagedInventorySchema>,
  "submissionToken"
>;

export function validateRecoverDamagedFormInput(input: {
  linkedRequest?: DamageRecoveryRequestListItem | null;
  warehouseId: string;
  companyProductId: string;
  quantityText: string;
  recoveredValueInrText: string;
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
}): DamageFormValidationResult<ValidatedRecoverDamagedPayload> {
  const inrCheck = normalizeDamageInrInput(
    input.recoveredValueInrText,
    "Recovered value (INR)"
  );
  if (!inrCheck.ok) {
    return {
      ok: false,
      message: inrCheck.message,
      fieldErrors: { recoveredValueInr: inrCheck.message },
    };
  }

  if (input.linkedRequest) {
    const req = input.linkedRequest;
    if (req.status !== "pending") {
      return {
        ok: false,
        message: `Recovery request is ${req.statusLabel} and cannot be recovered.`,
        fieldErrors: { form: "Only pending requests can be recovered." },
      };
    }
    if (!req.warehouse.isActive) {
      return {
        ok: false,
        message: "Recovery requires an active warehouse.",
        fieldErrors: { form: "Request warehouse is inactive." },
      };
    }

    const lockedSerials =
      req.serials.length > 0 ? req.serials.map((s) => s.serialNumber) : null;

    const parsedLinked = recoverDamagedInventorySchema.safeParse({
      warehouseId: req.warehouseId,
      companyProductId: req.companyProductId,
      quantity: req.requestedQty,
      recoveredValueInr: inrCheck.schemaValue,
      reason: input.reason,
      notes: input.notes,
      serialNumbers: lockedSerials,
      recoveryRequestId: req.id,
    });

    if (!parsedLinked.success) {
      return {
        ok: false,
        ...formatDamageZodIssues(parsedLinked.error.issues),
      };
    }

    return {
      ok: true,
      data: {
        warehouseId: parsedLinked.data.warehouseId,
        companyProductId: parsedLinked.data.companyProductId,
        quantity: parsedLinked.data.quantity,
        recoveredValueInr: inrCheck.schemaValue,
        reason: parsedLinked.data.reason,
        notes: parsedLinked.data.notes,
        serialNumbers: lockedSerials,
        recoveryRequestId: req.id,
      },
    };
  }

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
      message: "Standalone damaged recovery requires an active warehouse.",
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
    quantityLabel: "Recovery quantity",
  });
  if (!qtyAndSerials.ok) {
    return {
      ok: false,
      message: qtyAndSerials.message,
      fieldErrors: { [qtyAndSerials.field]: qtyAndSerials.message },
    };
  }

  const parsed = recoverDamagedInventorySchema.safeParse({
    warehouseId: input.warehouseId,
    companyProductId: input.companyProductId,
    quantity: qtyAndSerials.quantity,
    recoveredValueInr: inrCheck.schemaValue,
    reason: input.reason,
    notes: input.notes,
    serialNumbers: qtyAndSerials.serialNumbers,
    recoveryRequestId: null,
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
      recoveredValueInr: inrCheck.schemaValue,
      reason: parsed.data.reason,
      notes: parsed.data.notes,
      serialNumbers: input.isSerialTracked
        ? parsed.data.serialNumbers ?? []
        : null,
      recoveryRequestId: null,
    },
  };
}

export interface RecoverDamagedFormProps {
  capabilities?: InventoryCapabilities;
  context?: DamageOperationContextResult | null;
  linkedRequest?: DamageRecoveryRequestListItem | null;
  initialWarehouseId?: string;
  initialProductId?: string;
  onSuccess?: (data: RecoverDamagedInventoryActionData) => void;
}

export function RecoverDamagedForm({
  capabilities,
  context = null,
  linkedRequest = null,
  initialWarehouseId = "",
  initialProductId = "",
  onSuccess,
}: RecoverDamagedFormProps) {
  const router = useRouter();
  const effectiveCapabilities = capabilities ?? context?.capabilities;
  const balancePermissions = getAvailableDamageBalanceActions(
    effectiveCapabilities as InventoryCapabilities
  );

  const activeWarehouses =
    context?.data.warehouses.filter((w) => w.isActive) ?? [];
  const allProducts = context?.data.products ?? [];
  const eligibleDamagedPairs =
    context?.data.damagedBalances.filter(
      (b) => b.warehouseIsActive && b.availableDamagedQty > 0
    ) ?? [];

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
    initialProductId && allProducts.some((p) => p.id === initialProductId)
      ? initialProductId
      : (defaultPair?.companyProductId ?? allProducts[0]?.id ?? "");

  const [warehouseId, setWarehouseId] = useState(resolvedInitialWh);
  const [companyProductId, setCompanyProductId] = useState(resolvedInitialProd);
  const [quantityText, setQuantityText] = useState("");
  const [recoveredValueInrText, setRecoveredValueInrText] = useState("");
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
    useState<ValidatedRecoverDamagedPayload | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{
    tone: "success" | "error" | "info";
    title: string;
    message: string;
    data?: RecoverDamagedInventoryActionData;
  } | null>(null);

  const tokenRef = useRef<StableSubmissionTokenState | null>(null);
  const inFlightRef = useRef(false);

  const handleSerialsStateChange = useCallback(
    (summary: DamageSerialPickerSummary) => {
      setSerialSummary(summary);
    },
    []
  );

  // Fail closed for roles without financial damage recovery permissions (e.g., operations)
  if (!balancePermissions.canRecover) {
    return (
      <Alert tone="info" title="Financial recovery authorization required">
        Only authorized Owner, Company Admin, or Finance users can approve
        financial recovery values or restore damaged stock into usable inventory.
      </Alert>
    );
  }

  if (linkedRequest) {
    const requestPerms = getAvailableRecoveryRequestActions(
      effectiveCapabilities as InventoryCapabilities,
      {
        status: linkedRequest.status,
        warehouseIsActive: linkedRequest.warehouse.isActive,
      }
    );

    if (linkedRequest.status !== "pending") {
      return (
        <Alert tone="info" title="Recovery request already finalized">
          This request is marked as {linkedRequest.statusLabel} and can no
          longer be recovered.
        </Alert>
      );
    }

    if (!linkedRequest.warehouse.isActive) {
      return (
        <Alert tone="warning" title="Warehouse is inactive">
          Damaged inventory cannot be recovered into an inactive warehouse. Use
          cancellation or write-off workflows instead.
        </Alert>
      );
    }

    if (!linkedRequest.canRecover || !requestPerms.canRecover) {
      return (
        <Alert tone="info" title="Recovery action unavailable">
          Financial recovery is not authorized for this request.
        </Alert>
      );
    }
  } else if (!context) {
    return (
      <Alert tone="info" title="Damage inventory context unavailable">
        Load the damage inventory workspace context before recording a
        standalone recovery.
      </Alert>
    );
  }

  const selectedWarehouse = linkedRequest
    ? linkedRequest.warehouse
    : (activeWarehouses.find((w) => w.id === warehouseId) ?? null);
  const selectedProduct = linkedRequest
    ? linkedRequest.product
    : (allProducts.find((p) => p.id === companyProductId) ?? null);
  const selectedDamagedBalance = linkedRequest
    ? null
    : (context?.data.damagedBalances.find(
        (b) =>
          b.warehouseId === warehouseId && b.companyProductId === companyProductId
      ) ?? null);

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

  const visibleCarryingBasis = linkedRequest
    ? balancePermissions.canViewFinancials &&
      linkedRequest.financialSummary.visible &&
      linkedRequest.financial?.damagedCostBasisInr !== null &&
      linkedRequest.financial?.damagedCostBasisInr !== undefined
      ? linkedRequest.financial.damagedCostBasisInr
      : null
    : balancePermissions.canViewFinancials &&
        selectedDamagedBalance?.financial?.damagedCostBasisInr !== undefined
      ? selectedDamagedBalance.financial.damagedCostBasisInr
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
    const validation = validateRecoverDamagedFormInput({
      linkedRequest,
      warehouseId,
      companyProductId,
      quantityText,
      recoveredValueInrText,
      reason,
      notes,
      selectedSerials,
      isSerialTracked,
      availableDamagedQty,
      unitLabel,
      warehouseIsActive: Boolean(selectedWarehouse?.isActive),
      hasReservationOverflow,
      eligibleSerialCount:
        !linkedRequest && isSerialTracked ? serialSummary.eligibleCount : null,
      eligibleSerialNumbers:
        !linkedRequest && isSerialTracked
          ? serialSummary.eligibleSerialNumbers
          : undefined,
      serialsLoading: !linkedRequest && serialSummary.loading,
      serialsLoadError: !linkedRequest ? serialSummary.errorMessage : null,
    });

    if (!validation.ok) {
      setPendingConfirmation(null);
      setFieldErrors(validation.fieldErrors);
      setFeedback({
        tone: "error",
        title: "Review damaged stock recovery details",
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
        actionName: "damage_recovery",
        payloadBody: pendingConfirmation,
        invokeAction: recoverDamagedInventoryAction,
      });

      if (outcome.skippedDuplicate) {
        return;
      }

      if ("networkError" in outcome) {
        setFeedback({
          tone: "error",
          title: "Network error while recording recovery",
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
            : "Could not recover damaged stock",
          message: res.message,
        });
        if (res.errorCode === "conflict" || res.errorCode === "not_found") {
          router.refresh();
        }
        return;
      }

      setPendingConfirmation(null);
      setQuantityText("");
      setRecoveredValueInrText("");
      setReason("");
      setNotes("");
      setSelectedSerials([]);
      setFieldErrors({});
      setFeedback({
        tone: "success",
        title: res.alreadyApplied
          ? "Recovery already applied"
          : "Damaged stock recovered",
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
      {linkedRequest ? (
        <div className="space-y-2 rounded-lg border border-[#D4CFC3] bg-[#FAF9F5] p-3.5 text-xs">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-[#164E33]">
            Locked Recovery Request Context
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <p className="text-[#6B706B]">Warehouse</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B]">
                {linkedRequest.warehouse.name}
                {linkedRequest.warehouse.code
                  ? ` (${linkedRequest.warehouse.code})`
                  : ""}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Product</p>
              <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B]">
                {linkedRequest.product.name}
                {linkedRequest.product.sku
                  ? ` (${linkedRequest.product.sku})`
                  : ""}
              </p>
            </div>
            <div>
              <p className="text-[#6B706B]">Requested Quantity (Locked)</p>
              <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                {formatDamageInventoryQuantity(
                  linkedRequest.requestedQty,
                  linkedRequest.product.unitOfMeasure
                )}
              </p>
            </div>
          </div>
          {linkedRequest.serials.length > 0 ? (
            <div>
              <p className="text-[#6B706B]">
                Locked Serial Numbers ({linkedRequest.serials.length})
              </p>
              <p className="mt-0.5 font-mono text-xs text-[#1A1D1B]">
                {linkedRequest.serials.map((s) => s.serialNumber).join(", ")}
              </p>
            </div>
          ) : null}
          {visibleCarryingBasis !== null ? (
            <p className="text-xs text-[#4F544F] tabular-nums">
              Current pool damaged carrying basis:{" "}
              <strong className="text-[#1A1D1B]">
                {formatInventoryCurrency(visibleCarryingBasis)}
              </strong>
            </p>
          ) : null}
        </div>
      ) : (
        <>
          {activeWarehouses.length === 0 ? (
            <Alert tone="info" title="No active warehouses available">
              Standalone damaged recovery requires an active warehouse.
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Select
              id="recover-damaged-warehouse"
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
              id="recover-damaged-product"
              label="Product"
              value={companyProductId}
              disabled={isSubmitting || Boolean(pendingConfirmation)}
              error={fieldErrors.companyProductId}
              onChange={(e) =>
                handleSelectionChange(warehouseId, e.target.value)
              }
            >
              <option value="">Select product...</option>
              {allProducts.map((prod) => (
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
                  <p className="text-[#6B706B]">Unreserved Damaged</p>
                  <p className="mt-0.5 text-sm font-semibold text-[#164E33] tabular-nums">
                    {formatDamageInventoryQuantity(
                      availableDamagedQty,
                      selectedProduct.unitOfMeasure
                    )}
                  </p>
                </div>
                {visibleCarryingBasis !== null ? (
                  <div>
                    <p className="text-[#6B706B]">Damaged Cost Basis</p>
                    <p className="mt-0.5 text-sm font-semibold text-[#1A1D1B] tabular-nums">
                      {formatInventoryCurrency(visibleCarryingBasis)}
                    </p>
                  </div>
                ) : null}
              </div>
              {hasReservationOverflow ? (
                <Alert tone="error" title="Pending reservation overflow">
                  Pending recovery reservations exceed total damaged stock.
                  Resolve stale pending requests before performing standalone
                  recovery.
                </Alert>
              ) : availableDamagedQty <= 0 ? (
                <p className="text-xs text-[#6B706B]">
                  No unreserved damaged stock is available for standalone recovery
                  at {selectedWarehouse.name}.
                </p>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        {!linkedRequest ? (
          <Input
            id="recover-damaged-quantity"
            label={`Recovery quantity (${unitLabel})`}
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
        ) : null}

        <Input
          id="recover-damaged-value-inr"
          label="Recovered inventory value (INR)"
          type="text"
          inputMode="decimal"
          value={recoveredValueInrText}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          hint="0 allowed for ₹0 recovery"
          placeholder="e.g. 12500.00"
          error={fieldErrors.recoveredValueInr}
          onChange={(e) => setRecoveredValueInrText(e.target.value)}
        />

        <Input
          id="recover-damaged-reason"
          label="Recovery authorization reason"
          type="text"
          value={reason}
          disabled={isSubmitting || Boolean(pendingConfirmation)}
          maxLength={300}
          placeholder="e.g. Restored value after vendor inspection"
          error={fieldErrors.reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </div>

      <Textarea
        id="recover-damaged-notes"
        label="Financial recovery audit notes"
        rows={2}
        value={notes}
        disabled={isSubmitting || Boolean(pendingConfirmation)}
        maxLength={2000}
        placeholder="Explain valuation basis, credit memo, or repair sign-off"
        error={fieldErrors.notes}
        onChange={(e) => setNotes(e.target.value)}
      />

      {!linkedRequest ? (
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
      ) : null}

      {pendingConfirmation ? (
        <StockOperationConfirmation
          tone="warning"
          title={
            linkedRequest
              ? "Confirm request approval & stock recovery"
              : "Confirm standalone damaged stock recovery"
          }
          description="Recovering damaged inventory restores units to usable stock, adjusts weighted average cost, and posts any impairment loss atomically."
          details={[
            {
              label: "Workflow",
              value: linkedRequest
                ? "Approve Linked Pending Request"
                : "Standalone Recovery",
            },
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
              label: "Quantity Restored",
              value: formatDamageInventoryQuantity(
                pendingConfirmation.quantity,
                selectedProduct?.unitOfMeasure
              ),
            },
            {
              label: "Recovered Value",
              value: formatInventoryCurrency(
                pendingConfirmation.recoveredValueInr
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
                    label: "Recovered Serials",
                    value: pendingConfirmation.serialNumbers.join(", "),
                  },
                ]
              : []),
          ]}
          confirmLabel={
            linkedRequest ? "Approve & Recover Stock" : "Confirm Recovery"
          }
          loadingText="Recovering stock..."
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
                Damaged after:{" "}
                <strong>
                  {formatDamageInventoryQuantity(
                    feedback.data.damagedQtyAfter,
                    selectedProduct?.unitOfMeasure
                  )}
                </strong>
              </span>
              {balancePermissions.canViewFinancials ? (
                <>
                  <span>
                    Recovered value:{" "}
                    <strong>
                      {formatInventoryCurrency(feedback.data.recoveredValueInr)}
                    </strong>
                  </span>
                  <span>
                    Impairment loss:{" "}
                    <strong>
                      {formatInventoryCurrency(feedback.data.impairmentLossInr)}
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
            variant="primary"
            size="sm"
            disabled={
              !linkedRequest &&
              (!selectedWarehouse ||
                !selectedProduct ||
                availableDamagedQty <= 0 ||
                hasReservationOverflow)
            }
          >
            {linkedRequest ? "Review Approval & Recovery" : "Review Recovery"}
          </Button>
        </div>
      ) : null}
    </form>
  );
}
