-- ============================================================================
-- Migration 0013: Stage 4.2.4 Targeted Remediation — Atomic Quotation Writes,
--                 Concurrency-Safe Total Sync & Transactional Idempotency
--
-- Purpose:
--   - Addresses Stage 4.2.4 audit findings MEDIUM-1 and MEDIUM-2 while
--     preserving migrations 0001–0012 untouched.
--   - Adds `public.quotation_action_idempotency` with company-scoped unique
--     token enforcement (`UNIQUE (company_id, action_name, submission_token)`)
--     and RLS scoped to authorized quotation drafters/approvers.
--   - Provides `SECURITY INVOKER` (`SET search_path = ''`) PostgreSQL RPCs so
--     every draft creation, header update, child item/charge mutation, status
--     transition, and revision clone executes atomically in a single
--     transaction alongside header total recalculation, custom advance
--     preservation, `lead_activities` audit insertion, and idempotency logging.
--   - Lock hierarchy matches Migration 0012 cleanly:
--       0. Optional transaction advisory lock on (company_id, action, token)
--       1. `public.quotations` row lock (`FOR UPDATE`) BEFORE any child table
--          reads or `UPDATE`/`DELETE` mutations
--       2. Child table write + `private.guard_quotation_child_write()` (`FOR SHARE`
--          / `FOR SHARE NOWAIT` re-entrant on self-held `FOR UPDATE`)
--       3. Child aggregate recomputation + header `UPDATE` + audit + idempotency
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Company-Scoped Quotation Action Idempotency Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_action_idempotency (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  action_name text NOT NULL,
  submission_token uuid NOT NULL,
  quotation_id uuid NOT NULL,
  quotation_number text NOT NULL,
  resource_id uuid NOT NULL,
  response_message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_action_idempotency_company_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT quotation_action_idempotency_unique
    UNIQUE (company_id, action_name, submission_token),
  CONSTRAINT quotation_action_idempotency_action_chk
    CHECK (
      action_name IN (
        'create_draft_quotation',
        'update_draft_header',
        'add_product_line_item',
        'add_custom_line_item',
        'update_line_item',
        'remove_line_item',
        'add_custom_charge',
        'update_custom_charge',
        'remove_custom_charge',
        'transition_status',
        'create_revision'
      )
    )
);

CREATE INDEX IF NOT EXISTS quotation_action_idempotency_quote_idx
  ON public.quotation_action_idempotency (company_id, quotation_id, created_at DESC);

ALTER TABLE public.quotation_action_idempotency ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.quotation_action_idempotency FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON public.quotation_action_idempotency TO authenticated;

CREATE POLICY quotation_action_idempotency_select_scoped
  ON public.quotation_action_idempotency
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

CREATE POLICY quotation_action_idempotency_insert_scoped
  ON public.quotation_action_idempotency
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND actor_user_id = auth.uid()
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    )
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- ----------------------------------------------------------------------------
-- 2. Private Internal Helpers (SECURITY INVOKER, SET search_path = '')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.acquire_quotation_idempotency_lock(
  _company_id uuid,
  _action_name text,
  _submission_token uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF _submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        _company_id::text || ':' || _action_name || ':' || _submission_token::text,
        0
      )
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.acquire_quotation_idempotency_lock(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.acquire_quotation_idempotency_lock(uuid, text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.lookup_quotation_idempotency(
  _company_id uuid,
  _action_name text,
  _submission_token uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN _submission_token IS NULL THEN NULL::jsonb
    ELSE (
      SELECT pg_catalog.jsonb_build_object(
        'quotation_id', qai.quotation_id,
        'quotation_number', qai.quotation_number,
        'resource_id', qai.resource_id,
        'already_applied', true,
        'response_message', qai.response_message
      )
      FROM public.quotation_action_idempotency qai
      WHERE qai.company_id = _company_id
        AND qai.action_name = _action_name
        AND qai.submission_token = _submission_token
      LIMIT 1
    )
  END;
$$;

REVOKE ALL ON FUNCTION private.lookup_quotation_idempotency(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.lookup_quotation_idempotency(uuid, text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.build_quotation_subsidy_snapshot(
  _segment text,
  _grand_total_inr numeric,
  _indicative_subsidy_inr numeric,
  _eligibility_confirmed boolean
)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_subsidy numeric(14, 2);
  v_grand numeric(14, 2);
  v_net_outlay numeric(14, 2);
BEGIN
  v_grand := pg_catalog.round(GREATEST(COALESCE(_grand_total_inr, 0), 0), 2);
  IF _segment = 'commercial' THEN
    RETURN pg_catalog.jsonb_build_object(
      'applicable', false,
      'scheme_name', null,
      'indicative_subsidy_inr', 0,
      'epc_invoice_total_inr', v_grand,
      'indicative_net_customer_outlay_inr', v_grand,
      'eligibility_confirmed', false,
      'disclaimer', 'PM Surya Ghar residential subsidy does not apply to commercial solar quotations.'
    );
  END IF;

  v_subsidy := pg_catalog.round(GREATEST(COALESCE(_indicative_subsidy_inr, 0), 0), 2);
  v_net_outlay := GREATEST(pg_catalog.round(v_grand - v_subsidy, 2), 0);

  RETURN pg_catalog.jsonb_build_object(
    'applicable', v_subsidy > 0,
    'scheme_name', CASE WHEN v_subsidy > 0 THEN 'PM Surya Ghar Muft Bijli Yojana (Indicative)' ELSE null END,
    'indicative_subsidy_inr', v_subsidy,
    'epc_invoice_total_inr', v_grand,
    'indicative_net_customer_outlay_inr', v_net_outlay,
    'eligibility_confirmed', COALESCE(_eligibility_confirmed, false),
    'disclaimer', CASE
      WHEN COALESCE(_eligibility_confirmed, false) THEN
        'Subsidy remains subject to final DISCOM & government portal disbursement; GST invoice total reflects full EPC contract value.'
      ELSE
        'Indicative estimate only (eligibility not yet verified). Not deducted from taxable EPC invoice total.'
    END
  );
END;
$$;

REVOKE ALL ON FUNCTION private.build_quotation_subsidy_snapshot(text, numeric, numeric, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.build_quotation_subsidy_snapshot(text, numeric, numeric, boolean) TO authenticated;

-- Recomputes and persists header financial totals from persisted child items &
-- charges for a caller-locked (`FOR UPDATE`) draft quotation, preserving custom
-- advance amounts unless explicitly replaced or cleared.
CREATE OR REPLACE FUNCTION private.sync_locked_quotation_totals(
  _company_id uuid,
  _quotation_id uuid,
  _advance_mode text DEFAULT 'preserve',
  _explicit_advance_inr numeric DEFAULT NULL,
  _subsidy_confirmed_override boolean DEFAULT NULL
)
RETURNS public.quotations
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_item_gross numeric(16, 2) := 0;
  v_item_disc numeric(16, 2) := 0;
  v_item_sub numeric(16, 2) := 0;
  v_item_tax numeric(16, 2) := 0;
  v_charge_gross numeric(16, 2) := 0;
  v_charge_disc numeric(16, 2) := 0;
  v_charge_sub numeric(16, 2) := 0;
  v_charge_tax numeric(16, 2) := 0;
  v_subtotal_inr numeric(16, 2) := 0;
  v_discount_inr numeric(16, 2) := 0;
  v_taxable_inr numeric(16, 2) := 0;
  v_total_tax_inr numeric(16, 2) := 0;
  v_cgst_inr numeric(16, 2) := 0;
  v_sgst_inr numeric(16, 2) := 0;
  v_igst_inr numeric(16, 2) := 0;
  v_grand_total_inr numeric(16, 2) := 0;
  v_advance_inr numeric(16, 2) := 0;
  v_balance_inr numeric(16, 2) := 0;
  v_has_custom_advance boolean := false;
  v_has_milestone boolean := false;
  v_first_milestone_pct numeric := 0;
  v_milestone_expected_old numeric(16, 2) := 0;
  v_eligibility_confirmed boolean := false;
  v_tech_snapshot jsonb;
  v_subsidy_snapshot jsonb;
  v_updated public.quotations%ROWTYPE;
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = _company_id
    AND q.id = _quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  SELECT
    COALESCE(SUM(pg_catalog.round(li.quantity * li.unit_selling_price_inr, 2)), 0),
    COALESCE(SUM(li.discount_amount_inr), 0),
    COALESCE(SUM(li.line_subtotal_inr), 0),
    COALESCE(SUM(li.tax_amount_inr), 0)
  INTO v_item_gross, v_item_disc, v_item_sub, v_item_tax
  FROM public.quotation_line_items li
  WHERE li.company_id = _company_id
    AND li.quotation_id = _quotation_id;

  SELECT
    COALESCE(SUM(pg_catalog.round(cc.quantity * cc.unit_price_inr, 2)), 0),
    COALESCE(SUM(cc.discount_amount_inr), 0),
    COALESCE(SUM(cc.subtotal_inr), 0),
    COALESCE(SUM(cc.tax_amount_inr), 0)
  INTO v_charge_gross, v_charge_disc, v_charge_sub, v_charge_tax
  FROM public.quotation_custom_charges cc
  WHERE cc.company_id = _company_id
    AND cc.quotation_id = _quotation_id;

  v_subtotal_inr := pg_catalog.round(v_item_gross + v_charge_gross, 2);
  v_discount_inr := pg_catalog.round(v_item_disc + v_charge_disc, 2);
  v_taxable_inr := pg_catalog.round(v_item_sub + v_charge_sub, 2);
  v_total_tax_inr := pg_catalog.round(v_item_tax + v_charge_tax, 2);
  v_grand_total_inr := pg_catalog.round(v_taxable_inr + v_total_tax_inr, 2);

  IF v_subtotal_inr > c_max_currency OR v_grand_total_inr > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  IF v_quote.tax_mode = 'intra_state_cgst_sgst' THEN
    v_cgst_inr := pg_catalog.round(v_total_tax_inr / 2.0, 2);
    v_sgst_inr := pg_catalog.round(v_total_tax_inr - v_cgst_inr, 2);
    v_igst_inr := 0;
  ELSE
    v_cgst_inr := 0;
    v_sgst_inr := 0;
    v_igst_inr := v_total_tax_inr;
  END IF;

  IF pg_catalog.jsonb_typeof(v_quote.payment_milestones_snapshot) = 'array'
     AND pg_catalog.jsonb_array_length(v_quote.payment_milestones_snapshot) > 0 THEN
    v_has_milestone := true;
    v_first_milestone_pct := COALESCE(
      (v_quote.payment_milestones_snapshot->0->>'percentage')::numeric,
      0
    );
  END IF;

  IF _advance_mode = 'explicit' THEN
    IF _explicit_advance_inr IS NULL OR _explicit_advance_inr < 0 THEN
      RAISE EXCEPTION 'Advance amount must be zero or greater.';
    END IF;
    v_advance_inr := pg_catalog.round(_explicit_advance_inr, 2);
    IF v_advance_inr > v_grand_total_inr THEN
      RAISE EXCEPTION 'Advance amount cannot exceed quotation grand total.';
    END IF;
    v_has_custom_advance := true;
  ELSIF _advance_mode = 'milestone' THEN
    v_has_custom_advance := false;
    IF v_has_milestone THEN
      v_advance_inr := pg_catalog.round(v_grand_total_inr * (v_first_milestone_pct / 100.0), 2);
    ELSE
      v_advance_inr := 0;
    END IF;
  ELSE
    -- 'preserve': maintain explicit custom advance even when payment milestones exist.
    IF v_quote.technical_assumptions_snapshot ? 'has_custom_advance' THEN
      v_has_custom_advance := COALESCE(
        (v_quote.technical_assumptions_snapshot->>'has_custom_advance')::boolean,
        false
      );
    ELSIF NOT v_has_milestone AND v_quote.advance_amount_inr > 0 THEN
      v_has_custom_advance := true;
    ELSIF v_has_milestone THEN
      v_milestone_expected_old := pg_catalog.round(
        v_quote.grand_total_inr * (v_first_milestone_pct / 100.0),
        2
      );
      v_has_custom_advance := v_quote.advance_amount_inr IS DISTINCT FROM v_milestone_expected_old;
    END IF;

    IF v_has_custom_advance THEN
      v_advance_inr := pg_catalog.round(
        LEAST(GREATEST(v_quote.advance_amount_inr, 0), v_grand_total_inr),
        2
      );
    ELSIF v_has_milestone THEN
      v_advance_inr := pg_catalog.round(v_grand_total_inr * (v_first_milestone_pct / 100.0), 2);
    ELSE
      v_advance_inr := 0;
    END IF;
  END IF;

  v_advance_inr := LEAST(GREATEST(v_advance_inr, 0), v_grand_total_inr);
  v_balance_inr := pg_catalog.round(v_grand_total_inr - v_advance_inr, 2);

  v_eligibility_confirmed := COALESCE(
    _subsidy_confirmed_override,
    COALESCE((v_quote.subsidy_snapshot->>'eligibility_confirmed')::boolean, false)
  );

  v_subsidy_snapshot := private.build_quotation_subsidy_snapshot(
    v_quote.segment,
    v_grand_total_inr,
    v_quote.indicative_subsidy_inr,
    v_eligibility_confirmed
  );

  v_tech_snapshot := COALESCE(v_quote.technical_assumptions_snapshot, '{}'::jsonb)
    || pg_catalog.jsonb_build_object(
      'segment', v_quote.segment,
      'has_custom_advance', v_has_custom_advance
    );

  UPDATE public.quotations
  SET
    subtotal_inr = v_subtotal_inr,
    discount_inr = v_discount_inr,
    taxable_amount_inr = v_taxable_inr,
    cgst_inr = v_cgst_inr,
    sgst_inr = v_sgst_inr,
    igst_inr = v_igst_inr,
    total_tax_inr = v_total_tax_inr,
    grand_total_inr = v_grand_total_inr,
    advance_amount_inr = v_advance_inr,
    balance_amount_inr = v_balance_inr,
    subsidy_snapshot = v_subsidy_snapshot,
    technical_assumptions_snapshot = v_tech_snapshot
  WHERE company_id = _company_id
    AND id = _quotation_id
    AND status = 'draft'
  RETURNING * INTO v_updated;

  RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION private.sync_locked_quotation_totals(uuid, uuid, text, numeric, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.sync_locked_quotation_totals(uuid, uuid, text, numeric, boolean) TO authenticated;

CREATE OR REPLACE FUNCTION private.record_quotation_idempotency_and_activity(
  _company_id uuid,
  _quotation_id uuid,
  _quotation_number text,
  _resource_id uuid,
  _action_name text,
  _submission_token uuid,
  _response_message text,
  _lead_id uuid,
  _activity_type text,
  _activity_summary text,
  _activity_details text DEFAULT NULL,
  _extra_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_metadata jsonb;
BEGIN
  IF _lead_id IS NOT NULL THEN
    v_metadata := pg_catalog.jsonb_build_object(
      'quotation_id', _quotation_id,
      'quotation_number', _quotation_number,
      'resource_id', _resource_id,
      'submission_token', _submission_token
    ) || COALESCE(_extra_metadata, '{}'::jsonb);

    INSERT INTO public.lead_activities (
      company_id,
      lead_id,
      actor_user_id,
      activity_type,
      summary,
      details,
      metadata
    )
    VALUES (
      _company_id,
      _lead_id,
      auth.uid(),
      _activity_type,
      pg_catalog.left(pg_catalog.btrim(_activity_summary), 240),
      CASE
        WHEN _activity_details IS NULL OR pg_catalog.btrim(_activity_details) = '' THEN NULL
        ELSE pg_catalog.left(_activity_details, 2000)
      END,
      v_metadata
    );
  END IF;

  IF _submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      quotation_id,
      quotation_number,
      resource_id,
      response_message
    )
    VALUES (
      _company_id,
      auth.uid(),
      _action_name,
      _submission_token,
      _quotation_id,
      _quotation_number,
      _resource_id,
      COALESCE(_response_message, '')
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Public Transactional RPCs (SECURITY INVOKER, SET search_path = '')
-- ----------------------------------------------------------------------------

-- A. Atomic Draft Quotation Creation (header + line items + charges + activity + idempotency)
CREATE OR REPLACE FUNCTION public.create_draft_quotation_atomic(
  p_company_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_segment text;
  v_lead_id uuid;
  v_has_explicit_advance boolean;
  v_explicit_advance numeric;
  v_subsidy_confirmed boolean;
  v_item jsonb;
  v_charge jsonb;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_message text;
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'create_draft_quotation',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'create_draft_quotation',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  v_segment := p_payload->>'segment';
  v_lead_id := NULLIF(p_payload->>'lead_id', '')::uuid;
  v_has_explicit_advance := (p_payload ? 'advance_amount_inr')
    AND pg_catalog.jsonb_typeof(p_payload->'advance_amount_inr') = 'number';
  v_explicit_advance := CASE
    WHEN v_has_explicit_advance THEN (p_payload->>'advance_amount_inr')::numeric
    ELSE NULL
  END;
  v_subsidy_confirmed := COALESCE((p_payload->>'subsidy_eligibility_confirmed')::boolean, false);

  INSERT INTO public.quotations (
    company_id,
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
    created_by
  )
  VALUES (
    p_company_id,
    v_lead_id,
    NULLIF(p_payload->>'site_survey_id', '')::uuid,
    NULLIF(p_payload->>'solar_calculation_id', '')::uuid,
    v_segment,
    p_payload->>'title',
    'draft',
    NULLIF(p_payload->>'assigned_to', '')::uuid,
    p_payload->>'customer_name',
    NULLIF(p_payload->>'customer_contact_person', ''),
    NULLIF(p_payload->>'customer_email', ''),
    NULLIF(p_payload->>'customer_phone', ''),
    NULLIF(p_payload->>'customer_address', ''),
    NULLIF(p_payload->>'customer_city', ''),
    NULLIF(p_payload->>'customer_state', ''),
    NULLIF(p_payload->>'customer_gstin', ''),
    COALESCE(p_payload->'customer_snapshot', '{}'::jsonb),
    p_payload->>'company_legal_name',
    NULLIF(p_payload->>'company_gstin', ''),
    NULLIF(p_payload->>'company_registered_address', ''),
    NULLIF(p_payload->>'company_contact_email', ''),
    NULLIF(p_payload->>'company_contact_phone', ''),
    NULLIF(p_payload->>'company_logo_url', ''),
    NULLIF(p_payload->>'company_primary_color', ''),
    NULLIF(p_payload->>'company_signatory_name', ''),
    NULLIF(p_payload->>'company_signatory_designation', ''),
    COALESCE(p_payload->'company_snapshot', '{}'::jsonb),
    NULLIF(p_payload->>'system_capacity_kw', '')::numeric(10, 2),
    NULLIF(p_payload->>'panel_summary', ''),
    NULLIF(p_payload->>'inverter_summary', ''),
    NULLIF(p_payload->>'estimated_monthly_generation_kwh', '')::numeric(12, 2),
    NULLIF(p_payload->>'estimated_annual_generation_kwh', '')::numeric(12, 2),
    pg_catalog.jsonb_build_object(
      'segment', v_segment,
      'has_custom_advance', v_has_explicit_advance
    ),
    COALESCE(p_payload->'calculator_snapshot', '{}'::jsonb),
    COALESCE(p_payload->'site_survey_snapshot', '{}'::jsonb),
    'INR',
    COALESCE(NULLIF(p_payload->>'tax_mode', ''), 'intra_state_cgst_sgst'),
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
    private.build_quotation_subsidy_snapshot(
      v_segment,
      0,
      COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
      v_subsidy_confirmed
    ),
    COALESCE(p_payload->'payment_milestones_snapshot', '[]'::jsonb),
    p_payload->>'customer_notes',
    p_payload->>'terms_and_conditions',
    p_payload->>'footer_text',
    p_payload->>'internal_review_notes',
    NULLIF(p_payload->>'valid_until', '')::date,
    auth.uid()
  )
  RETURNING * INTO v_quote;

  IF pg_catalog.jsonb_typeof(p_payload->'line_items') = 'array' THEN
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_payload->'line_items') LOOP
      v_qty := pg_catalog.round((v_item->>'quantity')::numeric, 3);
      v_unit_price := pg_catalog.round((v_item->>'unit_selling_price_inr')::numeric, 2);
      v_disc_pct := pg_catalog.round(COALESCE((v_item->>'discount_pct')::numeric, 0), 2);
      v_tax_pct := pg_catalog.round((v_item->>'tax_rate_pct')::numeric, 2);

      v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
      v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
      v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
      v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
      v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

      IF v_gross > c_max_currency OR v_total > c_max_currency THEN
        RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
      END IF;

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
      VALUES (
        p_company_id,
        v_quote.id,
        NULLIF(v_item->>'company_product_id', '')::uuid,
        COALESCE(NULLIF(v_item->>'item_source', ''), 'product'),
        v_item->>'product_name',
        NULLIF(v_item->>'sku', ''),
        NULLIF(v_item->>'category', ''),
        NULLIF(v_item->>'brand', ''),
        NULLIF(v_item->>'model_number', ''),
        v_item->>'description',
        COALESCE(NULLIF(v_item->>'unit_of_measure', ''), 'piece'),
        COALESCE(v_item->'specifications', '{}'::jsonb),
        v_qty,
        v_unit_price,
        v_disc_pct,
        v_disc_amt,
        v_sub,
        v_tax_pct,
        v_tax_amt,
        v_total,
        COALESCE((v_item->>'display_order')::integer, 0)
      );
    END LOOP;
  END IF;

  IF pg_catalog.jsonb_typeof(p_payload->'custom_charges') = 'array' THEN
    FOR v_charge IN SELECT value FROM pg_catalog.jsonb_array_elements(p_payload->'custom_charges') LOOP
      v_qty := pg_catalog.round((v_charge->>'quantity')::numeric, 3);
      v_unit_price := pg_catalog.round((v_charge->>'unit_price_inr')::numeric, 2);
      v_disc_pct := pg_catalog.round(COALESCE((v_charge->>'discount_pct')::numeric, 0), 2);
      v_tax_pct := pg_catalog.round((v_charge->>'tax_rate_pct')::numeric, 2);

      v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
      v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
      v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
      v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
      v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

      IF v_gross > c_max_currency OR v_total > c_max_currency THEN
        RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
      END IF;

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
      VALUES (
        p_company_id,
        v_quote.id,
        COALESCE(NULLIF(v_charge->>'charge_category', ''), 'installation'),
        v_charge->>'name',
        v_charge->>'description',
        COALESCE(NULLIF(v_charge->>'unit', ''), 'lot'),
        v_qty,
        v_unit_price,
        v_disc_pct,
        v_disc_amt,
        v_sub,
        v_tax_pct,
        v_tax_amt,
        v_total,
        COALESCE((v_charge->>'display_order')::integer, 0)
      );
    END LOOP;
  END IF;

  v_quote := private.sync_locked_quotation_totals(
    p_company_id,
    v_quote.id,
    CASE WHEN v_has_explicit_advance THEN 'explicit' ELSE 'milestone' END,
    v_explicit_advance,
    v_subsidy_confirmed
  );

  v_message := 'Draft quotation ' || v_quote.quotation_number || ' created.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_quote.id,
    'create_draft_quotation',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_created',
    'Draft quotation ' || v_quote.quotation_number || ' created (' || v_quote.segment || ').',
    v_quote.title || ' · Grand total: ₹' || pg_catalog.to_char(v_quote.grand_total_inr, 'FM999,999,999,990.00'),
    pg_catalog.jsonb_build_object(
      'segment', v_quote.segment,
      'grand_total_inr', v_quote.grand_total_inr
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_draft_quotation_atomic(uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_draft_quotation_atomic(uuid, jsonb, uuid) TO authenticated;

-- B. Atomic Draft Quotation Header Update + Total Reconciliation
CREATE OR REPLACE FUNCTION public.update_draft_quotation_header_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_new_segment text;
  v_incompatible_name text;
  v_advance_mode text;
  v_explicit_advance numeric;
  v_subsidy_confirmed boolean;
  v_message text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit editing draft quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_draft_header',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_draft_header',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation % is in % status and cannot be edited.', v_quote.quotation_number, v_quote.status;
  END IF;

  v_new_segment := p_payload->>'segment';

  IF v_new_segment IS DISTINCT FROM v_quote.segment THEN
    SELECT cp.name
    INTO v_incompatible_name
    FROM public.quotation_line_items li
    JOIN public.company_products cp
      ON cp.company_id = li.company_id
     AND cp.id = li.company_product_id
    WHERE li.company_id = p_company_id
      AND li.quotation_id = p_quotation_id
      AND li.company_product_id IS NOT NULL
      AND cp.segment_compatibility <> 'both'
      AND cp.segment_compatibility IS DISTINCT FROM v_new_segment
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION 'Selected company product (%) is not compatible with quotation segment (%).', v_incompatible_name, v_new_segment;
    END IF;
  END IF;

  v_advance_mode := COALESCE(NULLIF(p_payload->>'advance_mode', ''), 'preserve');
  v_explicit_advance := CASE
    WHEN v_advance_mode = 'explicit' THEN (p_payload->>'advance_amount_inr')::numeric
    ELSE NULL
  END;
  v_subsidy_confirmed := COALESCE((p_payload->>'subsidy_eligibility_confirmed')::boolean, false);

  UPDATE public.quotations
  SET
    site_survey_id = NULLIF(p_payload->>'site_survey_id', '')::uuid,
    solar_calculation_id = NULLIF(p_payload->>'solar_calculation_id', '')::uuid,
    segment = v_new_segment,
    title = p_payload->>'title',
    tax_mode = p_payload->>'tax_mode',
    assigned_to = NULLIF(p_payload->>'assigned_to', '')::uuid,
    valid_until = NULLIF(p_payload->>'valid_until', '')::date,
    system_capacity_kw = NULLIF(p_payload->>'system_capacity_kw', '')::numeric(10, 2),
    panel_summary = NULLIF(p_payload->>'panel_summary', ''),
    inverter_summary = NULLIF(p_payload->>'inverter_summary', ''),
    estimated_monthly_generation_kwh = NULLIF(p_payload->>'estimated_monthly_generation_kwh', '')::numeric(12, 2),
    estimated_annual_generation_kwh = NULLIF(p_payload->>'estimated_annual_generation_kwh', '')::numeric(12, 2),
    site_survey_snapshot = COALESCE(p_payload->'site_survey_snapshot', v_quote.site_survey_snapshot),
    calculator_snapshot = COALESCE(p_payload->'calculator_snapshot', v_quote.calculator_snapshot),
    indicative_subsidy_inr = COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
    payment_milestones_snapshot = CASE
      WHEN p_payload ? 'payment_milestones_snapshot'
           AND pg_catalog.jsonb_typeof(p_payload->'payment_milestones_snapshot') = 'array'
        THEN p_payload->'payment_milestones_snapshot'
      ELSE v_quote.payment_milestones_snapshot
    END,
    customer_notes = p_payload->>'customer_notes',
    terms_and_conditions = p_payload->>'terms_and_conditions',
    footer_text = p_payload->>'footer_text',
    internal_review_notes = p_payload->>'internal_review_notes'
  WHERE company_id = p_company_id
    AND id = p_quotation_id
    AND status = 'draft';

  v_quote := private.sync_locked_quotation_totals(
    p_company_id,
    p_quotation_id,
    v_advance_mode,
    v_explicit_advance,
    v_subsidy_confirmed
  );

  v_message := 'Draft quotation updated.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_quote.id,
    'update_draft_header',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Draft quotation ' || v_quote.quotation_number || ' updated.',
    'Grand total: ₹' || pg_catalog.to_char(v_quote.grand_total_inr, 'FM999,999,999,990.00'),
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_draft_quotation_header_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_draft_quotation_header_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- C. Atomic Add Line Item (Product or Custom) + Total Reconciliation
CREATE OR REPLACE FUNCTION public.add_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_item_source text;
  v_action_name text;
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_prod public.company_products%ROWTYPE;
  v_company_product_id uuid;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_inserted_id uuid;
  v_prod_name text;
  v_message text;
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_item_source := COALESCE(NULLIF(p_payload->>'item_source', ''), 'product');
  v_action_name := CASE
    WHEN v_item_source = 'custom' THEN 'add_custom_line_item'
    ELSE 'add_product_line_item'
  END;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    v_action_name,
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    v_action_name,
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  -- Lock parent quotation BEFORE any child writes
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);

  IF v_item_source = 'product' THEN
    v_company_product_id := NULLIF(p_payload->>'company_product_id', '')::uuid;
    SELECT *
    INTO v_prod
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id
      AND cp.id = v_company_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked product does not belong to this company.';
    END IF;

    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_prod.selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_prod.default_discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_prod.gst_rate_pct),
      2
    );
    v_prod_name := v_prod.name;
  ELSE
    v_company_product_id := NULL;
    v_unit_price := pg_catalog.round((p_payload->>'unit_selling_price_inr')::numeric, 2);
    v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
    v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);
    v_prod_name := p_payload->>'product_name';
  END IF;

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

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
  VALUES (
    p_company_id,
    p_quotation_id,
    v_company_product_id,
    v_item_source,
    v_prod_name,
    CASE WHEN v_item_source = 'product' THEN v_prod.sku ELSE NULLIF(p_payload->>'sku', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.category ELSE NULLIF(p_payload->>'category', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.brand ELSE NULLIF(p_payload->>'brand', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.model_number ELSE NULLIF(p_payload->>'model_number', '') END,
    CASE
      WHEN v_item_source = 'product' THEN COALESCE(NULLIF(p_payload->>'description', ''), v_prod.description)
      ELSE NULLIF(p_payload->>'description', '')
    END,
    CASE WHEN v_item_source = 'product' THEN v_prod.unit_of_measure ELSE COALESCE(NULLIF(p_payload->>'unit_of_measure', ''), 'piece') END,
    CASE
      WHEN v_item_source = 'product' THEN COALESCE(p_payload->'specifications', v_prod.specifications, '{}'::jsonb)
      ELSE COALESCE(p_payload->'specifications', '{}'::jsonb)
    END,
    v_qty,
    v_unit_price,
    v_disc_pct,
    v_disc_amt,
    v_sub,
    v_tax_pct,
    v_tax_amt,
    v_total,
    COALESCE((p_payload->>'display_order')::integer, 0)
  )
  RETURNING id INTO v_inserted_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  v_message := CASE
    WHEN v_item_source = 'custom' THEN 'Custom line item added.'
    ELSE 'Product line item added.'
  END;

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_inserted_id,
    v_action_name,
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    CASE
      WHEN v_item_source = 'custom' THEN 'Added custom line item "' || v_prod_name || '" to ' || v_quote.quotation_number || '.'
      ELSE 'Added product "' || v_prod_name || '" to ' || v_quote.quotation_number || '.'
    END,
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_inserted_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_quotation_line_item_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_quotation_line_item_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- D. Atomic Update Draft Line Item + Total Reconciliation
CREATE OR REPLACE FUNCTION public.update_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_line_item_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_existing public.quotation_line_items%ROWTYPE;
  v_prod public.company_products%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_message text := 'Line item updated.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_line_item',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_line_item',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  -- Lock parent quotation BEFORE locking/updating the child row
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  SELECT *
  INTO v_existing
  FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = p_quotation_id
    AND li.id = p_line_item_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Line item not found on this quotation.';
  END IF;

  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);

  IF v_existing.item_source = 'product' THEN
    IF v_existing.company_product_id IS NULL THEN
      RAISE EXCEPTION 'The linked catalogue product is no longer eligible. Remove this item and add an active replacement product.';
    END IF;

    SELECT *
    INTO v_prod
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id
      AND cp.id = v_existing.company_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked product does not belong to this company.';
    END IF;

    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_prod.selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_prod.default_discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_prod.gst_rate_pct),
      2
    );
  ELSE
    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_existing.unit_selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_existing.discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_existing.tax_rate_pct),
      2
    );
  END IF;

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  UPDATE public.quotation_line_items
  SET
    product_name = CASE
      WHEN v_existing.item_source = 'custom' THEN COALESCE(NULLIF(p_payload->>'product_name', ''), v_existing.product_name)
      ELSE v_existing.product_name
    END,
    unit_of_measure = CASE
      WHEN v_existing.item_source = 'custom' THEN COALESCE(NULLIF(p_payload->>'unit_of_measure', ''), v_existing.unit_of_measure)
      ELSE v_existing.unit_of_measure
    END,
    description = CASE
      WHEN p_payload ? 'description' THEN p_payload->>'description'
      ELSE v_existing.description
    END,
    quantity = v_qty,
    unit_selling_price_inr = v_unit_price,
    discount_pct = v_disc_pct,
    discount_amount_inr = v_disc_amt,
    line_subtotal_inr = v_sub,
    tax_rate_pct = v_tax_pct,
    tax_amount_inr = v_tax_amt,
    line_total_inr = v_total,
    display_order = COALESCE((p_payload->>'display_order')::integer, v_existing.display_order)
  WHERE company_id = p_company_id
    AND quotation_id = p_quotation_id
    AND id = p_line_item_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_existing.id,
    'update_line_item',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Updated line item "' || v_existing.product_name || '" on ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_existing.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_quotation_line_item_atomic(uuid, uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_quotation_line_item_atomic(uuid, uuid, uuid, jsonb, uuid) TO authenticated;

-- E. Atomic Remove Draft Line Item + Total Reconciliation
CREATE OR REPLACE FUNCTION public.remove_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_line_item_id uuid,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_deleted_name text;
  v_message text := 'Line item removed.';
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'remove_line_item',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'remove_line_item',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  -- Lock parent quotation BEFORE locking/deleting child row
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  DELETE FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = p_quotation_id
    AND li.id = p_line_item_id
  RETURNING li.product_name INTO v_deleted_name;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Line item not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_line_item_id,
    'remove_line_item',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Removed line item "' || v_deleted_name || '" from ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_line_item_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.remove_quotation_line_item_atomic(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_quotation_line_item_atomic(uuid, uuid, uuid, uuid) TO authenticated;

-- F. Atomic Add Custom Charge + Total Reconciliation
CREATE OR REPLACE FUNCTION public.add_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_inserted_id uuid;
  v_name text;
  v_message text := 'Custom charge added.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'add_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'add_custom_charge',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_name := p_payload->>'name';
  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);
  v_unit_price := pg_catalog.round((p_payload->>'unit_price_inr')::numeric, 2);
  v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
  v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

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
  VALUES (
    p_company_id,
    p_quotation_id,
    COALESCE(NULLIF(p_payload->>'charge_category', ''), 'installation'),
    v_name,
    NULLIF(p_payload->>'description', ''),
    COALESCE(NULLIF(p_payload->>'unit', ''), 'lot'),
    v_qty,
    v_unit_price,
    v_disc_pct,
    v_disc_amt,
    v_sub,
    v_tax_pct,
    v_tax_amt,
    v_total,
    COALESCE((p_payload->>'display_order')::integer, 0)
  )
  RETURNING id INTO v_inserted_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_inserted_id,
    'add_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Added custom charge "' || v_name || '" to ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_inserted_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_quotation_custom_charge_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_quotation_custom_charge_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- G. Atomic Update Custom Charge + Total Reconciliation
CREATE OR REPLACE FUNCTION public.update_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_charge_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_name text;
  v_message text := 'Custom charge updated.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_custom_charge',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_name := p_payload->>'name';
  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);
  v_unit_price := pg_catalog.round((p_payload->>'unit_price_inr')::numeric, 2);
  v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
  v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  UPDATE public.quotation_custom_charges
  SET
    charge_category = COALESCE(NULLIF(p_payload->>'charge_category', ''), 'installation'),
    name = v_name,
    description = NULLIF(p_payload->>'description', ''),
    unit = COALESCE(NULLIF(p_payload->>'unit', ''), 'lot'),
    quantity = v_qty,
    unit_price_inr = v_unit_price,
    discount_pct = v_disc_pct,
    discount_amount_inr = v_disc_amt,
    subtotal_inr = v_sub,
    tax_rate_pct = v_tax_pct,
    tax_amount_inr = v_tax_amt,
    total_inr = v_total,
    display_order = COALESCE((p_payload->>'display_order')::integer, 0)
  WHERE company_id = p_company_id
    AND quotation_id = p_quotation_id
    AND id = p_charge_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Custom charge not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_charge_id,
    'update_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Updated custom charge "' || v_name || '" on ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_charge_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_quotation_custom_charge_atomic(uuid, uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_quotation_custom_charge_atomic(uuid, uuid, uuid, jsonb, uuid) TO authenticated;

-- H. Atomic Remove Custom Charge + Total Reconciliation
CREATE OR REPLACE FUNCTION public.remove_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_charge_id uuid,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_deleted_name text;
  v_message text := 'Custom charge removed.';
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'remove_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'remove_custom_charge',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  DELETE FROM public.quotation_custom_charges cc
  WHERE cc.company_id = p_company_id
    AND cc.quotation_id = p_quotation_id
    AND cc.id = p_charge_id
  RETURNING cc.name INTO v_deleted_name;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Custom charge not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_charge_id,
    'remove_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Removed custom charge "' || v_deleted_name || '" from ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_charge_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.remove_quotation_custom_charge_atomic(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_quotation_custom_charge_atomic(uuid, uuid, uuid, uuid) TO authenticated;

-- I. Atomic Status Transition + Live Draft Sync (on draft exit) + Activity + Idempotency
CREATE OR REPLACE FUNCTION public.transition_quotation_status_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_expected_from_status text,
  p_target_status text,
  p_internal_review_notes text DEFAULT NULL,
  p_update_review_notes boolean DEFAULT false,
  p_rejection_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_updated public.quotations%ROWTYPE;
  v_activity_type text;
  v_details text;
  v_message text;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit transitioning quotation status.';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'transition_status',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'transition_status',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF v_quote.status IS DISTINCT FROM p_expected_from_status THEN
    RAISE EXCEPTION 'Quotation status changed concurrently before this update completed.';
  END IF;

  IF p_target_status = 'sent'
     AND v_quote.valid_until IS NOT NULL
     AND v_quote.valid_until < (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date THEN
    RAISE EXCEPTION 'This quotation validity date has already expired. Create a new revision before sending.';
  END IF;

  -- When leaving draft for review/approval, synchronize totals cleanly against
  -- persisted child rows in the same locked transaction before trigger validation.
  IF v_quote.status = 'draft' AND p_target_status IN ('in_review', 'approved') THEN
    v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');
  END IF;

  UPDATE public.quotations
  SET
    status = p_target_status,
    internal_review_notes = CASE
      WHEN COALESCE(p_update_review_notes, false) THEN p_internal_review_notes
      ELSE v_quote.internal_review_notes
    END,
    rejection_reason = CASE
      WHEN p_target_status = 'rejected' THEN p_rejection_reason
      ELSE v_quote.rejection_reason
    END
  WHERE company_id = p_company_id
    AND id = p_quotation_id
    AND status = p_expected_from_status
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation status changed concurrently before this update completed.';
  END IF;

  v_activity_type := CASE p_target_status
    WHEN 'in_review' THEN 'quotation_submitted'
    WHEN 'draft' THEN 'quotation_updated'
    WHEN 'approved' THEN 'quotation_approved'
    WHEN 'sent' THEN 'quotation_sent'
    WHEN 'accepted' THEN 'quotation_accepted'
    WHEN 'rejected' THEN 'quotation_rejected'
    WHEN 'expired' THEN 'quotation_expired'
    ELSE 'quotation_updated'
  END;

  v_details := CASE
    WHEN p_target_status = 'rejected' AND p_rejection_reason IS NOT NULL THEN
      'Reason: ' || p_rejection_reason || ' · Grand total: ₹' || pg_catalog.to_char(v_updated.grand_total_inr, 'FM999,999,999,990.00')
    ELSE
      'Grand total: ₹' || pg_catalog.to_char(v_updated.grand_total_inr, 'FM999,999,999,990.00')
  END;

  v_message := 'Quotation moved to ' || p_target_status || '.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_updated.id,
    v_updated.quotation_number,
    v_updated.id,
    'transition_status',
    p_submission_token,
    v_message,
    v_updated.lead_id,
    v_activity_type,
    'Quotation ' || v_updated.quotation_number || ' moved from ' || v_quote.status || ' to ' || p_target_status || '.',
    v_details,
    pg_catalog.jsonb_build_object(
      'from_status', v_quote.status,
      'to_status', p_target_status
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_updated.id,
    'quotation_number', v_updated.quotation_number,
    'resource_id', v_updated.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.transition_quotation_status_atomic(
  uuid, uuid, text, text, text, boolean, text, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_quotation_status_atomic(
  uuid, uuid, text, text, text, boolean, text, uuid
) TO authenticated;

-- J. Atomic Revision Creation Wrapper (calls 0012 create_quotation_revision + activity + idempotency)
CREATE OR REPLACE FUNCTION public.create_quotation_revision_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_revision_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_cached jsonb;
  v_new_quotation_id uuid;
  v_src_number text;
  v_new_quote public.quotations%ROWTYPE;
  v_message text;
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

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'create_revision',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'create_revision',
    p_submission_token
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  v_new_quotation_id := public.create_quotation_revision(
    p_company_id,
    p_quotation_id,
    p_revision_reason
  );

  SELECT q.quotation_number
  INTO v_src_number
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id;

  SELECT *
  INTO v_new_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = v_new_quotation_id;

  v_message := 'Revision ' || v_new_quote.quotation_number || ' created as a draft.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_new_quote.id,
    v_new_quote.quotation_number,
    v_new_quote.id,
    'create_revision',
    p_submission_token,
    v_message,
    v_new_quote.lead_id,
    'quotation_revised',
    'Created revision ' || v_new_quote.quotation_number || ' from ' || COALESCE(v_src_number, p_quotation_id::text) || '.',
    CASE
      WHEN p_revision_reason IS NOT NULL AND pg_catalog.btrim(p_revision_reason) <> '' THEN 'Reason: ' || p_revision_reason
      ELSE NULL
    END,
    pg_catalog.jsonb_build_object(
      'source_quotation_id', p_quotation_id,
      'source_quotation_number', COALESCE(v_src_number, '')
    )
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_new_quote.id,
    'quotation_number', v_new_quote.quotation_number,
    'resource_id', v_new_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_quotation_revision_atomic(uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quotation_revision_atomic(uuid, uuid, text, uuid) TO authenticated;
