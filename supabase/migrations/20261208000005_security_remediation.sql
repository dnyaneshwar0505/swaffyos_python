-- ============================================================================
-- Migration 0005: Forward-Only Database Security Remediation (Step 3A.2)
--
-- Addresses:
--   - HIGH-1: Remove direct client INSERT on company_memberships; restrict
--             private.shares_active_company() to active memberships only.
--   - HIGH-2: Enforce single active owner index & un-bypassable ownership
--             invariant triggers on companies and company_memberships.
--   - MEDIUM-1: Harden all trigger & SECURITY DEFINER functions with
--               SET search_path = '' and fully schema-qualified references.
--   - MEDIUM-2: Validate avatar_url and logo_url (HTTPS or UUID-prefixed
--               Supabase Storage object paths, max 2048 chars).
--   - MEDIUM-3: Bounded retry loop for concurrent auto-slug collisions in
--               public.create_company_workspace().
--   - LOW-1/2: Use pg_catalog.gen_random_uuid() and handle duplicate profile
--              emails with an explicit error message.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Media URL Validation Helper & Table Constraints (MEDIUM-2)
--    Accepted formats:
--      - HTTPS URLs up to 2048 chars without whitespace/quotes/angle brackets
--      - UUID-prefixed Supabase Storage object paths:
--        {uuid}/{relative/object/path} without '..' traversal
--    Empty strings are rejected by table CHECKs; signup trigger normalizes ''
--    or invalid metadata to NULL so account creation never fails.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.is_valid_media_url(p_url text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT p_url IS NOT NULL
    AND pg_catalog.char_length(p_url) BETWEEN 1 AND 2048
    AND p_url !~ '\.\.'
    AND (
      p_url ~ '^https://[^\s<>"''`]+$'
      OR p_url ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9][A-Za-z0-9/_.-]*$'
    );
$$;

REVOKE ALL ON FUNCTION private.is_valid_media_url(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_valid_media_url(text) TO authenticated;

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_avatar_url_valid_chk,
  ADD CONSTRAINT profiles_avatar_url_valid_chk
    CHECK (avatar_url IS NULL OR private.is_valid_media_url(avatar_url));

ALTER TABLE public.companies
  DROP CONSTRAINT IF EXISTS companies_logo_url_valid_chk,
  ADD CONSTRAINT companies_logo_url_valid_chk
    CHECK (logo_url IS NULL OR private.is_valid_media_url(logo_url));

-- Use built-in pg_catalog.gen_random_uuid() on core tables (LOW-1)
ALTER TABLE public.companies
  ALTER COLUMN id SET DEFAULT pg_catalog.gen_random_uuid();

ALTER TABLE public.company_memberships
  ALTER COLUMN id SET DEFAULT pg_catalog.gen_random_uuid();

ALTER TABLE public.company_settings
  ALTER COLUMN id SET DEFAULT pg_catalog.gen_random_uuid();

-- ----------------------------------------------------------------------------
-- 2. Harden Existing Trigger & RLS Helper Functions with SET search_path = ''
--    (MEDIUM-1 + HIGH-1)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.set_updated_at() FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.is_active_company_member(_company_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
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
SET search_path = ''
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

-- HIGH-1: Colleague profile visibility requires BOTH viewer and target to hold
-- active memberships in the same company. Invited or suspended users are excluded.
CREATE OR REPLACE FUNCTION private.shares_active_company(_other_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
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
        AND target.status = 'active'
    );
$$;

REVOKE ALL ON FUNCTION private.is_active_company_member(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.is_company_admin(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION private.shares_active_company(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION private.is_active_company_member(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.is_company_admin(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION private.shares_active_company(uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Remove Direct Client INSERT on company_memberships (HIGH-1)
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS company_memberships_insert_non_privileged_by_admin
  ON public.company_memberships;

REVOKE INSERT ON public.company_memberships FROM authenticated;

-- ----------------------------------------------------------------------------
-- 4. Enforce Company Ownership Invariants Across All Roles (HIGH-2 + MEDIUM-1)
-- ----------------------------------------------------------------------------

-- Ensure at most one active owner membership exists per company.
CREATE UNIQUE INDEX IF NOT EXISTS company_memberships_single_active_owner_idx
  ON public.company_memberships (company_id)
  WHERE role = 'owner' AND status = 'active';

-- Protect companies.owner_user_id against any direct update (even privileged
-- sessions) until a dedicated, audited ownership-transfer workflow is introduced.
CREATE OR REPLACE FUNCTION private.guard_company_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.owner_user_id IS DISTINCT FROM OLD.owner_user_id THEN
    RAISE EXCEPTION 'Direct modification of company owner_user_id is not permitted.';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_company_update() FROM PUBLIC;

-- Validate owner membership inserts so an owner row must always be active and
-- match companies.owner_user_id.
CREATE OR REPLACE FUNCTION private.guard_membership_insert()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF NEW.role = 'owner' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'Company owner membership must have active status.';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.companies c
      WHERE c.id = NEW.company_id
        AND c.owner_user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Owner membership user_id must match companies.owner_user_id.';
    END IF;
  END IF;

  IF NEW.status = 'active' AND NEW.joined_at IS NULL THEN
    NEW.joined_at := pg_catalog.now();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_membership_insert() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_memberships_guard_insert ON public.company_memberships;
CREATE TRIGGER trg_company_memberships_guard_insert
  BEFORE INSERT ON public.company_memberships
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_membership_insert();

-- Protect active owner memberships from demotion, suspension, or reassignment
-- across ALL database roles (including service_role), while preserving
-- client-session protections on privileged and immutable columns.
CREATE OR REPLACE FUNCTION private.guard_membership_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.role = 'owner' AND OLD.status = 'active' THEN
    IF NEW.role IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'Active company owner membership cannot be demoted.';
    END IF;

    IF NEW.status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'Active company owner membership cannot be suspended or deactivated.';
    END IF;

    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Active company owner membership cannot be reassigned.';
    END IF;
  END IF;

  IF NEW.role = 'owner' THEN
    IF NEW.status <> 'active' THEN
      RAISE EXCEPTION 'Company owner membership must remain active.';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.companies c
      WHERE c.id = NEW.company_id
        AND c.owner_user_id = NEW.user_id
    ) THEN
      RAISE EXCEPTION 'Owner membership user_id must match companies.owner_user_id.';
    END IF;
  END IF;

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
    NEW.joined_at := pg_catalog.now();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_membership_update() FROM PUBLIC;

-- Prevent deletion of any active owner membership across all roles.
CREATE OR REPLACE FUNCTION private.guard_membership_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF OLD.role = 'owner' AND OLD.status = 'active' THEN
    RAISE EXCEPTION 'Active company owner membership cannot be deleted.';
  END IF;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION private.guard_membership_delete() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_memberships_guard_delete ON public.company_memberships;
CREATE TRIGGER trg_company_memberships_guard_delete
  BEFORE DELETE ON public.company_memberships
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_membership_delete();

-- Deferred commit-time ownership invariant:
-- Guarantees that by transaction commit, every company has exactly one active
-- owner membership whose user_id matches companies.owner_user_id. Allows
-- company-first, membership-second creation within one transaction while
-- preventing direct privileged company inserts from leaving ownerless companies.
CREATE OR REPLACE FUNCTION private.verify_company_owner_invariant()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_owner_user_id uuid;
  v_active_owner_count integer;
  v_matches_owner boolean;
BEGIN
  IF TG_TABLE_NAME = 'companies' THEN
    v_company_id := NEW.id;
  ELSE
    v_company_id := OLD.company_id;
  END IF;

  SELECT c.owner_user_id
  INTO v_owner_user_id
  FROM public.companies c
  WHERE c.id = v_company_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT
    pg_catalog.count(*)::integer,
    pg_catalog.bool_and(cm.user_id = v_owner_user_id)
  INTO v_active_owner_count, v_matches_owner
  FROM public.company_memberships cm
  WHERE cm.company_id = v_company_id
    AND cm.role = 'owner'
    AND cm.status = 'active';

  IF v_active_owner_count <> 1 OR NOT COALESCE(v_matches_owner, false) THEN
    RAISE EXCEPTION 'Ownership invariant violation for company %: expected exactly one active owner membership matching companies.owner_user_id.', v_company_id;
  END IF;

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.verify_company_owner_invariant() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_companies_require_active_owner ON public.companies;
CREATE CONSTRAINT TRIGGER trg_companies_require_active_owner
  AFTER INSERT OR UPDATE OF owner_user_id ON public.companies
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_company_owner_invariant();

DROP TRIGGER IF EXISTS trg_company_memberships_require_active_owner ON public.company_memberships;
CREATE CONSTRAINT TRIGGER trg_company_memberships_require_active_owner
  AFTER UPDATE OR DELETE ON public.company_memberships
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.role = 'owner')
  EXECUTE FUNCTION private.verify_company_owner_invariant();

-- ----------------------------------------------------------------------------
-- 5. Harden Profile Provisioning & Email Sync (MEDIUM-1, MEDIUM-2, LOW-2)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw_name text;
  v_full_name text;
  v_raw_avatar text;
  v_avatar_url text;
  v_phone text;
  v_email text;
BEGIN
  v_raw_name := COALESCE(
    NEW.raw_user_meta_data ->> 'full_name',
    NEW.raw_user_meta_data ->> 'name'
  );

  IF v_raw_name IS NOT NULL THEN
    v_full_name := NULLIF(pg_catalog.left(pg_catalog.btrim(v_raw_name), 120), '');
  END IF;

  v_raw_avatar := NULLIF(pg_catalog.btrim(NEW.raw_user_meta_data ->> 'avatar_url'), '');
  IF v_raw_avatar IS NOT NULL AND private.is_valid_media_url(v_raw_avatar) THEN
    v_avatar_url := v_raw_avatar;
  ELSE
    v_avatar_url := NULL;
  END IF;

  v_phone := NULLIF(pg_catalog.btrim(NEW.phone), '');
  IF v_phone IS NOT NULL AND pg_catalog.char_length(v_phone) NOT BETWEEN 7 AND 20 THEN
    v_phone := NULL;
  END IF;

  v_email := NULLIF(pg_catalog.btrim(NEW.email), '');
  IF v_email IS NOT NULL AND (pg_catalog.char_length(v_email) > 320 OR pg_catalog.strpos(v_email, '@') <= 1) THEN
    v_email := NULL;
  END IF;

  IF v_email IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE pg_catalog.lower(p.email) = pg_catalog.lower(v_email)
      AND p.id <> NEW.id
  ) THEN
    RAISE EXCEPTION 'Account provisioning failed: an account with this email address already exists.'
      USING ERRCODE = 'unique_violation';
  END IF;

  INSERT INTO public.profiles (id, full_name, email, avatar_url, phone)
  VALUES (
    NEW.id,
    v_full_name,
    v_email,
    v_avatar_url,
    v_phone
  )
  ON CONFLICT (id) DO UPDATE
  SET
    email = COALESCE(EXCLUDED.email, public.profiles.email),
    full_name = COALESCE(public.profiles.full_name, EXCLUDED.full_name),
    avatar_url = COALESCE(public.profiles.avatar_url, EXCLUDED.avatar_url),
    phone = COALESCE(public.profiles.phone, EXCLUDED.phone),
    updated_at = pg_catalog.now();

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_new_user() FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.handle_auth_user_email_updated()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_email text;
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    v_email := NULLIF(pg_catalog.btrim(NEW.email), '');
    IF v_email IS NOT NULL AND (pg_catalog.char_length(v_email) > 320 OR pg_catalog.strpos(v_email, '@') <= 1) THEN
      v_email := NULL;
    END IF;

    IF v_email IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE pg_catalog.lower(p.email) = pg_catalog.lower(v_email)
        AND p.id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'Profile email update failed: this email address is already linked to another account.'
        USING ERRCODE = 'unique_violation';
    END IF;

    UPDATE public.profiles
    SET
      email = v_email,
      updated_at = pg_catalog.now()
    WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_auth_user_email_updated() FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 6. Harden Company Creation RPC with Empty search_path & Bounded Slug Retry
--    (MEDIUM-1 + MEDIUM-3)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_company_workspace(
  p_name text,
  p_business_type text,
  p_slug text DEFAULT NULL,
  p_primary_color text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_user_id uuid;
  v_clean_name text;
  v_clean_slug text;
  v_base_slug text;
  v_clean_color text;
  v_company_id uuid;
  v_auth_email text;
  v_auth_name text;
  v_explicit_slug boolean;
  v_attempt integer;
  v_constraint text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to create a company workspace.';
  END IF;

  v_clean_name := pg_catalog.btrim(COALESCE(p_name, ''));
  IF pg_catalog.char_length(v_clean_name) < 2 OR pg_catalog.char_length(v_clean_name) > 120 THEN
    RAISE EXCEPTION 'Company name must be between 2 and 120 characters.';
  END IF;

  IF p_business_type IS NULL OR p_business_type NOT IN ('residential', 'commercial', 'both') THEN
    RAISE EXCEPTION 'Business type must be residential, commercial, or both.';
  END IF;

  v_clean_color := NULLIF(pg_catalog.btrim(COALESCE(p_primary_color, '')), '');
  IF v_clean_color IS NOT NULL AND v_clean_color !~ '^#[0-9A-Fa-f]{6}$' THEN
    RAISE EXCEPTION 'Primary color must be a valid 6-digit hex code (e.g., #F59E0B).';
  END IF;

  v_explicit_slug := p_slug IS NOT NULL AND pg_catalog.btrim(p_slug) <> '';
  IF v_explicit_slug THEN
    v_clean_slug := pg_catalog.lower(pg_catalog.btrim(p_slug));
    IF v_clean_slug !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$'
       OR pg_catalog.char_length(v_clean_slug) < 2
       OR pg_catalog.char_length(v_clean_slug) > 80 THEN
      RAISE EXCEPTION 'Company slug must contain lowercase letters, numbers, and hyphens (2-80 chars).';
    END IF;
  ELSE
    v_base_slug := pg_catalog.regexp_replace(pg_catalog.lower(v_clean_name), '[^a-z0-9]+', '-', 'g');
    v_base_slug := pg_catalog.regexp_replace(v_base_slug, '^-+|-+$', '', 'g');
    IF pg_catalog.char_length(v_base_slug) < 2 THEN
      v_base_slug := 'solar-company';
    END IF;
    v_base_slug := pg_catalog.left(v_base_slug, 64);
  END IF;

  -- Ensure user profile exists
  SELECT
    NULLIF(pg_catalog.btrim(u.email), ''),
    NULLIF(pg_catalog.left(pg_catalog.btrim(COALESCE(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', '')), 120), '')
  INTO v_auth_email, v_auth_name
  FROM auth.users u
  WHERE u.id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Authenticated user record does not exist.';
  END IF;

  IF v_auth_email IS NOT NULL AND (
    pg_catalog.char_length(v_auth_email) > 320
    OR pg_catalog.strpos(v_auth_email, '@') <= 1
  ) THEN
    v_auth_email := NULL;
  END IF;

  IF v_auth_email IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE pg_catalog.lower(p.email) = pg_catalog.lower(v_auth_email)
      AND p.id <> v_user_id
  ) THEN
    RAISE EXCEPTION 'Profile provisioning failed: an account with this email address already exists.'
      USING ERRCODE = 'unique_violation';
  END IF;

  INSERT INTO public.profiles (id, full_name, email)
  VALUES (v_user_id, v_auth_name, v_auth_email)
  ON CONFLICT (id) DO NOTHING;

  -- Create company atomically with bounded retry for auto-generated slugs
  IF v_explicit_slug THEN
    BEGIN
      INSERT INTO public.companies (
        name,
        slug,
        business_type,
        primary_color,
        owner_user_id
      )
      VALUES (
        v_clean_name,
        v_clean_slug,
        p_business_type,
        v_clean_color,
        v_user_id
      )
      RETURNING id INTO v_company_id;
    EXCEPTION
      WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'companies_slug_unique' THEN
          RAISE EXCEPTION 'Company slug "%" is already in use. Please choose another slug.', v_clean_slug
            USING ERRCODE = 'unique_violation';
        END IF;
        RAISE;
    END;
  ELSE
    FOR v_attempt IN 0..5 LOOP
      IF v_attempt = 0 THEN
        v_clean_slug := v_base_slug;
      ELSE
        v_clean_slug := v_base_slug || '-' || pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 6);
      END IF;

      BEGIN
        INSERT INTO public.companies (
          name,
          slug,
          business_type,
          primary_color,
          owner_user_id
        )
        VALUES (
          v_clean_name,
          v_clean_slug,
          p_business_type,
          v_clean_color,
          v_user_id
        )
        RETURNING id INTO v_company_id;
        EXIT;
      EXCEPTION
        WHEN unique_violation THEN
          GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
          IF v_constraint <> 'companies_slug_unique' OR v_attempt = 5 THEN
            RAISE;
          END IF;
      END;
    END LOOP;
  END IF;

  -- Create initial company settings
  INSERT INTO public.company_settings (
    company_id,
    currency_code,
    timezone,
    business_config,
    quotation_defaults,
    notification_preferences
  )
  VALUES (
    v_company_id,
    'INR',
    'Asia/Kolkata',
    pg_catalog.jsonb_build_object(
      'default_segment', CASE WHEN p_business_type = 'commercial' THEN 'commercial' ELSE 'residential' END
    ),
    pg_catalog.jsonb_build_object(
      'validity_days', 15,
      'quote_prefix', 'QTN'
    ),
    pg_catalog.jsonb_build_object(
      'lead_alerts_enabled', true,
      'quotation_approval_alerts', true
    )
  );

  -- Create initial owner membership
  INSERT INTO public.company_memberships (
    company_id,
    user_id,
    role,
    status,
    joined_at
  )
  VALUES (
    v_company_id,
    v_user_id,
    'owner',
    'active',
    pg_catalog.now()
  );

  RETURN v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_company_workspace(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_company_workspace(text, text, text, text) TO authenticated;
