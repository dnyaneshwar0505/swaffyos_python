-- ============================================================================
-- Migration 0002: Core Multi-Tenant Tables (profiles, companies,
--                 company_memberships, company_settings)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- A. profiles (Individual User Identities, 1:1 with auth.users)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text,
  email text,
  avatar_url text,
  phone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT profiles_full_name_length_chk
    CHECK (full_name IS NULL OR char_length(btrim(full_name)) <= 120),
  CONSTRAINT profiles_email_format_chk
    CHECK (email IS NULL OR (char_length(email) <= 320 AND position('@' IN email) > 1)),
  CONSTRAINT profiles_phone_length_chk
    CHECK (phone IS NULL OR char_length(btrim(phone)) BETWEEN 7 AND 20)
);

CREATE UNIQUE INDEX IF NOT EXISTS profiles_email_unique_idx
  ON public.profiles (lower(email))
  WHERE email IS NOT NULL;

CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- B. companies (Independent Tenant Workspaces)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL,
  business_type text NOT NULL,
  logo_url text,
  primary_color text,
  owner_user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT companies_name_length_chk
    CHECK (char_length(btrim(name)) BETWEEN 2 AND 120),
  CONSTRAINT companies_slug_format_chk
    CHECK (slug ~ '^[a-z0-9]+(?:-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 2 AND 80),
  CONSTRAINT companies_business_type_chk
    CHECK (business_type IN ('residential', 'commercial', 'both')),
  CONSTRAINT companies_primary_color_chk
    CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT companies_slug_unique UNIQUE (slug)
);

CREATE INDEX IF NOT EXISTS companies_owner_user_id_idx
  ON public.companies (owner_user_id);

CREATE TRIGGER trg_companies_updated_at
  BEFORE UPDATE ON public.companies
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- C. company_memberships (Connects User Identities to Companies with Roles)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  role text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  joined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT company_memberships_company_user_unique
    UNIQUE (company_id, user_id),
  CONSTRAINT company_memberships_role_chk
    CHECK (
      role IN (
        'owner',
        'company_admin',
        'sales_manager',
        'sales_executive',
        'surveyor',
        'project_manager',
        'operations',
        'finance',
        'service'
      )
    ),
  CONSTRAINT company_memberships_status_chk
    CHECK (status IN ('active', 'invited', 'suspended')),
  CONSTRAINT company_memberships_joined_at_chk
    CHECK (status <> 'active' OR joined_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS company_memberships_user_status_idx
  ON public.company_memberships (user_id, status);

CREATE INDEX IF NOT EXISTS company_memberships_company_status_role_idx
  ON public.company_memberships (company_id, status, role);

CREATE TRIGGER trg_company_memberships_updated_at
  BEFORE UPDATE ON public.company_memberships
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- D. company_settings (One Settings Record per Company)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  currency_code text NOT NULL DEFAULT 'INR',
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  business_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  quotation_defaults jsonb NOT NULL DEFAULT '{}'::jsonb,
  notification_preferences jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT company_settings_company_unique UNIQUE (company_id),
  CONSTRAINT company_settings_currency_chk
    CHECK (currency_code ~ '^[A-Z]{3}$'),
  CONSTRAINT company_settings_timezone_chk
    CHECK (char_length(btrim(timezone)) BETWEEN 2 AND 64),
  CONSTRAINT company_settings_business_config_obj_chk
    CHECK (jsonb_typeof(business_config) = 'object'),
  CONSTRAINT company_settings_quotation_defaults_obj_chk
    CHECK (jsonb_typeof(quotation_defaults) = 'object'),
  CONSTRAINT company_settings_notification_prefs_obj_chk
    CHECK (jsonb_typeof(notification_preferences) = 'object')
);

CREATE TRIGGER trg_company_settings_updated_at
  BEFORE UPDATE ON public.company_settings
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();
