import Link from "next/link";
import { cn } from "@/lib/utils/cn";

interface BrandMarkProps {
  href?: string;
  subtitle?: string;
  size?: "sm" | "md";
  className?: string;
}

export function BrandMark({
  href = "/",
  subtitle = "Solar EPC & Installer OS",
  size = "md",
  className,
}: BrandMarkProps) {
  const iconBoxSize = size === "sm" ? "h-8 w-8" : "h-9 w-9";

  const content = (
    <span className={cn("inline-flex items-center gap-3", className)}>
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-lg border border-[#164E33]/20 bg-[#164E33] text-[#FAF9F5] shadow-2xs",
          iconBoxSize
        )}
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          className="h-4.5 w-4.5 text-[#F59E0B]"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="4" />
          <path d="M12 3v2" />
          <path d="M12 19v2" />
          <path d="M5.64 5.64l1.41 1.41" />
          <path d="M16.95 16.95l1.41 1.41" />
          <path d="M3 12h2" />
          <path d="M19 12h2" />
          <path d="M5.64 18.36l1.41-1.41" />
          <path d="M16.95 7.05l1.41-1.41" />
        </svg>
      </span>
      <span className="flex flex-col text-left">
        <span className="text-sm font-semibold tracking-tight text-[#1A1D1B]">
          SWAFFY SOLAR OS
        </span>
        {subtitle ? (
          <span className="text-xs font-normal text-[#6B706B]">{subtitle}</span>
        ) : null}
      </span>
    </span>
  );

  if (!href) {
    return content;
  }

  return (
    <Link
      href={href}
      className="inline-flex rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#164E33] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FAF9F5]"
    >
      {content}
    </Link>
  );
}
