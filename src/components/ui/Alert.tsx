import type { ReactNode } from "react";
import { cn } from "@/lib/utils/cn";

type AlertTone = "error" | "success" | "info" | "warning";

const TONE_CLASSES: Record<AlertTone, string> = {
  error:
    "border-rose-300/80 border-l-rose-700 bg-rose-50/70 text-rose-950",
  success:
    "border-[#164E33]/25 border-l-[#164E33] bg-[#EEF5F0] text-[#143D28]",
  info:
    "border-[#E4E0D6] border-l-[#6B706B] bg-[#F5F2EB]/75 text-[#1A1D1B]",
  warning:
    "border-amber-300/80 border-l-[#D97706] bg-[#FEF6E6] text-[#5C3A06]",
};

interface AlertProps {
  tone?: AlertTone;
  title?: string;
  children: ReactNode;
  className?: string;
}

export function Alert({
  tone = "info",
  title,
  children,
  className,
}: AlertProps) {
  const isError = tone === "error";

  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      className={cn(
        "rounded-lg border border-l-[3px] px-4 py-3 text-sm leading-relaxed",
        TONE_CLASSES[tone],
        className
      )}
    >
      {title ? <p className="font-semibold">{title}</p> : null}
      <div className={cn(title ? "mt-0.5 text-xs sm:text-sm" : "text-sm")}>
        {children}
      </div>
    </div>
  );
}
