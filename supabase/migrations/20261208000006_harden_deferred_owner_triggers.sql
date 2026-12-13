-- ============================================================================
-- Migration 0006: Harden Deferred Company Ownership Invariant Triggers
--                 (Step 3A.6 — LOW-1 Remediation)
--
-- Goals:
--   - Preserve migrations 0001-0005 untouched.
--   - Independently validate every affected company across INSERT, UPDATE, and
--     DELETE of owner memberships (including promotion to owner and
--     cross-company reassignment where OLD.company_id <> NEW.company_id).
--   - Avoid duplicate checks when OLD.company_id = NEW.company_id and both
--     OLD.role and NEW.role are 'owner'.
--   - Use clear event-specific DEFERRABLE INITIALLY DEFERRED constraint triggers.
-- ============================================================================

-- Read-only validation helper verifying that a company (if it still exists at
-- commit time) has exactly one active owner membership matching owner_user_id.
CREATE OR REPLACE FUNCTION private.assert_company_active_owner(p_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_owner_user_id uuid;
  v_active_owner_count integer;
  v_matches_owner boolean;
BEGIN
  IF p_company_id IS NULL THEN
    RETURN;
  END IF;

  SELECT c.owner_user_id
  INTO v_owner_user_id
  FROM public.companies c
  WHERE c.id = p_company_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.bool_and(cm.user_id = v_owner_user_id)
  INTO v_active_owner_count, v_matches_owner
  FROM public.company_memberships cm
  WHERE cm.company_id = p_company_id
    AND cm.role = 'owner'
    AND cm.status = 'active';

  IF v_active_owner_count <> 1 OR NOT COALESCE(v_matches_owner, false) THEN
    RAISE EXCEPTION 'Ownership invariant violation for company %: expected exactly one active owner membership matching companies.owner_user_id.', p_company_id;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.assert_company_active_owner(uuid) FROM PUBLIC;

-- Event-aware deferred trigger function covering both public.companies and
-- public.company_memberships across INSERT, UPDATE, and DELETE.
CREATE OR REPLACE FUNCTION private.verify_company_owner_invariant()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_TABLE_NAME = 'companies' THEN
    PERFORM private.assert_company_active_owner(NEW.id);
    RETURN NULL;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.role = 'owner' THEN
      PERFORM private.assert_company_active_owner(NEW.company_id);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.role = 'owner' THEN
      PERFORM private.assert_company_active_owner(OLD.company_id);
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.role = 'owner' THEN
      PERFORM private.assert_company_active_owner(OLD.company_id);
    END IF;

    IF NEW.role = 'owner'
       AND (OLD.role IS DISTINCT FROM 'owner' OR NEW.company_id IS DISTINCT FROM OLD.company_id) THEN
      PERFORM private.assert_company_active_owner(NEW.company_id);
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.verify_company_owner_invariant() FROM PUBLIC;

-- Replace the single UPDATE/DELETE trigger from 0005 with explicit
-- event-specific constraint triggers on public.company_memberships.
DROP TRIGGER IF EXISTS trg_company_memberships_require_active_owner
  ON public.company_memberships;

DROP TRIGGER IF EXISTS trg_company_memberships_insert_require_active_owner
  ON public.company_memberships;
CREATE CONSTRAINT TRIGGER trg_company_memberships_insert_require_active_owner
  AFTER INSERT ON public.company_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.role = 'owner')
  EXECUTE FUNCTION private.verify_company_owner_invariant();

DROP TRIGGER IF EXISTS trg_company_memberships_update_require_active_owner
  ON public.company_memberships;
CREATE CONSTRAINT TRIGGER trg_company_memberships_update_require_active_owner
  AFTER UPDATE ON public.company_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.role = 'owner' OR NEW.role = 'owner')
  EXECUTE FUNCTION private.verify_company_owner_invariant();

DROP TRIGGER IF EXISTS trg_company_memberships_delete_require_active_owner
  ON public.company_memberships;
CREATE CONSTRAINT TRIGGER trg_company_memberships_delete_require_active_owner
  AFTER DELETE ON public.company_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.role = 'owner')
  EXECUTE FUNCTION private.verify_company_owner_invariant();
