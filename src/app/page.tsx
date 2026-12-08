import { isPublicSupabaseConfigured, publicEnv } from "@/lib/env/public";

const LIFECYCLE_STAGES = [
  "Marketing",
  "Leads",
  "Qualification",
  "Site Survey",
  "Solar Calculation",
  "Quotation",
  "Won Deal",
  "Customer",
  "Project",
  "Installation",
  "Invoice",
  "Payment",
  "After-sales Service",
] as const;

export default function HomePage() {
  const supabaseReady = isPublicSupabaseConfigured();

  return (
    <div className="min-h-screen flex flex-col">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-amber-500 text-sm font-bold text-slate-950"
            >
              S
            </span>
            <div>
              <p className="text-sm font-semibold tracking-tight text-slate-900">
                SWAFFY SOLAR OS
              </p>
              <p className="text-xs text-slate-500">
                Indian Solar Business Operating System
              </p>
            </div>
          </div>

          <span className="inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700">
            Foundation Stage
          </span>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col justify-center px-6 py-14 sm:py-20">
        <div className="max-w-3xl space-y-6">
          <p className="text-xs font-semibold uppercase tracking-widest text-amber-700">
            Multi-Tenant Solar EPC &amp; Installer Platform
          </p>

          <h1 className="text-3xl font-semibold tracking-tight text-slate-900 sm:text-5xl">
            From marketing spend to money collected.
          </h1>

          <p className="text-base leading-relaxed text-slate-600 sm:text-lg">
            SWAFFY SOLAR OS is a unified workspace for Indian residential, commercial, and
            industrial solar businesses—connecting lead capture, site surveys, solar
            engineering calculations, quotations, project delivery, invoicing, and
            after-sales service.
          </p>
        </div>

        <section
          aria-label="System foundation status"
          className="mt-12 grid gap-4 border-t border-slate-200 pt-8 sm:grid-cols-3"
        >
          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Supported Segments
            </p>
            <p className="mt-2 text-sm font-medium text-slate-900">
              Residential, Commercial &amp; Industrial, and Hybrid EPCs
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Architecture
            </p>
            <p className="mt-2 text-sm font-medium text-slate-900">
              Next.js App Router · TypeScript · Tailwind · Supabase
            </p>
          </div>

          <div className="rounded-lg border border-slate-200 bg-white p-5">
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Environment Readiness
            </p>
            <p className="mt-2 text-sm font-medium text-slate-900">
              {supabaseReady
                ? "Supabase public credentials detected"
                : "Running locally without Supabase keys"}
            </p>
            <p className="mt-1 font-mono text-xs text-slate-500">
              {publicEnv.NEXT_PUBLIC_APP_URL}
            </p>
          </div>
        </section>

        <section
          aria-label="Connected solar business lifecycle"
          className="mt-10 rounded-lg border border-slate-200 bg-white p-6"
        >
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
            Connected Business Lifecycle
          </h2>
          <ol className="mt-4 flex flex-wrap items-center gap-2 text-xs font-medium text-slate-700">
            {LIFECYCLE_STAGES.map((stage, index) => (
              <li key={stage} className="flex items-center gap-2">
                <span className="rounded-md bg-slate-100 px-2.5 py-1 text-slate-800">
                  {stage}
                </span>
                {index < LIFECYCLE_STAGES.length - 1 ? (
                  <span aria-hidden="true" className="text-slate-400">
                    →
                  </span>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      </main>

      <footer className="border-t border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-col gap-2 px-6 py-4 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <span>SWAFFY SOLAR OS — Core Application Bootstrap</span>
          <span>Step 2 Foundation · Multi-tenant modules pending</span>
        </div>
      </footer>
    </div>
  );
}
