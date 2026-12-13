"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { NegativeStockAdjustmentForm } from "@/components/inventory/NegativeStockAdjustmentForm";
import { OpeningStockForm } from "@/components/inventory/OpeningStockForm";
import { PositiveStockAdjustmentForm } from "@/components/inventory/PositiveStockAdjustmentForm";
import { ReorderLevelForm } from "@/components/inventory/ReorderLevelForm";
import { StockOperationSelector } from "@/components/inventory/StockOperationSelector";
import { Alert } from "@/components/ui/Alert";
import { buttonClasses } from "@/components/ui/Button";
import type { StockOperationsContextResult } from "@/lib/inventory/queries";
import { getAvailableStockOperations } from "@/lib/inventory/stockOperationsUi";
import type { InventoryActionName } from "@/types/database";

interface StockOperationsPanelProps {
  context: StockOperationsContextResult;
  initialOperation?: InventoryActionName;
}

export function StockOperationsPanel({
  context,
  initialOperation,
}: StockOperationsPanelProps) {
  const router = useRouter();
  const availableOperations = getAvailableStockOperations(context.capabilities);

  const resolvedDefaultOp =
    initialOperation &&
    availableOperations.some((op) => op.id === initialOperation)
      ? initialOperation
      : (availableOperations[0]?.id ?? null);

  const [activeOperation, setActiveOperation] =
    useState<InventoryActionName | null>(resolvedDefaultOp);

  const defaultWarehouseId =
    context.warehouses.find((w) => w.isDefault && w.isActive)?.id ??
    context.warehouses.find((w) => w.isActive)?.id ??
    context.warehouses[0]?.id ??
    "";
  const defaultProductId =
    context.products.find((p) => !p.isArchived)?.id ??
    context.products[0]?.id ??
    "";

  const [prefillPair, setPrefillPair] = useState<{
    warehouseId: string;
    productId: string;
    nonce: number;
  }>({
    warehouseId: defaultWarehouseId,
    productId: defaultProductId,
    nonce: 0,
  });

  const firstOperation = availableOperations[0];
  if (!firstOperation || !activeOperation) {
    return null;
  }

  const effectiveOperation = availableOperations.some(
    (op) => op.id === activeOperation
  )
    ? activeOperation
    : firstOperation.id;

  const activeDefinition =
    availableOperations.find((op) => op.id === effectiveOperation) ??
    firstOperation;

  function handleSelectOperation(nextOp: InventoryActionName) {
    setActiveOperation(nextOp);
    setPrefillPair({
      warehouseId: defaultWarehouseId,
      productId: defaultProductId,
      nonce: prefillPair.nonce + 1,
    });
  }

  function handleSwitchToPositiveAdjustment(
    whId: string,
    prodId: string
  ) {
    if (
      !availableOperations.some((op) => op.id === "stock_adjustment_in")
    ) {
      return;
    }
    setActiveOperation("stock_adjustment_in");
    setPrefillPair((prev) => ({
      warehouseId: whId,
      productId: prodId,
      nonce: prev.nonce + 1,
    }));
  }

  function handleMutationSuccess() {
    router.refresh();
  }

  return (
    <section
      aria-label="Basic Stock Operations"
      className="swaffy-surface space-y-5 p-5"
    >
      <div className="flex flex-col gap-3 border-b border-[#E4E0D6] pb-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <p className="swaffy-kicker">Stock Control</p>
          <h2 className="mt-1 text-base font-semibold text-[#1A1D1B]">
            Basic Stock Operations
          </h2>
          <p className="mt-0.5 text-xs text-[#6B706B]">
            {activeDefinition.description}
          </p>
        </div>

        <StockOperationSelector
          operations={availableOperations}
          activeOperation={effectiveOperation}
          onSelect={handleSelectOperation}
          disabled={context.migrationPending}
        />
      </div>

      {context.migrationPending ? (
        <Alert
          tone="info"
          title="Stock operations database functions pending deployment"
        >
          Migrations{" "}
          <code className="font-mono text-xs">
            20261212000019_inventory_stock_operations_foundation.sql
          </code>{" "}
          and{" "}
          <code className="font-mono text-xs">
            20261212000020_inventory_stock_operations_remediation.sql
          </code>{" "}
          must be applied before recording stock adjustments or opening stock.
        </Alert>
      ) : context.errorMessage ? (
        <Alert tone="error" title="Could not load stock operation context">
          {context.errorMessage}
        </Alert>
      ) : context.warehouses.length === 0 ? (
        <Alert tone="info" title="No warehouses available">
          <p>
            Configure at least one company warehouse before recording stock
            operations.
          </p>
          <div className="mt-2.5">
            <Link
              href="/inventory/warehouses"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Open Warehouses
            </Link>
          </div>
        </Alert>
      ) : context.products.length === 0 ? (
        <Alert tone="info" title="No products in company catalogue">
          <p>
            Add products to your company catalogue before setting reorder
            levels or recording stock movements.
          </p>
          <div className="mt-2.5">
            <Link
              href="/products"
              className={buttonClasses({ variant: "secondary", size: "sm" })}
            >
              Open Product Catalogue
            </Link>
          </div>
        </Alert>
      ) : (
        <div className="pt-0.5">
          {effectiveOperation === "set_reorder_level" ? (
            <ReorderLevelForm
              key={`reorder-${prefillPair.nonce}`}
              context={context}
              initialWarehouseId={prefillPair.warehouseId}
              initialProductId={prefillPair.productId}
              onSuccess={handleMutationSuccess}
            />
          ) : effectiveOperation === "opening_stock" ? (
            <OpeningStockForm
              key={`opening-${prefillPair.nonce}`}
              context={context}
              initialWarehouseId={prefillPair.warehouseId}
              initialProductId={prefillPair.productId}
              onSwitchToPositiveAdjustment={handleSwitchToPositiveAdjustment}
              onSuccess={handleMutationSuccess}
            />
          ) : effectiveOperation === "stock_adjustment_in" ? (
            <PositiveStockAdjustmentForm
              key={`adj-in-${prefillPair.nonce}`}
              context={context}
              initialWarehouseId={prefillPair.warehouseId}
              initialProductId={prefillPair.productId}
              onSuccess={handleMutationSuccess}
            />
          ) : (
            <NegativeStockAdjustmentForm
              key={`adj-out-${prefillPair.nonce}`}
              context={context}
              initialWarehouseId={prefillPair.warehouseId}
              initialProductId={prefillPair.productId}
              onSuccess={handleMutationSuccess}
            />
          )}
        </div>
      )}
    </section>
  );
}
