-- ============================================================================
-- Migration 0011: Stage 4.2.2 — Company Business Profile, Confidential Bank/PAN
--                 Details & Quotation Settings Foundation
--
-- Security & Tenant Isolation Model:
--   - Keeps legal/business profile data separate from `company_settings.quotation_defaults`
--     and avoids overloading `company_settings.business_config` or exposing sensitive
--     bank details on general `companies` / `company_settings` SELECT policies.
--   - public.company_business_profiles: non-banking legal identity, GSTIN, address,
--     business contact, and signatory metadata; readable by authorized internal
--     quotation/finance/operations members and writable strictly by owner/company_admin.
--   - public.company_financial_profiles: strictly confidential PAN and company bank
--     account details; SELECT restricted strictly to owner, company_admin, and finance
--     only; writable strictly by owner and company_admin.
--   - public.company_settings.quotation_defaults (from 0002/0003) stores non-secret
--     quotation prefix, validity period, segment terms, milestone templates, notes,
--     internal review instructions, and footer defaults.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Company Legal & Business Profile (Non-Banking)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_business_profiles (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE RESTRICT,
  legal_name text,
  gstin text,
  registered_address text,
  city text,
  state text,
  pin_code text,
  contact_email text,
  contact_phone text,
  signatory_name text,
  signatory_designation text,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_business_profiles_legal_name_chk
    CHECK (
      legal_name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(legal_name)) BETWEEN 2 AND 160
    ),
  CONSTRAINT company_business_profiles_gstin_chk
    CHECK (
      gstin IS NULL
      OR gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$'
    ),
  CONSTRAINT company_business_profiles_address_chk
    CHECK (
      registered_address IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(registered_address)) BETWEEN 3 AND 400
    ),
  CONSTRAINT company_business_profiles_city_chk
    CHECK (
      city IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(city)) BETWEEN 1 AND 80
    ),
  CONSTRAINT company_business_profiles_state_chk
    CHECK (
      state IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(state)) BETWEEN 1 AND 80
    ),
  CONSTRAINT company_business_profiles_pin_code_chk
    CHECK (
      pin_code IS NULL
      OR pin_code ~ '^[1-9][0-9]{5}$'
    ),
  CONSTRAINT company_business_profiles_email_chk
    CHECK (
      contact_email IS NULL
      OR (
        pg_catalog.char_length(contact_email) <= 320
        AND pg_catalog.strpos(contact_email, '@') > 1
      )
    ),
  CONSTRAINT company_business_profiles_phone_chk
    CHECK (
      contact_phone IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(contact_phone)) BETWEEN 7 AND 20
    ),
  CONSTRAINT company_business_profiles_signatory_name_chk
    CHECK (
      signatory_name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(signatory_name)) BETWEEN 1 AND 120
    ),
  CONSTRAINT company_business_profiles_signatory_desig_chk
    CHECK (
      signatory_designation IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(signatory_designation)) BETWEEN 1 AND 120
    )
);

DROP TRIGGER IF EXISTS trg_company_business_profiles_updated_at ON public.company_business_profiles;
CREATE TRIGGER trg_company_business_profiles_updated_at
  BEFORE UPDATE ON public.company_business_profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Company Confidential Financial & Banking Profile (PAN & Bank Details)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_financial_profiles (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE RESTRICT,
  pan text,
  bank_account_holder_name text,
  bank_name text,
  bank_account_number text,
  bank_ifsc_code text,
  bank_branch text,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_financial_profiles_pan_chk
    CHECK (
      pan IS NULL
      OR pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'
    ),
  CONSTRAINT company_financial_profiles_holder_chk
    CHECK (
      bank_account_holder_name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(bank_account_holder_name)) BETWEEN 2 AND 160
    ),
  CONSTRAINT company_financial_profiles_bank_name_chk
    CHECK (
      bank_name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(bank_name)) BETWEEN 2 AND 120
    ),
  CONSTRAINT company_financial_profiles_account_num_chk
    CHECK (
      bank_account_number IS NULL
      OR bank_account_number ~ '^[A-Za-z0-9]{6,24}$'
    ),
  CONSTRAINT company_financial_profiles_ifsc_chk
    CHECK (
      bank_ifsc_code IS NULL
      OR bank_ifsc_code ~ '^[A-Z]{4}0[A-Z0-9]{6}$'
    ),
  CONSTRAINT company_financial_profiles_branch_chk
    CHECK (
      bank_branch IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(bank_branch)) BETWEEN 2 AND 120
    ),
  CONSTRAINT company_financial_profiles_bank_group_chk
    CHECK (
      (
        bank_account_holder_name IS NULL
        AND bank_name IS NULL
        AND bank_account_number IS NULL
        AND bank_ifsc_code IS NULL
        AND bank_branch IS NULL
      )
      OR (
        bank_account_holder_name IS NOT NULL
        AND bank_name IS NOT NULL
        AND bank_account_number IS NOT NULL
        AND bank_ifsc_code IS NOT NULL
      )
    )
);

DROP TRIGGER IF EXISTS trg_company_financial_profiles_updated_at ON public.company_financial_profiles;
CREATE TRIGGER trg_company_financial_profiles_updated_at
  BEFORE UPDATE ON public.company_financial_profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. Integrity & Attribution Guard Triggers (SECURITY DEFINER, SET search_path = '')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_company_business_profile_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Company business profile company_id cannot be changed.';
    END IF;

    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Company business profile created_at cannot be changed.';
    END IF;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_company_business_profile_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_company_business_profile_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_business_profiles_guard_write ON public.company_business_profiles;
CREATE TRIGGER trg_company_business_profiles_guard_write
  BEFORE INSERT OR UPDATE ON public.company_business_profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_company_business_profile_write();

CREATE OR REPLACE FUNCTION private.guard_company_financial_profile_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Company financial profile company_id cannot be changed.';
    END IF;

    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Company financial profile created_at cannot be changed.';
    END IF;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    NEW.updated_by := auth.uid();
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_company_financial_profile_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_company_financial_profile_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_financial_profiles_guard_write ON public.company_financial_profiles;
CREATE TRIGGER trg_company_financial_profiles_guard_write
  BEFORE INSERT OR UPDATE ON public.company_financial_profiles
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_company_financial_profile_write();

-- ----------------------------------------------------------------------------
-- 4. Enable RLS & Least-Privilege Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_business_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_financial_profiles ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.company_business_profiles FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.company_financial_profiles FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_business_profiles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_financial_profiles TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. Row Level Security Policies
-- ----------------------------------------------------------------------------

-- A. COMPANY BUSINESS PROFILES
-- Read: quotation/finance/operations/admin roles (excludes surveyor & service)
-- Write: owner and company_admin ONLY (company:manage_settings)
CREATE POLICY company_business_profiles_select_scoped
  ON public.company_business_profiles
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY[
        'owner',
        'company_admin',
        'finance',
        'sales_manager',
        'sales_executive',
        'operations',
        'project_manager'
      ]
    )
  );

CREATE POLICY company_business_profiles_insert_admin
  ON public.company_business_profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

CREATE POLICY company_business_profiles_update_admin
  ON public.company_business_profiles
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

CREATE POLICY company_business_profiles_delete_admin
  ON public.company_business_profiles
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- B. COMPANY FINANCIAL PROFILES (Strict bank & PAN isolation)
-- Read: STRICTLY owner, company_admin, and finance ONLY
-- Write: owner and company_admin ONLY (company:manage_settings)
CREATE POLICY company_financial_profiles_select_financial_only
  ON public.company_financial_profiles
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

CREATE POLICY company_financial_profiles_insert_admin
  ON public.company_financial_profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

CREATE POLICY company_financial_profiles_update_admin
  ON public.company_financial_profiles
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

CREATE POLICY company_financial_profiles_delete_admin
  ON public.company_financial_profiles
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- ----------------------------------------------------------------------------
-- 6. Atomic Transactional Profile Save RPC (SECURITY INVOKER, SET search_path = '')
--    Updates company branding (`logo_url`, `primary_color`), legal/business
--    profile, and confidential PAN/bank profile atomically under full RLS.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.save_company_quotation_profile(
  p_company_id uuid,
  p_legal_name text,
  p_gstin text,
  p_pan text,
  p_registered_address text,
  p_city text,
  p_state text,
  p_pin_code text,
  p_contact_email text,
  p_contact_phone text,
  p_signatory_name text,
  p_signatory_designation text,
  p_bank_account_holder_name text,
  p_bank_name text,
  p_bank_account_number text,
  p_bank_ifsc_code text,
  p_bank_branch text,
  p_logo_url text,
  p_primary_color text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.is_company_admin(p_company_id) THEN
    RAISE EXCEPTION 'Only company owners and admins can update company business settings.';
  END IF;

  UPDATE public.companies
  SET logo_url = p_logo_url,
      primary_color = p_primary_color
  WHERE id = p_company_id
  RETURNING id INTO v_company_id;

  IF v_company_id IS NULL THEN
    RAISE EXCEPTION 'Company workspace was not found or permission was denied.';
  END IF;

  INSERT INTO public.company_business_profiles (
    company_id,
    legal_name,
    gstin,
    registered_address,
    city,
    state,
    pin_code,
    contact_email,
    contact_phone,
    signatory_name,
    signatory_designation,
    updated_by
  )
  VALUES (
    v_company_id,
    p_legal_name,
    p_gstin,
    p_registered_address,
    p_city,
    p_state,
    p_pin_code,
    p_contact_email,
    p_contact_phone,
    p_signatory_name,
    p_signatory_designation,
    auth.uid()
  )
  ON CONFLICT (company_id) DO UPDATE
  SET legal_name = EXCLUDED.legal_name,
      gstin = EXCLUDED.gstin,
      registered_address = EXCLUDED.registered_address,
      city = EXCLUDED.city,
      state = EXCLUDED.state,
      pin_code = EXCLUDED.pin_code,
      contact_email = EXCLUDED.contact_email,
      contact_phone = EXCLUDED.contact_phone,
      signatory_name = EXCLUDED.signatory_name,
      signatory_designation = EXCLUDED.signatory_designation,
      updated_by = auth.uid();

  INSERT INTO public.company_financial_profiles (
    company_id,
    pan,
    bank_account_holder_name,
    bank_name,
    bank_account_number,
    bank_ifsc_code,
    bank_branch,
    updated_by
  )
  VALUES (
    v_company_id,
    p_pan,
    p_bank_account_holder_name,
    p_bank_name,
    p_bank_account_number,
    p_bank_ifsc_code,
    p_bank_branch,
    auth.uid()
  )
  ON CONFLICT (company_id) DO UPDATE
  SET pan = EXCLUDED.pan,
      bank_account_holder_name = EXCLUDED.bank_account_holder_name,
      bank_name = EXCLUDED.bank_name,
      bank_account_number = EXCLUDED.bank_account_number,
      bank_ifsc_code = EXCLUDED.bank_ifsc_code,
      bank_branch = EXCLUDED.bank_branch,
      updated_by = auth.uid();

  RETURN v_company_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_company_quotation_profile(
  uuid, text, text, text, text, text, text, text, text, text, text, text,
  text, text, text, text, text, text, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.save_company_quotation_profile(
  uuid, text, text, text, text, text, text, text, text, text, text, text,
  text, text, text, text, text, text, text
) TO authenticated;
