# SWAFFY SOLAR OS — Security, RLS & Role-Permission Design

## 1. Multi-Tenant Threat Model & Defense Layers

Every company workspace shares one PostgreSQL database, so isolation is enforced at **multiple independent layers**:
1. **PostgreSQL Row Level Security (RLS)** on every tenant table.
2. **Least-privilege table & column `GRANT`s** (`anon` has zero table access; `authenticated` has explicit column-level update grants and no direct `INSERT` on `company_memberships`).
3. **Database invariant triggers** (`BEFORE INSERT/UPDATE/DELETE` plus `DEFERRABLE INITIALLY DEFERRED` commit-time constraint triggers `trg_companies_require_active_owner` and event-specific `trg_company_memberships_{insert,update,delete}_require_active_owner`) protecting ownership and preventing privilege escalation even against unintended privileged server queries.
4. **Hardened `SECURITY DEFINER` and trigger functions** using `SET search_path = ''` and fully schema-qualified references.
5. **Server-side RBAC guards** (`src/lib/permissions/guards.ts`) paired with `server-only` Supabase clients (`src/lib/supabase/server.ts` / `admin.ts`).

Frontend UI checks and TypeScript permission helpers are application-level conveniences and **never** replace PostgreSQL RLS. Future domain tables (`customers`, `projects`, `leads`, `surveys`, `quotations`) must enforce company isolation and assignment-level access directly in PostgreSQL RLS.

---

## 2. RLS Policies & Anti-Recursion Architecture

### Why `private.*` `SECURITY DEFINER` Helpers Are Used
Querying `company_memberships` inside an RLS policy on `company_memberships` causes PostgreSQL infinite recursion (`42P17`). To prevent recursion safely:
- Membership predicate functions live in the `private` schema (excluded from PostgREST `/rpc/`):
  - `private.is_active_company_member(_company_id uuid)`
  - `private.is_company_admin(_company_id uuid)`
  - `private.shares_active_company(_other_user_id uuid)` — requires **both** viewer and target user to hold `status = 'active'` in the same company (`invited` and `suspended` users are excluded).
- Every helper reads `auth.uid()` internally—it **never** accepts a caller-supplied `user_id` parameter.
- Every helper and trigger function uses `SET search_path = ''` with fully schema-qualified references (`public.*`, `pg_catalog.*`, `auth.*`).

### Table-by-Table Policy Summary

| Table | `SELECT` | `INSERT` | `UPDATE` | `DELETE` |
| :--- | :--- | :--- | :--- | :--- |
| **`profiles`** | Self (`id = auth.uid()`) OR active shared-company colleagues | Denied directly (provisioned by `auth.users` trigger) | Self only (`full_name`, `avatar_url`, `phone` column grants) | Denied |
| **`companies`** | Active company members only | Denied directly (must use `create_company_workspace()` RPC) | `owner` / `company_admin` only (`owner_user_id` locked unconditionally by column grant + trigger) | Denied |
| **`company_memberships`** | Own rows OR active members of same company | Denied directly from `authenticated` (future invitation acceptance flow required) | `owner` / `company_admin` for **non-privileged** roles on other users (`owner` invariants enforced across all roles) | `owner` / `company_admin` for **non-privileged** roles on other users (`active owner` deletion blocked across all roles) |
| **`company_settings`** | Active company members only | Denied directly (created atomically by `create_company_workspace()`) | `owner` / `company_admin` (`company_id` locked by column grant) | Denied |

---

## 3. Media URL Validation (`avatar_url` & `logo_url`)

- Validated in PostgreSQL via `private.is_valid_media_url(text)` on `profiles.avatar_url` and `companies.logo_url`:
  - Maximum length: `2048` characters.
  - Accepted formats:
    1. `https://` URLs without whitespace, quotes, angle brackets, or backticks.
    2. UUID-prefixed Supabase Storage object paths (`{uuid}/{relative/path}`) matching the planned storage structure in `PROJECT_ARCHITECTURE.md`, with `..` path traversal rejected.
  - `javascript:`, `data:`, `file:`, `http:`, and empty strings are rejected at the constraint layer.
- During signup (`private.handle_new_user`), empty or invalid `avatar_url` metadata is sanitized to `NULL` so signup never fails.
- **Frontend requirement**: Client components rendering `avatar_url` or `logo_url` must still validate URLs (e.g., via `src/lib/utils/validation.ts`) and resolve private storage paths into short-lived signed URLs rather than trusting raw strings.

---

## 4. Secure Company Creation (`public.create_company_workspace`)

Direct `INSERT` into `public.companies` is revoked from `authenticated`. All workspace creation goes through `public.create_company_workspace(p_name, p_business_type, p_slug, p_primary_color)`:
- `SECURITY DEFINER` with `SET search_path = ''` and `REVOKE ALL ... FROM PUBLIC; GRANT EXECUTE ... TO authenticated;`.
- Validates `auth.uid() IS NOT NULL` (caller cannot choose a different owner).
- Validates name length (`2–120`), `business_type` (`residential | commercial | both`), hex color, and slug format.
- Uses a bounded retry loop (up to 6 attempts) catching `companies_slug_unique` violations only when auto-generating slugs, while rejecting duplicate user-supplied slugs cleanly and re-raising unrelated errors immediately.
- Atomically creates profile fallback (if absent), company (`owner_user_id = auth.uid()`), initial `company_settings`, and active `owner` membership, rolling back completely on any failure.

---

## 5. Profile Provisioning (`private.handle_new_user`)

- Triggered `AFTER INSERT ON auth.users` (plus email-sync trigger `AFTER UPDATE OF email ON auth.users`).
- Maps `profiles.id = auth.users.id` and `SET search_path = ''`.
- Safely sanitizes optional `full_name` / `name` / `avatar_url` / `phone` and checks for conflicting email addresses with an explicit domain exception rather than an ambiguous constraint failure.
- **Never** reads `role`, `company_id`, or admin flags from `raw_user_meta_data` or `raw_app_meta_data`.

---

## 6. Central Role-Permission Matrix (`src/lib/permissions/`)

Role permissions are defined centrally in TypeScript (`src/lib/permissions/roles.ts`, `permissions.ts`, `guards.ts`):
- **`owner`**: Full company control, including billing, ownership transfer, and privileged team administration.
- **`company_admin`**: Operational management, company settings, calculator configuration, company-wide customer/project visibility, and non-privileged team management. Cannot assign/modify `owner` or `company_admin`.
- **`sales_manager`**: Marketing attribution, all leads, team lead assignment, company-wide customer visibility (`customers:read_all`), draft/approve/send quotations, reports.
- **`sales_executive`**: Assigned leads, follow-ups, assigned customers (`customers:read_assigned`), solar calculator usage, draft quotations.
- **`surveyor`**: Assigned site surveys, assigned customers (`customers:read_assigned`), technical data submission, calculator usage.
- **`project_manager`**: Assigned projects (`projects:read_assigned`, `projects:manage`), assigned customers/surveys/quotations, survey technical approval.
- **`operations`**: Procurement, company-wide project/customer coordination (`projects:read_all`, `customers:read_all`).
- **`finance`**: Invoices, GST billing, payment collection records, financial reports (`customers:read_all`, `projects:read_all`).
- **`service`**: After-sales support tickets, warranty & AMC records (`customers:read_assigned`, `projects:read_assigned`).

---

## 7. Deployment Checklist & Future Controls

### Mandatory Supabase Deployment Verification Checklist
1. Confirm `private` is **NOT** listed in Supabase API **Exposed schemas** (`db-schemas` — only `public` / `graphql_public`).
2. Confirm `supabase/migrations/20261208000001..0006` apply cleanly in order (`supabase db reset` / `supabase db push`).
3. Execute [rls_verification.sql](file:///D:/SWAFFY%20SOLAR%20OS/tests/security/rls_verification.sql) against the provisioned PostgreSQL database and verify all assertions pass inside the rollback transaction.
4. Verify `SUPABASE_SERVICE_ROLE_KEY` is configured only in server-only runtime secrets (never prefixed `NEXT_PUBLIC_`).

### Deferred Platform Controls (Not Yet Implemented)
- **Workspace quotas & signup rate limiting**: Per-user company creation quotas and auth/RPC rate limiting must be added at the API/Edge layer prior to open public signup.
- **Invitation workflow**: `company_invitations` table with verified email/token acceptance before adding teammates to `company_memberships`.
- **Audited ownership transfer**: Dedicated, audited, atomic `SECURITY DEFINER` workflow if ownership transfer is required later.
- **Database audit log table**: Persistent `audit_logs` table for membership, settings, quotation, and financial events, plus append-only `inventory_reorder_audit_logs` and scoped `inventory_action_idempotency` (`operations` users may only read their own strictly non-financial operational idempotency payloads — `set_reorder_level`, `dispatch_transfer`, `direct_transfer`, `receive_transfer`, `cancel_transfer`, `damage_mark`, `damage_recovery_request`, `damage_recovery_cancel` — and cannot execute or read `opening_stock`, stock adjustments, `damage_recovery_reject`, `damage_recovery`, or `damage_writeoff`).
