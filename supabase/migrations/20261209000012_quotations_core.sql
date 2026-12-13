-- ============================================================================
-- Migration 0012: Stage 4.2.3 — Core Multi-Tenant Quotation & Proposal Database
--                 Architecture (Security-Hardened)
--
-- Security & Tenant Isolation Model:
--   - Every quotation table is tenant-owned (`company_id NOT NULL` ->
--     `public.companies(id) ON DELETE RESTRICT`) with composite `(company_id, id)`
--     foreign keys across quotations, leads, site surveys, solar calculations,
--     company products, line items, custom charges, payment instructions, and
--     revision snapshots.
--   - `lead_id`, `site_survey_id`, `solar_calculation_id`, and `company_product_id`
--     use `ON DELETE RESTRICT` so source CRM/calculator/product records linked
--     to quotations must be archived/deactivated rather than silently deleted or
--     breaking post-draft snapshot immutability.
--   - Confidential company banking details (`public.quotation_payment_instructions`)
--     are isolated from `public.quotations` in a 1-to-1 table whose RLS
--     SELECT/INSERT/UPDATE/DELETE policies are restricted strictly to
--     `owner`, `company_admin`, and `finance` roles, and gated by trigger to
--     `approved` quotations only.
--   - Concurrency-safe quotation numbering via `public.company_quotation_counters`
--     and `private.allocate_quotation_number(uuid)` using row-locked upsert.
--   - Strict lifecycle state machine (`draft -> in_review -> approved -> sent ->
--     accepted / rejected / expired` and `accepted -> converted`) enforced in
--     both RLS and `SECURITY DEFINER` triggers (`SET search_path = ''`), with
--     all 16 lifecycle timestamp/actor/conversion columns locked against direct
--     caller tampering or `COALESCE` backdating.
--   - Header-to-child financial reconciliation and non-empty BOM enforcement on
--     leaving `draft`, deterministic `discount_pct` -> `discount_amount_inr`
--     math, symmetric CGST/SGST split validation, and strict active/available/
--     segment/min-price/non-executive price-floor checks for products.
--   - Immutable `public.quotation_revisions` has ZERO direct authenticated
--     INSERT/UPDATE/DELETE privileges; revisions and `is_latest_revision` flips
--     are authorized atomically via `private.revision_tx_locks` (txid-scoped
--     lock table inaccessible to `authenticated`) inside the revision engine.
--   - Recursive JSONB key inspection blocks snake_case and camelCase internal
--     cost, margin, markup, supplier cost, PAN, banking, and internal-notes keys
--     across every quotation and revision JSONB snapshot column without false
--     positives on customer-facing product description text.
--   - Extends `public.lead_activities` activity types without breaking existing
--     lead or site-survey behavior.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend Lead Activity Types for Quotation Lifecycle Integration
-- ----------------------------------------------------------------------------
ALTER TABLE public.lead_activities
  DROP CONSTRAINT IF EXISTS lead_activities_type_chk,
  ADD CONSTRAINT lead_activities_type_chk
    CHECK (
      activity_type IN (
        'lead_created',
        'status_changed',
        'note_added',
        'follow_up_scheduled',
        'assigned',
        'survey_scheduled',
        'survey_updated',
        'survey_completed',
        'lead_updated',
        'quotation_created',
        'quotation_updated',
        'quotation_submitted',
        'quotation_approved',
        'quotation_sent',
        'quotation_accepted',
        'quotation_rejected',
        'quotation_expired',
        'quotation_revised',
        'quotation_converted'
      )
    );

-- ----------------------------------------------------------------------------
-- 2. Internal Private Guards (Transaction Lock Table & Recursive JSONB Filter)
-- ----------------------------------------------------------------------------
-- Tracks active server-verified revision/cleanup transactions (`pg_catalog.txid_current()`).
-- Lives in `private` schema with ALL privileges revoked from PUBLIC, anon,
-- and authenticated so callers cannot spoof revision-lineage authority via GUCs.
CREATE TABLE IF NOT EXISTS private.revision_tx_locks (
  tx_id bigint NOT NULL,
  company_id uuid NOT NULL,
  quotation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tx_id, quotation_id)
);

REVOKE ALL ON TABLE private.revision_tx_locks FROM PUBLIC, anon, authenticated;

-- Recursively scans nested JSON objects and arrays for forbidden confidential
-- object keys (normalizing underscores + case to match snake_case and camelCase).
-- Inspects ONLY object keys so legitimate product descriptions (e.g., "Pan-India
-- warranty") are never rejected as false positives.
CREATE OR REPLACE FUNCTION private.jsonb_has_forbidden_key(_payload jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = ''
AS $$
DECLARE
  v_type text;
  v_entry record;
  v_elem jsonb;
  v_norm_key text;
BEGIN
  IF _payload IS NULL THEN
    RETURN false;
  END IF;

  v_type := pg_catalog.jsonb_typeof(_payload);
  IF v_type = 'object' THEN
    FOR v_entry IN SELECT key, value FROM pg_catalog.jsonb_each(_payload) LOOP
      v_norm_key := pg_catalog.regexp_replace(
        pg_catalog.lower(v_entry.key),
        '[[:space:]_-]+',
        '',
        'g'
      );
      IF v_norm_key = ANY (
        ARRAY[
          'purchasecost',
          'purchasecostinr',
          'purchaseprice',
          'costprice',
          'unitcost',
          'unitcostinr',
          'costperunit',
          'buyingprice',
          'suppliercost',
          'suppliercostinr',
          'supplierprice',
          'vendorcost',
          'profit',
          'profitpct',
          'profitinr',
          'margin',
          'marginpct',
          'netmargin',
          'netmarginpct',
          'grossmargin',
          'grossmarginpct',
          'grossmargininr',
          'markup',
          'markuppct',
          'grossprofit',
          'grossprofitinr',
          'grossprofitpct',
          'pan',
          'pannumber',
          'companypan',
          'companypannumber',
          'bankaccount',
          'bankaccountnumber',
          'accountnumber',
          'bankifsc',
          'bankifsccode',
          'companyifsc',
          'ifsc',
          'ifscode',
          'ifsccode',
          'bankaccountholdername',
          'bankname',
          'bankbranch',
          'internalnotes',
          'internalreviewnotes',
          'internalpricingnotes'
        ]
      ) THEN
        RETURN true;
      END IF;

      IF private.jsonb_has_forbidden_key(v_entry.value) THEN
        RETURN true;
      END IF;
    END LOOP;
  ELSIF v_type = 'array' THEN
    FOR v_elem IN SELECT value FROM pg_catalog.jsonb_array_elements(_payload) LOOP
      IF private.jsonb_has_forbidden_key(v_elem) THEN
        RETURN true;
      END IF;
    END LOOP;
  END IF;

  RETURN false;
END;
$$;

ALTER FUNCTION private.jsonb_has_forbidden_key(jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.jsonb_has_forbidden_key(jsonb) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. Company Quotation Number Counters (Concurrency-Safe Sequence Allocation)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_quotation_counters (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE RESTRICT,
  last_sequence integer NOT NULL DEFAULT 0,
  last_prefix text NOT NULL DEFAULT 'QT',
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_quotation_counters_seq_non_neg_chk
    CHECK (last_sequence >= 0),
  CONSTRAINT company_quotation_counters_prefix_chk
    CHECK (last_prefix ~ '^[A-Z0-9][A-Z0-9-]{0,11}$')
);

DROP TRIGGER IF EXISTS trg_company_quotation_counters_updated_at ON public.company_quotation_counters;
CREATE TRIGGER trg_company_quotation_counters_updated_at
  BEFORE UPDATE ON public.company_quotation_counters
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- Internal-only atomic counter allocator (`REVOKE ALL FROM PUBLIC`).
-- Reads company-configured prefix from `company_settings.quotation_defaults`
-- (defaulting cleanly to 'QT') and locks the company's counter row atomically.
CREATE OR REPLACE FUNCTION private.allocate_quotation_number(_company_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw_prefix text;
  v_prefix text := 'QT';
  v_seq integer;
  v_year text;
BEGIN
  IF _company_id IS NULL THEN
    RAISE EXCEPTION 'Company ID is required to allocate a quotation number.';
  END IF;

  SELECT pg_catalog.upper(pg_catalog.btrim(cs.quotation_defaults->>'quotation_prefix'))
  INTO v_raw_prefix
  FROM public.company_settings cs
  WHERE cs.company_id = _company_id;

  IF v_raw_prefix IS NOT NULL AND v_raw_prefix ~ '^[A-Z0-9][A-Z0-9-]{0,11}$' THEN
    v_prefix := v_raw_prefix;
  END IF;

  INSERT INTO public.company_quotation_counters (
    company_id,
    last_sequence,
    last_prefix
  )
  VALUES (_company_id, 1, v_prefix)
  ON CONFLICT (company_id) DO UPDATE
  SET last_sequence = public.company_quotation_counters.last_sequence + 1,
      last_prefix = EXCLUDED.last_prefix
  RETURNING last_sequence INTO v_seq;

  v_year := pg_catalog.to_char(pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()), 'YYYY');
  RETURN v_prefix || '-' || v_year || '-' || pg_catalog.lpad(v_seq::text, 4, '0');
END;
$$;

ALTER FUNCTION private.allocate_quotation_number(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.allocate_quotation_number(uuid) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 4. Quotations Table (public.quotations)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_group_id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
  parent_quotation_id uuid,
  base_quotation_number text NOT NULL,
  quotation_number text NOT NULL,
  revision_number integer NOT NULL DEFAULT 1,
  is_latest_revision boolean NOT NULL DEFAULT true,

  lead_id uuid,
  site_survey_id uuid,
  solar_calculation_id uuid,

  segment text NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,

  -- Customer snapshot (frozen once quotation leaves draft)
  customer_name text NOT NULL,
  customer_contact_person text,
  customer_email text,
  customer_phone text,
  customer_address text,
  customer_city text,
  customer_state text,
  customer_gstin text,
  customer_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Company non-banking branding/legal snapshot (bank/PAN instructions live
  -- separately in `public.quotation_payment_instructions`)
  company_legal_name text NOT NULL,
  company_gstin text,
  company_registered_address text,
  company_contact_email text,
  company_contact_phone text,
  company_logo_url text,
  company_primary_color text,
  company_signatory_name text,
  company_signatory_designation text,
  company_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Technical & engineering snapshot
  system_capacity_kw numeric(10, 2),
  panel_summary text,
  inverter_summary text,
  estimated_monthly_generation_kwh numeric(12, 2),
  estimated_annual_generation_kwh numeric(12, 2),
  technical_assumptions_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  calculator_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  site_survey_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,

  -- Financial snapshot (INR)
  currency_code text NOT NULL DEFAULT 'INR',
  tax_mode text NOT NULL DEFAULT 'intra_state_cgst_sgst',
  subtotal_inr numeric(14, 2) NOT NULL DEFAULT 0,
  discount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  taxable_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  cgst_inr numeric(14, 2) NOT NULL DEFAULT 0,
  sgst_inr numeric(14, 2) NOT NULL DEFAULT 0,
  igst_inr numeric(14, 2) NOT NULL DEFAULT 0,
  total_tax_inr numeric(14, 2) NOT NULL DEFAULT 0,
  grand_total_inr numeric(14, 2) NOT NULL DEFAULT 0,
  advance_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  balance_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  indicative_subsidy_inr numeric(14, 2) NOT NULL DEFAULT 0,
  subsidy_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  payment_milestones_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,

  -- Proposal narrative & terms snapshots
  customer_notes text,
  terms_and_conditions text,
  footer_text text,
  internal_review_notes text,

  -- Lifecycle dates, actors & conversion tracking (trigger-controlled)
  issue_date date,
  valid_until date,
  submitted_for_review_at timestamptz,
  submitted_for_review_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  approved_at timestamptz,
  approved_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  sent_at timestamptz,
  sent_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  customer_responded_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  rejected_at timestamptz,
  rejected_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  rejection_reason text,
  expired_at timestamptz,
  converted_at timestamptz,
  converted_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  converted_project_id uuid,

  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotations_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT quotations_company_number_unique UNIQUE (company_id, quotation_number),
  CONSTRAINT quotations_group_revision_unique UNIQUE (company_id, quotation_group_id, revision_number),

  CONSTRAINT quotations_company_parent_fkey
    FOREIGN KEY (company_id, parent_quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotations_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotations_company_survey_fkey
    FOREIGN KEY (company_id, site_survey_id)
    REFERENCES public.site_surveys(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotations_company_calculation_fkey
    FOREIGN KEY (company_id, solar_calculation_id)
    REFERENCES public.solar_calculations(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT quotations_revision_pos_chk CHECK (revision_number >= 1),
  CONSTRAINT quotations_number_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(quotation_number)) BETWEEN 3 AND 64),
  CONSTRAINT quotations_base_number_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(base_quotation_number)) BETWEEN 3 AND 64),
  CONSTRAINT quotations_segment_chk CHECK (segment IN ('residential', 'commercial')),
  CONSTRAINT quotations_title_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 2 AND 160),
  CONSTRAINT quotations_status_chk
    CHECK (
      status IN (
        'draft',
        'in_review',
        'approved',
        'sent',
        'accepted',
        'rejected',
        'expired',
        'converted'
      )
    ),
  CONSTRAINT quotations_customer_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(customer_name)) BETWEEN 2 AND 160),
  CONSTRAINT quotations_customer_email_chk
    CHECK (
      customer_email IS NULL
      OR (pg_catalog.char_length(customer_email) <= 320 AND pg_catalog.strpos(customer_email, '@') > 1)
    ),
  CONSTRAINT quotations_customer_phone_chk
    CHECK (
      customer_phone IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(customer_phone)) BETWEEN 7 AND 20
    ),
  CONSTRAINT quotations_customer_gstin_chk
    CHECK (
      customer_gstin IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(customer_gstin)) BETWEEN 1 AND 20
    ),
  CONSTRAINT quotations_company_legal_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(company_legal_name)) BETWEEN 2 AND 160),
  CONSTRAINT quotations_company_gstin_chk
    CHECK (
      company_gstin IS NULL
      OR company_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$'
    ),
  CONSTRAINT quotations_company_email_chk
    CHECK (
      company_contact_email IS NULL
      OR (pg_catalog.char_length(company_contact_email) <= 320 AND pg_catalog.strpos(company_contact_email, '@') > 1)
    ),
  CONSTRAINT quotations_company_logo_chk
    CHECK (company_logo_url IS NULL OR private.is_valid_media_url(company_logo_url)),
  CONSTRAINT quotations_company_color_chk
    CHECK (company_primary_color IS NULL OR company_primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  CONSTRAINT quotations_rejection_reason_length_chk
    CHECK (
      rejection_reason IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(rejection_reason)) BETWEEN 1 AND 1000
    ),

  CONSTRAINT quotations_system_capacity_non_neg_chk
    CHECK (system_capacity_kw IS NULL OR system_capacity_kw >= 0),
  CONSTRAINT quotations_monthly_gen_non_neg_chk
    CHECK (estimated_monthly_generation_kwh IS NULL OR estimated_monthly_generation_kwh >= 0),
  CONSTRAINT quotations_annual_gen_non_neg_chk
    CHECK (estimated_annual_generation_kwh IS NULL OR estimated_annual_generation_kwh >= 0),

  CONSTRAINT quotations_currency_chk CHECK (currency_code IN ('INR')),
  CONSTRAINT quotations_tax_mode_chk
    CHECK (tax_mode IN ('intra_state_cgst_sgst', 'inter_state_igst')),
  CONSTRAINT quotations_subtotal_non_neg_chk CHECK (subtotal_inr >= 0),
  CONSTRAINT quotations_discount_range_chk CHECK (discount_inr >= 0 AND discount_inr <= subtotal_inr),
  CONSTRAINT quotations_taxable_non_neg_chk CHECK (taxable_amount_inr >= 0),
  CONSTRAINT quotations_cgst_non_neg_chk CHECK (cgst_inr >= 0),
  CONSTRAINT quotations_sgst_non_neg_chk CHECK (sgst_inr >= 0),
  CONSTRAINT quotations_igst_non_neg_chk CHECK (igst_inr >= 0),
  CONSTRAINT quotations_total_tax_non_neg_chk CHECK (total_tax_inr >= 0),
  CONSTRAINT quotations_grand_total_non_neg_chk CHECK (grand_total_inr >= 0),
  CONSTRAINT quotations_advance_non_neg_chk CHECK (advance_amount_inr >= 0),
  CONSTRAINT quotations_balance_non_neg_chk CHECK (balance_amount_inr >= 0),
  CONSTRAINT quotations_subsidy_non_neg_chk CHECK (indicative_subsidy_inr >= 0),

  CONSTRAINT quotations_taxable_consistency_chk
    CHECK (taxable_amount_inr = pg_catalog.round(subtotal_inr - discount_inr, 2)),
  CONSTRAINT quotations_tax_split_consistency_chk
    CHECK (
      total_tax_inr = pg_catalog.round(cgst_inr + sgst_inr + igst_inr, 2)
      AND (
        (
          tax_mode = 'intra_state_cgst_sgst'
          AND igst_inr = 0
          AND pg_catalog.abs(cgst_inr - sgst_inr) <= 0.01
        )
        OR (
          tax_mode = 'inter_state_igst'
          AND cgst_inr = 0
          AND sgst_inr = 0
        )
      )
    ),
  CONSTRAINT quotations_grand_total_consistency_chk
    CHECK (grand_total_inr = pg_catalog.round(taxable_amount_inr + total_tax_inr, 2)),
  CONSTRAINT quotations_advance_balance_consistency_chk
    CHECK (pg_catalog.round(advance_amount_inr + balance_amount_inr, 2) = grand_total_inr),
  CONSTRAINT quotations_commercial_no_subsidy_chk
    CHECK (segment = 'residential' OR indicative_subsidy_inr = 0),

  CONSTRAINT quotations_dates_chk
    CHECK (valid_until IS NULL OR issue_date IS NULL OR valid_until >= issue_date),
  CONSTRAINT quotations_customer_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(customer_snapshot) = 'object'),
  CONSTRAINT quotations_company_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(company_snapshot) = 'object'),
  CONSTRAINT quotations_tech_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(technical_assumptions_snapshot) = 'object'),
  CONSTRAINT quotations_calc_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(calculator_snapshot) = 'object'),
  CONSTRAINT quotations_survey_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(site_survey_snapshot) = 'object'),
  CONSTRAINT quotations_subsidy_snapshot_obj_chk
    CHECK (pg_catalog.jsonb_typeof(subsidy_snapshot) = 'object'),
  CONSTRAINT quotations_milestones_snapshot_arr_chk
    CHECK (pg_catalog.jsonb_typeof(payment_milestones_snapshot) = 'array')
);

CREATE UNIQUE INDEX IF NOT EXISTS quotations_group_latest_rev_unique_idx
  ON public.quotations (company_id, quotation_group_id)
  WHERE is_latest_revision;

CREATE INDEX IF NOT EXISTS quotations_company_status_idx
  ON public.quotations (company_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS quotations_company_lead_idx
  ON public.quotations (company_id, lead_id, created_at DESC)
  WHERE lead_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS quotations_company_survey_idx
  ON public.quotations (company_id, site_survey_id)
  WHERE site_survey_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS quotations_company_calc_idx
  ON public.quotations (company_id, solar_calculation_id)
  WHERE solar_calculation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS quotations_company_assigned_idx
  ON public.quotations (company_id, assigned_to)
  WHERE assigned_to IS NOT NULL;

DROP TRIGGER IF EXISTS trg_quotations_updated_at ON public.quotations;
CREATE TRIGGER trg_quotations_updated_at
  BEFORE UPDATE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. Confidential Quotation Payment Instructions (Isolated 1-to-1 Table)
--    Strictly restricted to owner, company_admin, and finance (`finance:read`),
--    preventing banking details from leaking on ordinary `quotations` SELECTs.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_payment_instructions (
  quotation_id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  bank_account_holder_name text NOT NULL,
  bank_name text NOT NULL,
  bank_account_number text NOT NULL,
  bank_ifsc_code text NOT NULL,
  bank_branch text,
  payment_instructions_note text,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_payment_instructions_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT quotation_payment_instructions_holder_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(bank_account_holder_name)) BETWEEN 2 AND 160),
  CONSTRAINT quotation_payment_instructions_bank_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(bank_name)) BETWEEN 2 AND 120),
  CONSTRAINT quotation_payment_instructions_account_num_chk
    CHECK (bank_account_number ~ '^[A-Za-z0-9]{6,24}$'),
  CONSTRAINT quotation_payment_instructions_ifsc_chk
    CHECK (bank_ifsc_code ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  CONSTRAINT quotation_payment_instructions_branch_chk
    CHECK (
      bank_branch IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(bank_branch)) BETWEEN 2 AND 120
    ),
  CONSTRAINT quotation_payment_instructions_note_chk
    CHECK (
      payment_instructions_note IS NULL
      OR pg_catalog.char_length(payment_instructions_note) <= 1000
    )
);

CREATE INDEX IF NOT EXISTS quotation_payment_instructions_company_idx
  ON public.quotation_payment_instructions (company_id, quotation_id);

DROP TRIGGER IF EXISTS trg_quotation_payment_instructions_updated_at ON public.quotation_payment_instructions;
CREATE TRIGGER trg_quotation_payment_instructions_updated_at
  BEFORE UPDATE ON public.quotation_payment_instructions
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 6. Quotation Line Items (public.quotation_line_items)
--    Rounding Convention:
--      1. gross_inr = round(quantity * unit_selling_price_inr, 2)
--      2. discount_amount_inr = round(gross_inr * (discount_pct / 100.0), 2)
--      3. line_subtotal_inr = round(gross_inr - discount_amount_inr, 2)
--      4. tax_amount_inr = round(line_subtotal_inr * (tax_rate_pct / 100.0), 2)
--      5. line_total_inr = round(line_subtotal_inr + tax_amount_inr, 2)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_line_items (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  company_product_id uuid,
  item_source text NOT NULL DEFAULT 'product',

  product_name text NOT NULL,
  sku text,
  category text,
  brand text,
  model_number text,
  description text,
  unit_of_measure text NOT NULL DEFAULT 'piece',
  specifications jsonb NOT NULL DEFAULT '{}'::jsonb,

  quantity numeric(12, 3) NOT NULL DEFAULT 1,
  unit_selling_price_inr numeric(14, 2) NOT NULL DEFAULT 0,
  discount_pct numeric(5, 2) NOT NULL DEFAULT 0,
  discount_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  line_subtotal_inr numeric(14, 2) NOT NULL DEFAULT 0,
  tax_rate_pct numeric(5, 2) NOT NULL DEFAULT 18,
  tax_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  line_total_inr numeric(14, 2) NOT NULL DEFAULT 0,
  display_order integer NOT NULL DEFAULT 0,

  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_line_items_company_quotation_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT quotation_line_items_company_product_fkey
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT quotation_line_items_source_chk
    CHECK (item_source IN ('product', 'custom')),
  CONSTRAINT quotation_line_items_custom_no_product_chk
    CHECK (item_source <> 'custom' OR company_product_id IS NULL),
  CONSTRAINT quotation_line_items_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(product_name)) BETWEEN 2 AND 160),
  CONSTRAINT quotation_line_items_unit_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(unit_of_measure)) BETWEEN 1 AND 40),
  CONSTRAINT quotation_line_items_specs_obj_chk
    CHECK (pg_catalog.jsonb_typeof(specifications) = 'object'),
  CONSTRAINT quotation_line_items_quantity_pos_chk CHECK (quantity > 0),
  CONSTRAINT quotation_line_items_unit_price_non_neg_chk CHECK (unit_selling_price_inr >= 0),
  CONSTRAINT quotation_line_items_discount_pct_range_chk CHECK (discount_pct >= 0 AND discount_pct <= 100),
  CONSTRAINT quotation_line_items_discount_amt_consistency_chk
    CHECK (
      discount_amount_inr >= 0
      AND discount_amount_inr = pg_catalog.round(
        pg_catalog.round(quantity * unit_selling_price_inr, 2) * (discount_pct / 100.0),
        2
      )
    ),
  CONSTRAINT quotation_line_items_subtotal_consistency_chk
    CHECK (
      line_subtotal_inr >= 0
      AND line_subtotal_inr = pg_catalog.round(
        pg_catalog.round(quantity * unit_selling_price_inr, 2) - discount_amount_inr,
        2
      )
    ),
  CONSTRAINT quotation_line_items_tax_rate_range_chk CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 28),
  CONSTRAINT quotation_line_items_tax_amt_consistency_chk
    CHECK (
      tax_amount_inr >= 0
      AND tax_amount_inr = pg_catalog.round(line_subtotal_inr * (tax_rate_pct / 100.0), 2)
    ),
  CONSTRAINT quotation_line_items_total_consistency_chk
    CHECK (
      line_total_inr >= 0
      AND line_total_inr = pg_catalog.round(line_subtotal_inr + tax_amount_inr, 2)
    ),
  CONSTRAINT quotation_line_items_order_non_neg_chk CHECK (display_order >= 0)
);

CREATE INDEX IF NOT EXISTS quotation_line_items_company_quote_order_idx
  ON public.quotation_line_items (company_id, quotation_id, display_order, created_at);

CREATE INDEX IF NOT EXISTS quotation_line_items_company_product_idx
  ON public.quotation_line_items (company_id, company_product_id)
  WHERE company_product_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_quotation_line_items_updated_at ON public.quotation_line_items;
CREATE TRIGGER trg_quotation_line_items_updated_at
  BEFORE UPDATE ON public.quotation_line_items
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 7. Quotation Custom Charges (public.quotation_custom_charges)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_custom_charges (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  charge_category text NOT NULL DEFAULT 'installation',

  name text NOT NULL,
  description text,
  unit text NOT NULL DEFAULT 'lot',
  quantity numeric(12, 3) NOT NULL DEFAULT 1,
  unit_price_inr numeric(14, 2) NOT NULL DEFAULT 0,
  discount_pct numeric(5, 2) NOT NULL DEFAULT 0,
  discount_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  subtotal_inr numeric(14, 2) NOT NULL DEFAULT 0,
  tax_rate_pct numeric(5, 2) NOT NULL DEFAULT 18,
  tax_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  total_inr numeric(14, 2) NOT NULL DEFAULT 0,
  display_order integer NOT NULL DEFAULT 0,

  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_custom_charges_company_quotation_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE CASCADE,

  CONSTRAINT quotation_custom_charges_category_chk
    CHECK (
      charge_category IN (
        'installation',
        'transportation',
        'civil_work',
        'electrical_work',
        'additional_materials',
        'commissioning',
        'net_metering',
        'other'
      )
    ),
  CONSTRAINT quotation_custom_charges_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 2 AND 160),
  CONSTRAINT quotation_custom_charges_unit_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(unit)) BETWEEN 1 AND 40),
  CONSTRAINT quotation_custom_charges_quantity_pos_chk CHECK (quantity > 0),
  CONSTRAINT quotation_custom_charges_unit_price_non_neg_chk CHECK (unit_price_inr >= 0),
  CONSTRAINT quotation_custom_charges_discount_pct_range_chk CHECK (discount_pct >= 0 AND discount_pct <= 100),
  CONSTRAINT quotation_custom_charges_discount_amt_consistency_chk
    CHECK (
      discount_amount_inr >= 0
      AND discount_amount_inr = pg_catalog.round(
        pg_catalog.round(quantity * unit_price_inr, 2) * (discount_pct / 100.0),
        2
      )
    ),
  CONSTRAINT quotation_custom_charges_subtotal_consistency_chk
    CHECK (
      subtotal_inr >= 0
      AND subtotal_inr = pg_catalog.round(
        pg_catalog.round(quantity * unit_price_inr, 2) - discount_amount_inr,
        2
      )
    ),
  CONSTRAINT quotation_custom_charges_tax_rate_range_chk CHECK (tax_rate_pct >= 0 AND tax_rate_pct <= 28),
  CONSTRAINT quotation_custom_charges_tax_amt_consistency_chk
    CHECK (
      tax_amount_inr >= 0
      AND tax_amount_inr = pg_catalog.round(subtotal_inr * (tax_rate_pct / 100.0), 2)
    ),
  CONSTRAINT quotation_custom_charges_total_consistency_chk
    CHECK (
      total_inr >= 0
      AND total_inr = pg_catalog.round(subtotal_inr + tax_amount_inr, 2)
    ),
  CONSTRAINT quotation_custom_charges_order_non_neg_chk CHECK (display_order >= 0)
);

CREATE INDEX IF NOT EXISTS quotation_custom_charges_company_quote_order_idx
  ON public.quotation_custom_charges (company_id, quotation_id, display_order, created_at);

DROP TRIGGER IF EXISTS trg_quotation_custom_charges_updated_at ON public.quotation_custom_charges;
CREATE TRIGGER trg_quotation_custom_charges_updated_at
  BEFORE UPDATE ON public.quotation_custom_charges
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 8. Immutable Quotation Revision History (public.quotation_revisions)
--    Append-only archive written exclusively by the trusted database revision
--    executor (`REVOKE ALL` / `GRANT SELECT` only for `authenticated`).
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_revisions (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  revision_number integer NOT NULL,

  quotation_snapshot jsonb NOT NULL,
  line_items_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  charges_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  assumptions_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  revision_reason text,

  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_revisions_company_quotation_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_revisions_company_quote_rev_unique
    UNIQUE (company_id, quotation_id, revision_number),

  CONSTRAINT quotation_revisions_rev_pos_chk CHECK (revision_number >= 1),
  CONSTRAINT quotation_revisions_quote_obj_chk
    CHECK (pg_catalog.jsonb_typeof(quotation_snapshot) = 'object'),
  CONSTRAINT quotation_revisions_items_arr_chk
    CHECK (pg_catalog.jsonb_typeof(line_items_snapshot) = 'array'),
  CONSTRAINT quotation_revisions_charges_arr_chk
    CHECK (pg_catalog.jsonb_typeof(charges_snapshot) = 'array'),
  CONSTRAINT quotation_revisions_assumptions_obj_chk
    CHECK (pg_catalog.jsonb_typeof(assumptions_snapshot) = 'object'),
  CONSTRAINT quotation_revisions_reason_length_chk
    CHECK (revision_reason IS NULL OR pg_catalog.char_length(revision_reason) <= 500)
);

CREATE INDEX IF NOT EXISTS quotation_revisions_company_quote_idx
  ON public.quotation_revisions (company_id, quotation_id, revision_number DESC);

-- ----------------------------------------------------------------------------
-- 9. Private Quotation Access Helper (Non-Recursive SECURITY DEFINER)
--    Aligned strictly with `quotations:read_all` & `quotations:read_assigned`:
--      - read_all: owner, company_admin, sales_manager, operations, finance
--      - read_assigned: sales_executive (own/assigned/accessible lead),
--                       project_manager (assigned/accessible lead or survey)
--      - surveyor & service: excluded
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.can_access_quotation(
  _company_id uuid,
  _quotation_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.quotations q
      JOIN public.company_memberships cm
        ON cm.company_id = q.company_id
       AND cm.user_id = auth.uid()
       AND cm.status = 'active'
      WHERE q.company_id = _company_id
        AND q.id = _quotation_id
        AND (
          cm.role IN ('owner', 'company_admin', 'sales_manager', 'operations', 'finance')
          OR (
            cm.role = 'sales_executive'
            AND (
              q.created_by = auth.uid()
              OR q.assigned_to = auth.uid()
              OR (q.lead_id IS NOT NULL AND private.can_access_lead(q.company_id, q.lead_id))
            )
          )
          OR (
            cm.role = 'project_manager'
            AND (
              q.assigned_to = auth.uid()
              OR (q.site_survey_id IS NOT NULL AND private.can_access_survey(q.company_id, q.site_survey_id))
              OR (q.lead_id IS NOT NULL AND private.can_access_lead(q.company_id, q.lead_id))
            )
          )
        )
    );
$$;

ALTER FUNCTION private.can_access_quotation(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.can_access_quotation(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_access_quotation(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 10. Integrity, Lifecycle, Financial & Immutability Guard Triggers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_quotation_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_business_type text;
  v_survey_lead_id uuid;
  v_calc_lead_id uuid;
  v_calc_survey_id uuid;
  v_parent_group_id uuid;
  v_parent_base_no text;
  v_parent_rev integer;
  v_allocated_no text;
  v_has_rev_lock boolean := false;
  v_is_manager boolean := false;
  v_item_count integer := 0;
  v_charge_count integer := 0;
  v_item_gross numeric(14, 2) := 0;
  v_item_discount numeric(14, 2) := 0;
  v_item_taxable numeric(14, 2) := 0;
  v_item_tax numeric(14, 2) := 0;
  v_charge_gross numeric(14, 2) := 0;
  v_charge_discount numeric(14, 2) := 0;
  v_charge_taxable numeric(14, 2) := 0;
  v_charge_tax numeric(14, 2) := 0;
  v_expected_subtotal numeric(14, 2) := 0;
  v_expected_discount numeric(14, 2) := 0;
  v_expected_taxable numeric(14, 2) := 0;
  v_expected_tax numeric(14, 2) := 0;
  v_expected_grand numeric(14, 2) := 0;
  v_li_prod record;
  v_cp record;
  v_line_effective_price numeric(14, 2);
BEGIN
  -- Defense-in-depth scan of every customer-facing quotation JSONB column
  -- (including payment_milestones_snapshot) via recursive key matching
  IF private.jsonb_has_forbidden_key(NEW.customer_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.company_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.technical_assumptions_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.calculator_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.site_survey_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.subsidy_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.payment_milestones_snapshot) THEN
    RAISE EXCEPTION 'Confidential product cost or internal financial fields cannot be stored in customer-facing quotation snapshots.';
  END IF;

  -- Verify segment compatibility against active company business_type
  SELECT c.business_type
  INTO v_business_type
  FROM public.companies c
  WHERE c.id = NEW.company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace does not exist.';
  END IF;

  IF v_business_type <> 'both' AND v_business_type IS DISTINCT FROM NEW.segment THEN
    RAISE EXCEPTION 'Quotation segment % is not enabled for this company business type (%).', NEW.segment, v_business_type;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    v_is_manager := private.has_active_company_role(
      NEW.company_id,
      ARRAY['owner', 'company_admin', 'sales_manager']
    );
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- Pin server-derived timestamps & actor
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;

    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'New quotations must start in draft status.';
    END IF;

    IF NEW.submitted_for_review_at IS NOT NULL
       OR NEW.submitted_for_review_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.sent_at IS NOT NULL
       OR NEW.sent_by IS NOT NULL
       OR NEW.customer_responded_at IS NOT NULL
       OR NEW.accepted_at IS NOT NULL
       OR NEW.accepted_by IS NOT NULL
       OR NEW.rejected_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL
       OR NEW.rejection_reason IS NOT NULL
       OR NEW.expired_at IS NOT NULL
       OR NEW.converted_at IS NOT NULL
       OR NEW.converted_by IS NOT NULL
       OR NEW.converted_project_id IS NOT NULL THEN
      RAISE EXCEPTION 'Lifecycle audit, rejection, and conversion fields cannot be supplied on quotation creation.';
    END IF;

    -- Restrict initial assignment to other users to manager/admin roles
    IF auth.uid() IS NOT NULL
       AND NOT v_is_manager
       AND NEW.assigned_to IS NOT NULL
       AND NEW.assigned_to IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Only owners, company admins, or sales managers can assign quotations to another team member.';
    END IF;

    NEW.is_latest_revision := true;

    IF NEW.parent_quotation_id IS NULL THEN
      NEW.revision_number := 1;
      v_allocated_no := private.allocate_quotation_number(NEW.company_id);
      NEW.base_quotation_number := v_allocated_no;
      NEW.quotation_number := v_allocated_no;
    ELSE
      -- Child revision inserts are exclusively permitted from the atomic
      -- revision executor holding a transaction lock for the parent quotation.
      SELECT EXISTS (
        SELECT 1
        FROM private.revision_tx_locks rtl
        WHERE rtl.tx_id = pg_catalog.txid_current()
          AND rtl.company_id = NEW.company_id
          AND rtl.quotation_id = NEW.parent_quotation_id
      )
      INTO v_has_rev_lock;

      IF NOT v_has_rev_lock THEN
        RAISE EXCEPTION 'Child revisions can only be created through the quotation revision workflow.';
      END IF;

      SELECT q.quotation_group_id, q.base_quotation_number, q.revision_number
      INTO v_parent_group_id, v_parent_base_no, v_parent_rev
      FROM public.quotations q
      WHERE q.company_id = NEW.company_id
        AND q.id = NEW.parent_quotation_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parent quotation does not belong to this company.';
      END IF;

      NEW.quotation_group_id := v_parent_group_id;
      NEW.base_quotation_number := v_parent_base_no;
      IF NEW.revision_number <= v_parent_rev THEN
        RAISE EXCEPTION 'New revision number must exceed parent revision number (%).', v_parent_rev;
      END IF;
      NEW.quotation_number := v_parent_base_no || '-R' || NEW.revision_number::text;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Immutable identity & revision lineage fields
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Quotation id cannot be changed.';
    END IF;
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Quotation company_id cannot be changed.';
    END IF;
    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Quotation created_by cannot be changed.';
    END IF;
    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Quotation created_at cannot be changed.';
    END IF;
    IF NEW.quotation_group_id IS DISTINCT FROM OLD.quotation_group_id
       OR NEW.parent_quotation_id IS DISTINCT FROM OLD.parent_quotation_id
       OR NEW.base_quotation_number IS DISTINCT FROM OLD.base_quotation_number
       OR NEW.quotation_number IS DISTINCT FROM OLD.quotation_number
       OR NEW.revision_number IS DISTINCT FROM OLD.revision_number THEN
      RAISE EXCEPTION 'Quotation numbering and revision lineage cannot be modified directly.';
    END IF;

    -- Guard `is_latest_revision` strictly behind private transaction lock
    IF NEW.is_latest_revision IS DISTINCT FROM OLD.is_latest_revision THEN
      SELECT EXISTS (
        SELECT 1
        FROM private.revision_tx_locks rtl
        WHERE rtl.tx_id = pg_catalog.txid_current()
          AND rtl.company_id = OLD.company_id
          AND rtl.quotation_id = OLD.id
      )
      INTO v_has_rev_lock;

      IF NOT v_has_rev_lock THEN
        RAISE EXCEPTION 'Quotation latest-revision marker cannot be modified directly.';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
         OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
         OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
         OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
         OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
         OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
         OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
         OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
         OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
         OR NEW.expired_at IS DISTINCT FROM OLD.expired_at
         OR NEW.converted_at IS DISTINCT FROM OLD.converted_at
         OR NEW.converted_by IS DISTINCT FROM OLD.converted_by
         OR NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id
         OR NEW.grand_total_inr IS DISTINCT FROM OLD.grand_total_inr THEN
        RAISE EXCEPTION 'Revision marker update cannot simultaneously modify quotation lifecycle or totals.';
      END IF;

      RETURN NEW;
    END IF;

    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;

    -- Restrict reassignment to other team members to managers/admins
    IF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       AND auth.uid() IS NOT NULL
       AND NOT v_is_manager THEN
      RAISE EXCEPTION 'Only owners, company admins, or sales managers can reassign quotations to another team member.';
    END IF;

    -- Case A: Status unchanged -> NONE of the 16 lifecycle/audit/conversion fields
    -- may be touched directly via API or SQL updates.
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
         OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
         OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
         OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
         OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
         OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
         OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
         OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
         OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
         OR NEW.expired_at IS DISTINCT FROM OLD.expired_at
         OR NEW.converted_at IS DISTINCT FROM OLD.converted_at
         OR NEW.converted_by IS DISTINCT FROM OLD.converted_by
         OR NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id THEN
        RAISE EXCEPTION 'Lifecycle audit, rejection, and conversion fields cannot be modified directly.';
      END IF;
    ELSE
      -- Case B: Status transition validation & deterministic server stamping
      IF OLD.status = 'draft' AND NEW.status NOT IN ('in_review', 'approved') THEN
        RAISE EXCEPTION 'Draft quotations can only move to in_review or approved.';
      ELSIF OLD.status = 'in_review' AND NEW.status NOT IN ('draft', 'approved') THEN
        RAISE EXCEPTION 'In-review quotations can only return to draft or move to approved.';
      ELSIF OLD.status = 'approved' AND NEW.status NOT IN ('sent', 'expired') THEN
        RAISE EXCEPTION 'Approved quotations can only move to sent or expired.';
      ELSIF OLD.status = 'sent' AND NEW.status NOT IN ('accepted', 'rejected', 'expired') THEN
        RAISE EXCEPTION 'Sent quotations can only move to accepted, rejected, or expired.';
      ELSIF OLD.status = 'accepted' AND NEW.status <> 'converted' THEN
        RAISE EXCEPTION 'Accepted quotations can only move to converted.';
      ELSIF OLD.status IN ('rejected', 'expired', 'converted') THEN
        RAISE EXCEPTION 'Quotations in terminal status (%) cannot transition directly; create a new revision instead.', OLD.status;
      END IF;

      IF auth.uid() IS NOT NULL THEN
        IF NEW.status = 'approved' AND NOT v_is_manager THEN
          RAISE EXCEPTION 'Only owners, company admins, or sales managers can approve quotations.';
        END IF;

        IF NEW.status IN ('sent', 'accepted', 'rejected', 'expired', 'converted')
           AND NOT v_is_manager THEN
          RAISE EXCEPTION 'Only owners, company admins, or sales managers can send or record quotation outcomes.';
        END IF;

        IF OLD.status = 'in_review' AND NEW.status = 'draft'
           AND NOT v_is_manager
           AND OLD.created_by IS DISTINCT FROM auth.uid() THEN
          RAISE EXCEPTION 'Only reviewers or the draft creator can return an in-review quotation to draft.';
        END IF;
      END IF;

      -- Reject caller tampering with unrelated audit/conversion fields on transition
      IF NEW.status <> 'rejected' AND NEW.status <> 'draft'
         AND NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason THEN
        RAISE EXCEPTION 'Rejection reason can only be recorded when rejecting a sent quotation.';
      END IF;

      IF NEW.status <> 'converted' AND NEW.status <> 'draft'
         AND NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id THEN
        RAISE EXCEPTION 'Converted project reference can only be recorded when converting an accepted quotation.';
      END IF;

      -- Ensure prior-stage and unrelated timestamps/actors are never spoofed
      IF NEW.status = 'draft' THEN
        -- Full reset of review and downstream lifecycle history on return to draft
        NEW.submitted_for_review_at := NULL;
        NEW.submitted_for_review_by := NULL;
        NEW.approved_at := NULL;
        NEW.approved_by := NULL;
        NEW.sent_at := NULL;
        NEW.sent_by := NULL;
        NEW.customer_responded_at := NULL;
        NEW.accepted_at := NULL;
        NEW.accepted_by := NULL;
        NEW.rejected_at := NULL;
        NEW.rejected_by := NULL;
        NEW.rejection_reason := NULL;
        NEW.expired_at := NULL;
        NEW.converted_at := NULL;
        NEW.converted_by := NULL;
        NEW.converted_project_id := NULL;
      ELSIF NEW.status = 'in_review' THEN
        IF NEW.approved_at IS NOT NULL OR NEW.approved_by IS NOT NULL
           OR NEW.sent_at IS NOT NULL OR NEW.sent_by IS NOT NULL
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Downstream approval or outcome audit fields cannot be populated when submitting for review.';
        END IF;
        NEW.submitted_for_review_at := pg_catalog.now();
        NEW.submitted_for_review_by := COALESCE(auth.uid(), OLD.submitted_for_review_by);
      ELSIF NEW.status = 'approved' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.sent_at IS NOT NULL OR NEW.sent_by IS NOT NULL
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when approving a quotation.';
        END IF;
        NEW.approved_at := pg_catalog.now();
        NEW.approved_by := COALESCE(auth.uid(), OLD.approved_by);
      ELSIF NEW.status = 'sent' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when sending a quotation.';
        END IF;
        NEW.sent_at := pg_catalog.now();
        NEW.sent_by := COALESCE(auth.uid(), OLD.sent_by);
        NEW.issue_date := COALESCE(
          OLD.issue_date,
          (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date
        );
      ELSIF NEW.status = 'accepted' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when accepting a quotation.';
        END IF;
        NEW.accepted_at := pg_catalog.now();
        NEW.accepted_by := COALESCE(auth.uid(), OLD.accepted_by);
        NEW.customer_responded_at := pg_catalog.now();
      ELSIF NEW.status = 'rejected' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when rejecting a quotation.';
        END IF;
        NEW.rejected_at := pg_catalog.now();
        NEW.rejected_by := COALESCE(auth.uid(), OLD.rejected_by);
        NEW.customer_responded_at := pg_catalog.now();
      ELSIF NEW.status = 'expired' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when expiring a quotation.';
        END IF;
        NEW.expired_at := pg_catalog.now();
      ELSIF NEW.status = 'converted' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
           OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
           OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when converting a quotation.';
        END IF;
        NEW.converted_at := pg_catalog.now();
        NEW.converted_by := COALESCE(auth.uid(), OLD.converted_by);
      END IF;
    END IF;

    -- Enforce snapshot & commercial immutability once quotation leaves draft
    IF OLD.status <> 'draft' THEN
      IF NEW.lead_id IS DISTINCT FROM OLD.lead_id
         OR NEW.site_survey_id IS DISTINCT FROM OLD.site_survey_id
         OR NEW.solar_calculation_id IS DISTINCT FROM OLD.solar_calculation_id
         OR NEW.segment IS DISTINCT FROM OLD.segment
         OR NEW.title IS DISTINCT FROM OLD.title
         OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
         OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
         OR (NOT (OLD.status = 'approved' AND NEW.status = 'sent')
             AND NEW.issue_date IS DISTINCT FROM OLD.issue_date)
         OR NEW.customer_name IS DISTINCT FROM OLD.customer_name
         OR NEW.customer_contact_person IS DISTINCT FROM OLD.customer_contact_person
         OR NEW.customer_email IS DISTINCT FROM OLD.customer_email
         OR NEW.customer_phone IS DISTINCT FROM OLD.customer_phone
         OR NEW.customer_address IS DISTINCT FROM OLD.customer_address
         OR NEW.customer_city IS DISTINCT FROM OLD.customer_city
         OR NEW.customer_state IS DISTINCT FROM OLD.customer_state
         OR NEW.customer_gstin IS DISTINCT FROM OLD.customer_gstin
         OR NEW.customer_snapshot IS DISTINCT FROM OLD.customer_snapshot
         OR NEW.company_legal_name IS DISTINCT FROM OLD.company_legal_name
         OR NEW.company_gstin IS DISTINCT FROM OLD.company_gstin
         OR NEW.company_registered_address IS DISTINCT FROM OLD.company_registered_address
         OR NEW.company_contact_email IS DISTINCT FROM OLD.company_contact_email
         OR NEW.company_contact_phone IS DISTINCT FROM OLD.company_contact_phone
         OR NEW.company_logo_url IS DISTINCT FROM OLD.company_logo_url
         OR NEW.company_primary_color IS DISTINCT FROM OLD.company_primary_color
         OR NEW.company_signatory_name IS DISTINCT FROM OLD.company_signatory_name
         OR NEW.company_signatory_designation IS DISTINCT FROM OLD.company_signatory_designation
         OR NEW.company_snapshot IS DISTINCT FROM OLD.company_snapshot
         OR NEW.system_capacity_kw IS DISTINCT FROM OLD.system_capacity_kw
         OR NEW.panel_summary IS DISTINCT FROM OLD.panel_summary
         OR NEW.inverter_summary IS DISTINCT FROM OLD.inverter_summary
         OR NEW.estimated_monthly_generation_kwh IS DISTINCT FROM OLD.estimated_monthly_generation_kwh
         OR NEW.estimated_annual_generation_kwh IS DISTINCT FROM OLD.estimated_annual_generation_kwh
         OR NEW.technical_assumptions_snapshot IS DISTINCT FROM OLD.technical_assumptions_snapshot
         OR NEW.calculator_snapshot IS DISTINCT FROM OLD.calculator_snapshot
         OR NEW.site_survey_snapshot IS DISTINCT FROM OLD.site_survey_snapshot
         OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
         OR NEW.tax_mode IS DISTINCT FROM OLD.tax_mode
         OR NEW.subtotal_inr IS DISTINCT FROM OLD.subtotal_inr
         OR NEW.discount_inr IS DISTINCT FROM OLD.discount_inr
         OR NEW.taxable_amount_inr IS DISTINCT FROM OLD.taxable_amount_inr
         OR NEW.cgst_inr IS DISTINCT FROM OLD.cgst_inr
         OR NEW.sgst_inr IS DISTINCT FROM OLD.sgst_inr
         OR NEW.igst_inr IS DISTINCT FROM OLD.igst_inr
         OR NEW.total_tax_inr IS DISTINCT FROM OLD.total_tax_inr
         OR NEW.grand_total_inr IS DISTINCT FROM OLD.grand_total_inr
         OR NEW.advance_amount_inr IS DISTINCT FROM OLD.advance_amount_inr
         OR NEW.balance_amount_inr IS DISTINCT FROM OLD.balance_amount_inr
         OR NEW.indicative_subsidy_inr IS DISTINCT FROM OLD.indicative_subsidy_inr
         OR NEW.subsidy_snapshot IS DISTINCT FROM OLD.subsidy_snapshot
         OR NEW.payment_milestones_snapshot IS DISTINCT FROM OLD.payment_milestones_snapshot
         OR NEW.customer_notes IS DISTINCT FROM OLD.customer_notes
         OR NEW.terms_and_conditions IS DISTINCT FROM OLD.terms_and_conditions
         OR NEW.footer_text IS DISTINCT FROM OLD.footer_text THEN
        RAISE EXCEPTION 'Locked quotation fields cannot be modified once status leaves draft.';
      END IF;

      IF NEW.internal_review_notes IS DISTINCT FROM OLD.internal_review_notes
         AND auth.uid() IS NOT NULL
         AND NOT v_is_manager THEN
        RAISE EXCEPTION 'Only managers or admins can update internal review notes on locked quotations.';
      END IF;
    END IF;

    -- Header-to-child financial reconciliation & non-empty BOM enforcement
    -- before entering `in_review`, `approved`, `sent`, or later statuses.
    IF NEW.status <> 'draft' THEN
      -- Lock Level 1 (Parent): Acquire exclusive FOR UPDATE lock on the parent
      -- quotation row BEFORE reading child aggregates or validating products.
      -- Child INSERT triggers acquire blocking FOR SHARE on the same parent row
      -- (before inserting a tuple), while child UPDATE/DELETE triggers acquire
      -- FOR SHARE NOWAIT (since PostgreSQL locks the target child tuple in
      -- GetTupleForTrigger before firing BEFORE ROW triggers). Together with
      -- keeping quotation_line_items lockless here, this strictly serializes
      -- transitions against concurrent child writes without Parent <-> Child
      -- lock-order inversion deadlocks.
      PERFORM 1
      FROM public.quotations q
      WHERE q.company_id = NEW.company_id
        AND q.id = NEW.id
      FOR UPDATE;

      SELECT
        COUNT(*)::integer,
        COALESCE(SUM(pg_catalog.round(li.quantity * li.unit_selling_price_inr, 2)), 0),
        COALESCE(SUM(li.discount_amount_inr), 0),
        COALESCE(SUM(li.line_subtotal_inr), 0),
        COALESCE(SUM(li.tax_amount_inr), 0)
      INTO v_item_count, v_item_gross, v_item_discount, v_item_taxable, v_item_tax
      FROM public.quotation_line_items li
      WHERE li.company_id = NEW.company_id
        AND li.quotation_id = NEW.id;

      SELECT
        COUNT(*)::integer,
        COALESCE(SUM(pg_catalog.round(cc.quantity * cc.unit_price_inr, 2)), 0),
        COALESCE(SUM(cc.discount_amount_inr), 0),
        COALESCE(SUM(cc.subtotal_inr), 0),
        COALESCE(SUM(cc.tax_amount_inr), 0)
      INTO v_charge_count, v_charge_gross, v_charge_discount, v_charge_taxable, v_charge_tax
      FROM public.quotation_custom_charges cc
      WHERE cc.company_id = NEW.company_id
        AND cc.quotation_id = NEW.id;

      IF (v_item_count + v_charge_count) = 0 THEN
        RAISE EXCEPTION 'Empty quotations with no line items or custom charges cannot be submitted, approved, or sent.';
      END IF;

      v_expected_subtotal := pg_catalog.round(v_item_gross + v_charge_gross, 2);
      v_expected_discount := pg_catalog.round(v_item_discount + v_charge_discount, 2);
      v_expected_taxable := pg_catalog.round(v_item_taxable + v_charge_taxable, 2);
      v_expected_tax := pg_catalog.round(v_item_tax + v_charge_tax, 2);
      v_expected_grand := pg_catalog.round(v_expected_taxable + v_expected_tax, 2);

      IF NEW.subtotal_inr IS DISTINCT FROM v_expected_subtotal
         OR NEW.discount_inr IS DISTINCT FROM v_expected_discount
         OR NEW.taxable_amount_inr IS DISTINCT FROM v_expected_taxable
         OR NEW.total_tax_inr IS DISTINCT FROM v_expected_tax
         OR NEW.grand_total_inr IS DISTINCT FROM v_expected_grand THEN
        RAISE EXCEPTION 'Quotation header totals do not reconcile with line items and custom charges.';
      END IF;

      -- Revalidate linked catalogue products (`company_product_id IS NOT NULL`)
      -- against current `public.company_products` rows when entering `in_review`
      -- or `approved`. Parent `FOR UPDATE` (plus child trigger locking on
      -- `quotations`) already prevents concurrent child mutations on this quote,
      -- so we do NOT lock `quotation_line_items` rows here (avoiding any
      -- Parent -> Child lock cycle with `GetTupleForTrigger` on child UPDATE/DELETE),
      -- while keeping `FOR SHARE` on `company_products` in deterministic order.
      -- Historical approved/sent/terminal rows and custom items remain untouched.
      IF OLD.status IN ('draft', 'in_review')
         AND NEW.status IN ('in_review', 'approved') THEN
        FOR v_li_prod IN
          SELECT
            li.id,
            li.company_product_id,
            li.product_name,
            li.unit_selling_price_inr,
            li.discount_pct
          FROM public.quotation_line_items li
          WHERE li.company_id = NEW.company_id
            AND li.quotation_id = NEW.id
            AND li.company_product_id IS NOT NULL
          ORDER BY li.company_product_id, li.id
        LOOP
          SELECT
            cp.company_id,
            cp.is_archived,
            cp.is_available,
            cp.segment_compatibility,
            cp.min_selling_price_inr
          INTO v_cp
          FROM public.company_products cp
          WHERE cp.company_id = NEW.company_id
            AND cp.id = v_li_prod.company_product_id
          FOR SHARE;

          IF NOT FOUND OR v_cp.company_id IS DISTINCT FROM NEW.company_id THEN
            RAISE EXCEPTION 'Linked product does not belong to this company.'
              USING ERRCODE = 'foreign_key_violation';
          END IF;

          IF v_cp.is_archived THEN
            RAISE EXCEPTION 'Archived company products cannot be included when submitting or approving quotations (%).', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;

          IF NOT v_cp.is_available THEN
            RAISE EXCEPTION 'Unavailable company products cannot be included when submitting or approving quotations (%).', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;

          IF v_cp.segment_compatibility <> 'both'
             AND v_cp.segment_compatibility IS DISTINCT FROM NEW.segment THEN
            RAISE EXCEPTION 'Selected company product (%) is not compatible with quotation segment (%).', v_li_prod.product_name, NEW.segment
              USING ERRCODE = 'check_violation';
          END IF;

          v_line_effective_price := pg_catalog.round(
            v_li_prod.unit_selling_price_inr * (1.0 - (v_li_prod.discount_pct / 100.0)),
            2
          );

          IF v_cp.min_selling_price_inr IS NOT NULL AND (
            v_li_prod.unit_selling_price_inr < v_cp.min_selling_price_inr
            OR v_line_effective_price < v_cp.min_selling_price_inr
          ) THEN
            RAISE EXCEPTION 'Product selling price for (%) is below the configured minimum selling price.', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;

  -- Validate same-company assignee
  IF NEW.assigned_to IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.assigned_to) THEN
    RAISE EXCEPTION 'Assigned team member must be an active member of this company.';
  END IF;

  -- Validate same-company lead, survey, and solar calculation consistency
  IF NEW.lead_id IS NOT NULL THEN
    PERFORM 1
    FROM public.leads l
    WHERE l.company_id = NEW.company_id
      AND l.id = NEW.lead_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked lead does not belong to this company.';
    END IF;
  END IF;

  IF NEW.site_survey_id IS NOT NULL THEN
    SELECT s.lead_id
    INTO v_survey_lead_id
    FROM public.site_surveys s
    WHERE s.company_id = NEW.company_id
      AND s.id = NEW.site_survey_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked site survey does not belong to this company.';
    END IF;

    IF NEW.lead_id IS NULL THEN
      NEW.lead_id := v_survey_lead_id;
    ELSIF v_survey_lead_id IS DISTINCT FROM NEW.lead_id THEN
      RAISE EXCEPTION 'Linked site survey does not belong to the selected lead.';
    END IF;
  END IF;

  IF NEW.solar_calculation_id IS NOT NULL THEN
    SELECT sc.lead_id, sc.survey_id
    INTO v_calc_lead_id, v_calc_survey_id
    FROM public.solar_calculations sc
    WHERE sc.company_id = NEW.company_id
      AND sc.id = NEW.solar_calculation_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked solar calculation does not belong to this company.';
    END IF;

    IF v_calc_lead_id IS NOT NULL AND NEW.lead_id IS NOT NULL AND v_calc_lead_id IS DISTINCT FROM NEW.lead_id THEN
      RAISE EXCEPTION 'Linked solar calculation belongs to a different lead.';
    END IF;

    IF v_calc_survey_id IS NOT NULL AND NEW.site_survey_id IS NOT NULL AND v_calc_survey_id IS DISTINCT FROM NEW.site_survey_id THEN
      RAISE EXCEPTION 'Linked solar calculation belongs to a different site survey.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotations_guard_write ON public.quotations;
CREATE TRIGGER trg_quotations_guard_write
  BEFORE INSERT OR UPDATE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_write();

-- Deferred constraint trigger guarantees every non-empty quotation group has
-- one active latest revision at transaction commit.
CREATE OR REPLACE FUNCTION private.enforce_quotation_group_latest_invariant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_group_id uuid;
  v_total_rows integer;
  v_latest_rows integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company_id := OLD.company_id;
    v_group_id := OLD.quotation_group_id;
  ELSE
    v_company_id := NEW.company_id;
    v_group_id := NEW.quotation_group_id;
  END IF;

  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE q.is_latest_revision)::integer
  INTO v_total_rows, v_latest_rows
  FROM public.quotations q
  WHERE q.company_id = v_company_id
    AND q.quotation_group_id = v_group_id;

  IF v_total_rows > 0 AND v_latest_rows <> 1 THEN
    RAISE EXCEPTION 'Quotation revision group invariant violated: expected 1 latest revision, found %.', v_latest_rows;
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.enforce_quotation_group_latest_invariant() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_quotation_group_latest_invariant() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotations_revision_invariant ON public.quotations;
CREATE CONSTRAINT TRIGGER trg_quotations_revision_invariant
  AFTER INSERT OR UPDATE OR DELETE ON public.quotations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_quotation_group_latest_invariant();

CREATE OR REPLACE FUNCTION private.guard_quotation_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'Only draft quotations can be deleted; historical non-draft quotations must be preserved.';
  END IF;

  IF NOT OLD.is_latest_revision THEN
    RAISE EXCEPTION 'Non-latest quotation revisions cannot be deleted directly.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.quotation_revisions qr
    WHERE qr.company_id = OLD.company_id
      AND qr.quotation_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'Quotations with recorded revision history cannot be deleted.';
  END IF;

  RETURN OLD;
END;
$$;

ALTER FUNCTION private.guard_quotation_delete() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_delete() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotations_guard_delete ON public.quotations;
CREATE TRIGGER trg_quotations_guard_delete
  BEFORE DELETE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_delete();

-- When a draft revision R(n) is deleted, cleanly restore `is_latest_revision = true`
-- on its parent quotation R(n-1) so subsequent revisions remain possible.
CREATE OR REPLACE FUNCTION private.restore_parent_latest_revision_after_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.parent_quotation_id IS NOT NULL THEN
    INSERT INTO private.revision_tx_locks (tx_id, company_id, quotation_id)
    VALUES (pg_catalog.txid_current(), OLD.company_id, OLD.parent_quotation_id)
    ON CONFLICT (tx_id, quotation_id) DO NOTHING;

    UPDATE public.quotations
    SET is_latest_revision = true
    WHERE company_id = OLD.company_id
      AND id = OLD.parent_quotation_id;

    DELETE FROM private.revision_tx_locks
    WHERE tx_id = pg_catalog.txid_current()
      AND quotation_id = OLD.parent_quotation_id;
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.restore_parent_latest_revision_after_delete() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.restore_parent_latest_revision_after_delete() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotations_after_delete ON public.quotations;
CREATE TRIGGER trg_quotations_after_delete
  AFTER DELETE ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION private.restore_parent_latest_revision_after_delete();

-- Guard isolated quotation payment instructions against pre-approval attach or
-- post-sent tampering.
CREATE OR REPLACE FUNCTION private.guard_quotation_payment_instructions_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_quotation_id uuid;
  v_quote_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company_id := OLD.company_id;
    v_quotation_id := OLD.quotation_id;
  ELSE
    v_company_id := NEW.company_id;
    v_quotation_id := NEW.quotation_id;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.quotation_id IS DISTINCT FROM OLD.quotation_id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Payment instruction identity and creation metadata cannot be modified.';
    END IF;

    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT q.status
    INTO v_quote_status
    FROM public.quotations q
    WHERE q.company_id = v_company_id
      AND q.id = v_quotation_id
    FOR SHARE;
  ELSE
    -- UPDATE/DELETE already hold a target payment_instructions tuple lock
    -- from GetTupleForTrigger(); use FOR SHARE NOWAIT on the parent quotation
    -- to serialize against approved -> sent/expired transitions without risking
    -- any lock-order cycle.
    BEGIN
      SELECT q.status
      INTO v_quote_status
      FROM public.quotations q
      WHERE q.company_id = v_company_id
        AND q.id = v_quotation_id
      FOR SHARE NOWAIT;
    EXCEPTION
      WHEN lock_not_available THEN
        RAISE EXCEPTION 'This quotation is currently being updated by another operation. Please retry once it completes.'
          USING ERRCODE = 'lock_not_available';
    END;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation does not belong to this company.';
  END IF;

  IF v_quote_status <> 'approved' THEN
    RAISE EXCEPTION 'Payment bank instructions can only be attached or updated while a quotation is in approved status.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_payment_instructions_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_payment_instructions_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_payment_instructions_guard_write ON public.quotation_payment_instructions;
CREATE TRIGGER trg_quotation_payment_instructions_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_payment_instructions
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_payment_instructions_write();

-- Guard line items & custom charges against cross-company tampering,
-- post-draft edits, confidential keys, and product eligibility / price-floor bypasses.
CREATE OR REPLACE FUNCTION private.guard_quotation_child_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_quotation_id uuid;
  v_quote_status text;
  v_quote_segment text;
  v_in_rev_clone boolean := false;
  v_is_manager boolean := false;
  v_product record;
  v_effective_unit_price numeric(14, 2);
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company_id := OLD.company_id;
    v_quotation_id := OLD.quotation_id;
  ELSE
    v_company_id := NEW.company_id;
    v_quotation_id := NEW.quotation_id;
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Quotation item id cannot be changed.';
    END IF;
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id THEN
      RAISE EXCEPTION 'Quotation item ownership cannot be reassigned.';
    END IF;
    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Quotation item created_at cannot be changed.';
    END IF;
  END IF;

  -- Lock Level 1 (Parent): Acquire parent quotation lock to serialize against
  -- concurrent status transitions and parent deletions:
  --   - INSERT: blocking FOR SHARE (no child tuple exists or is locked yet).
  --   - UPDATE/DELETE: FOR SHARE NOWAIT (PostgreSQL GetTupleForTrigger()
  --     already holds a lock on the child row, so NOWAIT prevents any
  --     Parent <-> Child deadlock during draft ON DELETE CASCADE or transitions).
  --   - When deleting a draft quotation, PostgreSQL ON DELETE CASCADE removes
  --     the parent row before firing child BEFORE DELETE triggers, so the
  --     SELECT simply finds 0 rows (NOT FOUND) without blocking or throwing
  --     lock_not_available, and `IF TG_OP = 'DELETE'` returns OLD cleanly.
  IF TG_OP = 'INSERT' THEN
    SELECT q.status, q.segment
    INTO v_quote_status, v_quote_segment
    FROM public.quotations q
    WHERE q.company_id = v_company_id
      AND q.id = v_quotation_id
    FOR SHARE;
  ELSE
    BEGIN
      SELECT q.status, q.segment
      INTO v_quote_status, v_quote_segment
      FROM public.quotations q
      WHERE q.company_id = v_company_id
        AND q.id = v_quotation_id
      FOR SHARE NOWAIT;
    EXCEPTION
      WHEN lock_not_available THEN
        RAISE EXCEPTION 'This quotation is currently being submitted, transitioned, or deleted by another operation. Please retry once it completes.'
          USING ERRCODE = 'lock_not_available';
    END;
  END IF;

  IF NOT FOUND THEN
    -- When deleting a draft quotation, PostgreSQL ON DELETE CASCADE removes
    -- the parent row before firing child BEFORE DELETE triggers. Because
    -- non-draft quotations are non-deletable (guard_quotation_delete) and
    -- FKs forbid orphan children, NOT FOUND during DELETE indicates an
    -- authorized parent draft cascade delete.
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Parent quotation does not belong to this company.';
  END IF;

  IF v_quote_status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  IF TG_TABLE_NAME = 'quotation_line_items' AND TG_OP <> 'DELETE' THEN
    IF private.jsonb_has_forbidden_key(NEW.specifications) THEN
      RAISE EXCEPTION 'Confidential product cost or internal financial fields cannot be stored in quotation line items.';
    END IF;

    SELECT EXISTS (
      SELECT 1
      FROM private.revision_tx_locks rtl
      WHERE rtl.tx_id = pg_catalog.txid_current()
        AND rtl.company_id = NEW.company_id
    )
    INTO v_in_rev_clone;

    IF NOT v_in_rev_clone THEN
      IF NEW.item_source = 'product' AND NEW.company_product_id IS NULL THEN
        RAISE EXCEPTION 'Product-sourced line items must reference an active company product.';
      END IF;

      IF NEW.company_product_id IS NOT NULL THEN
        SELECT
          cp.is_archived,
          cp.is_available,
          cp.segment_compatibility,
          cp.selling_price_inr,
          cp.min_selling_price_inr,
          cp.gst_rate_pct,
          cp.default_discount_pct
        INTO v_product
        FROM public.company_products cp
        WHERE cp.company_id = NEW.company_id
          AND cp.id = NEW.company_product_id;

        IF NOT FOUND THEN
          RAISE EXCEPTION 'Linked product does not belong to this company.';
        END IF;

        IF v_product.is_archived THEN
          RAISE EXCEPTION 'Archived company products cannot be newly added to quotations.';
        END IF;

        IF NOT v_product.is_available THEN
          RAISE EXCEPTION 'Unavailable company products cannot be added to quotations.';
        END IF;

        IF v_product.segment_compatibility <> 'both'
           AND v_product.segment_compatibility IS DISTINCT FROM v_quote_segment THEN
          RAISE EXCEPTION 'Selected company product is not compatible with quotation segment (%).', v_quote_segment;
        END IF;

        v_effective_unit_price := pg_catalog.round(
          NEW.unit_selling_price_inr * (1.0 - (NEW.discount_pct / 100.0)),
          2
        );

        IF v_product.min_selling_price_inr IS NOT NULL AND (
          NEW.unit_selling_price_inr < v_product.min_selling_price_inr
          OR v_effective_unit_price < v_product.min_selling_price_inr
        ) THEN
          RAISE EXCEPTION 'Product selling price cannot be below the configured minimum selling price.';
        END IF;

        -- Prevent non-manager/non-admin roles (e.g., sales_executive) from bypassing
        -- catalogue price, GST rate, or default discount ceiling via direct PostgREST writes.
        IF auth.uid() IS NOT NULL THEN
          v_is_manager := private.has_active_company_role(
            NEW.company_id,
            ARRAY['owner', 'company_admin', 'sales_manager']
          );
          IF NOT v_is_manager THEN
            IF NEW.unit_selling_price_inr IS DISTINCT FROM v_product.selling_price_inr
               OR NEW.tax_rate_pct IS DISTINCT FROM v_product.gst_rate_pct
               OR NEW.discount_pct > v_product.default_discount_pct THEN
              RAISE EXCEPTION 'Only owners, company admins, or sales managers may override catalogue unit pricing, tax rate, or default discount limits.';
            END IF;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_child_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_child_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_line_items_guard_write ON public.quotation_line_items;
CREATE TRIGGER trg_quotation_line_items_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_line_items
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_child_write();

DROP TRIGGER IF EXISTS trg_quotation_custom_charges_guard_write ON public.quotation_custom_charges;
CREATE TRIGGER trg_quotation_custom_charges_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_custom_charges
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_child_write();

-- Immutable revision archive guard
CREATE OR REPLACE FUNCTION private.guard_quotation_revision_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Historical quotation revisions are immutable and cannot be modified or deleted.';
  END IF;

  NEW.created_at := pg_catalog.now();

  IF private.jsonb_has_forbidden_key(NEW.quotation_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.line_items_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.charges_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.assumptions_snapshot) THEN
    RAISE EXCEPTION 'Confidential product cost or internal financial fields cannot be stored in quotation revision snapshots.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_revision_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_revision_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_revisions_guard_write ON public.quotation_revisions;
CREATE TRIGGER trg_quotation_revisions_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_revisions
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_revision_write();

-- ----------------------------------------------------------------------------
-- 11. Enable RLS & Least-Privilege Table Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_quotation_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_payment_instructions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_line_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_custom_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_revisions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.company_quotation_counters FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_payment_instructions FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_line_items FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_custom_charges FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_revisions FROM PUBLIC, anon, authenticated;

-- Sequence counters are mutated only through SECURITY DEFINER allocator
GRANT SELECT ON public.company_quotation_counters TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotation_payment_instructions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotation_line_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.quotation_custom_charges TO authenticated;
-- Revision history is read-only for authenticated users; inserts happen strictly
-- inside `private.execute_quotation_revision` via `create_quotation_revision`.
GRANT SELECT ON public.quotation_revisions TO authenticated;

-- ----------------------------------------------------------------------------
-- 12. Row Level Security Policies
-- ----------------------------------------------------------------------------

-- A. COMPANY QUOTATION COUNTERS
CREATE POLICY company_quotation_counters_select_scoped
  ON public.company_quotation_counters
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY[
        'owner',
        'company_admin',
        'sales_manager',
        'sales_executive',
        'operations',
        'finance',
        'project_manager'
      ]
    )
  );

-- B. QUOTATIONS
CREATE POLICY quotations_select_scoped
  ON public.quotations
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, id)
  );

CREATE POLICY quotations_insert_scoped
  ON public.quotations
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND status = 'draft'
    AND parent_quotation_id IS NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND (
      lead_id IS NULL
      OR private.can_access_lead(company_id, lead_id)
    )
    AND (
      site_survey_id IS NULL
      OR private.can_access_survey(company_id, site_survey_id)
    )
  );

CREATE POLICY quotations_update_scoped
  ON public.quotations
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND (
          created_by = auth.uid()
          OR assigned_to = auth.uid()
          OR (lead_id IS NOT NULL AND private.can_access_lead(company_id, lead_id))
        )
      )
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND (
          created_by = auth.uid()
          OR assigned_to = auth.uid()
          OR (lead_id IS NOT NULL AND private.can_access_lead(company_id, lead_id))
        )
      )
    )
    AND (
      lead_id IS NULL
      OR private.can_access_lead(company_id, lead_id)
    )
    AND (
      site_survey_id IS NULL
      OR private.can_access_survey(company_id, site_survey_id)
    )
  );

CREATE POLICY quotations_delete_draft_scoped
  ON public.quotations
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND status = 'draft'
    AND is_latest_revision = true
    AND (
      private.is_company_admin(company_id)
      OR (
        created_by = auth.uid()
        AND private.has_active_company_role(
          company_id,
          ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
        )
      )
    )
  );

-- C. CONFIDENTIAL PAYMENT INSTRUCTIONS (Strict Finance/Admin Access Only)
CREATE POLICY quotation_payment_instructions_select_finance
  ON public.quotation_payment_instructions
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

CREATE POLICY quotation_payment_instructions_insert_finance
  ON public.quotation_payment_instructions
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

CREATE POLICY quotation_payment_instructions_update_finance
  ON public.quotation_payment_instructions
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

CREATE POLICY quotation_payment_instructions_delete_finance
  ON public.quotation_payment_instructions
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

-- D. QUOTATION LINE ITEMS
CREATE POLICY quotation_line_items_select_scoped
  ON public.quotation_line_items
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_line_items_insert_scoped
  ON public.quotation_line_items
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_line_items_update_scoped
  ON public.quotation_line_items
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_line_items_delete_scoped
  ON public.quotation_line_items
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- E. QUOTATION CUSTOM CHARGES
CREATE POLICY quotation_custom_charges_select_scoped
  ON public.quotation_custom_charges
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_custom_charges_insert_scoped
  ON public.quotation_custom_charges
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_custom_charges_update_scoped
  ON public.quotation_custom_charges
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_custom_charges_delete_scoped
  ON public.quotation_custom_charges
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- F. QUOTATION REVISIONS (Select-only via RLS; writes only via revision executor)
CREATE POLICY quotation_revisions_select_scoped
  ON public.quotation_revisions
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- ----------------------------------------------------------------------------
-- 13. Atomic Transactional Revision Engine
--     - `public.create_quotation_revision` (SECURITY INVOKER): enforces RLS
--       visibility and row lock under caller permissions first.
--     - `private.execute_quotation_revision` (SECURITY DEFINER): re-verifies all
--       authorization & lead/survey scoping, writes `private.revision_tx_locks`,
--       archives complete immutable snapshot into `public.quotation_revisions`
--       without `ON CONFLICT DO NOTHING`, updates `is_latest_revision = false`,
--       and clones draft revision R(n+1) atomically.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.execute_quotation_revision(
  p_company_id uuid,
  p_quotation_id uuid,
  p_revision_reason text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_src public.quotations%ROWTYPE;
  v_items_json jsonb;
  v_charges_json jsonb;
  v_next_rev integer;
  v_new_quotation_id uuid;
  v_has_archive boolean;
  v_has_child boolean;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit creating quotation revisions.';
  END IF;

  IF NOT private.can_access_quotation(p_company_id, p_quotation_id) THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or permission was denied.';
  END IF;

  SELECT *
  INTO v_src
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or permission was denied.';
  END IF;

  IF v_src.lead_id IS NOT NULL AND NOT private.can_access_lead(p_company_id, v_src.lead_id) THEN
    RAISE EXCEPTION 'You do not have access to the linked lead required to create a revision.';
  END IF;

  IF v_src.site_survey_id IS NOT NULL AND NOT private.can_access_survey(p_company_id, v_src.site_survey_id) THEN
    RAISE EXCEPTION 'You do not have access to the linked site survey required to create a revision.';
  END IF;

  IF v_src.status NOT IN ('approved', 'sent', 'rejected', 'expired') THEN
    RAISE EXCEPTION 'Only approved, sent, rejected, or expired quotations can be revised into a new draft.';
  END IF;

  IF NOT v_src.is_latest_revision THEN
    RAISE EXCEPTION 'Only the latest revision of a quotation can be revised.';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM public.quotations child
    WHERE child.company_id = p_company_id
      AND child.parent_quotation_id = v_src.id
  )
  INTO v_has_child;

  IF v_has_child THEN
    RAISE EXCEPTION 'A child revision already branches from this quotation.';
  END IF;

  SELECT pg_catalog.max(q.revision_number) + 1
  INTO v_next_rev
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.quotation_group_id = v_src.quotation_group_id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', li.id,
        'company_product_id', li.company_product_id,
        'item_source', li.item_source,
        'product_name', li.product_name,
        'sku', li.sku,
        'category', li.category,
        'brand', li.brand,
        'model_number', li.model_number,
        'description', li.description,
        'unit_of_measure', li.unit_of_measure,
        'specifications', li.specifications,
        'quantity', li.quantity,
        'unit_selling_price_inr', li.unit_selling_price_inr,
        'discount_pct', li.discount_pct,
        'discount_amount_inr', li.discount_amount_inr,
        'line_subtotal_inr', li.line_subtotal_inr,
        'tax_rate_pct', li.tax_rate_pct,
        'tax_amount_inr', li.tax_amount_inr,
        'line_total_inr', li.line_total_inr,
        'display_order', li.display_order
      )
      ORDER BY li.display_order, li.created_at
    ),
    '[]'::jsonb
  )
  INTO v_items_json
  FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = v_src.id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', cc.id,
        'charge_category', cc.charge_category,
        'name', cc.name,
        'description', cc.description,
        'unit', cc.unit,
        'quantity', cc.quantity,
        'unit_price_inr', cc.unit_price_inr,
        'discount_pct', cc.discount_pct,
        'discount_amount_inr', cc.discount_amount_inr,
        'subtotal_inr', cc.subtotal_inr,
        'tax_rate_pct', cc.tax_rate_pct,
        'tax_amount_inr', cc.tax_amount_inr,
        'total_inr', cc.total_inr,
        'display_order', cc.display_order
      )
      ORDER BY cc.display_order, cc.created_at
    ),
    '[]'::jsonb
  )
  INTO v_charges_json
  FROM public.quotation_custom_charges cc
  WHERE cc.company_id = p_company_id
    AND cc.quotation_id = v_src.id;

  SELECT EXISTS (
    SELECT 1
    FROM public.quotation_revisions qr
    WHERE qr.company_id = p_company_id
      AND qr.quotation_id = v_src.id
      AND qr.revision_number = v_src.revision_number
  )
  INTO v_has_archive;

  -- If this quotation was previously archived right before a draft R(n+1) was
  -- created and later deleted (`v_has_child = false` verified above), preserve its
  -- authentic immutable archive; otherwise insert strictly (NO ON CONFLICT DO NOTHING).
  IF NOT v_has_archive THEN
    INSERT INTO public.quotation_revisions (
      company_id,
      quotation_id,
      revision_number,
      quotation_snapshot,
      line_items_snapshot,
      charges_snapshot,
      assumptions_snapshot,
      revision_reason,
      created_by
    )
    VALUES (
      p_company_id,
      v_src.id,
      v_src.revision_number,
      pg_catalog.jsonb_build_object(
        'id', v_src.id,
        'quotation_group_id', v_src.quotation_group_id,
        'parent_quotation_id', v_src.parent_quotation_id,
        'base_quotation_number', v_src.base_quotation_number,
        'quotation_number', v_src.quotation_number,
        'revision_number', v_src.revision_number,
        'lead_id', v_src.lead_id,
        'site_survey_id', v_src.site_survey_id,
        'solar_calculation_id', v_src.solar_calculation_id,
        'segment', v_src.segment,
        'title', v_src.title,
        'status', v_src.status,
        'assigned_to', v_src.assigned_to,
        'customer_name', v_src.customer_name,
        'customer_contact_person', v_src.customer_contact_person,
        'customer_email', v_src.customer_email,
        'customer_phone', v_src.customer_phone,
        'customer_address', v_src.customer_address,
        'customer_city', v_src.customer_city,
        'customer_state', v_src.customer_state,
        'customer_gstin', v_src.customer_gstin,
        'customer_snapshot', v_src.customer_snapshot,
        'company_legal_name', v_src.company_legal_name,
        'company_gstin', v_src.company_gstin,
        'company_registered_address', v_src.company_registered_address,
        'company_contact_email', v_src.company_contact_email,
        'company_contact_phone', v_src.company_contact_phone,
        'company_logo_url', v_src.company_logo_url,
        'company_primary_color', v_src.company_primary_color,
        'company_signatory_name', v_src.company_signatory_name,
        'company_signatory_designation', v_src.company_signatory_designation,
        'company_snapshot', v_src.company_snapshot,
        'system_capacity_kw', v_src.system_capacity_kw,
        'panel_summary', v_src.panel_summary,
        'inverter_summary', v_src.inverter_summary,
        'estimated_monthly_generation_kwh', v_src.estimated_monthly_generation_kwh,
        'estimated_annual_generation_kwh', v_src.estimated_annual_generation_kwh,
        'currency_code', v_src.currency_code,
        'tax_mode', v_src.tax_mode,
        'subtotal_inr', v_src.subtotal_inr,
        'discount_inr', v_src.discount_inr,
        'taxable_amount_inr', v_src.taxable_amount_inr,
        'cgst_inr', v_src.cgst_inr,
        'sgst_inr', v_src.sgst_inr,
        'igst_inr', v_src.igst_inr,
        'total_tax_inr', v_src.total_tax_inr,
        'grand_total_inr', v_src.grand_total_inr,
        'advance_amount_inr', v_src.advance_amount_inr,
        'balance_amount_inr', v_src.balance_amount_inr,
        'indicative_subsidy_inr', v_src.indicative_subsidy_inr,
        'customer_notes', v_src.customer_notes,
        'terms_and_conditions', v_src.terms_and_conditions,
        'footer_text', v_src.footer_text,
        'issue_date', v_src.issue_date,
        'valid_until', v_src.valid_until,
        'submitted_for_review_at', v_src.submitted_for_review_at,
        'submitted_for_review_by', v_src.submitted_for_review_by,
        'approved_at', v_src.approved_at,
        'approved_by', v_src.approved_by,
        'sent_at', v_src.sent_at,
        'sent_by', v_src.sent_by,
        'rejected_at', v_src.rejected_at,
        'rejected_by', v_src.rejected_by,
        'rejection_reason', v_src.rejection_reason,
        'expired_at', v_src.expired_at,
        'created_by', v_src.created_by,
        'created_at', v_src.created_at
      ),
      v_items_json,
      v_charges_json,
      pg_catalog.jsonb_build_object(
        'technical_assumptions_snapshot', v_src.technical_assumptions_snapshot,
        'calculator_snapshot', v_src.calculator_snapshot,
        'site_survey_snapshot', v_src.site_survey_snapshot,
        'subsidy_snapshot', v_src.subsidy_snapshot,
        'payment_milestones_snapshot', v_src.payment_milestones_snapshot
      ),
      p_revision_reason,
      auth.uid()
    );
  END IF;

  INSERT INTO private.revision_tx_locks (tx_id, company_id, quotation_id)
  VALUES (pg_catalog.txid_current(), p_company_id, v_src.id)
  ON CONFLICT (tx_id, quotation_id) DO NOTHING;

  UPDATE public.quotations
  SET is_latest_revision = false
  WHERE company_id = p_company_id
    AND id = v_src.id;

  INSERT INTO public.quotations (
    company_id,
    quotation_group_id,
    parent_quotation_id,
    base_quotation_number,
    quotation_number,
    revision_number,
    is_latest_revision,
    lead_id,
    site_survey_id,
    solar_calculation_id,
    segment,
    title,
    status,
    assigned_to,
    customer_name,
    customer_contact_person,
    customer_email,
    customer_phone,
    customer_address,
    customer_city,
    customer_state,
    customer_gstin,
    customer_snapshot,
    company_legal_name,
    company_gstin,
    company_registered_address,
    company_contact_email,
    company_contact_phone,
    company_logo_url,
    company_primary_color,
    company_signatory_name,
    company_signatory_designation,
    company_snapshot,
    system_capacity_kw,
    panel_summary,
    inverter_summary,
    estimated_monthly_generation_kwh,
    estimated_annual_generation_kwh,
    technical_assumptions_snapshot,
    calculator_snapshot,
    site_survey_snapshot,
    currency_code,
    tax_mode,
    subtotal_inr,
    discount_inr,
    taxable_amount_inr,
    cgst_inr,
    sgst_inr,
    igst_inr,
    total_tax_inr,
    grand_total_inr,
    advance_amount_inr,
    balance_amount_inr,
    indicative_subsidy_inr,
    subsidy_snapshot,
    payment_milestones_snapshot,
    customer_notes,
    terms_and_conditions,
    footer_text,
    internal_review_notes,
    valid_until,
    created_by,
    updated_by
  )
  VALUES (
    p_company_id,
    v_src.quotation_group_id,
    v_src.id,
    v_src.base_quotation_number,
    v_src.base_quotation_number || '-R' || v_next_rev::text,
    v_next_rev,
    true,
    v_src.lead_id,
    v_src.site_survey_id,
    v_src.solar_calculation_id,
    v_src.segment,
    v_src.title,
    'draft',
    v_src.assigned_to,
    v_src.customer_name,
    v_src.customer_contact_person,
    v_src.customer_email,
    v_src.customer_phone,
    v_src.customer_address,
    v_src.customer_city,
    v_src.customer_state,
    v_src.customer_gstin,
    v_src.customer_snapshot,
    v_src.company_legal_name,
    v_src.company_gstin,
    v_src.company_registered_address,
    v_src.company_contact_email,
    v_src.company_contact_phone,
    v_src.company_logo_url,
    v_src.company_primary_color,
    v_src.company_signatory_name,
    v_src.company_signatory_designation,
    v_src.company_snapshot,
    v_src.system_capacity_kw,
    v_src.panel_summary,
    v_src.inverter_summary,
    v_src.estimated_monthly_generation_kwh,
    v_src.estimated_annual_generation_kwh,
    v_src.technical_assumptions_snapshot,
    v_src.calculator_snapshot,
    v_src.site_survey_snapshot,
    v_src.currency_code,
    v_src.tax_mode,
    v_src.subtotal_inr,
    v_src.discount_inr,
    v_src.taxable_amount_inr,
    v_src.cgst_inr,
    v_src.sgst_inr,
    v_src.igst_inr,
    v_src.total_tax_inr,
    v_src.grand_total_inr,
    v_src.advance_amount_inr,
    v_src.balance_amount_inr,
    v_src.indicative_subsidy_inr,
    v_src.subsidy_snapshot,
    v_src.payment_milestones_snapshot,
    v_src.customer_notes,
    v_src.terms_and_conditions,
    v_src.footer_text,
    v_src.internal_review_notes,
    v_src.valid_until,
    auth.uid(),
    auth.uid()
  )
  RETURNING id INTO v_new_quotation_id;

  INSERT INTO public.quotation_line_items (
    company_id,
    quotation_id,
    company_product_id,
    item_source,
    product_name,
    sku,
    category,
    brand,
    model_number,
    description,
    unit_of_measure,
    specifications,
    quantity,
    unit_selling_price_inr,
    discount_pct,
    discount_amount_inr,
    line_subtotal_inr,
    tax_rate_pct,
    tax_amount_inr,
    line_total_inr,
    display_order
  )
  SELECT
    p_company_id,
    v_new_quotation_id,
    CASE
      WHEN li.company_product_id IS NOT NULL AND EXISTS (
        SELECT 1
        FROM public.company_products cp
        WHERE cp.company_id = p_company_id
          AND cp.id = li.company_product_id
          AND NOT cp.is_archived
          AND cp.is_available
          AND (cp.segment_compatibility = 'both' OR cp.segment_compatibility = v_src.segment)
          AND (
            cp.min_selling_price_inr IS NULL
            OR (
              li.unit_selling_price_inr >= cp.min_selling_price_inr
              AND pg_catalog.round(li.unit_selling_price_inr * (1.0 - (li.discount_pct / 100.0)), 2) >= cp.min_selling_price_inr
            )
          )
      ) THEN li.company_product_id
      ELSE NULL
    END,
    li.item_source,
    li.product_name,
    li.sku,
    li.category,
    li.brand,
    li.model_number,
    li.description,
    li.unit_of_measure,
    li.specifications,
    li.quantity,
    li.unit_selling_price_inr,
    li.discount_pct,
    li.discount_amount_inr,
    li.line_subtotal_inr,
    li.tax_rate_pct,
    li.tax_amount_inr,
    li.line_total_inr,
    li.display_order
  FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = v_src.id;

  INSERT INTO public.quotation_custom_charges (
    company_id,
    quotation_id,
    charge_category,
    name,
    description,
    unit,
    quantity,
    unit_price_inr,
    discount_pct,
    discount_amount_inr,
    subtotal_inr,
    tax_rate_pct,
    tax_amount_inr,
    total_inr,
    display_order
  )
  SELECT
    p_company_id,
    v_new_quotation_id,
    cc.charge_category,
    cc.name,
    cc.description,
    cc.unit,
    cc.quantity,
    cc.unit_price_inr,
    cc.discount_pct,
    cc.discount_amount_inr,
    cc.subtotal_inr,
    cc.tax_rate_pct,
    cc.tax_amount_inr,
    cc.total_inr,
    cc.display_order
  FROM public.quotation_custom_charges cc
  WHERE cc.company_id = p_company_id
    AND cc.quotation_id = v_src.id;

  DELETE FROM private.revision_tx_locks
  WHERE tx_id = pg_catalog.txid_current()
    AND quotation_id = v_src.id;

  RETURN v_new_quotation_id;
END;
$$;

ALTER FUNCTION private.execute_quotation_revision(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.execute_quotation_revision(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.execute_quotation_revision(uuid, uuid, text) TO authenticated;

CREATE OR REPLACE FUNCTION public.create_quotation_revision(
  p_company_id uuid,
  p_quotation_id uuid,
  p_revision_reason text DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_src_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  -- Enforce caller RLS visibility and lock the source row under SECURITY INVOKER first
  SELECT q.id
  INTO v_src_id
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or permission was denied.';
  END IF;

  RETURN private.execute_quotation_revision(p_company_id, v_src_id, p_revision_reason);
END;
$$;

REVOKE ALL ON FUNCTION public.create_quotation_revision(uuid, uuid, text)
  FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_quotation_revision(uuid, uuid, text)
  TO authenticated;
