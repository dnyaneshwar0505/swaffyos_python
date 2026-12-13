-- ============================================================================
-- Migration 0003: Non-Recursive RLS Helpers, Column Guards, and Policies
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Enable Row Level Security on All Core Tables
-- ----------------------------------------------------------------------------
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 2. Private SECURITY DEFINER Helper Functions
--    - Always check auth.uid() internally (never accept caller-supplied user_id)
--    - Explicit safe search_path
--    - Bypass RLS cleanly on company_memberships to prevent infinite recursion
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_active_company_member(_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = _company_id
        AND cm.user_id = auth.uid()
        AND cm.status = 'active'
    );
$$;

CREATE OR REPLACE FUNCTION private.is_company_admin(_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = _company_id
        AND cm.user_id = auth.uid()
        AND cm.status = 'active'
        AND cm.role IN ('owner', 'company_admin')
    );
$$;

CREATE OR REPLACE FUNCTION private.shares_active_company(_other_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships viewer
      JOIN public.company_memberships target
        ON target.company_id = viewer.company_id
      WHERE viewer.user_id = auth.uid()
        AND viewer.status = 'active'
        AND target.user_id = _other_user_id
        AND target.status IN ('active', 'invited')
    );
$$;

REVOKE ALL ON FUNCTION private.is_active_company_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_company_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.shares_active_company(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION private.is_active_company_member(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_company_admin(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.shares_active_company(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Immutable Field & Anti-Escalation Trigger Guards
-- ----------------------------------------------------------------------------

-- Prevent direct ownership transfer on companies via standard UPDATE queries.
-- Privileged server operations running as postgres/service_role remain permitted
-- if an audited ownership-transfer workflow is introduced later.
CREATE OR REPLACE FUNCTION private.guard_company_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id THEN
    RAISE EXCEPTION 'Direct modification of company owner_user_id is not permitted.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_company_update() FROM PUBLIC;

CREATE TRIGGER trg_companies_guard_update
  BEFORE UPDATE ON public.companies
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_company_update();

-- Prevent membership privilege escalation or target reassignment from client sessions.
CREATE OR REPLACE FUNCTION private.guard_membership_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'Membership company_id and user_id cannot be reassigned.';
    END IF;

    IF OLD.role IN ('owner', 'company_admin')
       OR NEW.role IN ('owner', 'company_admin') THEN
      RAISE EXCEPTION 'Privileged membership roles can only be modified by authorized server-side operations.';
    END IF;
  END IF;

  IF NEW.status = 'active' AND NEW.joined_at IS NULL THEN
    NEW.joined_at := now();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_membership_update() FROM PUBLIC;

CREATE TRIGGER trg_company_memberships_guard_update
  BEFORE UPDATE ON public.company_memberships
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_membership_update();

-- ----------------------------------------------------------------------------
-- 4. Explicit Least-Privilege Grants & Column Permissions
-- ----------------------------------------------------------------------------
REVOKE ALL ON public.profiles FROM anon, authenticated;
REVOKE ALL ON public.companies FROM anon, authenticated;
REVOKE ALL ON public.company_memberships FROM anon, authenticated;
REVOKE ALL ON public.company_settings FROM anon, authenticated;

-- Profiles: authenticated users can read permitted profiles and update safe personal fields.
GRANT SELECT ON public.profiles TO authenticated;
GRANT UPDATE (full_name, avatar_url, phone) ON public.profiles TO authenticated;

-- Companies: authenticated active members can read; admins can update safe branding/metadata.
-- Direct INSERT/DELETE are intentionally omitted; creation happens via create_company_workspace().
GRANT SELECT ON public.companies TO authenticated;
GRANT UPDATE (name, slug, business_type, logo_url, primary_color) ON public.companies TO authenticated;

-- Company memberships: authenticated users can read authorized memberships;
-- admins can manage non-privileged staff memberships within their own company.
GRANT SELECT, INSERT, DELETE ON public.company_memberships TO authenticated;
GRANT UPDATE (role, status, joined_at) ON public.company_memberships TO authenticated;

-- Company settings: active members can read; admins can update non-secret configuration fields.
GRANT SELECT ON public.company_settings TO authenticated;
GRANT UPDATE (currency_code, timezone, business_config, quotation_defaults, notification_preferences)
  ON public.company_settings TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. RLS Policies
-- ----------------------------------------------------------------------------

-- PROFILES
CREATE POLICY profiles_select_self_or_colleague
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      id = auth.uid()
      OR private.shares_active_company(id)
    )
  );

CREATE POLICY profiles_update_own
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (auth.uid() IS NOT NULL AND id = auth.uid())
  WITH CHECK (auth.uid() IS NOT NULL AND id = auth.uid());

-- COMPANIES
CREATE POLICY companies_select_active_member
  ON public.companies
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_active_company_member(id)
  );

CREATE POLICY companies_update_admin
  ON public.companies
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(id)
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(id)
  );

-- COMPANY MEMBERSHIPS
CREATE POLICY company_memberships_select_authorized
  ON public.company_memberships
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      user_id = auth.uid()
      OR private.is_active_company_member(company_id)
    )
  );

CREATE POLICY company_memberships_insert_non_privileged_by_admin
  ON public.company_memberships
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
    AND user_id <> auth.uid()
    AND role NOT IN ('owner', 'company_admin')
  );

CREATE POLICY company_memberships_update_non_privileged_by_admin
  ON public.company_memberships
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
    AND user_id <> auth.uid()
    AND role NOT IN ('owner', 'company_admin')
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
    AND user_id <> auth.uid()
    AND role NOT IN ('owner', 'company_admin')
  );

CREATE POLICY company_memberships_delete_non_privileged_by_admin
  ON public.company_memberships
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
    AND user_id <> auth.uid()
    AND role NOT IN ('owner', 'company_admin')
  );

-- COMPANY SETTINGS
CREATE POLICY company_settings_select_active_member
  ON public.company_settings
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_active_company_member(company_id)
  );

CREATE POLICY company_settings_update_admin
  ON public.company_settings
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );
