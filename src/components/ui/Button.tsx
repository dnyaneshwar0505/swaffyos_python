import type { ButtonHTMLAttributes } from "react";
import { cn } from "@/lib/utils/cn";

type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "destructive";
type ButtonSize = "sm" | "md" | "lg";

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-[#164E33] text-white border border-[#164E33] shadow-2xs hover:bg-[#14532D] hover:border-[#14532D] active:bg-[#0F3F22] disabled:bg-[#D5D2C8] disabled:border-[#D5D2C8] disabled:text-[#6B706B]",
  secondary:
    "bg-[#F5F2EB] text-[#1A1D1B] border border-[#E4E0D6] hover:bg-[#ECE7DC] hover:border-[#D4CFC3] active:bg-[#E4DEC9] disabled:bg-[#F5F2EB] disabled:text-[#9CA09B]",
  outline:
    "bg-white text-[#1A1D1B] border border-[#D4CFC3] hover:bg-[#FAF9F5] hover:border-[#B8B2A4] active:bg-[#F5F2EB] disabled:bg-white disabled:text-[#9CA09B]",
  ghost:
    "bg-transparent text-[#4F544F] border border-transparent hover:bg-[#F5F2EB] hover:text-[#1A1D1B] active:bg-[#ECE7DC] disabled:text-[#9CA09B]",
  destructive:
    "bg-[#991B1B] text-white border border-[#991B1B] shadow-2xs hover:bg-[#7F1D1D] hover:border-[#7F1D1D] active:bg-[#651717] disabled:bg-[#E5D3D3] disabled:border-[#E5D3D3] disabled:text-[#7F5C5C]",
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: "h-8 px-3 text-xs",
  md: "h-9 px-4 text-sm",
  lg: "h-10 px-5 text-sm",
};

export function buttonClasses({
  variant = "primary",
  size = "md",
  fullWidth = false,
  className,
}: {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  className?: string;
} = {}): string {
  return cn(
    "inline-flex items-center justify-center gap-2 rounded-lg font-medium tracking-[-0.005em] transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33]/75 focus-visible:ring-offset-2 focus-visible:ring-offset-[#FAF9F5] disabled:cursor-not-allowed",
    VARIANT_CLASSES[variant],
    SIZE_CLASSES[size],
    fullWidth && "w-full",
    className
  );
}

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  fullWidth?: boolean;
  isLoading?: boolean;
  loadingText?: string;
}

export function Button({
  variant = "primary",
  size = "md",
  fullWidth = false,
  isLoading = false,
  loadingText,
  disabled,
  children,
  className,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || isLoading}
      aria-busy={isLoading || undefined}
      className={buttonClasses({ variant, size, fullWidth, className })}
      {...props}
    >
      {isLoading ? (
        <>
          <span
            aria-hidden="true"
            className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent"
          />
          <span>{loadingText ?? children}</span>
        </>
      ) : (
        children
      )}
    </button>
  );
}
