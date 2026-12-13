-- ============================================================================
-- SWAFFY SOLAR OS — Stage 4.2.3 / Migration 0012 Transactional Verification
-- Suite (PostgreSQL / RLS / Triggers / Financial & Lifecycle Integrity)
--
-- IMPORTANT — EXECUTION SAFETY & ENVIRONMENT GUARD:
--   - Intended strictly for a designated staging/test PostgreSQL / Supabase
--     database with migrations 0001 through 0012 applied.
--   - Wrapped in `BEGIN; ... ROLLBACK;` using isolated UUID test fixtures and
--     zero destructive modifications to existing records.
--   - Requires explicit opt-in session setting so it cannot execute by accident:
--       psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 \
--         -c "SET swaffy.confirm_staging_test = 'true';" \
--         -f tests/security/quotations_0012_verification.sql
--   - NOT EXECUTED IN LOCAL SANDBOX (no PostgreSQL runtime provisioned locally).
--
-- CONCURRENCY LIMITATION:
--   Single-session PL/pgSQL (`DO $$ ... END $$`) cannot simulate true parallel
--   competing transactions. See the dedicated multi-session concurrency manual
--   procedure at the bottom of this file for staging verification of:
--     1. Concurrent `private.allocate_quotation_number()` calls
--     2. Concurrent `public.create_quotation_revision()` calls
--     3. Concurrent product archive vs quotation submission (`FOR SHARE`)
--     4. Parent transitions / draft deletion vs child INSERT / UPDATE / DELETE
--     5. Payment instruction writes vs `approved -> sent/expired` transitions
-- ============================================================================

BEGIN;

DO $$
DECLARE
  -- Company A actors covering all 9 application roles
  v_owner_a   uuid := 'aaaaaaaa-1111-4111-8111-111111111111';
  v_admin_a   uuid := 'aaaaaaaa-2222-4222-8222-222222222222';
  v_mgr_a     uuid := 'aaaaaaaa-3333-4333-8333-333333333333';
  v_exec_a    uuid := 'aaaaaaaa-4444-4444-8444-444444444444';
  v_exec2_a   uuid := 'aaaaaaaa-4445-4445-8445-444544454445';
  v_ops_a     uuid := 'aaaaaaaa-5555-4555-8555-555555555555';
  v_fin_a     uuid := 'aaaaaaaa-6666-4666-8666-666666666666';
  v_pm_a      uuid := 'aaaaaaaa-7777-4777-8777-777777777777';
  v_surv_a    uuid := 'aaaaaaaa-8888-4888-8888-888888888888';
  v_serv_a    uuid := 'aaaaaaaa-9999-4999-8999-999999999999';

  -- Company B actor (cross-tenant adversary)
  v_owner_b   uuid := 'bbbbbbbb-1111-4111-8111-111111111111';

  v_company_a uuid;
  v_company_b uuid;

  v_lead_a1       uuid; -- assigned to v_exec_a, has survey -> visible to v_pm_a
  v_lead_a2       uuid; -- assigned to v_exec2_a, NO survey -> hidden from v_exec_a & v_pm_a
  v_survey_a1     uuid;
  v_calc_a1       uuid;
  v_prod_res_id   uuid;
  v_prod_stale_id uuid;
  v_prod_unavail  uuid;
  v_prod_comm_id  uuid;

  v_quote_main    uuid;
  v_quote_m1      uuid;
  v_quote_custom  uuid;
  v_quote_exp     uuid;
  v_quote_rej     uuid;
  v_quote_b       uuid;
  v_quote_hidden_pm uuid;
  v_r2_id         uuid;
  v_r2_again_id   uuid;
  v_line_item_id  uuid;
  v_charge_id     uuid;

  v_rev_snap      jsonb;
  v_rev_items     jsonb;
  v_rev_charges   jsonb;
  v_rev_assump    jsonb;
  v_src_row       public.quotations%ROWTYPE;

  v_count         integer;
  v_failed        boolean;
  v_text          text;
  v_sqlstate      text;
  v_sqlerrm       text;
BEGIN
  -- --------------------------------------------------------------------------
  -- Environment Guard (H)
  -- --------------------------------------------------------------------------
  IF COALESCE(pg_catalog.current_setting('swaffy.confirm_staging_test', true), '') <> 'true' THEN
    RAISE EXCEPTION 'Aborted: Set swaffy.confirm_staging_test = ''true'' inside a staging/test database session before running.';
  END IF;

  -- --------------------------------------------------------------------------
  -- Fixture Seeding (Isolated UUIDs inside ROLLBACK transaction)
  -- --------------------------------------------------------------------------
  INSERT INTO auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
  VALUES
    (v_owner_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner.a@swaffy-test.example', '{"full_name":"Owner A"}', now(), now()),
    (v_admin_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'admin.a@swaffy-test.example', '{"full_name":"Admin A"}', now(), now()),
    (v_mgr_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'mgr.a@swaffy-test.example',   '{"full_name":"Mgr A"}',   now(), now()),
    (v_exec_a,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'exec.a@swaffy-test.example',  '{"full_name":"Exec A"}',  now(), now()),
    (v_exec2_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'exec2.a@swaffy-test.example', '{"full_name":"Exec2 A"}', now(), now()),
    (v_ops_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'ops.a@swaffy-test.example',   '{"full_name":"Ops A"}',   now(), now()),
    (v_fin_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'fin.a@swaffy-test.example',   '{"full_name":"Fin A"}',   now(), now()),
    (v_pm_a,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'pm.a@swaffy-test.example',    '{"full_name":"PM A"}',    now(), now()),
    (v_surv_a,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'surv.a@swaffy-test.example',  '{"full_name":"Surv A"}',  now(), now()),
    (v_serv_a,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'serv.a@swaffy-test.example',  '{"full_name":"Serv A"}',  now(), now()),
    (v_owner_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner.b@swaffy-test.example', '{"full_name":"Owner B"}', now(), now());

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_company_a := public.create_company_workspace('Alpha Solar Pvt Ltd', 'both', NULL, '#F59E0B');

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  v_company_b := public.create_company_workspace('Beta Solar Pvt Ltd', 'both', NULL, '#0F172A');
  RESET ROLE;

  INSERT INTO public.company_memberships (company_id, user_id, role, status)
  VALUES
    (v_company_a, v_admin_a, 'company_admin',   'active'),
    (v_company_a, v_mgr_a,   'sales_manager',   'active'),
    (v_company_a, v_exec_a,  'sales_executive', 'active'),
    (v_company_a, v_exec2_a, 'sales_executive', 'active'),
    (v_company_a, v_ops_a,   'operations',      'active'),
    (v_company_a, v_fin_a,   'finance',         'active'),
    (v_company_a, v_pm_a,    'project_manager', 'active'),
    (v_company_a, v_surv_a,  'surveyor',        'active'),
    (v_company_a, v_serv_a,  'service',         'active');

  INSERT INTO public.leads (company_id, customer_name, phone, customer_type, requirement_type, status, assigned_to, created_by)
  VALUES
    (v_company_a, 'Ramesh Kulkarni', '9876543210', 'homeowner', 'residential', 'qualified', v_exec_a, v_owner_a),
    (v_company_a, 'Meera Deshmukh',  '9876543211', 'business',  'commercial',  'qualified', v_exec2_a, v_exec2_a);

  SELECT id INTO v_lead_a1 FROM public.leads WHERE company_id = v_company_a AND customer_name = 'Ramesh Kulkarni';
  SELECT id INTO v_lead_a2 FROM public.leads WHERE company_id = v_company_a AND customer_name = 'Meera Deshmukh';

  INSERT INTO public.site_surveys (company_id, lead_id, status, surveyor_user_id, created_by, site_address)
  VALUES (v_company_a, v_lead_a1, 'completed', v_surv_a, v_owner_a, '12 MG Road, Pune')
  RETURNING id INTO v_survey_a1;

  INSERT INTO public.solar_calculations (company_id, lead_id, survey_id, segment, title, inputs, assumptions, outputs, created_by)
  VALUES (v_company_a, v_lead_a1, v_survey_a1, 'residential', '5 kW Base Calc', '{"monthlyBill":4500}'::jsonb, '{"tariff":8}'::jsonb, '{"systemSizeKw":5}'::jsonb, v_owner_a)
  RETURNING id INTO v_calc_a1;

  INSERT INTO public.company_products (
    company_id, name, category, product_type, segment_compatibility, is_available,
    selling_price_inr, gst_rate_pct, default_discount_pct, min_selling_price_inr, created_by
  ) VALUES
    (v_company_a, '550W Mono PERC Panel', 'solar_panel', 'equipment', 'residential', true, 18000, 12, 10, 16000, v_owner_a),
    (v_company_a, 'Stale Lifecycle Panel', 'solar_panel', 'equipment', 'residential', true, 20000, 12, 5, 19000, v_owner_a),
    (v_company_a, 'Out-of-Stock Panel', 'solar_panel', 'equipment', 'both', false, 18000, 12, 5, 16500, v_owner_a),
    (v_company_a, '100kW HT Inverter', 'on_grid_inverter', 'equipment', 'commercial', true, 250000, 18, 0, 240000, v_owner_a);

  SELECT id INTO v_prod_res_id   FROM public.company_products WHERE company_id = v_company_a AND name = '550W Mono PERC Panel';
  SELECT id INTO v_prod_stale_id FROM public.company_products WHERE company_id = v_company_a AND name = 'Stale Lifecycle Panel';
  SELECT id INTO v_prod_unavail  FROM public.company_products WHERE company_id = v_company_a AND name = 'Out-of-Stock Panel';
  SELECT id INTO v_prod_comm_id  FROM public.company_products WHERE company_id = v_company_a AND name = '100kW HT Inverter';

  -- Confidential product cost row (must NEVER appear in quotation snapshots)
  INSERT INTO public.company_product_costs (company_product_id, company_id, purchase_cost_inr, internal_pricing_notes)
  VALUES (v_prod_res_id, v_company_a, 12500, 'Confidential vendor quote');

  -- --------------------------------------------------------------------------
  -- B/E/D. Authenticated `sales_executive` Draft, Product & Financial Checks
  -- --------------------------------------------------------------------------
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);

  -- LOW-2: sales_executive cannot assign quotation to another member on INSERT
  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, segment, title, customer_name, company_legal_name, assigned_to, created_by)
    VALUES (v_company_a, 'residential', 'Bad Assign', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_fin_a, v_exec_a);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('assign quotations to another team member' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for bad assignment (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: sales_executive assigned quotation to another user'; END IF;

  -- L-1: Nested kebab-case, space-separated, uppercase, and alias keys blocked; "Pan-India" value allowed
  FOREACH v_text IN ARRAY ARRAY[
    '[{"label":"Booking","nested":{"purchase-cost":100}}]',
    '[{"label":"Booking","nested":{"net margin pct":12}}]',
    '[{"label":"Booking","nested":{"IFSC CODE":"HDFC0001"}}]',
    '[{"label":"Booking","nested":{"companyPanNumber":"ABCDE1234F"}}]'
  ] LOOP
    v_failed := false;
    BEGIN
      INSERT INTO public.quotations (company_id, segment, title, customer_name, company_legal_name, created_by, payment_milestones_snapshot)
      VALUES (v_company_a, 'residential', 'Blocked Key Test', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_exec_a, v_text::jsonb);
    EXCEPTION WHEN raise_exception THEN
      GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
      IF POSITION('customer-facing quotation snapshots' IN v_sqlerrm) = 0 THEN
        RAISE EXCEPTION 'FAIL: Wrong error for JSONB key % (%): %', v_text, v_sqlstate, v_sqlerrm;
      END IF;
      v_failed := true;
    END;
    IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Confidential JSONB key % was not blocked', v_text; END IF;
  END LOOP;

  -- Valid main quotation with legitimate "Pan-India installation" description & backdated created_at test
  INSERT INTO public.quotations (
    company_id, lead_id, site_survey_id, solar_calculation_id,
    segment, title, customer_name, company_legal_name, created_by,
    system_capacity_kw, panel_summary, inverter_summary,
    estimated_monthly_generation_kwh, estimated_annual_generation_kwh,
    technical_assumptions_snapshot, payment_milestones_snapshot,
    customer_notes, terms_and_conditions, footer_text, created_at
  ) VALUES (
    v_company_a, v_lead_a1, v_survey_a1, v_calc_a1,
    'residential', '5 kW Home Rooftop', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_exec_a,
    5.50, '10x 550W Mono PERC', '5kW On-Grid Inverter',
    660.00, 7920.00,
    '{"warranty":"Pan-India installation and 25-year warranty"}'::jsonb,
    '[{"label":"Advance","percentage":50}]'::jsonb,
    'Standard customer scope.', 'Subject to net metering.', 'Thank you.',
    '2000-01-01T00:00:00Z'::timestamptz
  ) RETURNING id INTO v_quote_main;

  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_main AND created_at > '2020-01-01'::timestamptz;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: created_at spoofing was not overridden'; END IF;

  -- D. Empty quotation cannot enter in_review, approved, or sent
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'in_review' WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Empty quotations' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for empty in_review (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Empty quotation entered in_review'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Empty quotations' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for empty approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Empty quotation approved directly'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);

  -- Product eligibility: unavailable, commercial product on residential, sales_exec price/tax override
  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (company_id, quotation_id, company_product_id, product_name)
    VALUES (v_company_a, v_quote_main, v_prod_unavail, 'Out-of-Stock Panel');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Unavailable company products' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for unavailable product (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Unavailable product allowed'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (company_id, quotation_id, company_product_id, product_name, unit_selling_price_inr, line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr)
    VALUES (v_company_a, v_quote_main, v_prod_comm_id, '100kW HT Inverter', 250000, 250000, 18, 45000, 295000);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('not compatible with quotation segment' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for segment mismatch (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Wrong-segment product allowed'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (company_id, quotation_id, company_product_id, product_name, unit_selling_price_inr, line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr)
    VALUES (v_company_a, v_quote_main, v_prod_res_id, '550W Mono PERC Panel', 17000, 17000, 12, 2040, 19040);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('override catalogue unit pricing' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for exec price override (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: sales_executive overrode catalogue price'; END IF;

  -- D. Discount inconsistency rejected (discount_pct = 0 with discount_amount_inr = 100)
  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (
      company_id, quotation_id, item_source, product_name,
      quantity, unit_selling_price_inr, discount_pct, discount_amount_inr,
      line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr
    ) VALUES (
      v_company_a, v_quote_main, 'custom', 'Custom Bracket',
      1, 1000, 0, 100, 900, 18, 162, 1062
    );
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('quotation_line_items_discount_amt_consistency_chk' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong check constraint for discount consistency (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Contradictory discount_pct vs discount_amount_inr accepted'; END IF;

  -- D. Valid percentage discount rounding check (qty=3, price=100.33, disc=7.5% -> gross=300.99, disc=22.57, sub=278.42, tax 18%=50.12, total=328.54)
  INSERT INTO public.quotation_custom_charges (
    company_id, quotation_id, charge_category, name,
    quantity, unit_price_inr, discount_pct, discount_amount_inr,
    subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr
  ) VALUES (
    v_company_a, v_quote_main, 'installation', 'Mounting & Wiring',
    3, 100.33, 7.5, 22.57, 278.42, 18, 50.12, 328.54
  ) RETURNING id INTO v_charge_id;

  -- Add valid catalogue product line item (10 x 18000, 10% disc -> gross 180000, disc 18000, sub 162000, 12% tax 19440, total 181440)
  INSERT INTO public.quotation_line_items (
    company_id, quotation_id, company_product_id, product_name,
    quantity, unit_selling_price_inr, discount_pct, discount_amount_inr,
    line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr
  ) VALUES (
    v_company_a, v_quote_main, v_prod_res_id, '550W Mono PERC Panel',
    10, 18000, 10, 18000, 162000, 12, 19440, 181440
  ) RETURNING id INTO v_line_item_id;

  -- D. Manager attempting price below min_selling_price_inr rejected (v_prod_res min = 16000; 18000 with 15% = 15300 < 16000)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (
      company_id, quotation_id, company_product_id, product_name,
      quantity, unit_selling_price_inr, discount_pct, discount_amount_inr,
      line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr
    ) VALUES (
      v_company_a, v_quote_main, v_prod_res_id, '550W Mono PERC Panel',
      1, 18000, 15, 2700, 15300, 12, 1836, 17136
    );
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('below the configured minimum selling price' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for min selling price violation (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Manager priced product below min_selling_price_inr'; END IF;

  -- D. Tax split integrity: asymmetric CGST/SGST, intra-state IGST != 0, inter-state CGST/SGST != 0 rejected
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET
      subtotal_inr = 180300.99, discount_inr = 18022.57, taxable_amount_inr = 162278.42,
      tax_mode = 'intra_state_cgst_sgst', cgst_inr = 15000.00, sgst_inr = 4490.12, igst_inr = 0,
      total_tax_inr = 19490.12, grand_total_inr = 181768.54, advance_amount_inr = 181768.54, balance_amount_inr = 0
    WHERE id = v_quote_main;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('quotations_tax_split_consistency_chk' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong constraint for asymmetric CGST/SGST (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Asymmetric CGST/SGST accepted'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.quotations SET
      subtotal_inr = 180300.99, discount_inr = 18022.57, taxable_amount_inr = 162278.42,
      tax_mode = 'intra_state_cgst_sgst', cgst_inr = 9740.06, sgst_inr = 9740.06, igst_inr = 10.00,
      total_tax_inr = 19490.12, grand_total_inr = 181768.54, advance_amount_inr = 181768.54, balance_amount_inr = 0
    WHERE id = v_quote_main;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('quotations_tax_split_consistency_chk' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong constraint for intra-state IGST (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Intra-state non-zero IGST accepted'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.quotations SET
      subtotal_inr = 180300.99, discount_inr = 18022.57, taxable_amount_inr = 162278.42,
      tax_mode = 'inter_state_igst', cgst_inr = 9745.06, sgst_inr = 9745.06, igst_inr = 0,
      total_tax_inr = 19490.12, grand_total_inr = 181768.54, advance_amount_inr = 181768.54, balance_amount_inr = 0
    WHERE id = v_quote_main;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('quotations_tax_split_consistency_chk' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong constraint for inter-state CGST/SGST (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Inter-state non-zero CGST/SGST accepted'; END IF;

  -- D. Header mismatch with line items + custom charges rejected on submission
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET
      subtotal_inr = 180000.00, discount_inr = 18000.00, taxable_amount_inr = 162000.00,
      cgst_inr = 9720.00, sgst_inr = 9720.00, igst_inr = 0,
      total_tax_inr = 19440.00, grand_total_inr = 181440.00, advance_amount_inr = 181440.00, balance_amount_inr = 0,
      status = 'in_review'
    WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('do not reconcile with line items and custom charges' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for header mismatch (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Header missing custom charge passed reconciliation'; END IF;

  -- Valid reconciled update + draft -> in_review
  UPDATE public.quotations SET
    subtotal_inr = 180300.99, discount_inr = 18022.57, taxable_amount_inr = 162278.42,
    cgst_inr = 9745.06, sgst_inr = 9745.06, igst_inr = 0,
    total_tax_inr = 19490.12, grand_total_inr = 181768.54, advance_amount_inr = 90884.27, balance_amount_inr = 90884.27,
    status = 'in_review'
  WHERE id = v_quote_main;

  -- E. Lifecycle locks & unauthorized actor tests
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET approved_at = now() WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Lifecycle audit, rejection, and conversion fields cannot be modified directly' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for forged approved_at (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Forged approved_at while status unchanged'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Only owners, company admins, or sales managers can approve quotations' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for exec approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: sales_executive approved quotation'; END IF;

  -- Return in_review -> draft clears submitted_for_review_*, then re-submit
  UPDATE public.quotations SET status = 'draft' WHERE id = v_quote_main;
  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_main AND submitted_for_review_at IS NULL AND submitted_for_review_by IS NULL;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: submitted_for_review_* not cleared on return to draft'; END IF;

  UPDATE public.quotations SET status = 'in_review' WHERE id = v_quote_main;

  -- Child line-item UPDATE and DELETE denied after quotation enters `in_review`
  v_failed := false;
  BEGIN
    UPDATE public.quotation_line_items SET display_order = 2 WHERE id = v_line_item_id;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('cannot be modified after quotation status leaves draft' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for post-draft line item update (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Child line item updated while quotation is in_review'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.quotation_line_items WHERE id = v_line_item_id;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('cannot be modified after quotation status leaves draft' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for post-draft line item delete (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Child line item deleted while quotation is in_review'; END IF;

  -- Approve via sales_manager (`in_review -> approved`)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_main;

  -- Child custom-charge UPDATE and DELETE denied after quotation enters `approved`
  v_failed := false;
  BEGIN
    UPDATE public.quotation_custom_charges SET display_order = 3 WHERE id = v_charge_id;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('cannot be modified after quotation status leaves draft' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for approved custom charge update (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Child custom charge updated while quotation is approved'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.quotation_custom_charges WHERE id = v_charge_id;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('cannot be modified after quotation status leaves draft' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for approved custom charge delete (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Child custom charge deleted while quotation is approved'; END IF;

  -- Locked quotation issue_date mutation rejected while status remains approved
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET issue_date = '2020-01-01'::date WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Locked quotation fields cannot be modified once status leaves draft' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for locked issue_date update (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: issue_date was modified on approved quotation'; END IF;

  -- --------------------------------------------------------------------------
  -- M-1 Transition Product Revalidation Tests & Custom-Charge-Only Draft
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);
  INSERT INTO public.quotations (
    company_id, lead_id, segment, title, customer_name, company_legal_name, created_by
  ) VALUES (
    v_company_a, v_lead_a1, 'residential', 'M-1 Stale Product Test', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_exec_a
  ) RETURNING id INTO v_quote_m1;

  INSERT INTO public.quotation_line_items (
    company_id, quotation_id, company_product_id, product_name,
    quantity, unit_selling_price_inr, discount_pct, discount_amount_inr,
    line_subtotal_inr, tax_rate_pct, tax_amount_inr, line_total_inr
  ) VALUES (
    v_company_a, v_quote_m1, v_prod_stale_id, 'Stale Lifecycle Panel',
    2, 20000, 0, 0, 40000, 12, 4800, 44800
  );

  UPDATE public.quotations SET
    subtotal_inr = 40000, discount_inr = 0, taxable_amount_inr = 40000,
    cgst_inr = 2400, sgst_inr = 2400, igst_inr = 0, total_tax_inr = 4800,
    grand_total_inr = 44800, advance_amount_inr = 44800, balance_amount_inr = 0
  WHERE id = v_quote_m1;

  -- M-1.1: Make unavailable -> both sales_exec submission and manager direct approval blocked
  RESET ROLE;
  UPDATE public.company_products SET is_available = false WHERE id = v_prod_stale_id;
  SET LOCAL ROLE authenticated;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'in_review' WHERE id = v_quote_m1;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Unavailable company products' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (M-1): Wrong error for unavailable product submission (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (M-1): Unavailable product submitted to in_review'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_m1;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Unavailable company products' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (M-1): Wrong error for unavailable product approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (M-1): Manager approved unavailable product'; END IF;

  -- M-1.2: Archive product -> submission blocked
  RESET ROLE;
  UPDATE public.company_products SET is_available = true, is_archived = true WHERE id = v_prod_stale_id;
  SET LOCAL ROLE authenticated;
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_m1;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Archived company products' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (M-1): Wrong error for archived product approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (M-1): Archived product approved'; END IF;

  -- M-1.3: Incompatible segment -> submission blocked
  RESET ROLE;
  UPDATE public.company_products SET is_archived = false, segment_compatibility = 'commercial' WHERE id = v_prod_stale_id;
  SET LOCAL ROLE authenticated;
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_m1;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('not compatible with quotation segment' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (M-1): Wrong error for incompatible segment approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (M-1): Incompatible segment product approved'; END IF;

  -- M-1.4: Min selling price raised above draft item -> blocked
  RESET ROLE;
  UPDATE public.company_products SET segment_compatibility = 'residential', selling_price_inr = 22000, min_selling_price_inr = 21000 WHERE id = v_prod_stale_id;
  SET LOCAL ROLE authenticated;
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_m1;
  EXCEPTION WHEN check_violation THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('below the configured minimum selling price' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (M-1): Wrong error for min selling price approval (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (M-1): Product below new min_selling_price_inr approved'; END IF;

  -- M-1.5: Restore valid product -> in_review submission then approval succeeds
  RESET ROLE;
  UPDATE public.company_products SET selling_price_inr = 20000, min_selling_price_inr = 19000 WHERE id = v_prod_stale_id;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);
  UPDATE public.quotations SET status = 'in_review' WHERE id = v_quote_m1;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  UPDATE public.quotations SET status = 'approved' WHERE id = v_quote_m1;

  -- M-1.6: Custom-charge-only quotation remains valid
  INSERT INTO public.quotations (
    company_id, lead_id, segment, title, customer_name, company_legal_name, created_by
  ) VALUES (
    v_company_a, v_lead_a1, 'residential', 'Custom Service Quote', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_mgr_a
  ) RETURNING id INTO v_quote_custom;

  INSERT INTO public.quotation_custom_charges (
    company_id, quotation_id, charge_category, name,
    quantity, unit_price_inr, discount_pct, discount_amount_inr,
    subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr
  ) VALUES (
    v_company_a, v_quote_custom, 'net_metering', 'DISCOM Liaison Fee',
    1, 5000, 0, 0, 5000, 18, 900, 5900
  );

  UPDATE public.quotations SET
    subtotal_inr = 5000, discount_inr = 0, taxable_amount_inr = 5000,
    cgst_inr = 450, sgst_inr = 450, igst_inr = 0, total_tax_inr = 900,
    grand_total_inr = 5900, advance_amount_inr = 5900, balance_amount_inr = 0,
    status = 'approved'
  WHERE id = v_quote_custom;

  -- --------------------------------------------------------------------------
  -- B. Role Matrix & Confidential Banking Checks (All 9 Roles)
  -- --------------------------------------------------------------------------
  -- Owner attaches confidential banking instructions while v_quote_main is `approved`
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  INSERT INTO public.quotation_payment_instructions (
    quotation_id, company_id, bank_account_holder_name, bank_name, bank_account_number, bank_ifsc_code, bank_branch, created_by
  ) VALUES (
    v_quote_main, v_company_a, 'Alpha Solar Pvt Ltd', 'HDFC Bank', '123456789012', 'HDFC0001234', 'Pune FC Road', v_owner_a
  );

  -- 1. owner: full read + banking read (v_owner_a holds 'owner' via workspace creation)
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count < 3 THEN RAISE EXCEPTION 'FAIL: owner missing quotation read access'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: owner cannot read payment instructions'; END IF;

  -- 2. company_admin: full read + banking read
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count < 3 THEN RAISE EXCEPTION 'FAIL: company_admin missing quotation read access'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: company_admin cannot read payment instructions'; END IF;

  -- 3. sales_manager: quotation read_all, NO banking read/write
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count < 3 THEN RAISE EXCEPTION 'FAIL: sales_manager missing quotation read_all'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: sales_manager read confidential payment instructions'; END IF;

  -- 4. sales_executive (v_exec2_a): cannot see v_exec_a's quotations; creates unassigned commercial quote without survey
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec2_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_main;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Unassigned sales_executive read another executive quotation'; END IF;

  INSERT INTO public.quotations (
    company_id, lead_id, segment, title, customer_name, company_legal_name, created_by
  ) VALUES (
    v_company_a, v_lead_a2, 'commercial', 'No-Survey Lead Quote', 'Meera Deshmukh', 'Alpha Solar Pvt Ltd', v_exec2_a
  ) RETURNING id INTO v_quote_hidden_pm;

  -- 5. operations: quotation read_all, NO quotation write, NO banking read
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count < 3 THEN RAISE EXCEPTION 'FAIL: operations missing quotation read_all'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: operations read confidential payment instructions'; END IF;
  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_a, 'residential', 'Ops Draft', 'Test User', 'Alpha Solar Pvt Ltd', v_ops_a);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: operations inserted quotation'; END IF;

  -- 6. finance: quotation read_all + banking read/write, NO quotation write or revision creation
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count < 3 THEN RAISE EXCEPTION 'FAIL: finance missing quotation read_all'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: finance cannot read confidential payment instructions'; END IF;
  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_a, 'residential', 'Fin Draft', 'Test User', 'Alpha Solar Pvt Ltd', v_fin_a);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: finance inserted quotation'; END IF;
  v_failed := false;
  BEGIN
    PERFORM public.create_quotation_revision(v_company_a, v_quote_main, 'Finance unauthorized revision');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('does not permit creating quotation revisions' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for finance revision (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: finance created quotation revision'; END IF;

  -- 7. project_manager: survey/lead-linked read_assigned ONLY, NO unassigned/no-survey quote visibility, NO banking read
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_pm_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_main;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: project_manager missing survey-linked quotation read'; END IF;
  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_hidden_pm;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: project_manager read unassigned quotation linked to lead without survey'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE quotation_id = v_quote_main;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: project_manager read confidential payment instructions'; END IF;

  -- 8. surveyor & 9. service: ZERO access across quotations, counters, banking
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_surv_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: surveyor read quotations'; END IF;
  SELECT count(*) INTO v_count FROM public.company_quotation_counters WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: surveyor read quotation counters'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_serv_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: service read quotations'; END IF;

  -- --------------------------------------------------------------------------
  -- E. Remaining Lifecycle Transitions (`sent`, `accepted`, `converted`, `rejected`, `expired`)
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);
  UPDATE public.quotations SET status = 'sent' WHERE id = v_quote_main;

  -- LOW-2: Payment instructions cannot be modified once quotation leaves `approved` (`sent`)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    UPDATE public.quotation_payment_instructions SET bank_branch = 'Tampered Branch' WHERE quotation_id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('only be attached or updated while a quotation is in approved status' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL (LOW-2): Wrong error for post-sent payment instruction update (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (LOW-2): Payment instructions modified after quotation sent'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_mgr_a::text, 'role', 'authenticated')::text, true);

  -- Invalid terminal jump rejected (`sent -> converted` skipping accepted)
  v_failed := false;
  BEGIN
    UPDATE public.quotations SET status = 'converted' WHERE id = v_quote_main;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Sent quotations can only move to accepted, rejected, or expired' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for sent -> converted jump (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Sent quotation jumped straight to converted'; END IF;

  UPDATE public.quotations SET status = 'accepted' WHERE id = v_quote_main;
  UPDATE public.quotations SET status = 'converted', converted_project_id = 'cccccccc-1111-4111-8111-111111111111' WHERE id = v_quote_main;

  -- Separate quote: approved -> expired; and sent -> rejected (with issue_date spoofing overridden server-side)
  INSERT INTO public.quotations (company_id, lead_id, segment, title, customer_name, company_legal_name, created_by)
  VALUES (v_company_a, v_lead_a1, 'residential', 'Expiry Quote', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_mgr_a)
  RETURNING id INTO v_quote_exp;
  INSERT INTO public.quotation_custom_charges (company_id, quotation_id, charge_category, name, quantity, unit_price_inr, subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr)
  VALUES (v_company_a, v_quote_exp, 'installation', 'Site Survey', 1, 1000, 1000, 18, 180, 1180);
  UPDATE public.quotations SET subtotal_inr = 1000, taxable_amount_inr = 1000, cgst_inr = 90, sgst_inr = 90, total_tax_inr = 180, grand_total_inr = 1180, advance_amount_inr = 1180, status = 'approved' WHERE id = v_quote_exp;
  UPDATE public.quotations SET status = 'expired' WHERE id = v_quote_exp;

  INSERT INTO public.quotations (company_id, lead_id, segment, title, customer_name, company_legal_name, created_by)
  VALUES (v_company_a, v_lead_a1, 'residential', 'Reject Quote', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_mgr_a)
  RETURNING id INTO v_quote_rej;
  INSERT INTO public.quotation_custom_charges (company_id, quotation_id, charge_category, name, quantity, unit_price_inr, subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr)
  VALUES (v_company_a, v_quote_rej, 'installation', 'Design Fee', 1, 2000, 2000, 18, 360, 2360);
  UPDATE public.quotations SET subtotal_inr = 2000, taxable_amount_inr = 2000, cgst_inr = 180, sgst_inr = 180, total_tax_inr = 360, grand_total_inr = 2360, advance_amount_inr = 2360, status = 'approved' WHERE id = v_quote_rej;
  UPDATE public.quotations SET status = 'sent', issue_date = '2020-01-01'::date WHERE id = v_quote_rej;
  SELECT count(*) INTO v_count FROM public.quotations WHERE id = v_quote_rej AND issue_date > '2020-01-01'::date;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: issue_date spoofing was not overridden on approved -> sent'; END IF;
  UPDATE public.quotations SET status = 'rejected', rejection_reason = 'Customer postponed project' WHERE id = v_quote_rej;

  -- --------------------------------------------------------------------------
  -- F. Revision Lineage, Draft R2 Delete/Re-Revise & L-2 Complete Snapshot Inspection
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_exec_a::text, 'role', 'authenticated')::text, true);

  v_failed := false;
  BEGIN
    UPDATE public.quotations SET is_latest_revision = false WHERE id = v_quote_m1;
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('latest-revision marker cannot be modified directly' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for direct is_latest_revision update (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Direct is_latest_revision flip succeeded'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, parent_quotation_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_a, v_quote_m1, 'residential', 'Direct Child', 'Ramesh Kulkarni', 'Alpha Solar Pvt Ltd', v_exec_a);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('only be created through the quotation revision workflow' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for direct parent_quotation_id insert (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Direct parent_quotation_id INSERT succeeded'; END IF;

  -- Revise v_quote_m1 (approved -> R2), delete draft R2, revise again
  v_r2_id := public.create_quotation_revision(v_company_a, v_quote_m1, 'First revision');
  DELETE FROM public.quotations WHERE id = v_r2_id;
  v_r2_again_id := public.create_quotation_revision(v_company_a, v_quote_m1, 'Revision after draft R2 deleted');
  IF v_r2_again_id IS NULL THEN RAISE EXCEPTION 'FAIL: Subsequent revision after deleting draft R2 failed'; END IF;

  -- Revise v_quote_main? Note `converted` is terminal and CANNOT be revised!
  v_failed := false;
  BEGIN
    PERFORM public.create_quotation_revision(v_company_a, v_quote_main, 'Invalid converted revision');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Only approved, sent, rejected, or expired quotations can be revised' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for converted revision attempt (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Converted quotation allowed revision'; END IF;

  -- Verify complete snapshot metadata & absence of banking/costs on archived v_quote_m1 (L-2)
  SELECT * INTO v_src_row FROM public.quotations WHERE id = v_quote_m1;
  SELECT quotation_snapshot, line_items_snapshot, charges_snapshot, assumptions_snapshot
  INTO v_rev_snap, v_rev_items, v_rev_charges, v_rev_assump
  FROM public.quotation_revisions
  WHERE company_id = v_company_a AND quotation_id = v_quote_m1 AND revision_number = 1;

  IF (v_rev_snap->>'created_by')::uuid IS DISTINCT FROM v_src_row.created_by
     OR (v_rev_snap->>'created_at')::timestamptz IS DISTINCT FROM v_src_row.created_at
     OR (v_rev_snap->>'submitted_for_review_by')::uuid IS DISTINCT FROM v_src_row.submitted_for_review_by
     OR (v_rev_snap->>'submitted_for_review_at')::timestamptz IS DISTINCT FROM v_src_row.submitted_for_review_at
     OR v_rev_snap->>'submitted_for_review_at' IS NULL
     OR (v_rev_snap->>'lead_id')::uuid IS DISTINCT FROM v_src_row.lead_id THEN
    RAISE EXCEPTION 'FAIL (L-2): Revision snapshot missing source submitted_for_review_*, created_by, created_at, or lead_id metadata';
  END IF;

  IF (v_rev_snap::text || v_rev_items::text || v_rev_charges::text || v_rev_assump::text) ~ '123456789012|HDFC0001234|12500|Confidential vendor quote' THEN
    RAISE EXCEPTION 'FAIL: Confidential bank or purchase cost leaked into revision snapshot';
  END IF;

  -- --------------------------------------------------------------------------
  -- A. Tenant Isolation Tests (Company B adversary vs Company A)
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);

  SELECT count(*) INTO v_count FROM public.quotations WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on quotations'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_line_items WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on quotation_line_items'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_custom_charges WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on quotation_custom_charges'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_revisions WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on quotation_revisions'; END IF;
  SELECT count(*) INTO v_count FROM public.quotation_payment_instructions WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on quotation_payment_instructions'; END IF;
  SELECT count(*) INTO v_count FROM public.company_quotation_counters WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant SELECT on company_quotation_counters'; END IF;

  -- Cross-company reference injection into Company B quotation (lead_id, site_survey_id, solar_calculation_id)
  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, lead_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_b, v_lead_a1, 'residential', 'Cross-Tenant Lead', 'X', 'Beta Solar Pvt Ltd', v_owner_b);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Linked lead does not belong to this company' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for cross-tenant lead_id (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant lead_id accepted'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, site_survey_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_b, v_survey_a1, 'residential', 'Cross-Tenant Survey', 'X', 'Beta Solar Pvt Ltd', v_owner_b);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Linked site survey does not belong to this company' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for cross-tenant site_survey_id (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant site_survey_id accepted'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotations (company_id, solar_calculation_id, segment, title, customer_name, company_legal_name, created_by)
    VALUES (v_company_b, v_calc_a1, 'residential', 'Cross-Tenant Calc', 'X', 'Beta Solar Pvt Ltd', v_owner_b);
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Linked solar calculation does not belong to this company' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for cross-tenant solar_calculation_id (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant solar_calculation_id accepted'; END IF;

  INSERT INTO public.quotations (company_id, segment, title, customer_name, company_legal_name, created_by)
  VALUES (v_company_b, 'residential', 'Company B Own Quote', 'Customer B', 'Beta Solar Pvt Ltd', v_owner_b)
  RETURNING id INTO v_quote_b;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_line_items (company_id, quotation_id, company_product_id, product_name)
    VALUES (v_company_b, v_quote_b, v_prod_res_id, 'Cross-Tenant Product');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('Linked product does not belong to this company' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for cross-tenant company_product_id (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant company_product_id accepted'; END IF;

  -- Target draft `v_r2_again_id` so trigger permits draft check and RLS `WITH CHECK` rejects cross-tenant INSERT (42501)
  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_custom_charges (company_id, quotation_id, name)
    VALUES (v_company_a, v_r2_again_id, 'Cross-Tenant Charge');
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant custom charge write succeeded'; END IF;

  -- Cross-tenant UPDATE / DELETE against Company A quotations & custom charges (zero rows affected / denied)
  UPDATE public.quotations SET title = 'Hijacked Title' WHERE id = v_r2_again_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant UPDATE modified Company A quotation'; END IF;

  DELETE FROM public.quotations WHERE id = v_r2_again_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant DELETE removed Company A quotation'; END IF;

  UPDATE public.quotation_custom_charges SET name = 'Hijacked Charge' WHERE id = v_charge_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant UPDATE modified Company A custom charge'; END IF;

  DELETE FROM public.quotation_custom_charges WHERE id = v_charge_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant DELETE removed Company A custom charge'; END IF;

  v_failed := false;
  BEGIN
    PERFORM public.create_quotation_revision(v_company_a, v_quote_m1, 'Cross-tenant revision attempt');
  EXCEPTION WHEN raise_exception THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE, v_sqlerrm = MESSAGE_TEXT;
    IF POSITION('not found in your active workspace or permission was denied' IN v_sqlerrm) = 0 THEN
      RAISE EXCEPTION 'FAIL: Wrong error for cross-tenant revision (%): %', v_sqlstate, v_sqlerrm;
    END IF;
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant create_quotation_revision succeeded'; END IF;

  v_failed := false;
  BEGIN
    INSERT INTO public.quotation_payment_instructions (quotation_id, company_id, bank_account_holder_name, bank_name, bank_account_number, bank_ifsc_code, created_by)
    VALUES (v_quote_m1, v_company_a, 'Adversary', 'Bank', '99999999', 'HDFC0001234', v_owner_b);
  EXCEPTION WHEN insufficient_privilege THEN
    v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-tenant payment instruction write succeeded'; END IF;

  -- --------------------------------------------------------------------------
  -- C. ON DELETE RESTRICT & Product Archival Retention
  -- --------------------------------------------------------------------------
  RESET ROLE;

  v_failed := false;
  BEGIN
    DELETE FROM public.leads WHERE id = v_lead_a1;
  EXCEPTION WHEN foreign_key_violation THEN v_failed := true; END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (HIGH-3): Linked lead deletion was not blocked'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.site_surveys WHERE id = v_survey_a1;
  EXCEPTION WHEN foreign_key_violation THEN v_failed := true; END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (HIGH-3): Linked site_survey deletion was not blocked'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.solar_calculations WHERE id = v_calc_a1;
  EXCEPTION WHEN foreign_key_violation THEN v_failed := true; END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (HIGH-3): Linked solar_calculation deletion was not blocked'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.company_products WHERE id = v_prod_res_id;
  EXCEPTION WHEN foreign_key_violation THEN v_failed := true; END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL (HIGH-3): Linked company_product deletion was not blocked'; END IF;

  -- Archiving historical referenced product succeeds while keeping historical quotes intact
  UPDATE public.company_products SET is_archived = true WHERE id = v_prod_res_id;
END $$;

ROLLBACK;

-- ============================================================================
-- MANUAL TWO-SESSION STAGING CONCURRENCY TEST PROCEDURE (NOT RUN IN SCRIPT)
-- ============================================================================
-- Run in two parallel `psql` sessions against a staging DB after deploying 0012:
--
-- Test 1 — Concurrent Quotation Number Allocation:
--   Session A: BEGIN; INSERT INTO public.quotations (...) VALUES (...);
--   Session B: BEGIN; INSERT INTO public.quotations (...) VALUES (...);
--     -> Session B blocks on `company_quotation_counters` row lock until Session A commits,
--        then receives sequence N+1 with zero duplicate `quotation_number`.
--
-- Test 2 — Concurrent Revision Requests Against Same Quotation:
--   Session A: BEGIN; SELECT public.create_quotation_revision(:cid, :qid, 'R2 A');
--   Session B: BEGIN; SELECT public.create_quotation_revision(:cid, :qid, 'R2 B');
--   Session A: COMMIT;
--     -> Session B wakes up after `FOR UPDATE`, sees `is_latest_revision = false`,
--        and fails loudly: 'Only the latest revision of a quotation can be revised.'
--
-- Test 3 — Concurrent Product Archival vs Draft Quotation Submission (M-1):
--   Session A (exec): BEGIN; UPDATE public.quotations SET status = 'in_review' WHERE id = :draft_qid;
--   Session B (ops):  BEGIN; UPDATE public.company_products SET is_archived = true WHERE id = :pid;
--     -> Lock serialization (`FOR SHARE` in guard_quotation_write) prevents an
--        in-flight archive and in-flight submission from committing inconsistent state.
--
-- Test 4A — Child INSERT (Product-Linked & Custom) vs Parent Transition (HIGH-1):
--   Session A (mgr):  BEGIN; UPDATE public.quotations SET status = 'approved' WHERE id = :draft_qid;
--   Session B (exec): BEGIN; INSERT INTO public.quotation_line_items (...) VALUES (..., :draft_qid, ...);
--                     -- Repeat with item_source = 'custom' and with public.quotation_custom_charges
--     -> Session A holds `FOR UPDATE` on `:draft_qid`. Session B's `guard_quotation_child_write()`
--        blocks on `SELECT ... FROM public.quotations ... FOR SHARE`. After Session A commits,
--        Session B wakes up via EvalPlanQual, sees `status = 'approved'`, and fails cleanly (P0001).
--
-- Test 4B — Parent Transition vs Concurrent Child UPDATE / DELETE (Product-Linked & Custom) (HIGH-1):
--   Order 1 (Child holds FOR SHARE first):
--     Session A (exec): BEGIN; UPDATE public.quotation_line_items SET quantity = 2 WHERE id = :item_id;
--                       (or DELETE FROM public.quotation_line_items / quotation_custom_charges)
--     Session B (mgr):  BEGIN; UPDATE public.quotations SET status = 'approved' WHERE id = :draft_qid;
--     -> Session A holds `FOR SHARE` on `:draft_qid`. Session B blocks in `GetTupleForTrigger`
--        until Session A commits, then wakes up and computes fresh child SUMs & product checks.
--   Order 2 (Parent holds FOR UPDATE first):
--     Session A (mgr):  BEGIN; UPDATE public.quotations SET status = 'approved' WHERE id = :draft_qid;
--     Session B (exec): BEGIN; UPDATE/DELETE public.quotation_line_items (product-linked OR custom)
--                       / public.quotation_custom_charges WHERE id = :item_id;
--     -> Session A does NOT lock `quotation_line_items`, so it commits without deadlocking.
--        Session B calls `FOR SHARE NOWAIT` on `:draft_qid`, immediately receives retryable
--        SQLSTATE `55P03` (`lock_not_available`), ZERO `40P01` deadlocks.
--
-- Test 4C — Draft Parent Deletion (`ON DELETE CASCADE`) vs Child UPDATE / DELETE (MEDIUM-1):
--   Session A (owner): BEGIN; DELETE FROM public.quotations WHERE id = :draft_qid;
--   Session B (exec):  BEGIN; UPDATE/DELETE public.quotation_line_items (product & custom)
--                      / public.quotation_custom_charges WHERE id = :item_id;
--     -> Session A holds `LockTupleExclusive` on `:draft_qid`. Session B immediately fails with
--        retryable `55P03` (`lock_not_available`), releasing its child tuple lock so Session A's
--        `ON DELETE CASCADE` (`NOT FOUND` -> `RETURN OLD`) completes with zero `40P01` deadlock.
--
-- Test 5 — Payment Instructions INSERT / UPDATE / DELETE vs `approved -> sent/expired` (LOW-2):
--   Session A (mgr): BEGIN; UPDATE public.quotations SET status = 'sent' WHERE id = :approved_qid;
--   Session B (fin):
--     - INSERT INTO public.quotation_payment_instructions (...): blocks on parent `FOR SHARE`,
--       wakes up via EvalPlanQual, sees `status = 'sent'`, and fails (P0001).
--     - UPDATE/DELETE existing `quotation_payment_instructions`: hits `FOR SHARE NOWAIT`,
--       immediately returns retryable `55P03` (`lock_not_available`) with zero deadlock.
-- ============================================================================
