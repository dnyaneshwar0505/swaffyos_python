"use client";

import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";

export interface ConfirmationDetailItem {
  label: string;
  value: string;
}

interface StockOperationConfirmationProps {
  tone: "warning" | "destructive";
  title: string;
  description: string;
  details: readonly ConfirmationDetailItem[];
  confirmLabel: string;
  loadingText: string;
  isSubmitting: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function StockOperationConfirmation({
  tone,
  title,
  description,
  details,
  confirmLabel,
  loadingText,
  isSubmitting,
  onConfirm,
  onCancel,
}: StockOperationConfirmationProps) {
  return (
    <div
      role="region"
      aria-label={title}
      className="space-y-4 rounded-xl border border-[#D4CFC3] bg-[#FAF9F5] p-4"
    >
      <Alert tone={tone === "destructive" ? "warning" : "info"} title={title}>
        {description}
      </Alert>

      <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 rounded-lg border border-[#E4E0D6] bg-white p-3.5 text-sm sm:grid-cols-2">
        {details.map((item) => (
          <div key={item.label} className="space-y-0.5">
            <dt className="text-[11px] font-medium uppercase tracking-wide text-[#6B706B]">
              {item.label}
            </dt>
            <dd className="font-medium text-[#1A1D1B] tabular-nums">
              {item.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={isSubmitting}
          onClick={onCancel}
        >
          Back to Edit
        </Button>
        <Button
          variant={tone === "destructive" ? "destructive" : "primary"}
          size="sm"
          isLoading={isSubmitting}
          loadingText={loadingText}
          onClick={onConfirm}
        >
          {confirmLabel}
        </Button>
      </div>
    </div>
  );
}
