import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils/cn";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  id: string;
  label: string;
  error?: string;
  hint?: string;
  trailingElement?: ReactNode;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { id, label, error, hint, trailingElement, className, ...props },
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
        <label
          htmlFor={id}
          className="block text-sm font-medium text-[#1A1D1B]"
        >
          {label}
        </label>
        {hint ? (
          <span id={hintId} className="text-xs text-[#6B706B]">
            {hint}
          </span>
        ) : null}
      </div>

      <div className="relative">
        <input
          ref={ref}
          id={id}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy || undefined}
          className={cn(
            "block h-9.5 w-full rounded-lg border bg-white px-3 text-sm text-[#1A1D1B] placeholder:text-[#8C918C] transition-colors focus:outline-none focus:ring-2",
            trailingElement ? "pr-16" : null,
            error
              ? "border-rose-600 focus:border-rose-700 focus:ring-rose-600/15"
              : "border-[#D4CFC3] hover:border-[#B9B3A4] focus:border-[#164E33] focus:ring-[#164E33]/15",
            "disabled:cursor-not-allowed disabled:bg-[#F5F2EB] disabled:text-[#6B706B]",
            className
          )}
          {...props}
        />
        {trailingElement ? (
          <div className="absolute inset-y-0 right-0 flex items-center pr-2">
            {trailingElement}
          </div>
        ) : null}
      </div>

      {error ? (
        <p id={errorId} className="text-xs font-medium text-rose-700">
          {error}
        </p>
      ) : null}
    </div>
  );
});
