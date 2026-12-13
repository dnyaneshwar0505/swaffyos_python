-- ============================================================================
-- Migration 0004: Secure Company Creation RPC & Profile Provisioning
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Profile Provisioning Trigger on auth.users
--    - Synchronizes profiles.id = auth.users.id
--    - Handles missing/oversized optional metadata gracefully
--    - NEVER trusts metadata for roles, memberships, or company privileges
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_raw_name text;
  v_full_name text;
  v_avatar_url text;
  v_phone text;
BEGIN
  v_raw_name := COALESCE(
    NEW.raw_user_meta_data ->> 'full_name',
    NEW.raw_user_meta_data ->> 'name'
  );

  IF v_raw_name IS NOT NULL THEN
    v_full_name := NULLIF(left(btrim(v_raw_name), 120), '');
  END IF;

  v_avatar_url := NULLIF(btrim(NEW.raw_user_meta_data ->> 'avatar_url'), '');

  v_phone := NULLIF(btrim(NEW.phone), '');
  IF v_phone IS NOT NULL AND char_length(v_phone) NOT BETWEEN 7 AND 20 THEN
    v_phone := NULL;
  END IF;

  INSERT INTO public.profiles (id, full_name, email, avatar_url, phone)
  VALUES (
    NEW.id,
    v_full_name,
    NULLIF(btrim(NEW.email), ''),
    v_avatar_url,
    v_phone
  )
  ON CONFLICT (id) DO UPDATE
  SET
    email = COALESCE(EXCLUDED.email, public.profiles.email),
    full_name = COALESCE(public.profiles.full_name, EXCLUDED.full_name),
    avatar_url = COALESCE(public.profiles.avatar_url, EXCLUDED.avatar_url),
    phone = COALESCE(public.profiles.phone, EXCLUDED.phone),
    updated_at = now();

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_new_user() FROM PUBLIC;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_new_user();

CREATE OR REPLACE FUNCTION private.handle_auth_user_email_updated()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email THEN
    UPDATE public.profiles
    SET
      email = NULLIF(btrim(NEW.email), ''),
      updated_at = now()
    WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.handle_auth_user_email_updated() FROM PUBLIC;

DROP TRIGGER IF EXISTS on_auth_user_email_updated ON auth.users;
CREATE TRIGGER on_auth_user_email_updated
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_auth_user_email_updated();

-- ----------------------------------------------------------------------------
-- 2. Atomic Company Workspace Creation RPC
--    1. Verifies authenticated user via auth.uid()
--    2. Validates company name, business_type, optional slug and primary_color
--    3. Ensures caller profile exists
--    4. Inserts company owned by auth.uid()
--    5. Inserts initial company_settings with Indian defaults (INR, Asia/Kolkata)
--    6. Inserts initial 'owner' membership for auth.uid()
--    7. Rolls back completely on any failure and returns the new company UUID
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
SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_clean_name text;
  v_clean_slug text;
  v_base_slug text;
  v_company_id uuid;
  v_auth_email text;
  v_auth_name text;
BEGIN
  v_user_id := auth.uid();
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required to create a company workspace.';
  END IF;

  v_clean_name := btrim(COALESCE(p_name, ''));
  IF char_length(v_clean_name) < 2 OR char_length(v_clean_name) > 120 THEN
    RAISE EXCEPTION 'Company name must be between 2 and 120 characters.';
  END IF;

  IF p_business_type IS NULL OR p_business_type NOT IN ('residential', 'commercial', 'both') THEN
    RAISE EXCEPTION 'Business type must be residential, commercial, or both.';
  END IF;

  IF p_primary_color IS NOT NULL AND p_primary_color !~ '^#[0-9A-Fa-f]{6}$' THEN
    RAISE EXCEPTION 'Primary color must be a valid 6-digit hex code (e.g., #F59E0B).';
  END IF;

  IF p_slug IS NOT NULL AND btrim(p_slug) <> '' THEN
    v_clean_slug := lower(btrim(p_slug));
    IF v_clean_slug !~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' OR char_length(v_clean_slug) < 2 OR char_length(v_clean_slug) > 80 THEN
      RAISE EXCEPTION 'Company slug must contain lowercase letters, numbers, and hyphens (2-80 chars).';
    END IF;
  ELSE
    v_base_slug := regexp_replace(lower(v_clean_name), '[^a-z0-9]+', '-', 'g');
    v_base_slug := regexp_replace(v_base_slug, '^-+|-+$', '', 'g');
    IF char_length(v_base_slug) < 2 THEN
      v_base_slug := 'solar-company';
    END IF;
    v_base_slug := left(v_base_slug, 64);
    v_clean_slug := v_base_slug;

    IF EXISTS (SELECT 1 FROM public.companies c WHERE c.slug = v_clean_slug) THEN
      v_clean_slug := v_base_slug || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 6);
    END IF;
  END IF;

  -- Ensure user profile exists (safeguard for auth users created prior to trigger deployment)
  SELECT
    NULLIF(btrim(u.email), ''),
    NULLIF(left(btrim(COALESCE(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name', '')), 120), '')
  INTO v_auth_email, v_auth_name
  FROM auth.users u
  WHERE u.id = v_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Authenticated user record does not exist.';
  END IF;

  INSERT INTO public.profiles (id, full_name, email)
  VALUES (v_user_id, v_auth_name, v_auth_email)
  ON CONFLICT (id) DO NOTHING;

  -- Create company (owner_user_id strictly forced to auth.uid())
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
    p_primary_color,
    v_user_id
  )
  RETURNING id INTO v_company_id;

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
    jsonb_build_object(
      'default_segment', CASE WHEN p_business_type = 'commercial' THEN 'commercial' ELSE 'residential' END
    ),
    jsonb_build_object(
      'validity_days', 15,
      'quote_prefix', 'QTN'
    ),
    jsonb_build_object(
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
    now()
  );

  RETURN v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_company_workspace(text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.create_company_workspace(text, text, text, text) TO authenticated;
