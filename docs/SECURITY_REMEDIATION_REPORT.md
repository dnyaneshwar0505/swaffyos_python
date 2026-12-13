# SWAFFY SOLAR OS — Database Security Remediation Report (Steps 3A.2, 3A.4 & 3A.6)

## 1. Summary

All findings from **Step 3A.1** (`2 HIGH`, `4 MEDIUM`, `2 LOW`), **Step 3A.3** (`1 HIGH`, `3 LOW`), and **Step 3A.5** (`1 HIGH` in test constraint timing, `2 LOW`) have been remediated using forward-only SQL migrations (`20261208000005_security_remediation.sql` and `20261208000006_harden_deferred_owner_triggers.sql`), refined TypeScript permission boundaries, expanded Vitest unit/invariant tests, and an expanded PostgreSQL RLS verification script.

Existing migrations `0001` through `0005` were **not** modified in Step 3A.6.

---

## 2. Step 3A.2 Finding-by-Finding Remediation Summary

| ID | Original Risk | Correction Implemented | Files Changed |
| :--- | :--- | :--- | :--- |
| **HIGH-1** | **HIGH** — Direct `INSERT` on `company_memberships` + `invited` status in `shares_active_company()` allowed forced cross-tenant membership & profile PII disclosure | Dropped `company_memberships_insert_non_privileged_by_admin` policy; revoked `INSERT` on `public.company_memberships` from `authenticated`; updated `private.shares_active_company()` to require `target.status = 'active'`. | `20261208000005_security_remediation.sql`, `tests/security/rls_verification.sql` |
| **HIGH-2** | **HIGH** — Missing DB-level ownership invariants between `companies.owner_user_id` and `company_memberships` | Added unique partial index `company_memberships_single_active_owner_idx`; updated `guard_company_update()` to block `owner_user_id` updates across all roles; added `guard_membership_insert()`, updated `guard_membership_update()`, and added `guard_membership_delete()` to block deleting, demoting, suspending, or reassigning active owner memberships without using GUC bypasses. | `20261208000005_security_remediation.sql`, `tests/security/rls_verification.sql` |
| **MEDIUM-1** | **MEDIUM** — `pg_temp` / `public` included in `search_path` of trigger and `SECURITY DEFINER` functions | Replaced all functions with `SET search_path = ''` and fully schema-qualified references (`pg_catalog.*`, `public.*`, `auth.*`, `private.*`). | `20261208000005_security_remediation.sql`, `tests/security_invariants.test.ts` |
| **MEDIUM-2** | **MEDIUM** — Unvalidated `avatar_url` and `logo_url` URI schemes & lengths | Added `private.is_valid_media_url(text)` (max 2048 chars, `https://` or `{uuid}/...` storage path, rejects `javascript:`/`data:`/`file:`/`..`); added `CHECK` constraints on `profiles.avatar_url` and `companies.logo_url`; sanitized invalid signup `avatar_url` metadata to `NULL` in `private.handle_new_user()`; added matching TS validator in `src/lib/utils/validation.ts`. | `20261208000005_security_remediation.sql`, `src/lib/utils/validation.ts`, `tests/security_invariants.test.ts` |
| **MEDIUM-3** | **MEDIUM** — Concurrent auto-slug collision race in `create_company_workspace()` | Added a bounded retry loop (up to 6 attempts) catching only `companies_slug_unique` violations for auto-generated slugs, while preserving clean duplicate errors on user-supplied slugs and re-raising unrelated errors immediately. | `20261208000005_security_remediation.sql`, `src/lib/utils/validation.ts`, `tests/security_invariants.test.ts` |
| **MEDIUM-4** | **MEDIUM** — Incomplete negative cases in `rls_verification.sql` & coarse `customers:read` / `projects:read_all` scopes | Expanded `rls_verification.sql` with negative security tests (`company_admin` escalation/tampering, suspended & invited lockouts, unaffiliated profile/settings denial, immutable `company_id`/`user_id`, forced membership); split `customers:read_assigned` vs `customers:read_all` and scoped `project_manager` to `projects:read_assigned`. | `tests/security/rls_verification.sql`, `src/lib/permissions/permissions.ts`, `src/lib/permissions/guards.ts`, `tests/permissions.test.ts` |
| **LOW-1** | **LOW** — Unqualified `pgcrypto` / `gen_random_uuid()` usage | Updated table defaults and `create_company_workspace()` to use native `pg_catalog.gen_random_uuid()`, and documented `extensions` schema policy. | `20261208000005_security_remediation.sql`, `docs/DATABASE_ARCHITECTURE.md` |
| **LOW-2** | **LOW** — Ambiguous profile email conflict & undocumented `private` schema / quota assumptions | Added explicit duplicate-email checks with clear error messages in `handle_new_user()` and `handle_auth_user_email_updated()`; documented PostgREST `db-schemas` checklist and future quota/rate-limit controls. | `20261208000005_security_remediation.sql`, `docs/SECURITY_AND_RLS.md` |

---

## 3. Step 3A.4 Corrections (From Independent Re-Audit 3A.3)

| ID | Risk | Correction Implemented | Files Changed |
| :--- | :--- | :--- | :--- |
| **3A.3 HIGH-1** | **HIGH** — Invalid PostgreSQL syntax `pg_catalog.position('@' IN v_email)` in `handle_new_user()` and `handle_auth_user_email_updated()` | Replaced both occurrences with valid schema-qualified `pg_catalog.strpos(v_email, '@')` and added a static regression assertion in `tests/security_invariants.test.ts`. | `20261208000005_security_remediation.sql`, `tests/security_invariants.test.ts` |
| **3A.3 LOW-1** | **LOW** — `request.jwt.claims` remained populated after `RESET ROLE;` in `rls_verification.sql` | Added `PERFORM set_config('request.jwt.claims', '{}', true);` immediately after `RESET ROLE;` so privileged invariant assertions run with `auth.uid()` returning `NULL`. | `tests/security/rls_verification.sql` |
| **3A.3 LOW-2** | **LOW** — Direct privileged `INSERT` into `public.companies` could leave an ownerless company | Implemented `private.verify_company_owner_invariant()` and `DEFERRABLE INITIALLY DEFERRED` constraint triggers `trg_companies_require_active_owner` and `trg_company_memberships_require_active_owner` (`WHEN (OLD.role = 'owner')`), ensuring every company has exactly one matching active owner membership by transaction commit while keeping company-first, membership-second creation inside `create_company_workspace()` valid. Added deferred invariant verification cases in `rls_verification.sql`. | `20261208000005_security_remediation.sql`, `tests/security/rls_verification.sql`, `tests/security_invariants.test.ts`, `docs/DATABASE_ARCHITECTURE.md`, `docs/SECURITY_AND_RLS.md` |
| **3A.3 LOW-3** | **LOW** — Fallback `profiles` insert in `create_company_workspace()` lacked email format normalization | Applied whitespace trimming, empty-to-`NULL`, `>320` char rejection, `pg_catalog.strpos(v_auth_email, '@') <= 1` rejection, and duplicate-email conflict guard inside `create_company_workspace()`. | `20261208000005_security_remediation.sql` |

---

## 4. Step 3A.6 Corrections (From Independent Audit 3A.5)

| ID | Risk | Correction Implemented | Files Changed |
| :--- | :--- | :--- | :--- |
| **3A.5 HIGH-1** | **HIGH** — `SET CONSTRAINTS ALL IMMEDIATE` in `rls_verification.sql` was never restored with `SET CONSTRAINTS ALL DEFERRED`, causing subsequent deferred operations to fail immediately | Added `SET CONSTRAINTS ALL DEFERRED;` after each `SET CONSTRAINTS ALL IMMEDIATE;` check and after the orphan-company `EXCEPTION` block; added `v_inserted_orphan` flag verifying the orphan `INSERT` succeeded in deferred mode and failed specifically when `SET CONSTRAINTS ALL IMMEDIATE;` ran. | `tests/security/rls_verification.sql`, `tests/security_invariants.test.ts` |
| **3A.5 LOW-1** | **LOW** — Deferred membership trigger only checked `OLD.company_id` and `OLD.role = 'owner'` | Created forward-only migration `0006` adding `private.assert_company_active_owner(uuid)`, updating `private.verify_company_owner_invariant()` to check `OLD.company_id` and `NEW.company_id` as needed without duplicate checks when unchanged, and splitting triggers into event-specific `INSERT`, `UPDATE`, and `DELETE` constraint triggers. | `20261208000006_harden_deferred_owner_triggers.sql`, `tests/security_invariants.test.ts`, `docs/DATABASE_ARCHITECTURE.md`, `docs/SECURITY_AND_RLS.md` |
| **3A.5 LOW-2** | **LOW** — Broad `EXCEPTION WHEN OTHERS`, missing JWT claim reset on line 102, and owner not explicitly tested in section `[D]` | Added `PERFORM set_config('request.jwt.claims', '{}', true);` after `RESET ROLE;` in fixture seeding, added explicit `v_owner_a` forced-insert test in `[D]`, and replaced all `WHEN OTHERS` blocks with exact SQLSTATEs (`insufficient_privilege`, `unique_violation`, `raise_exception`) and `SQLERRM` assertions. | `tests/security/rls_verification.sql` |

---

## 5. Exact Files Created or Modified

- **SQL Migrations**:
  - `supabase/migrations/20261208000005_security_remediation.sql` *(Step 3A.2/3A.4)*
  - `supabase/migrations/20261208000006_harden_deferred_owner_triggers.sql` *(Step 3A.6)*
- **Permission & Validation Code**:
  - `src/lib/permissions/permissions.ts`
  - `src/lib/permissions/guards.ts`
  - `src/lib/utils/validation.ts`
- **Tests**:
  - `tests/permissions.test.ts`
  - `tests/security_invariants.test.ts`
  - `tests/security/rls_verification.sql`
- **Documentation**:
  - `docs/DATABASE_ARCHITECTURE.md`
  - `docs/SECURITY_AND_RLS.md`
  - `docs/SECURITY_REMEDIATION_REPORT.md`
  - `PROJECT_ARCHITECTURE.md`

---

## 6. Tests Executed and Actual Results

- **Vitest (`npm run test`)**: Passed — `3` test files (`tests/security_invariants.test.ts`, `tests/permissions.test.ts`, `tests/foundation.test.ts`), `20` tests passed.
- **ESLint (`npm run lint`)**: Passed — exit code `0`, zero errors or warnings.
- **Next.js Production Build (`npm run build`)**: Passed — Turbopack compiled, TypeScript typecheck succeeded, and `3/3` static pages prerendered.

---

## 7. Database Tests That Remain Unverified (No Live PostgreSQL / Supabase Instance)

Because no local Supabase CLI, PostgreSQL server, or Docker daemon is available in this workspace, the following remain **unexecuted against a live database**:
1. Executing migrations `20261208000001` through `20261208000006` on a fresh Supabase PostgreSQL instance (`supabase db reset` / `supabase db push`).
2. Running `tests/security/rls_verification.sql` under `anon`, `authenticated`, and `postgres` roles (including deferred constraint triggers via `SET CONSTRAINTS ALL IMMEDIATE`).
3. Confirming `private` is excluded from PostgREST `db-schemas` on the target Supabase project.

---

## 8. Remaining Risks & Deferred Work

- **Invitation Acceptance System (Deferred)**: Adding new team members requires `company_invitations` with verified invitation acceptance (or a trusted server-side onboarding service) in a later step.
- **Ownership Transfer & Workspace Archival (Deferred)**: Direct changes to `companies.owner_user_id` and deletion/demotion of the active `owner` membership remain blocked across all roles until an audited, atomic `SECURITY DEFINER` transfer workflow is designed.
- **Signup Rate Limiting & Workspace Quotas (Deferred)**: To be enforced at the API/Edge layer before open public signup.
- **Row-Level Assignment Policies (Deferred)**: Future `customers`, `projects`, `leads`, `surveys`, and `quotations` migrations must enforce assignment-scoped access in PostgreSQL RLS alongside the TypeScript permissions in `src/lib/permissions/`.
