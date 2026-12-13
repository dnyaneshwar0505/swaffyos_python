import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  deriveBaseCompanySlug,
  isValidCompanySlug,
  isValidMediaUrl,
  resolveUniqueSlugWithRetry,
  sanitizeOptionalMediaUrl,
} from "@/lib/utils/validation";

const MIGRATION_0005 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261208000005_security_remediation.sql"
  ),
  "utf8"
);

const MIGRATION_0006 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261208000006_harden_deferred_owner_triggers.sql"
  ),
  "utf8"
);

const MIGRATION_0007 = fs.readFileSync(
  path.resolve(
    import.meta.dirname,
    "../supabase/migrations/20261208000007_fix_deferred_owner_trigger_privileges.sql"
  ),
  "utf8"
);

const RLS_VERIFICATION_SQL = fs.readFileSync(
  path.resolve(import.meta.dirname, "./security/rls_verification.sql"),
  "utf8"
);

describe("media URL validation rules", () => {
  it("accepts valid https URLs and UUID-prefixed Supabase Storage paths", () => {
    expect(isValidMediaUrl("https://cdn.example.com/logos/solar.png")).toBe(true);
    expect(
      isValidMediaUrl(
        "11111111-1111-4111-8111-111111111111/branding/company-logo.webp"
      )
    ).toBe(true);
  });

  it("rejects unsafe schemes, traversal, oversized URLs, and empty values", () => {
    expect(isValidMediaUrl("javascript:alert(1)")).toBe(false);
    expect(isValidMediaUrl("data:image/svg+xml,<svg></svg>")).toBe(false);
    expect(isValidMediaUrl("file:///etc/passwd")).toBe(false);
    expect(isValidMediaUrl("http://insecure.example.com/logo.png")).toBe(false);
    expect(
      isValidMediaUrl(
        "11111111-1111-4111-8111-111111111111/../other-company/logo.png"
      )
    ).toBe(false);
    expect(isValidMediaUrl("")).toBe(false);
    expect(isValidMediaUrl(`https://example.com/${"a".repeat(2040)}`)).toBe(false);
  });

  it("sanitizes invalid or empty optional signup avatar metadata to null", () => {
    expect(sanitizeOptionalMediaUrl("   ")).toBeNull();
    expect(sanitizeOptionalMediaUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeOptionalMediaUrl("https://lh3.googleusercontent.com/avatar.png")).toBe(
      "https://lh3.googleusercontent.com/avatar.png"
    );
  });
});

describe("company slug generation and bounded retry", () => {
  it("derives valid kebab-case slugs with safe fallback", () => {
    const slug = deriveBaseCompanySlug("  Surya & Sons Solar Pvt. Ltd.  ");
    expect(slug).toBe("surya-sons-solar-pvt-ltd");
    expect(isValidCompanySlug(slug)).toBe(true);

    expect(deriveBaseCompanySlug("---")).toBe("solar-company");
  });

  it("retries bounded number of times on auto-slug collisions and fails safely when exhausted", () => {
    const taken = new Set(["alpha-solar", "alpha-solar-abc123"]);
    const resolved = resolveUniqueSlugWithRetry(
      "Alpha Solar",
      (candidate) => taken.has(candidate),
      (() => {
        const suffixes = ["abc123", "def456"];
        let i = 0;
        return () => suffixes[i++] ?? "zzz999";
      })()
    );
    expect(resolved).toBe("alpha-solar-def456");

    expect(() =>
      resolveUniqueSlugWithRetry(
        "Alpha Solar",
        () => true,
        () => "same00",
        5
      )
    ).toThrow(/bounded retries/i);
  });
});

describe("SQL remediation migration invariants (static verification)", () => {
  it("removes direct client INSERT privileges and policy on company_memberships", () => {
    expect(MIGRATION_0005).toMatch(
      /DROP POLICY IF EXISTS company_memberships_insert_non_privileged_by_admin\s+ON public\.company_memberships;/
    );
    expect(MIGRATION_0005).toMatch(
      /REVOKE INSERT ON public\.company_memberships FROM authenticated;/
    );
  });

  it("enforces active-only colleague visibility in private.shares_active_company", () => {
    expect(MIGRATION_0005).toMatch(
      /CREATE OR REPLACE FUNCTION private\.shares_active_company[\s\S]*target\.status = 'active'/
    );
  });

  it("enforces database-level single active owner index and trigger protections without GUC bypass", () => {
    expect(MIGRATION_0005).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS company_memberships_single_active_owner_idx\s+ON public\.company_memberships \(company_id\)\s+WHERE role = 'owner' AND status = 'active';/
    );
    expect(MIGRATION_0005).toMatch(/CREATE TRIGGER trg_company_memberships_guard_insert/);
    expect(MIGRATION_0005).toMatch(/CREATE TRIGGER trg_company_memberships_guard_delete/);
    expect(MIGRATION_0005).toMatch(
      /CREATE CONSTRAINT TRIGGER trg_companies_require_active_owner[\s\S]*DEFERRABLE INITIALLY DEFERRED/
    );
    expect(MIGRATION_0005).toMatch(
      /CREATE CONSTRAINT TRIGGER trg_company_memberships_require_active_owner[\s\S]*DEFERRABLE INITIALLY DEFERRED/
    );
    expect(MIGRATION_0005).not.toMatch(/current_setting\(/i);
  });

  it("uses valid pg_catalog.strpos instead of invalid pg_catalog.position syntax and sets empty search_path", () => {
    expect(MIGRATION_0005).not.toMatch(/pg_catalog\.position\s*\(/i);
    const strposMatches = MIGRATION_0005.match(/pg_catalog\.strpos\(/g) ?? [];
    expect(strposMatches.length).toBeGreaterThanOrEqual(3);

    expect(MIGRATION_0005).not.toMatch(/SET search_path\s*=\s*(public|pg_temp)/i);
    const emptySearchPathMatches = MIGRATION_0005.match(/SET search_path = ''/g) ?? [];
    expect(emptySearchPathMatches.length).toBeGreaterThanOrEqual(11);
  });

  it("hardens event-specific deferred owner triggers in migration 0006 and avoids broad WHEN OTHERS in rls_verification.sql", () => {
    expect(MIGRATION_0006).toMatch(/CREATE OR REPLACE FUNCTION private\.assert_company_active_owner/);
    expect(MIGRATION_0006).toMatch(
      /CREATE CONSTRAINT TRIGGER trg_company_memberships_insert_require_active_owner[\s\S]*AFTER INSERT ON public\.company_memberships[\s\S]*DEFERRABLE INITIALLY DEFERRED[\s\S]*WHEN \(NEW\.role = 'owner'\)/
    );
    expect(MIGRATION_0006).toMatch(
      /CREATE CONSTRAINT TRIGGER trg_company_memberships_update_require_active_owner[\s\S]*AFTER UPDATE ON public\.company_memberships[\s\S]*DEFERRABLE INITIALLY DEFERRED[\s\S]*WHEN \(OLD\.role = 'owner' OR NEW\.role = 'owner'\)/
    );
    expect(MIGRATION_0006).toMatch(
      /CREATE CONSTRAINT TRIGGER trg_company_memberships_delete_require_active_owner[\s\S]*AFTER DELETE ON public\.company_memberships[\s\S]*DEFERRABLE INITIALLY DEFERRED[\s\S]*WHEN \(OLD\.role = 'owner'\)/
    );
    expect(MIGRATION_0006).not.toMatch(/SET search_path\s*=\s*(public|pg_temp)/i);
    expect(MIGRATION_0006).not.toMatch(/current_setting\(/i);

    expect(RLS_VERIFICATION_SQL).not.toMatch(/WHEN OTHERS/i);
    expect(RLS_VERIFICATION_SQL).toMatch(/SET CONSTRAINTS ALL DEFERRED;/);
    expect(RLS_VERIFICATION_SQL).toMatch(/v_inserted_orphan := true;/);
    expect(RLS_VERIFICATION_SQL).toMatch(/PERFORM private\.assert_company_active_owner\(v_company_a\);/);
  });

  it("hardens verify_company_owner_invariant with SECURITY DEFINER and postgres ownership in migration 0007", () => {
    expect(MIGRATION_0007).toMatch(
      /CREATE OR REPLACE FUNCTION private\.verify_company_owner_invariant\(\)[\s\S]*RETURNS trigger[\s\S]*LANGUAGE plpgsql[\s\S]*SECURITY DEFINER[\s\S]*SET search_path = ''/
    );
    expect(MIGRATION_0007).toMatch(
      /ALTER FUNCTION private\.verify_company_owner_invariant\(\) OWNER TO postgres;/
    );
    expect(MIGRATION_0007).toMatch(
      /REVOKE ALL ON FUNCTION private\.verify_company_owner_invariant\(\) FROM PUBLIC;/
    );
    expect(MIGRATION_0007).not.toMatch(/GRANT EXECUTE/i);
    expect(MIGRATION_0007).not.toMatch(/CREATE CONSTRAINT TRIGGER/i);
    expect(MIGRATION_0007).not.toMatch(/DROP TRIGGER/i);
    expect(MIGRATION_0007).not.toMatch(/SET search_path\s*=\s*(public|pg_temp)/i);
  });
});
