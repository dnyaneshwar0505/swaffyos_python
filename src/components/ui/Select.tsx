import { forwardRef, type SelectHTMLAttributes } from "react";
import { cn } from "@/lib/utils/cn";

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  id: string;
  label: string;
  error?: string;
  hint?: string;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { id, label, error, hint, children, className, ...props },
  ref
) {
  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = [error ? errorId : null, hint ? hintId : null]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={id} className="block text-sm font-medium text-[#1A1D1B]">
          {label}
        </label>
        {hint ? (
          <span id={hintId} className="text-xs text-[#6B706B]">
            {hint}
          </span>
        ) : null}
      </div>

      <select
        ref={ref}
        id={id}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        className={cn(
          "block h-9.5 w-full rounded-lg border bg-white px-3 text-sm text-[#1A1D1B] transition-colors focus:outline-none focus:ring-2",
          error
            ? "border-rose-600 focus:border-rose-700 focus:ring-rose-600/15"
            : "border-[#D4CFC3] hover:border-[#B9B3A4] focus:border-[#164E33] focus:ring-[#164E33]/15",
          "disabled:cursor-not-allowed disabled:bg-[#F5F2EB] disabled:text-[#6B706B]",
          className
        )}
        {...props}
      >
        {children}
      </select>

      {error ? (
        <p id={errorId} className="text-xs font-medium text-rose-700">
          {error}
        </p>
      ) : null}
    </div>
  );
});
