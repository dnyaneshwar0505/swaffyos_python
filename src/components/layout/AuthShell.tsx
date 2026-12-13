import type { ReactNode } from "react";
import { BrandMark } from "@/components/ui/BrandMark";

const OPERATING_PILLARS = [
  {
    title: "Lead & Site Survey Discipline",
    description:
      "Capture residential and commercial inquiries with structured site assessments from day one.",
  },
  {
    title: "Solar Engineering & Quotations",
    description:
      "Connect system sizing, BOM assumptions, and transparent customer proposals in one workflow.",
  },
  {
    title: "Execution, Invoicing & Service",
    description:
      "Track installations, milestone collections, and post-commissioning AMC without spreadsheets.",
  },
] as const;

interface AuthShellProps {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer?: ReactNode;
}

export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: AuthShellProps) {
  return (
    <div className="min-h-screen bg-[#FAF9F5] lg:grid lg:grid-cols-[1.05fr_1fr]">
      <aside className="hidden border-r border-[#E4E0D6] bg-[#F5F2EB] lg:flex lg:flex-col lg:justify-between lg:px-12 lg:py-10 xl:px-16">
        <div className="flex items-center justify-between">
          <BrandMark />
          <span className="inline-flex items-center gap-1.5 rounded-md border border-[#DDD7CA] bg-white px-2.5 py-1 text-xs font-medium text-[#4F544F]">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-[#D97706]"
            />
            Residential &amp; C&amp;I Solar
          </span>
        </div>

        <div className="my-12 max-w-lg space-y-8">
          <div className="space-y-3">
            <p className="swaffy-kicker">
              Solar Operations Platform
            </p>
            <h1 className="text-3xl font-semibold tracking-tight text-[#1A1D1B]">
              Run your solar EPC business from first inquiry to final proposal.
            </h1>
            <p className="text-sm leading-relaxed text-[#6B706B]">
              Built for Indian solar installation companies managing rooftop
              residential systems and commercial &amp; industrial projects.
            </p>
          </div>

          <ul className="space-y-3 border-t border-[#E4E0D6] pt-6">
            {OPERATING_PILLARS.map((pillar) => (
              <li
                key={pillar.title}
                className="rounded-xl border border-[#E4E0D6] bg-white px-4 py-3.5 shadow-2xs"
              >
                <p className="text-sm font-semibold text-[#1A1D1B]">
                  {pillar.title}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-[#6B706B]">
                  {pillar.description}
                </p>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex items-center justify-between border-t border-[#E4E0D6] pt-5 text-xs text-[#6B706B]">
          <span>SWAFFY SOLAR OS</span>
          <span>Isolated multi-tenant SaaS architecture</span>
        </div>
      </aside>

      <div className="flex min-h-screen flex-col justify-between bg-[#FAF9F5] px-4 py-6 sm:px-6 lg:px-12 lg:py-10">
        <div className="flex items-center justify-between lg:hidden">
          <BrandMark size="sm" />
        </div>

        <main className="mx-auto my-auto w-full max-w-[430px] py-8">
          <div className="rounded-xl border border-[#E4E0D6] bg-white p-6 shadow-[0_1px_3px_rgba(26,29,27,0.05)] sm:p-8">
            <header className="space-y-1.5">
              <h2 className="text-xl font-semibold tracking-tight text-[#1A1D1B] sm:text-2xl">
                {title}
              </h2>
              <p className="text-sm text-[#6B706B]">{subtitle}</p>
            </header>

            <div className="mt-6">{children}</div>
          </div>

          {footer ? (
            <div className="mt-5 text-center text-sm text-[#6B706B]">
              {footer}
            </div>
          ) : null}
        </main>

        <footer className="text-center text-xs text-[#6B706B] lg:text-right">
          Protected by workspace isolation &amp; role-based access
        </footer>
      </div>
    </div>
  );
}
