# SWAFFY SOLAR OS — Development Roadmap

This roadmap sequences SWAFFY SOLAR OS from the current foundation to a production multi-tenant SaaS platform, ensuring each layer is verified before building on top of it.

---

## Milestone 1: Project Inspection & Foundation *(Current Step — Completed)*
- Inspect existing workspace (`D:\SWAFFY SOLAR OS`) and audit existing solar calculator (`D:\Solar Calculator`).
- Establish scalable Next.js App Router + Supabase directory structure.
- Create `.env.example`, `.gitignore`, `README.md`, `PROJECT_ARCHITECTURE.md`, `DEVELOPMENT_ROADMAP.md`, and `CALCULATOR_AUDIT.md`.
- **Exit gate**: Documentation and structure approved; no premature application/auth/DB implementation.

---

## Milestone 2: Core App Bootstrap & Tooling
- Initialize Next.js (App Router), TypeScript, Tailwind CSS, linting, and unit test runner (`vitest` or Node test runner).
- Set up shared UI primitives (design tokens, buttons, cards, forms, empty/loading/error states) and layout foundations.
- Add Supabase client factories (`browser`, `server`, `admin` server-only) and typed environment validation.
- **Exit gate**: App compiles cleanly (`npm run build`), lints cleanly, and passes smoke tests.

---

## Milestone 3: Identity, Multi-Tenant Database Schema & RLS
- Design and apply initial Supabase SQL migrations:
  - `user_profiles`, `companies` (with segment type: `residential` / `commercial` / `both`), `company_memberships`, `roles` / permissions, `company_invitations`.
  - `audit_logs` table for sensitive operations.
- Enable and test strict PostgreSQL Row Level Security (RLS) across all tenant tables (`company_id` isolation).
- Build Supabase Auth flows (sign up, login, password reset, session middleware) and workspace switcher / company onboarding.
- **Exit gate**: Cross-tenant isolation tests prove User A in Company 1 cannot read or mutate Company 2 data.

---

## Milestone 4: Solar Calculator Engine Integration & Persistence
- Port pure calculation formulas from `D:\Solar Calculator\src\utils\solarCalculations.js` into typed TypeScript modules under `src/features/calculator/`.
- Preserve existing residential PM Surya Ghar calculations while:
  - Fixing the clamped-kW savings over-estimation bug.
  - Wiring itemized cost components, rounding methods, and display toggles.
  - Adding Commercial & Industrial (C&I) calculation mode (no residential subsidy, >10 kW sizing, C&I tariff/tax assumptions).
- Create `calculator_configs` (per-company assumptions + DISCOM catalog) and `solar_calculations` (saved snapshots linked to leads/surveys/customers).
- Integrate reusable UI components (`BillSlider`, `SolarHouseVisual`, `SavingsComparisonChart`, `TheInvestmentCard`, `DetailedSolarAssessment`) into the Next.js workspace and optional public lead-capture mode.
- **Exit gate**: Unit test suite covers residential, C&I, boundary cases, and config overrides; calculations persist to Supabase per `company_id`.

---

## Milestone 5: Marketing Attribution, Leads & Site Surveys
- Implement Lead & Pipeline module (`leads`, `lead_activities`, marketing campaign/source attribution).
- Implement Site Survey module (`site_surveys`) with mobile-friendly field capture (roof dimensions, shading notes, sanctioned load, phase, DISCOM info) and private Supabase Storage uploads for roof photos and electricity bills.
- Link Leads ↔ Site Surveys ↔ Solar Calculations seamlessly.
- **Exit gate**: A lead created from marketing or manual entry progresses through qualification, site survey, and saved solar calculation without re-entering data.

---

## Milestone 6: Equipment Catalog, Pricing & Quotation Generator
- Build company Equipment Catalog (`modules`, `inverters`, `structures`, `bos_items`, `services`) and Tax/Terms presets.
- Build Draft Quotation engine that auto-populates from:
  - Company branding & bank/terms settings
  - Customer/Lead profile
  - Site survey
  - Saved solar calculation snapshot
  - Selected equipment & tax rules
- Enforce strict non-invention rules (flag missing specs/prices instead of guessing) and explicit human review/approval before marking a quote as `sent` or generating PDF.
- **Exit gate**: End-to-end quote draft generation, revision versioning, approval workflow, and PDF export verified.

---

## Milestone 7: Won Deals, Customers & Project Operations
- Deal Won conversion creates/links a permanent `customer` and `project`.
- Track project stages: Engineering/Design, DISCOM Application, Net-Metering, Material Procurement, Installation Checklist, Commissioning, and PM Surya Ghar Subsidy Tracking (for residential).
- Role-based views for project engineers and installation teams.
- **Exit gate**: Complete handoff from won quotation to commissioned installation verified.

---

## Milestone 8: Finance, Payments & After-Sales Service
- Milestone invoicing (advance, dispatch, commissioning, final), GST line items, payment collection logs, and outstanding receivables tracking.
- Marketing-spend-to-money-collected attribution (`Growth & Insights` dashboards).
- After-sales Service module: warranty registry, AMC contracts, preventive maintenance reminders, and support tickets.
- **Exit gate**: End-to-end "marketing spend to money collected" audit trail works across both residential and C&I workflows.

---

## Milestone 9: Hardening, QA & Production Launch
- Full security audit (RLS coverage, server-side RBAC, storage signed URLs, secret scanning).
- Performance & mobile responsiveness audit.
- Vercel production deployment, GitHub CI checks, and backup/monitoring setup.
