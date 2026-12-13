# SWAFFY SOLAR OS — Database Architecture

## 1. Multi-Tenant Data Model

SWAFFY SOLAR OS runs on **one shared Supabase PostgreSQL database** with **Supabase Auth** managing global user identities (`auth.users`) and tenant data isolated inside independent **company workspaces** via `company_id` and PostgreSQL Row Level Security (RLS).

### Core Principles
1. **Identity vs. Membership Separation**:
   - `public.profiles` represents an individual human identity (`id` 1:1 with `auth.users.id`).
   - `public.company_memberships` links a `profile` to a `company` with a scoped `role` and `status`.
   - A single user can belong to multiple companies with different roles in each workspace.
2. **Every Future Company Record Carries `company_id`**:
   - All domain tables added in upcoming milestones (leads, surveys, solar calculations, equipment, quotations, projects, invoices, payments, service tickets) must include `company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT`.
3. **Explicit Delete Integrity**:
   - Tenant-critical foreign keys use `ON DELETE RESTRICT` rather than `ON DELETE CASCADE` so deleting a user or company cannot silently wipe business records.

---

## 2. Foundational Tables (Steps 3A & 3A.2)

```text
auth.users (Supabase Auth)
  │
  ├── 1:1 ──▶ public.profiles (id = auth.users.id)
  │             │
  │             └── 1:N ──▶ public.company_memberships ◀── N:1 ── public.companies
  │                                                                 │
  └── 1:N (owner_user_id) ─────────────────────────────────────────┘│
                                                                    │
                                           1:1 ──▶ public.company_settings
```

### A. `public.profiles`
- **Purpose**: Global user profile independent of any single company.
- **Columns**: `id` (PK → `auth.users.id`), `full_name`, `email` (case-insensitive unique partial index), `avatar_url`, `phone`, `created_at`, `updated_at`.
- **Constraints**: Length and format checks; `avatar_url` must be `NULL` or pass `private.is_valid_media_url()` (`https://` or `{uuid}/...` storage object path, max 2048 chars); optional metadata fields default cleanly so auth signups without metadata never fail.

### B. `public.companies`
- **Purpose**: Independent company workspace supporting `residential`, `commercial`, or `both` business types.
- **Columns**: `id` (UUID PK via `pg_catalog.gen_random_uuid()`), `name`, `slug` (unique lowercase kebab-case), `business_type`, `logo_url` (validated via `private.is_valid_media_url()`), `primary_color` (`#RRGGBB`), `owner_user_id` (`auth.users.id`, `ON DELETE RESTRICT`), `created_at`, `updated_at`.
- **Ownership Invariant**: `owner_user_id` is locked against direct table updates across all roles until a dedicated, audited ownership-transfer workflow is introduced.

### C. `public.company_memberships`
- **Purpose**: Connects a user (`profiles.id`) to a company (`companies.id`) with a company-scoped role and status.
- **Columns**: `id` (UUID PK via `pg_catalog.gen_random_uuid()`), `company_id`, `user_id`, `role`, `status` (`active | invited | suspended`), `joined_at`, `created_at`, `updated_at`.
- **Constraints & Invariants**:
  - `UNIQUE (company_id, user_id)`
  - `UNIQUE INDEX company_memberships_single_active_owner_idx ON (company_id) WHERE role = 'owner' AND status = 'active'`
  - `CHECK (status <> 'active' OR joined_at IS NOT NULL)`
  - Trigger invariants (`guard_membership_insert`, `guard_membership_update`, `guard_membership_delete`) enforce that an `owner` membership is always `active`, always matches `companies.owner_user_id`, and cannot be deleted, demoted, suspended, or reassigned.
  - Deferred commit-time constraint triggers (`trg_companies_require_active_owner`, plus event-specific `trg_company_memberships_{insert,update,delete}_require_active_owner` via `private.verify_company_owner_invariant()` and `private.assert_company_active_owner()`) ensure every company has exactly one active matching owner membership at transaction commit.
  - Indexed on `(user_id, status)` and `(company_id, status, role)`.

### D. `public.company_settings`
- **Purpose**: Stores non-secret per-company defaults (one row per company).
- **Columns**: `id` (UUID PK via `pg_catalog.gen_random_uuid()`), `company_id` (unique FK → `companies.id`), `currency_code` (default `INR`), `timezone` (default `Asia/Kolkata`), `business_config` (`jsonb`), `quotation_defaults` (`jsonb`), `notification_preferences` (`jsonb`), `created_at`, `updated_at`.
- **Security Rule**: Integration secrets (API tokens, webhook signing keys, service-role keys) must **never** be stored in `company_settings`.

---

## 3. Migrations & Ordering

Migrations reside in `supabase/migrations/`:

1. `20261208000001_extensions_and_private_schema.sql` — `private` schema, `private.set_updated_at()` trigger helper.
2. `20261208000002_core_tables.sql` — `profiles`, `companies`, `company_memberships`, `company_settings`, constraints, indexes, and `updated_at` triggers.
3. `20261208000003_rls_helpers_and_policies.sql` — RLS enablement, `private.*` helpers, initial triggers, grants, and RLS policies.
4. `20261208000004_secure_company_and_profile_functions.sql` — `private.handle_new_user()`, `private.handle_auth_user_email_updated()`, and `public.create_company_workspace()`.
5. `20261208000005_security_remediation.sql` — Forward-only security remediation: revokes direct `INSERT` on `company_memberships`, restricts `shares_active_company()` to `active` memberships, adds database-level owner invariants, hardens all functions to `SET search_path = ''`, adds URL validation constraints, adds bounded auto-slug collision retry, uses `pg_catalog.gen_random_uuid()`, and handles duplicate email conflicts clearly.
6. `20261208000006_harden_deferred_owner_triggers.sql` — Replaces the combined membership constraint trigger with event-specific `INSERT`/`UPDATE`/`DELETE` deferred triggers and `private.assert_company_active_owner()` so both `OLD.company_id` and `NEW.company_id` are validated independently without duplicate checks when unchanged.
7. `20261208000007` – `20261211000018` — Leads, Site Surveys, Solar Calculator, Products/Pricing, Quotation Settings, Quotations Core, PDF & Sharing, Projects & EPC Tracking, and Inventory Foundation (migrations `0012`–`0018` remain local/undeployed as staged milestones).
8. `20261212000019_inventory_stock_operations_foundation.sql` *(local/undeployed)* — Milestone 3.1.3.2 Stock Operations Database Foundation: `inventory_action_idempotency`, `inventory_reorder_audit_logs` + `set_inventory_reorder_level_atomic`, `company_products.is_serial_tracked` + `inventory_serial_numbers` + `inventory_movement_serials` with deferred serial parity triggers, `record_opening_stock_atomic`, `record_stock_adjustment_in_atomic`, and `record_stock_adjustment_out_atomic`.
9. `20261212000020_inventory_stock_operations_remediation.sql` *(local/undeployed)* — Forward remediation for Milestone 3.1.3.2 audit findings: moves idempotency lock/lookup ahead of mutable state & `FOR SHARE` checks (`M-01`), adds deterministic per-balance `inv_bal:` xact advisory locking across all 4 stock RPCs (`M-02`), validates resulting numeric valuation/cost bounds pre-cast (`L-01`), and adds immutable identity protection trigger `trg_inventory_serial_numbers_guard_write` on `inventory_serial_numbers` (`L-02`).
10. `20261212000021_inventory_transfers_and_damage_lifecycle.sql` *(local/undeployed)* — Milestone 3.1.3.3.3 Warehouse Transfers & Damage Lifecycle Foundation: `company_transfer_counters` + `private.allocate_transfer_number()`, `inventory_transfers`, `inventory_transfer_lines`, `inventory_transfer_serials`, `inventory_damage_recovery_requests`, `inventory_damage_recovery_request_serials` (with per-serial partial unique pending reservation index), expanded `inventory_action_idempotency` operational/financial scoping, `private.settle_warehouse_transfer_line_stock()`, and 10 atomic `SECURITY DEFINER` RPCs (`dispatch_warehouse_transfer_atomic`, `transfer_inventory_direct_atomic`, `receive_warehouse_transfer_atomic`, `cancel_warehouse_transfer_atomic`, `mark_inventory_damaged_atomic`, `request_damage_recovery_review_atomic`, `cancel_damage_recovery_request_atomic`, `reject_damage_recovery_request_atomic`, `recover_damaged_inventory_atomic`, `write_off_damaged_inventory_atomic`).

### Extension & UUID Note
- PostgreSQL 13+ provides `pg_catalog.gen_random_uuid()` natively, so `pgcrypto` is not required for UUID defaults. Migration `0005` switches table defaults and RPC calls to `pg_catalog.gen_random_uuid()` (without dropping `pgcrypto` in case Supabase `auth` relies on it in `extensions`). Any future extensions must be installed explicitly `WITH SCHEMA extensions`.

### Migration Hygiene Rules
- Never rewrite or edit committed migrations after they have been applied; always create a new numbered migration for schema or policy changes.
- Keep `src/types/database.ts` aligned with committed migrations (using shared domain unions from `src/lib/permissions/roles.ts` to avoid type drift).

### Applying Migrations Locally (Once Supabase CLI / DB Is Connected)
```bash
supabase db reset
# or against a linked staging project after review:
supabase db push
```
