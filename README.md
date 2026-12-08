# SWAFFY SOLAR OS

**From marketing spend to money collected.**

SWAFFY SOLAR OS is a multi-tenant SaaS operating system built for Indian solar installation companies, EPC businesses, and solar entrepreneurs. It connects the complete solar business journey inside one shared company workspace:

`Marketing → Leads → Qualification → Site Survey → Solar Calculation → Quotation → Won Deal → Customer → Project → Installation → Invoice → Payment → After-sales Service`

## Supported Business Segments

Every company workspace is designed to support:
- **Residential Solar** (including PM Surya Ghar: Muft Bijli Yojana workflows)
- **Commercial & Industrial (C&I) Solar**
- **Hybrid (Both Segments)** inside a single company workspace with segment-specific workflows

## Technology Stack

- **Framework**: Next.js (App Router) + React + TypeScript (`strict: true`)
- **Styling**: Tailwind CSS (`@tailwindcss/postcss`)
- **Database, Auth & Storage (Planned Integration)**: Supabase (`@supabase/supabase-js`, `@supabase/ssr`)
- **Validation**: Zod (`zod`)
- **Testing**: Vitest (`vitest`)
- **Linting**: ESLint (`eslint`, `eslint-config-next`)
- **Deployment & Version Control**: Vercel + GitHub

## Prerequisites

- **Node.js**: v20 or newer (verified with `v24.19.0`)
- **npm**: v10 or newer (verified with `11.17.0`)
- **Git**: Installed locally

## Installation

```bash
npm install
```

## Environment Setup

1. Copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```
2. Fill in your Supabase values when ready for Supabase-backed features:
   - `NEXT_PUBLIC_APP_URL` — Local app URL (defaults to `http://localhost:3000`)
   - `NEXT_PUBLIC_SUPABASE_URL` — Supabase project URL
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` — Supabase public anon key (safe for browser/client with RLS)
   - `SUPABASE_SERVICE_ROLE_KEY` — Server-only privileged key (**never** expose to client code or prefix with `NEXT_PUBLIC_`)

> **Note:** During the current Step 2 foundation stage, the application runs locally even without Supabase credentials configured. Typed environment helpers in `src/lib/env/` validate format and throw clear errors only when a Supabase integration is explicitly invoked without credentials.

## Local Development

Start the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Testing

Run the unit test suite once:

```bash
npm run test
```

Run tests in watch mode:

```bash
npm run test:watch
```

## Linting & Production Build

Run ESLint:

```bash
npm run lint
```

Build and start the production server:

```bash
npm run build
npm run start
```

## Project Structure

```text
swaffy-solar-os/
├── src/
│   ├── app/                  # Next.js App Router pages, root layout, and global CSS
│   ├── components/
│   │   ├── ui/               # Shared reusable UI primitives
│   │   └── layout/           # Shared layout components
│   ├── features/             # Domain feature modules
│   │   ├── dashboard/
│   │   ├── crm/
│   │   ├── customers/
│   │   ├── solar-tools/
│   │   ├── surveys/
│   │   ├── quotations/
│   │   ├── projects/
│   │   ├── finance/
│   │   ├── marketing/
│   │   ├── reports/
│   │   ├── settings/
│   │   └── workspaces/
│   ├── lib/
│   │   ├── auth/             # Authentication & session helpers (upcoming)
│   │   ├── env/              # Typed public & server-only Zod environment validation
│   │   ├── permissions/      # RBAC definitions & server guards (upcoming)
│   │   ├── supabase/         # Browser, server, and privileged admin Supabase clients
│   │   └── utils/            # Shared utilities (e.g., cn)
│   ├── server/
│   │   └── services/         # Trusted server-side domain services (upcoming)
│   ├── schemas/              # Shared Zod schemas
│   └── types/                # Shared TypeScript interfaces & DB types
├── supabase/
│   └── migrations/           # PostgreSQL schema migrations & RLS policies
├── tests/                    # Vitest unit & integration test suites
├── docs/                     # Supplemental architecture & domain specifications
├── .env.example              # Environment variable placeholders
├── CALCULATOR_AUDIT.md       # Audit of the existing Vite/React solar calculator
├── DEVELOPMENT_ROADMAP.md    # Phased delivery milestones
└── PROJECT_ARCHITECTURE.md   # Multi-tenant architecture & security blueprint
```

## Documentation

- [PROJECT_ARCHITECTURE.md](./PROJECT_ARCHITECTURE.md) — Multi-tenant design, implemented Step 2 foundation, Supabase client boundaries, and security principles.
- [CALCULATOR_AUDIT.md](./CALCULATOR_AUDIT.md) — Complete audit of `D:\Solar Calculator` and its safe integration strategy.
- [DEVELOPMENT_ROADMAP.md](./DEVELOPMENT_ROADMAP.md) — Phased implementation plan from foundation to production.
