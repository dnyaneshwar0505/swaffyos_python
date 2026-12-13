# SWAFFY SOLAR OS — Project Architecture

## 1. Architectural Vision

SWAFFY SOLAR OS is a **shared multi-tenant SaaS platform** designed for Indian solar EPCs, installation companies, and solar entrepreneurs. Its core positioning is:

> **"From marketing spend to money collected."**

It connects every stage of the solar business lifecycle inside a single workspace per company:

`Marketing → Leads → Qualification → Site Survey → Solar Calculation → Quotation → Won Deal → Customer → Project → Installation → Invoice → Payment → After-sales Service`

---

## 2. Implemented Core Foundation (Step 2)

The application core is now initialized with:
- **Next.js App Router + React + TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`)**
- **Tailwind CSS v4** (`@tailwindcss/postcss` + `src/app/globals.css`)
- **ESLint** (`eslint` + `eslint-config-next`)
- **Vitest** (`vitest.config.ts` with `@/*` path alias and `tests/foundation.test.ts`)
- **Typed Environment Validation (`src/lib/env/`)**:
  - `src/lib/env/public.ts`: Validates `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, and `NEXT_PUBLIC_SUPABASE_ANON_KEY` with Zod. Allows running locally without Supabase credentials while providing `getPublicSupabaseEnv()` for explicit failure when Supabase is invoked unconfigured.
  - `src/lib/env/server.ts`: Protected by `import "server-only"`. Validates `SUPABASE_SERVICE_ROLE_KEY` and `DATABASE_URL` strictly on the server via `getServerSupabaseAdminEnv()`.
- **Scoped Supabase Clients (`src/lib/supabase/`)**:
  - `src/lib/supabase/client.ts`: Browser client via `@supabase/ssr` (`createBrowserClient`) using only the public anon key (RLS always enforced).
  - `src/lib/supabase/server.ts`: Server client via `@supabase/ssr` (`createServerClient` + Next.js async `cookies()`) protected with `import "server-only"`, using the public anon key so user-scoped queries obey PostgreSQL RLS.
  - `src/lib/supabase/admin.ts`: Privileged admin client via `@supabase/supabase-js` (`createClient` with `SUPABASE_SERVICE_ROLE_KEY`), protected with `import "server-only"` and non-persistent session settings. Reserved strictly for trusted server-side operations.
- **Minimal Starting Foundation Page (`src/app/layout.tsx`, `src/app/page.tsx`)**:
  - Responsive, uncluttered SaaS foundation shell introducing SWAFFY SOLAR OS, supported segments, and live environment readiness without premature dashboard, auth, or CRM implementation.

---

## 3. Multi-Tenancy, Database & RBAC Foundation (Step 3A)

### Shared Infrastructure, Strict Logical Isolation
- **One codebase & application**: Next.js (App Router) + TypeScript + Tailwind CSS deployed on Vercel.
- **One authentication system**: Supabase Auth (`auth.users`).
- **One shared database**: Supabase PostgreSQL (`supabase/migrations/20261208000001..0004`).
- **One storage layer**: Supabase Storage with company-scoped object paths and signed URLs.

### Identity vs. Company Membership
User identity is strictly separated from company membership:
1. `public.profiles` represents individual human identities (`id` 1:1 with `auth.users.id`), provisioned safely by `private.handle_new_user()` with sanitized optional metadata and validated `avatar_url`.
2. `public.companies` represents independent tenant workspaces (`owner_user_id` locked against direct updates across all roles until an audited transfer workflow exists, `logo_url` validated).
3. `public.company_memberships` links users to companies with per-workspace roles (`owner`, `company_admin`, `sales_manager`, `sales_executive`, `surveyor`, `project_manager`, `operations`, `finance`, `service`) and statuses (`active`, `invited`, `suspended`). Direct client `INSERT` is revoked to prevent forced memberships; active-owner invariants are enforced by partial unique index and database triggers.
4. `public.company_settings` stores one non-secret configuration record per company (`INR`, `Asia/Kolkata`, defaults).
5. Workspace creation is atomic via `public.create_company_workspace(...)`, which forces `owner_user_id = auth.uid()`, uses a bounded retry loop for auto-generated slug collisions, and prevents partial setup.

### Tenant Data Isolation & Central RBAC
- PostgreSQL RLS is enabled on all core tables (`supabase/migrations/20261208000001..0005`) using non-recursive `private.*` `SECURITY DEFINER` predicates with `SET search_path = ''` and fully schema-qualified references.
- Client RLS policies forbid users from self-promoting, directly inserting memberships, or modifying `owner`/`company_admin` rows.
- Central TypeScript role permissions live in `src/lib/permissions/` (`roles.ts`, `permissions.ts`, `guards.ts`) with assigned-vs-all scoping (`customers:read_assigned`/`customers:read_all`, `projects:read_assigned`/`projects:read_all`). TypeScript guards never replace PostgreSQL RLS.
- Detailed documentation: [DATABASE_ARCHITECTURE.md](./docs/DATABASE_ARCHITECTURE.md), [SECURITY_AND_RLS.md](./docs/SECURITY_AND_RLS.md), and [SECURITY_REMEDIATION_REPORT.md](./docs/SECURITY_REMEDIATION_REPORT.md).

---

## 4. Business Segments (Residential, Commercial & Industrial, Both)

A company's profile defines its enabled segments (`residential`, `commercial_industrial`, or `both`). Both segments operate inside the **same shared company workspace** while adapting workflow fields, calculator assumptions, and proposal templates:

| Dimension | Residential | Commercial & Industrial (C&I) |
| :--- | :--- | :--- |
| **Typical Sizing** | 1 kW – 10+ kW (home/society) | 10 kW – 1 MW+ (factories, offices, warehouses) |
| **Subsidy / Policy** | PM Surya Ghar: Muft Bijli Yojana (Central CFA) | No PM Surya Ghar CFA; Accelerated Depreciation, GST ITC |
| **Tariff & Metering** | Domestic slabbed tariffs, Net Metering | C&I tariffs, sanctioned load (kVA), demand charges, net/gross metering |
| **Financial Metrics** | Gross cost, subsidy, net cost, payback, 5/25-yr savings | CapEx, tax shield/depreciation, IRR/NPV/LCOE, O&M, escalation |
| **Quotation Template** | Homeowner-friendly visual + subsidy breakdown | Technical BoM, load/generation profile, commercial terms & payment milestones |

---

## 5. End-to-End Entity & Data Flow

1. **Marketing Source / Campaign** → attributes incoming **Leads** (`utm_*`, source, spend).
2. **Leads & Qualification** → tracks contact details, location/DISCOM, monthly bill, segment (`residential` / `commercial`), and qualification status.
3. **Site Surveys** → linked to `lead_id` / `customer_id`; captures roof type, shadow-free area, azimuth/tilt, sanctioned load, phase, DISCOM consumer number, and photos in Supabase Storage.
4. **Solar Calculations** → linked to `lead_id`, `survey_id`, and/or `customer_id`; persists immutable snapshots of `inputs`, `assumptions_snapshot`, `outputs`, and `segment`.
5. **Quotations (Draft → Approved → Sent)** → reads directly from saved company branding, customer record, site survey, solar calculation snapshot, equipment catalog, pricing rules, and tax/payment terms.
   - **Non-invention rule**: Missing specs, prices, tax rates, or assumptions are never fabricated; drafts surface missing fields and require explicit human review/approval before sending.
6. **Won Deal → Customer → Project & Installation** → converts approved quotation into a customer record and execution project (DISCOM application, material dispatch, installation milestones, net-metering inspection, subsidy tracking).
7. **Finance (Invoices & Payments)** → milestone invoices, GST calculations, payment receipts, receivables tracking, and campaign-to-cash ROI attribution.
8. **After-sales Service** → warranty tracking, AMC schedules, cleaning/maintenance tickets, and generation checks.

---

## 6. UX & Navigation Blueprint

Designed for non-technical Indian solar business owners, sales reps, site engineers, and accounts staff:
- **Plain business language**, sensible Indian defaults (`₹`, Lakhs/Crores, kW, sq.ft., DISCOM terms), and minimal repetitive entry.
- **Responsive** across desktop, tablet, and mobile.
- **Progressive disclosure**: Daily workflows stay clean; advanced pricing/tax/guideline configurations live in Settings.
- **Role- and segment-filtered navigation** grouped into 8 top-level sections *(to be implemented in later steps)*:
  1. **Overview**
  2. **Sales & Customers**
  3. **Solar Tools**
  4. **Proposals & Quotations**
  5. **Projects & Operations**
  6. **Finance**
  7. **Growth & Insights**
  8. **Settings & Team**

---

## 7. Security Architecture

1. **Service-role isolation**: `SUPABASE_SERVICE_ROLE_KEY` is strictly server-only (`src/lib/env/server.ts`, `src/lib/supabase/admin.ts`, both guarded with `import "server-only"`) and NEVER imported or exposed in client components or `NEXT_PUBLIC_*` variables.
2. **Database-level isolation**: Supabase RLS enforces `company_id` boundaries even if an application query misses a filter.
3. **Server-side authorization**: All mutations, role changes, quotation approvals, and financial actions verify membership and RBAC permissions on the server (`src/lib/permissions/` + `src/server/services/`).
4. **Never trust client-only checks**: UI hiding/gating is purely UX; security is enforced in server actions/API routes and PostgreSQL RLS.
5. **Audit logging**: Sensitive changes (calculator assumptions, pricing/tax rules, quotation approvals, payment records, role changes) record actor, timestamp, before/after state, and `company_id`.
6. **Secure file storage**: Site photos, electricity bills, survey drawings, and quotation PDFs are stored in private company-prefixed Supabase Storage paths (`{company_id}/...`) accessed via short-lived signed URLs.

---

## 8. Directory Structure

```text
src/
├── app/                   # Next.js App Router (routes, layouts, globals.css)
├── components/
│   ├── ui/                # Shared UI primitives
│   └── layout/            # Shared layout shells
├── features/              # Domain feature modules:
│   ├── dashboard/
│   ├── crm/
│   ├── customers/
│   ├── solar-tools/
│   ├── surveys/
│   ├── quotations/
│   ├── projects/
│   ├── finance/
│   ├── marketing/
│   ├── reports/
│   ├── settings/
│   └── workspaces/
├── lib/
│   ├── auth/              # Auth session & current user resolution (upcoming)
│   ├── env/               # Typed public & server-only Zod environment validation
│   ├── permissions/       # Role definitions & permission guards (upcoming)
│   ├── supabase/          # Browser, server, and admin Supabase client helpers
│   └── utils/             # Shared helpers
├── server/
│   └── services/          # Server-only orchestration & data access services
├── schemas/               # Zod validation schemas shared between server & forms
└── types/                 # Shared TypeScript interfaces & Supabase generated types
supabase/
└── migrations/            # Ordered SQL migrations & RLS policies
tests/                     # Vitest unit, integration, and RLS tests
docs/                      # Deep-dive domain specifications
```
