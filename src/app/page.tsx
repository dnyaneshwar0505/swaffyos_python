import Link from "next/link";
import { BrandMark } from "@/components/ui/BrandMark";
import { Button, buttonClasses } from "@/components/ui/Button";
import { signOutAction } from "@/lib/auth/actions";
import {
  formatAuthenticatedUser,
  getAuthenticatedUser,
} from "@/lib/auth/session";
import { isPublicSupabaseConfigured } from "@/lib/env/public";

const WORKFLOW_HIGHLIGHTS = [
  {
    step: "01",
    title: "Leads & Site Surveys",
    detail:
      "Qualify residential and commercial solar inquiries, track follow-ups, and capture roof, DISCOM, and sanctioned-load site data.",
  },
  {
    step: "02",
    title: "Solar Sizing & Catalogue",
    detail:
      "Model kW capacity, PM Surya Ghar residential estimates, C&I export splits, and company-specific product pricing.",
  },
  {
    step: "03",
    title: "Branded Proposals & Acceptance",
    detail:
      "Issue GST-compliant quotations with immutable PDFs and customer-facing proposal links for online review and sign-off.",
  },
] as const;

export default async function HomePage() {
  const supabaseReady = isPublicSupabaseConfigured();
  const user = await getAuthenticatedUser();
  const account = user ? formatAuthenticatedUser(user) : null;

  return (
    <div className="flex min-h-screen flex-col bg-[#FAF9F5] text-[#1A1D1B]">
      <header className="border-b border-[#E4E0D6] bg-white/95 backdrop-blur-xs">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <BrandMark subtitle="Solar Business Operating System" size="sm" />

          <nav aria-label="Primary navigation" className="flex items-center gap-2.5">
            {account ? (
              <>
                <Link
                  href="/workspace"
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Open workspace
                </Link>
                <form action={signOutAction}>
                  <Button type="submit" variant="outline" size="sm">
                    Sign out
                  </Button>
                </form>
              </>
            ) : (
              <>
                <Link
                  href="/login"
                  className={buttonClasses({ variant: "ghost", size: "sm" })}
                >
                  Sign in
                </Link>
                <Link
                  href="/signup"
                  className={buttonClasses({ variant: "primary", size: "sm" })}
                >
                  Create workspace
                </Link>
              </>
            )}
          </nav>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col justify-center px-4 py-12 sm:px-6 sm:py-16">
        <div className="grid items-start gap-10 lg:grid-cols-[1.15fr_0.85fr]">
          <div className="space-y-6">
            <span className="inline-flex items-center gap-2 rounded-md border border-[#E4E0D6] bg-[#F5F2EB] px-3 py-1 text-xs font-medium text-[#1A1D1B]">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 rounded-full bg-[#D97706]"
              />
              Built for Indian Residential &amp; C&amp;I Solar Installers
            </span>

            <h1 className="text-3xl font-semibold tracking-tight text-[#1A1D1B] sm:text-5xl sm:leading-[1.1]">
              Structured solar sales, engineering, and branded proposals in one workspace.
            </h1>

            <p className="max-w-2xl text-base leading-relaxed text-[#6B706B] sm:text-lg">
              SWAFFY SOLAR OS gives solar installation companies isolated tenant
              workspaces for leads, site surveys, solar calculations, equipment
              pricing, and verified customer proposal sign-off.
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-1">
              {account ? (
                <>
                  <Link
                    href="/workspace"
                    className={buttonClasses({ variant: "primary", size: "lg" })}
                  >
                    Continue as {account.fullName}
                  </Link>
                  <span className="text-xs text-[#6B706B]">
                    Signed in as {account.email}
                  </span>
                </>
              ) : (
                <>
                  <Link
                    href="/signup"
                    className={buttonClasses({ variant: "primary", size: "lg" })}
                  >
                    Get started
                  </Link>
                  <Link
                    href="/login"
                    className={buttonClasses({ variant: "outline", size: "lg" })}
                  >
                    Sign in to workspace
                  </Link>
                </>
              )}
            </div>

            {!supabaseReady && !account ? (
              <p className="text-xs text-[#8A4B08]">
                Configure Supabase public credentials in environment settings to enable sign in.
              </p>
            ) : null}
          </div>

          <aside
            aria-label="Core solar operational workflow"
            className="rounded-xl border border-[#E4E0D6] bg-white p-6 shadow-[0_1px_3px_rgba(26,29,27,0.05)]"
          >
            <div className="border-b border-[#E4E0D6] pb-3.5">
              <p className="swaffy-kicker">End-to-End Flow</p>
              <h2 className="mt-1 text-base font-semibold text-[#1A1D1B]">
                From site inquiry to customer acceptance
              </h2>
            </div>

            <ol className="mt-4 space-y-4">
              {WORKFLOW_HIGHLIGHTS.map((item) => (
                <li
                  key={item.step}
                  className="flex gap-3.5 rounded-lg border border-[#E4E0D6] bg-[#FAF9F5] p-3.5"
                >
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#164E33] font-mono text-xs font-semibold text-white">
                    {item.step}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-[#1A1D1B]">
                      {item.title}
                    </p>
                    <p className="mt-0.5 text-xs leading-relaxed text-[#6B706B]">
                      {item.detail}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          </aside>
        </div>

        <section
          aria-label="Platform capabilities"
          className="mt-12 grid gap-4 border-t border-[#E4E0D6] pt-8 sm:grid-cols-3"
        >
          <div className="rounded-xl border border-[#E4E0D6] bg-white p-5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
              Supported Segments
            </p>
            <p className="mt-1.5 text-sm font-semibold text-[#1A1D1B]">
              Residential, Commercial &amp; Industrial, and Hybrid EPCs
            </p>
            <p className="mt-1 text-xs text-[#6B706B]">
              Separate residential subsidy guidance and commercial tariff modeling.
            </p>
          </div>

          <div className="rounded-xl border border-[#E4E0D6] bg-white p-5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
              Tenant Isolation
            </p>
            <p className="mt-1.5 text-sm font-semibold text-[#1A1D1B]">
              Company-scoped data &amp; role boundaries
            </p>
            <p className="mt-1 text-xs text-[#6B706B]">
              Separate branding, GST profiles, product margins, and staff access per company.
            </p>
          </div>

          <div className="rounded-xl border border-[#E4E0D6] bg-white p-5">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#6B706B]">
              Proposal Governance
            </p>
            <p className="mt-1.5 text-sm font-semibold text-[#1A1D1B]">
              Server-authoritative GST &amp; immutable snapshots
            </p>
            <p className="mt-1 text-xs text-[#6B706B]">
              Every sent quotation preserves frozen pricing, terms, and PDF verification.
            </p>
          </div>
        </section>
      </main>

      <footer className="border-t border-[#E4E0D6] bg-[#F5F2EB]">
        <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-4 text-xs text-[#6B706B] sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <span className="font-medium text-[#1A1D1B]">SWAFFY SOLAR OS</span>
          <span>Multi-tenant operations software for solar installation businesses</span>
        </div>
      </footer>
    </div>
  );
}
