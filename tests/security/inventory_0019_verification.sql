-- ============================================================================
-- SWAFFY SOLAR OS — STAGING DATABASE SECURITY & ACCOUNTING VERIFICATION SCRIPT
-- Migrations:
--   - 20261212000019_inventory_stock_operations_foundation.sql
--   - 20261212000020_inventory_stock_operations_remediation.sql
-- ============================================================================
--
-- SAFETY NOTICE:
-- This script runs inside BEGIN ... ROLLBACK and creates synthetic auth.users
-- and company workspaces ONLY when explicitly confirmed for a staging database:
--
--   SET swaffy.confirm_staging_test = 'true';
--
-- EXECUTION CONTEXT NOTES:
--   - Blocks marked [AUTH ROLE: authenticated] run with SET LOCAL ROLE authenticated
--     and request.jwt.claims set to real synthetic member UUIDs to exercise RLS & RPCs.
--   - Blocks marked [PRIVILEGED FIXTURE / TRIGGER CHECK] run after RESET ROLE to seed
--     reserved/damaged states or test direct DEFERRABLE INITIALLY DEFERRED triggers via
--     SET CONSTRAINTS ALL IMMEDIATE; (because authenticated cannot directly INSERT
--     into ledger tables).
--   - True multi-session concurrency (M-02 cold-start races & concurrent retries)
--     cannot run in a single sequential transaction; see Section 9 at the bottom.
-- ============================================================================

DO $$
BEGIN
  IF COALESCE(current_setting('swaffy.confirm_staging_test', true), '') <> 'true' THEN
    RAISE EXCEPTION
      'Refusing to execute verification script without SET swaffy.confirm_staging_test = ''true''.';
  END IF;
END;
$$;

BEGIN;

DO $$
DECLARE
  v_owner_a uuid := pg_catalog.gen_random_uuid();
  v_admin_a uuid := pg_catalog.gen_random_uuid();
  v_fin_a   uuid := pg_catalog.gen_random_uuid();
  v_ops_a   uuid := pg_catalog.gen_random_uuid();
  v_pm_a    uuid := pg_catalog.gen_random_uuid();
  v_sales_a uuid := pg_catalog.gen_random_uuid();
  v_owner_b uuid := pg_catalog.gen_random_uuid();

  v_company_a uuid;
  v_company_b uuid;
  v_wh_a_def uuid;
  v_wh_a_site uuid;
  v_wh_a_temp uuid;
  v_wh_b_def uuid;

  v_prod_non_serial uuid;
  v_prod_serial uuid;
  v_prod_serial_archive uuid;
  v_prod_reserved uuid;
  v_prod_prior_mov uuid;
  v_prod_archived uuid;
  v_prod_b uuid;

  v_token_1 uuid := pg_catalog.gen_random_uuid();
  v_token_2 uuid := pg_catalog.gen_random_uuid();
  v_token_3 uuid := pg_catalog.gen_random_uuid();
  v_token_4 uuid := pg_catalog.gen_random_uuid();
  v_token_5 uuid := pg_catalog.gen_random_uuid();
  v_token_replay_arch uuid := pg_catalog.gen_random_uuid();
  v_token_adj_serial uuid := pg_catalog.gen_random_uuid();
  v_token_out_serial uuid := pg_catalog.gen_random_uuid();

  v_res jsonb;
  v_res_replay jsonb;
  v_count integer;
  v_mov_count_before integer;
  v_mov_count_after integer;
  v_val_count_before integer;
  v_val_count_after integer;
  v_sqlstate text;
  v_failed boolean;
  v_bal record;
  v_val record;
  v_serial_id uuid;
  v_mov_tmp uuid;
BEGIN
  -- --------------------------------------------------------------------------
  -- 1. Seed synthetic users, companies, warehouses & products
  -- --------------------------------------------------------------------------
  INSERT INTO auth.users (id, email, raw_user_meta_data, aud, role, created_at, updated_at)
  VALUES
    (v_owner_a, 'v0019-owner-a@example.com', '{"full_name":"Owner A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_admin_a, 'v0019-admin-a@example.com', '{"full_name":"Admin A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_fin_a,   'v0019-fin-a@example.com',   '{"full_name":"Finance A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_ops_a,   'v0019-ops-a@example.com',   '{"full_name":"Ops A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_pm_a,    'v0019-pm-a@example.com',    '{"full_name":"PM A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_sales_a, 'v0019-sales-a@example.com', '{"full_name":"Sales A"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_owner_b, 'v0019-owner-b@example.com', '{"full_name":"Owner B"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now());

  -- [AUTH ROLE: authenticated] Create isolated tenant workspaces A & B
  SET LOCAL ROLE authenticated;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_company_a := public.create_company_workspace('Verify Stock Ops A', 'both', 'verify-stock-ops-a', '#0F766E');

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  v_company_b := public.create_company_workspace('Verify Stock Ops B', 'both', 'verify-stock-ops-b', '#1E3A8A');

  RESET ROLE;

  INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
  VALUES
    (v_company_a, v_admin_a, 'company_admin', 'active', pg_catalog.now()),
    (v_company_a, v_fin_a,   'finance',       'active', pg_catalog.now()),
    (v_company_a, v_ops_a,   'operations',    'active', pg_catalog.now()),
    (v_company_a, v_pm_a,    'project_manager', 'active', pg_catalog.now()),
    (v_company_a, v_sales_a, 'sales_executive', 'active', pg_catalog.now());

  SELECT id INTO v_wh_a_def FROM public.warehouses WHERE company_id = v_company_a AND is_default = true;
  SELECT id INTO v_wh_b_def FROM public.warehouses WHERE company_id = v_company_b AND is_default = true;

  INSERT INTO public.warehouses (company_id, name, code, warehouse_type, is_default, is_active, created_by)
  VALUES (v_company_a, 'Site Store 1', 'SITE1', 'site', false, true, v_owner_a)
  RETURNING id INTO v_wh_a_site;

  INSERT INTO public.warehouses (company_id, name, code, warehouse_type, is_default, is_active, created_by)
  VALUES (v_company_a, 'Temp Deact Store', 'TEMP1', 'site', false, true, v_owner_a)
  RETURNING id INTO v_wh_a_temp;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, '6mm DC Cable', 'dc_cable', false, v_owner_a)
  RETURNING id INTO v_prod_non_serial;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, '5kW Hybrid Inverter', 'hybrid_inverter', true, v_owner_a)
  RETURNING id INTO v_prod_serial;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, 'Archivable Serial Panel', 'solar_panel', true, v_owner_a)
  RETURNING id INTO v_prod_serial_archive;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, 'Reserved Balance MC4', 'solar_accessory', false, v_owner_a)
  RETURNING id INTO v_prod_reserved;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, 'Prior Movement Clamp', 'installation_material', false, v_owner_a)
  RETURNING id INTO v_prod_prior_mov;

  INSERT INTO public.company_products (id, company_id, name, category, is_archived, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, 'Legacy Archived Panel', 'solar_panel', true, v_owner_a)
  RETURNING id INTO v_prod_archived;

  INSERT INTO public.company_products (id, company_id, name, category, is_serial_tracked, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_b, 'Company B Inverter', 'hybrid_inverter', true, v_owner_b)
  RETURNING id INTO v_prod_b;

  -- Seed Company B serial for cross-tenant serial checks
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  PERFORM public.record_opening_stock_atomic(
    v_company_b, v_wh_b_def, v_prod_b, 1, 52000.00, ARRAY['B-SER-001'], 'Company B opening', NULL
  );
  RESET ROLE;

  -- --------------------------------------------------------------------------
  -- 2. Reorder-level boundaries, zero-balance creation, no valuation/movement impact
  --    [AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  SELECT COUNT(*) INTO v_mov_count_before FROM public.inventory_movements WHERE company_id = v_company_a;
  SELECT COUNT(*) INTO v_val_count_before FROM public.inventory_balances WHERE company_id = v_company_a;

  -- 3-decimal value
  v_res := public.set_inventory_reorder_level_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 25.375, 'Minimum site cable threshold', v_token_1
  );
  IF (v_res->>'changed')::boolean IS NOT TRUE OR (v_res->>'newReorderLevel')::numeric <> 25.375 THEN
    RAISE EXCEPTION 'FAIL: Reorder level 3-decimal update did not persist expected value.';
  END IF;

  -- Idempotent replay on reorder level
  v_res_replay := public.set_inventory_reorder_level_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 25.375, 'Minimum site cable threshold', v_token_1
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS NOT TRUE OR v_res_replay->>'auditLogId' <> v_res->>'auditLogId' THEN
    RAISE EXCEPTION 'FAIL: Reorder level idempotent replay failed.';
  END IF;

  -- Boundary: reorder_level = 0
  v_res := public.set_inventory_reorder_level_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 0, 'Temporarily zero threshold', pg_catalog.gen_random_uuid()
  );
  IF (v_res->>'newReorderLevel')::numeric <> 0 THEN
    RAISE EXCEPTION 'FAIL: Reorder level 0 rejected or wrong.';
  END IF;

  -- Boundary: reorder_level = NULL
  v_res := public.set_inventory_reorder_level_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, NULL, 'Disable reorder alert', pg_catalog.gen_random_uuid()
  );
  IF v_res->>'newReorderLevel' IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: Reorder level NULL clearing failed.';
  END IF;

  -- Reject 4th decimal and negative reorder levels
  BEGIN
    PERFORM public.set_inventory_reorder_level_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, 12.3456, 'Bad precision');
    RAISE EXCEPTION 'FAIL: 4-decimal reorder level accepted.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.set_inventory_reorder_level_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, -1, 'Negative');
    RAISE EXCEPTION 'FAIL: Negative reorder level accepted.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Confirm zero movements and zero valuation rows created by reorder changes
  SELECT COUNT(*) INTO v_mov_count_after FROM public.inventory_movements WHERE company_id = v_company_a;
  IF v_mov_count_after <> v_mov_count_before THEN
    RAISE EXCEPTION 'FAIL: Reorder level change created stock movement.';
  END IF;
  RESET ROLE;

  SELECT COUNT(*) INTO v_val_count_after FROM public.inventory_valuations WHERE company_id = v_company_a;
  IF v_val_count_after <> 0 THEN
    RAISE EXCEPTION 'FAIL: Reorder level change created valuation row.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 3. Role Boundaries: Operations denied financial RPCs; Finance denied product spec/serial toggle
  --    [AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  BEGIN
    PERFORM public.record_opening_stock_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, 100, 50.00);
    RAISE EXCEPTION 'FAIL: Operations user was allowed to record opening stock.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.record_stock_adjustment_in_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, 5, 50.00, 'Audit', 'Found spool in rack');
    RAISE EXCEPTION 'FAIL: Operations user was allowed positive adjustment.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, 1, 'Shrinkage', 'Missing cable spool');
    RAISE EXCEPTION 'FAIL: Operations user was allowed negative adjustment.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);
  BEGIN
    UPDATE public.company_products SET is_serial_tracked = true WHERE id = v_prod_non_serial;
    RAISE EXCEPTION 'FAIL: Finance user mutated is_serial_tracked.';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE '%Only company admins or operations%' THEN RAISE; END IF;
  END;

  -- --------------------------------------------------------------------------
  -- 4. Opening Stock, WAC, Prior-Movement Rejection & Last-Unit Residual Clearing
  --    [AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  v_res := public.record_opening_stock_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 2.000, 100.0000, NULL, 'Initial cable stock', 'Opening verified', v_token_2
  );
  IF (v_res->>'usableValueAfterInr')::numeric <> 200.00 THEN
    RAISE EXCEPTION 'FAIL: Opening stock valuation mismatch.';
  END IF;

  -- Replay modified quantity with same token -> 23505
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_def, v_prod_non_serial, 3.000, 100.0000, NULL, 'Initial cable stock', 'Opening verified', v_token_2
    );
    RAISE EXCEPTION 'FAIL: Modified opening stock replay should fail 23505.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Same token used for different action -> 23505
  BEGIN
    PERFORM public.record_stock_adjustment_in_atomic(
      v_company_a, v_wh_a_def, v_prod_non_serial, 2.000, 100.0000, 'Initial cable stock', 'Opening verified', NULL, v_token_2
    );
    RAISE EXCEPTION 'FAIL: Token reuse across actions should fail 23505.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Same token used by a different actor -> 23505 (not leaking payload)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_def, v_prod_non_serial, 2.000, 100.0000, NULL, 'Initial cable stock', 'Opening verified', v_token_2
    );
    RAISE EXCEPTION 'FAIL: Different actor replaying token should fail 23505.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);

  -- Duplicate opening stock rejected
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_def, v_prod_non_serial, 5.000, 100.0000, NULL, 'Second attempt', NULL, pg_catalog.gen_random_uuid()
    );
    RAISE EXCEPTION 'FAIL: Duplicate opening stock was permitted.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Opening stock rejected even when on_hand = 0 after prior stock_adjustment_in + stock_adjustment_out
  PERFORM public.record_stock_adjustment_in_atomic(
    v_company_a, v_wh_a_def, v_prod_prior_mov, 4.000, 25.00, 'Receipt variance', 'Prior positive adjustment'
  );
  PERFORM public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_def, v_prod_prior_mov, 4.000, 'Clearance', 'Brought back down to zero'
  );
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_def, v_prod_prior_mov, 10.000, 25.00, NULL, 'Late opening stock', NULL
    );
    RAISE EXCEPTION 'FAIL: Opening stock permitted after prior movements returned balance to zero.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Positive adjustment WAC + negative adjustment write-off + last-unit residual clearing
  PERFORM public.record_stock_adjustment_in_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 1.000, 10.0000, 'Surplus count', 'Found spare 1 meter spool', NULL, v_token_3
  );
  PERFORM public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 2.000, 'Cycle count variance', 'Physical count 1m short x2', NULL, v_token_4
  );
  PERFORM public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_def, v_prod_non_serial, 1.000, 'Cycle count variance', 'Cleared remaining 1m variance', NULL, v_token_5
  );
  RESET ROLE;

  SELECT * INTO v_bal FROM public.inventory_balances WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_non_serial;
  SELECT * INTO v_val FROM public.inventory_valuations WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_non_serial;
  IF v_bal.on_hand_qty <> 0 OR v_val.usable_value_inr <> 0 OR v_val.avg_unit_cost_inr <> 0 OR v_val.cumulative_writeoff_inr <> 210.00 THEN
    RAISE EXCEPTION 'FAIL: Last-unit residual clearing check failed.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 5. Reserved & Damaged Stock Protection on Negative Adjustments
  --    [PRIVILEGED FIXTURE + AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  INSERT INTO public.inventory_balances (company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty)
  VALUES (v_company_a, v_wh_a_def, v_prod_reserved, 5.000, 3.000, 4.000);
  INSERT INTO public.inventory_valuations (company_id, warehouse_id, company_product_id, usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr)
  VALUES (v_company_a, v_wh_a_def, v_prod_reserved, 500.00, 100.0000, 400.00);

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);

  -- Available unreserved = 5 - 3 = 2. Adjusting out 3 must fail!
  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(
      v_company_a, v_wh_a_def, v_prod_reserved, 3.000, 'Shrinkage', 'Attempting to consume reserved qty'
    );
    RAISE EXCEPTION 'FAIL: Negative adjustment consumed reserved stock.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Adjusting out 2 leaves reserved=3 and damaged=4 intact
  PERFORM public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_def, v_prod_reserved, 2.000, 'Shrinkage', 'Consume only unreserved usable stock'
  );

  -- Attempting to consume remaining 3 (reserved) or damaged 4 must fail!
  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(
      v_company_a, v_wh_a_def, v_prod_reserved, 1.000, 'Shrinkage', 'Attempting damaged or reserved qty'
    );
    RAISE EXCEPTION 'FAIL: Negative adjustment consumed damaged/reserved stock.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;
  RESET ROLE;

  SELECT * INTO v_bal FROM public.inventory_balances WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_reserved;
  IF v_bal.on_hand_qty <> 3.000 OR v_bal.reserved_qty <> 3.000 OR v_bal.damaged_qty <> 4.000 THEN
    RAISE EXCEPTION 'FAIL: Reserved/damaged invariants shifted unexpectedly.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 6. M-01 Idempotency Replay After Warehouse Deactivation & Product Archival
  --    + Serial Canonical Sorting & Change Detection
  --    [AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);

  v_res := public.record_opening_stock_atomic(
    v_company_a, v_wh_a_temp, v_prod_serial_archive, 2, 18000.00,
    ARRAY['ARCH-02', 'arch-01'], 'Archivable opening', 'Testing post-archival replay', v_token_replay_arch
  );
  RESET ROLE;

  -- Archive product and deactivate warehouse AFTER initial commit
  UPDATE public.company_products SET is_archived = true WHERE id = v_prod_serial_archive;
  UPDATE public.warehouses SET is_active = false WHERE id = v_wh_a_temp;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);

  -- Replay with identical serials (reordered/trimmed) MUST succeed and return alreadyApplied = true
  v_res_replay := public.record_opening_stock_atomic(
    v_company_a, v_wh_a_temp, v_prod_serial_archive, 2, 18000.00,
    ARRAY[' arch-01 ', 'ARCH-02'], 'Archivable opening', 'Testing post-archival replay', v_token_replay_arch
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS NOT TRUE OR v_res_replay->>'movementId' <> v_res->>'movementId' THEN
    RAISE EXCEPTION 'FAIL: M-01 replay failed after warehouse deactivation & product archival.';
  END IF;

  -- Same token with changed serial content MUST fail 23505
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_temp, v_prod_serial_archive, 2, 18000.00,
      ARRAY['ARCH-01', 'ARCH-99'], 'Archivable opening', 'Testing post-archival replay', v_token_replay_arch
    );
    RAISE EXCEPTION 'FAIL: Same token with mutated serial list did not fail 23505.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Unauthorized operations user replaying valid financial token MUST STILL BE DENIED (42501)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_temp, v_prod_serial_archive, 2, 18000.00,
      ARRAY['ARCH-01', 'ARCH-02'], 'Archivable opening', 'Testing post-archival replay', v_token_replay_arch
    );
    RAISE EXCEPTION 'FAIL: Operations user bypassed role gate via idempotent replay.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  -- --------------------------------------------------------------------------
  -- 7. Serial Stock Operations, Atomic Rollback, L-01 Bounds & L-02 Identity Protection
  --    [AUTH ROLE: authenticated]
  -- --------------------------------------------------------------------------
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);

  -- Opening serials in v_wh_a_site
  PERFORM public.record_opening_stock_atomic(
    v_company_a, v_wh_a_site, v_prod_serial, 2, 45000.00, ARRAY['INV-001', 'INV-002'], 'Opening serial inverters', 'Checked boxes'
  );

  -- Serial-tracked positive stock adjustment (creates INV-003)
  v_res := public.record_stock_adjustment_in_atomic(
    v_company_a, v_wh_a_site, v_prod_serial, 1, 48000.00, 'Found spare inverter', 'Verified box INV-003 in rack B', ARRAY['INV-003'], v_token_adj_serial
  );
  IF (v_res->>'qtyAfter')::numeric <> 3 OR (v_res->>'usableValueAfterInr')::numeric <> 138000.00 OR (v_res->>'avgUnitCostAfterInr')::numeric <> 46000.0000 THEN
    RAISE EXCEPTION 'FAIL: Serial-tracked positive adjustment WAC mismatch.';
  END IF;

  -- M-01: Identical adjustment_in retry succeeds & changed unit cost fails 23505
  v_res_replay := public.record_stock_adjustment_in_atomic(
    v_company_a, v_wh_a_site, v_prod_serial, 1, 48000.00, 'Found spare inverter', 'Verified box INV-003 in rack B', ARRAY['inv-003'], v_token_adj_serial
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS NOT TRUE OR v_res_replay->>'movementId' <> v_res->>'movementId' THEN
    RAISE EXCEPTION 'FAIL: Serial adjustment_in replay mismatch.';
  END IF;
  BEGIN
    PERFORM public.record_stock_adjustment_in_atomic(
      v_company_a, v_wh_a_site, v_prod_serial, 1, 49000.00, 'Found spare inverter', 'Verified box INV-003 in rack B', ARRAY['INV-003'], v_token_adj_serial
    );
    RAISE EXCEPTION 'FAIL: adjustment_in replay with mutated cost should fail 23505.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  -- Atomic rollback test: adjustment_in with ['INV-004', 'INV-002'] must fail duplicate on INV-002 and NOT insert INV-004 or movement!
  BEGIN
    PERFORM public.record_stock_adjustment_in_atomic(
      v_company_a, v_wh_a_site, v_prod_serial, 2, 46000.00, 'Partial fail', 'Testing atomic rollback on duplicate serial', ARRAY['INV-004', 'INV-002']
    );
    RAISE EXCEPTION 'FAIL: Duplicate serial INV-002 accepted in batch.';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  RESET ROLE;
  SELECT COUNT(*) INTO v_count FROM public.inventory_serial_numbers WHERE company_id = v_company_a AND serial_number = 'INV-004';
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Partial serial INV-004 survived rolled-back adjustment.';
  END IF;

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);

  -- Wrong-warehouse serial rejection (INV-003 is at v_wh_a_site; adjust out from v_wh_a_def fails)
  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(
      v_company_a, v_wh_a_def, v_prod_serial, 1, 'Wrong warehouse test', 'Serial is in another warehouse', ARRAY['INV-003']
    );
    RAISE EXCEPTION 'FAIL: Wrong-warehouse serial was accepted.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Valid serial negative adjustment: INV-001 -> adjusted_out
  v_res := public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_site, v_prod_serial, 1, 'Missing unit', 'Inverter box missing in bay 2', ARRAY['inv-001'], v_token_out_serial
  );

  -- M-01: Identical adjustment_out retry succeeds even if warehouse is temporarily deactivated afterwards
  RESET ROLE;
  UPDATE public.warehouses SET is_active = false WHERE id = v_wh_a_site;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);
  v_res_replay := public.record_stock_adjustment_out_atomic(
    v_company_a, v_wh_a_site, v_prod_serial, 1, 'Missing unit', 'Inverter box missing in bay 2', ARRAY['INV-001'], v_token_out_serial
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS NOT TRUE OR v_res_replay->>'movementId' <> v_res->>'movementId' THEN
    RAISE EXCEPTION 'FAIL: Serial adjustment_out replay failed after warehouse deactivation.';
  END IF;
  RESET ROLE;
  UPDATE public.warehouses SET is_active = true WHERE id = v_wh_a_site;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a::text, 'role', 'authenticated')::text, true);

  -- Non-available serial rejection: trying to adjust out already adjusted_out INV-001 fails
  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(
      v_company_a, v_wh_a_site, v_prod_serial, 1, 'Double adjust', 'Reusing adjusted_out serial', ARRAY['INV-001']
    );
    RAISE EXCEPTION 'FAIL: Non-available adjusted_out serial accepted.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- L-01 Numeric overflow guard (small qty 0.001 + high cost 999999999999 -> avg_unit_cost > numeric(16,4) caught cleanly with 22023)
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_a_site, v_prod_non_serial, 0.001, 999999999999.0000, NULL, 'Overflow test', NULL
    );
    RAISE EXCEPTION 'FAIL: Tiny qty + high cost overflow passed L-01 guard.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '22023' THEN RAISE; END IF;
  END;

  -- Cross-tenant RPC checks using Company B fixtures (v_company_b, v_wh_b_def, v_prod_b)
  BEGIN
    PERFORM public.record_opening_stock_atomic(
      v_company_a, v_wh_b_def, v_prod_non_serial, 1, 100.00, NULL, 'Cross tenant wh', NULL
    );
    RAISE EXCEPTION 'FAIL: Company A referenced Company B warehouse.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23503' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.set_inventory_reorder_level_atomic(v_company_a, v_wh_a_def, v_prod_b, 5, 'Cross tenant prod');
    RAISE EXCEPTION 'FAIL: Company A referenced Company B product in reorder RPC.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23503' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.record_stock_adjustment_out_atomic(
      v_company_a, v_wh_a_site, v_prod_serial, 1, 'Cross tenant serial', 'Attempting Company B serial ref', ARRAY['B-SER-001']
    );
    RAISE EXCEPTION 'FAIL: Company A accessed Company B serial number.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '23503' THEN RAISE; END IF;
  END;

  -- Company B owner cannot call RPCs targeting Company A or read Company A RLS rows
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.set_inventory_reorder_level_atomic(v_company_a, v_wh_a_def, v_prod_non_serial, 5, 'Foreign tenant');
    RAISE EXCEPTION 'FAIL: Company B user mutated Company A reorder level.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  SELECT COUNT(*) INTO v_count FROM public.inventory_serial_numbers WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant leak on inventory_serial_numbers.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_movement_serials WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant leak on inventory_movement_serials.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_reorder_audit_logs WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant leak on inventory_reorder_audit_logs.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_action_idempotency WHERE company_id = v_company_a;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant leak on inventory_action_idempotency.'; END IF;

  -- Sales cannot read operational or audit tables
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_sales_a::text, 'role', 'authenticated')::text, true);
  SELECT COUNT(*) INTO v_count FROM public.inventory_serial_numbers;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Sales read inventory_serial_numbers.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_reorder_audit_logs;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Sales read inventory_reorder_audit_logs.'; END IF;
  RESET ROLE;

  -- --------------------------------------------------------------------------
  -- 8. [PRIVILEGED TRIGGER CHECK] L-02 Serial Identity Protection &
  --    Deferred Commit-Time Parity Checks (`SET CONSTRAINTS ALL IMMEDIATE`)
  -- --------------------------------------------------------------------------
  SELECT id INTO v_serial_id
  FROM public.inventory_serial_numbers
  WHERE company_id = v_company_a AND company_product_id = v_prod_serial AND serial_number = 'INV-002';

  -- L-02: Attempting to mutate immutable serial identity fields must fail (42501)
  v_failed := false;
  BEGIN
    UPDATE public.inventory_serial_numbers SET serial_number = 'INV-TAMPER' WHERE id = v_serial_id;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate = '42501' THEN v_failed := true; END IF;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: L-02 allowed serial_number mutation.'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.inventory_serial_numbers SET company_product_id = v_prod_non_serial WHERE id = v_serial_id;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate = '42501' THEN v_failed := true; END IF;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: L-02 allowed company_product_id mutation.'; END IF;

  -- Deferred check: all prior valid RPC movements pass SET CONSTRAINTS ALL IMMEDIATE
  SET CONSTRAINTS ALL IMMEDIATE;

  -- Deferred parity failure 1: serial-tracked movement with 0 serial links fails at SET CONSTRAINTS ALL IMMEDIATE
  v_failed := false;
  BEGIN
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
    VALUES (v_company_a, v_prod_serial, v_wh_a_site, 'stock_adjustment_in', 1, 'Missing serial bypass test', v_admin_a);
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  SET CONSTRAINTS ALL DEFERRED;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Serial-tracked movement without serial link passed deferred parity trigger.'; END IF;

  -- Deferred parity failure 2: serial-tracked movement with wrong serial count (qty=2, 1 serial link) fails
  v_failed := false;
  BEGIN
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
    VALUES (v_company_a, v_prod_serial, v_wh_a_site, 'stock_adjustment_out', 2, 'Count mismatch bypass test', v_admin_a)
    RETURNING id INTO v_mov_tmp;

    INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
    VALUES (v_company_a, v_mov_tmp, v_prod_serial, v_serial_id);
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN OTHERS THEN
    v_failed := true;
  END;
  SET CONSTRAINTS ALL DEFERRED;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Serial count mismatch passed deferred parity trigger.'; END IF;

  RAISE NOTICE 'PASS: All Migration 0019 + 0020 security, idempotency, serial, bounds, and deferred parity checks succeeded.';
END;
$$;

ROLLBACK;

-- ============================================================================
-- 9. MANUAL MULTI-SESSION CONCURRENCY VERIFICATION (Staging Only)
-- ============================================================================
-- Run in two concurrent psql sessions against a clean staging database:
--
-- Test A — Cold-Start Concurrent Opening Stock (Distinct Tokens, M-02):
--   Session 1: BEGIN; SELECT public.record_opening_stock_atomic(C, W, P, 5, 100, NULL, 'Init 1', NULL, tok1); (hold)
--   Session 2: BEGIN; SELECT public.record_opening_stock_atomic(C, W, P, 5, 100, NULL, 'Init 2', NULL, tok2);
--   Session 1: COMMIT;
--   Expected: Session 2 waits on inv_bal advisory lock (no 23505 raw balance duplicate),
--             then deterministically raises 22023 ('Opening stock can only be recorded before non-zero stock exists...').
--
-- Test B — Cold-Start Concurrent Positive Adjustments (Distinct Tokens, M-02):
--   Session 1: BEGIN; SELECT public.record_stock_adjustment_in_atomic(C, W, P, 2, 100, 'Adj 1', 'First cold adjustment', NULL, tok1); (hold)
--   Session 2: BEGIN; SELECT public.record_stock_adjustment_in_atomic(C, W, P, 3, 200, 'Adj 2', 'Second cold adjustment', NULL, tok2);
--   Session 1: COMMIT;
--   Expected: Session 2 succeeds cleanly (qty_after=5, usable_value=800.00, avg_unit_cost=160.0000).
--
-- Test C — Concurrent Reorder Initialization + Opening Stock (M-02):
--   Session 1: BEGIN; SELECT public.set_inventory_reorder_level_atomic(C, W, P, 10, 'Threshold', tok1); (hold)
--   Session 2: BEGIN; SELECT public.record_opening_stock_atomic(C, W, P, 20, 100, NULL, 'Opening', NULL, tok2);
--   Session 1: COMMIT;
--   Expected: Session 2 waits and succeeds cleanly preserving reorder_level=10 and on_hand_qty=20.
--
-- Test D — Concurrent Reorder Initialization + Positive Adjustment (M-02):
--   Session 1: BEGIN; SELECT public.set_inventory_reorder_level_atomic(C, W, P, 10, 'Threshold', tok1); (hold)
--   Session 2: BEGIN; SELECT public.record_stock_adjustment_in_atomic(C, W, P, 5, 100, 'Adj', 'Cold init via adj', NULL, tok2);
--   Session 1: COMMIT;
--   Expected: Session 2 waits on inv_bal lock and succeeds cleanly with on_hand_qty=5 and reorder_level=10.
--
-- Test E — Concurrent Operations on Different Inventory Keys (M-02):
--   Session 1 holds inv_bal lock on (C, W, P1); Session 2 mutates (C, W, P2):
--   Expected: Session 2 proceeds concurrently without blocking (barring rare 64-bit hash collision).
--
-- Test F — Concurrent Identical Idempotent Retries (M-01):
--   Two sessions call record_stock_adjustment_in_atomic with IDENTICAL tok1 & payload:
--   Expected: Session 1 applies once; Session 2 waits on inv_idem lock and returns alreadyApplied=true.
-- ============================================================================
