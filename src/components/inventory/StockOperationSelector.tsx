"use client";

import type { StockOperationMetadata } from "@/lib/inventory/stockOperationsUi";
import { cn } from "@/lib/utils/cn";
import type { InventoryActionName } from "@/types/database";

interface StockOperationSelectorProps {
  operations: readonly StockOperationMetadata[];
  activeOperation: InventoryActionName;
  onSelect: (operation: InventoryActionName) => void;
  disabled?: boolean;
}

export function StockOperationSelector({
  operations,
  activeOperation,
  onSelect,
  disabled = false,
}: StockOperationSelectorProps) {
  if (operations.length === 0) {
    return null;
  }

  return (
    <div
      role="tablist"
      aria-label="Basic stock operations"
      className="flex flex-wrap gap-1.5 rounded-xl border border-[#E4E0D6] bg-[#F5F2EB] p-1.5"
    >
      {operations.map((op) => {
        const isActive = op.id === activeOperation;
        const isDestructive = op.id === "stock_adjustment_out";
        return (
          <button
            key={op.id}
            type="button"
            role="tab"
            id={`stock-op-tab-${op.id}`}
            aria-selected={isActive}
            aria-controls={`stock-op-panel-${op.id}`}
            disabled={disabled}
            onClick={() => onSelect(op.id)}
            className={cn(
              "inline-flex min-h-9 flex-1 items-center justify-center rounded-lg px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]/75 focus-visible:ring-offset-1 disabled:cursor-not-allowed disabled:opacity-60 sm:flex-initial",
              isActive
                ? isDestructive
                  ? "bg-[#991B1B] text-white shadow-2xs"
                  : "bg-[#164E33] text-white shadow-2xs"
                : "text-[#4F544F] hover:bg-white/80 hover:text-[#1A1D1B]"
            )}
          >
            {op.label}
          </button>
        );
      })}
    </div>
  );
}
