-- ============================================================================
-- Migration 0007: Fix Deferred Owner-Invariant Trigger Execution Privileges
--                 (Step 3A.15.2)
--
-- Objective:
--   When an authenticated user calls public.create_company_workspace() (which
--   is SECURITY DEFINER), the RPC returns before transaction COMMIT, restoring
--   current_user = authenticated when DEFERRABLE INITIALLY DEFERRED triggers
--   fire. Because private.verify_company_owner_invariant() was previously
--   SECURITY INVOKER, calling private.assert_company_active_owner() failed
--   with 42501 permission denied.
--
-- Remediation:
--   - Recreate private.verify_company_owner_invariant() with SECURITY DEFINER
--     preserving its exact logic, LANGUAGE plpgsql, and SET search_path = ''.
--   - Set explicit ownership to postgres and keep PUBLIC execute revoked.
--   - Keep private.assert_company_active_owner(uuid) revoked from PUBLIC
--     with zero grants to authenticated or anon.
--   - Preserve all existing constraint trigger associations via CREATE OR REPLACE.
-- ============================================================================

CREATE OR REPLACE FUNCTION private.verify_company_owner_invariant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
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

ALTER FUNCTION private.verify_company_owner_invariant() OWNER TO postgres;

REVOKE ALL ON FUNCTION private.verify_company_owner_invariant() FROM PUBLIC;
