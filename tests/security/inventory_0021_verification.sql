-- ============================================================================
-- SWAFFY SOLAR OS — STAGING VERIFICATION SCRIPT FOR MIGRATION 0021
-- Milestone 3.1.3.3.3 / 3.1.3.3.5: Warehouse Transfers & Damage Lifecycle
-- ============================================================================
-- SAFETY & USAGE RULES:
--   1. DO NOT RUN ON PRODUCTION. Staging / local verification ONLY.
--   2. Requires explicit opt-in inside the session before running:
--        SET swaffy.confirm_staging_test = 'true';
--   3. All temporary rows run inside BEGIN; ... ROLLBACK; and never persist.
--   4. Single-session PL/pgSQL assertions run in Sections 1–5; true overlapping
--      multi-session concurrency checks are documented separately in Section 6.
-- ============================================================================

DO $$
BEGIN
  IF COALESCE(pg_catalog.current_setting('swaffy.confirm_staging_test', true), '') <> 'true' THEN
    RAISE EXCEPTION
      'Refusing to execute verification script without SET swaffy.confirm_staging_test = ''true''.';
  END IF;
END;
$$;

BEGIN;

DO $$
DECLARE
  v_comp_a uuid;
  v_comp_b uuid;

  v_owner_a uuid := pg_catalog.gen_random_uuid();
  v_ops_a uuid := pg_catalog.gen_random_uuid();
  v_finance_a uuid := pg_catalog.gen_random_uuid();
  v_sales_a uuid := pg_catalog.gen_random_uuid();
  v_owner_b uuid := pg_catalog.gen_random_uuid();

  v_wh_a1 uuid;
  v_wh_a2 uuid;
  v_wh_a3_inactive uuid;
  v_wh_a4_temp uuid;
  v_wh_b1 uuid;

  v_prod_nonser uuid;
  v_prod_serial uuid;

  v_res jsonb;
  v_res_replay jsonb;
  v_xfer_1 uuid;
  v_xfer_line_nonser uuid;
  v_xfer_line_serial uuid;
  v_xfer_multi uuid;
  v_xfer_multi_line uuid;
  v_xfer_deact uuid;
  v_xfer_deact_line uuid;

  v_req_1 uuid;
  v_req_2 uuid;
  v_req_temp uuid;
  v_req_serial uuid;

  v_tok_open_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_open_2 uuid := pg_catalog.gen_random_uuid();
  v_tok_open_temp uuid := pg_catalog.gen_random_uuid();
  v_tok_disp_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_recv_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_recv_multi_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_disp_deact uuid := pg_catalog.gen_random_uuid();
  v_tok_cancel_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_direct_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_dmg_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_req_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_req_2 uuid := pg_catalog.gen_random_uuid();
  v_tok_req_cancel uuid := pg_catalog.gen_random_uuid();
  v_tok_recov_1 uuid := pg_catalog.gen_random_uuid();
  v_tok_writeoff_1 uuid := pg_catalog.gen_random_uuid();

  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_cnt integer;
  v_sqlstate text;
  v_failed boolean;
  v_idemp_visible integer;
  v_mov_tmp uuid;
BEGIN
  -- ==========================================================================
  -- SECTION 1: [PRIVILEGED FIXTURE SETUP] Synthetic Users, Workspaces,
  --            Warehouses, Products & Opening Stock (Migrations 0002–0020)
  -- ==========================================================================
  INSERT INTO auth.users (id, email, raw_user_meta_data, aud, role, created_at, updated_at)
  VALUES
    (v_owner_a, 'v0021-owner-a@example.com', '{"full_name":"Owner A 0021"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_ops_a, 'v0021-ops-a@example.com', '{"full_name":"Ops A 0021"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_finance_a, 'v0021-fin-a@example.com', '{"full_name":"Finance A 0021"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_sales_a, 'v0021-sales-a@example.com', '{"full_name":"Sales A 0021"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now()),
    (v_owner_b, 'v0021-owner-b@example.com', '{"full_name":"Owner B 0021"}', 'authenticated', 'authenticated', pg_catalog.now(), pg_catalog.now());

  -- [AUTH ROLE: authenticated] Create isolated workspaces using actual Migration 0004 RPC
  -- (automatically creates company_settings, active owner membership, and default main warehouse)
  SET LOCAL ROLE authenticated;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_comp_a := public.create_company_workspace('Verify Transfers Alpha 0021', 'both', 'verify-xfer-alpha-0021', '#0F766E');

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  v_comp_b := public.create_company_workspace('Verify Transfers Beta 0021', 'residential', 'verify-xfer-beta-0021', '#1E3A8A');

  RESET ROLE;

  INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
  VALUES
    (v_comp_a, v_ops_a, 'operations', 'active', pg_catalog.now()),
    (v_comp_a, v_finance_a, 'finance', 'active', pg_catalog.now()),
    (v_comp_a, v_sales_a, 'sales_executive', 'active', pg_catalog.now());

  SELECT id INTO v_wh_a1 FROM public.warehouses WHERE company_id = v_comp_a AND is_default = true;
  SELECT id INTO v_wh_b1 FROM public.warehouses WHERE company_id = v_comp_b AND is_default = true;

  INSERT INTO public.warehouses (company_id, name, code, warehouse_type, is_active, is_default, created_by)
  VALUES
    (v_comp_a, 'Regional Site Hub', 'SITE-A2', 'site', true, false, v_owner_a),
    (v_comp_a, 'Retired Transit Yard', 'TRN-A3', 'transit', false, false, v_owner_a),
    (v_comp_a, 'Temporary Site Store', 'SITE-A4', 'site', true, false, v_owner_a);

  SELECT id INTO v_wh_a2 FROM public.warehouses WHERE company_id = v_comp_a AND code = 'SITE-A2';
  SELECT id INTO v_wh_a3_inactive FROM public.warehouses WHERE company_id = v_comp_a AND code = 'TRN-A3';
  SELECT id INTO v_wh_a4_temp FROM public.warehouses WHERE company_id = v_comp_a AND code = 'SITE-A4';

  INSERT INTO public.company_products (
    company_id, name, sku, category, product_type, unit_of_measure,
    is_serial_tracked, is_archived, created_by
  ) VALUES
    (v_comp_a, 'DC Cable 6sqmm', 'CBL-0021', 'dc_cable', 'consumable', 'meter', false, false, v_owner_a),
    (v_comp_a, 'Hybrid Inverter 5kW', 'INV-0021', 'hybrid_inverter', 'equipment', 'unit', true, false, v_owner_a);

  SELECT id INTO v_prod_nonser FROM public.company_products WHERE company_id = v_comp_a AND sku = 'CBL-0021';
  SELECT id INTO v_prod_serial FROM public.company_products WHERE company_id = v_comp_a AND sku = 'INV-0021';

  -- [AUTH ROLE: authenticated] Seed opening stock as Finance A via Migration 0020 named arguments
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_finance_a::text, 'role', 'authenticated')::text, true);

  PERFORM public.record_opening_stock_atomic(
    p_company_id => v_comp_a,
    p_warehouse_id => v_wh_a1,
    p_company_product_id => v_prod_nonser,
    p_quantity => 150,
    p_unit_cost_inr => 50.00,
    p_serial_numbers => NULL,
    p_reason => 'Initial cable stock',
    p_notes => 'Seed 0021 non-serial',
    p_submission_token => v_tok_open_1
  );

  PERFORM public.record_opening_stock_atomic(
    p_company_id => v_comp_a,
    p_warehouse_id => v_wh_a1,
    p_company_product_id => v_prod_serial,
    p_quantity => 5,
    p_unit_cost_inr => 25000.00,
    p_serial_numbers => ARRAY['INV-001', 'INV-002', 'INV-003', 'INV-004', 'INV-005'],
    p_reason => 'Initial inverter stock',
    p_notes => 'Seed 0021 serial',
    p_submission_token => v_tok_open_2
  );

  -- Also seed damaged-eligible stock inside WH-A4 before it is later deactivated in Section 4
  PERFORM public.record_opening_stock_atomic(
    p_company_id => v_comp_a,
    p_warehouse_id => v_wh_a4_temp,
    p_company_product_id => v_prod_nonser,
    p_quantity => 20,
    p_unit_cost_inr => 40.00,
    p_serial_numbers => NULL,
    p_reason => 'Initial temp site stock',
    p_notes => 'Seed for inactive-warehouse writeoff check',
    p_submission_token => v_tok_open_temp
  );

  -- ==========================================================================
  -- SECTION 2: [AUTH ROLE: authenticated] Direct DML Denial, Role Separation
  --            & Cross-Tenant Rejection Across ALL 10 RPCs
  -- ==========================================================================
  -- 2A: Direct INSERT denied (42501)
  BEGIN
    INSERT INTO public.inventory_transfers (
      company_id, transfer_number, source_warehouse_id, destination_warehouse_id,
      reason, dispatched_by, created_by, updated_by
    ) VALUES (
      v_comp_a, 'TRF-2026-9999', v_wh_a1, v_wh_a2, 'Bypass', v_finance_a, v_finance_a, v_finance_a
    );
    RAISE EXCEPTION 'FAIL 2A: Direct INSERT on inventory_transfers succeeded unexpectedly.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  -- 2B: Finance user CANNOT dispatch or run direct transfers (42501)
  BEGIN
    PERFORM public.dispatch_warehouse_transfer_atomic(
      v_comp_a, v_wh_a1, v_wh_a2,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5)),
      'Finance dispatch attempt', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2B-1: Finance user allowed to dispatch transfer.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  BEGIN
    PERFORM public.transfer_inventory_direct_atomic(
      v_comp_a, v_wh_a1, v_wh_a2,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5)),
      'Finance direct attempt', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2B-2: Finance user allowed to run direct transfer.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  -- 2C: Sales user denied across operational damage quarantine (42501)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_sales_a::text, 'role', 'authenticated')::text, true);
  BEGIN
    PERFORM public.mark_inventory_damaged_atomic(
      v_comp_a, v_wh_a1, v_prod_nonser, 1, 'Sales unauthorized', 'Should fail', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2C: Sales user allowed to mark inventory damaged.';
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate <> '42501' THEN RAISE; END IF;
  END;

  -- 2D: Cross-tenant rejection (Company B owner) across ALL 10 RPCs (42501)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);

  BEGIN
    PERFORM public.dispatch_warehouse_transfer_atomic(
      v_comp_a, v_wh_a1, v_wh_a2,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5)),
      'Cross-tenant dispatch', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2D-1: Cross-tenant dispatch succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.transfer_inventory_direct_atomic(
      v_comp_a, v_wh_a1, v_wh_a2,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5)),
      'Cross-tenant direct', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2D-2: Cross-tenant direct transfer succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.receive_warehouse_transfer_atomic(
      v_comp_a, pg_catalog.gen_random_uuid(),
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', pg_catalog.gen_random_uuid(), 'receivedGoodQty', 1)),
      NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 2D-3: Cross-tenant receive succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.cancel_warehouse_transfer_atomic(v_comp_a, pg_catalog.gen_random_uuid(), 'Cross-tenant cancel', NULL);
    RAISE EXCEPTION 'FAIL 2D-4: Cross-tenant cancel succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.mark_inventory_damaged_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 1, 'Cross-tenant', 'Cross-tenant notes', NULL, NULL);
    RAISE EXCEPTION 'FAIL 2D-5: Cross-tenant mark_damaged succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.request_damage_recovery_review_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 1, 'Cross-tenant', 'Cross-tenant notes', NULL, NULL);
    RAISE EXCEPTION 'FAIL 2D-6: Cross-tenant recovery request succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.cancel_damage_recovery_request_atomic(v_comp_a, pg_catalog.gen_random_uuid(), 'Cross-tenant', NULL);
    RAISE EXCEPTION 'FAIL 2D-7: Cross-tenant recovery cancel succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.reject_damage_recovery_request_atomic(v_comp_a, pg_catalog.gen_random_uuid(), 'Cross-tenant reject', NULL);
    RAISE EXCEPTION 'FAIL 2D-8: Cross-tenant recovery reject succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.recover_damaged_inventory_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 1, 10.00, 'Cross-tenant', 'Cross-tenant notes', NULL, NULL, NULL);
    RAISE EXCEPTION 'FAIL 2D-9: Cross-tenant recover succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.write_off_damaged_inventory_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 1, 'Cross-tenant', 'Cross-tenant notes', NULL, NULL, NULL, NULL);
    RAISE EXCEPTION 'FAIL 2D-10: Cross-tenant writeoff succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  -- ==========================================================================
  -- SECTION 3: [AUTH ROLE: authenticated] Transfer Workflows, Canonical M21-01
  --            Idempotency, Consecutive Partial Receipts, Deactivated Warehouse
  -- ==========================================================================
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  -- 3A: Dispatch two-step transfer with both non-serial (20) & serial (3)
  v_res := public.dispatch_warehouse_transfer_atomic(
    v_comp_a, v_wh_a1, v_wh_a2,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 20),
      pg_catalog.jsonb_build_object('companyProductId', v_prod_serial, 'quantity', 3, 'serialNumbers', ARRAY['inv-001', 'INV-002', 'INV-003'])
    ),
    'Replenish regional hub', 'Handle inverters carefully', v_tok_disp_1
  );
  IF v_res->>'status' <> 'dispatched' OR v_res->>'transferMode' <> 'two_step' THEN
    RAISE EXCEPTION 'FAIL 3A: Unexpected dispatch payload: %', v_res;
  END IF;
  v_xfer_1 := (v_res->>'transferId')::uuid;

  -- Operational dispatch payload must not expose any financial fields
  IF v_res ? 'unitCostInr' OR v_res ? 'usableValueInr' OR v_res ? 'avgUnitCostAfterInr' THEN
    RAISE EXCEPTION 'FAIL 3A-privacy: Dispatch payload leaked financial keys: %', v_res;
  END IF;

  -- M21-01 verification: replaying with differently ordered / cased serials MUST return alreadyApplied=true
  v_res_replay := public.dispatch_warehouse_transfer_atomic(
    v_comp_a, v_wh_a1, v_wh_a2,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 20),
      pg_catalog.jsonb_build_object('companyProductId', v_prod_serial, 'quantity', 3, 'serialNumbers', ARRAY['INV-003', ' inv-002 ', 'INV-001'])
    ),
    'Replenish regional hub', 'Handle inverters carefully', v_tok_disp_1
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL 3A-idem: Dispatch canonical serial replay did not return alreadyApplied=true.';
  END IF;

  -- Conflicting payload reuse of token raises 23505
  BEGIN
    PERFORM public.dispatch_warehouse_transfer_atomic(
      v_comp_a, v_wh_a1, v_wh_a2,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 21)),
      'Tampered replay', NULL, v_tok_disp_1
    );
    RAISE EXCEPTION 'FAIL 3A-conflict: Conflicting token reuse succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '23505' THEN RAISE; END IF; END;

  SELECT id INTO v_xfer_line_nonser FROM public.inventory_transfer_lines WHERE transfer_id = v_xfer_1 AND company_product_id = v_prod_nonser;
  SELECT id INTO v_xfer_line_serial FROM public.inventory_transfer_lines WHERE transfer_id = v_xfer_1 AND company_product_id = v_prod_serial;

  -- 3B: Partial receipt with damaged-in-transit serial INV-002
  v_res := public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_1,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('transferLineId', v_xfer_line_nonser, 'receivedGoodQty', 10, 'damagedInTransitQty', 0),
      pg_catalog.jsonb_build_object(
        'transferLineId', v_xfer_line_serial,
        'receivedGoodQty', 1, 'damagedInTransitQty', 1,
        'goodSerialNumbers', ARRAY['INV-001'], 'damagedSerialNumbers', ARRAY['INV-002']
      )
    ),
    'First truck arrived with 1 damaged inverter', v_tok_recv_1
  );
  IF v_res->>'status' <> 'partially_received' THEN
    RAISE EXCEPTION 'FAIL 3B: Expected partially_received, got: %', v_res;
  END IF;
  SET CONSTRAINTS ALL IMMEDIATE;

  SELECT * INTO v_bal FROM public.inventory_balances WHERE company_id = v_comp_a AND warehouse_id = v_wh_a2 AND company_product_id = v_prod_serial;
  SELECT * INTO v_val FROM public.inventory_valuations WHERE company_id = v_comp_a AND warehouse_id = v_wh_a2 AND company_product_id = v_prod_serial;
  IF v_bal.on_hand_qty <> 1 OR v_bal.damaged_qty <> 1 OR v_val.usable_value_inr <> 25000.00 OR v_val.damaged_cost_basis_inr <> 25000.00 THEN
    RAISE EXCEPTION 'FAIL 3B-acct: Unexpected dest balance or valuation.';
  END IF;

  -- 3C: Short-close remaining (10 non-serial, 1 serial INV-003) -> status = 'closed_short'
  v_res := public.cancel_warehouse_transfer_atomic(v_comp_a, v_xfer_1, 'Truck 2 cancelled at source', v_tok_cancel_1);
  IF v_res->>'status' <> 'closed_short' OR (v_res->>'releasedQty')::numeric <> 11 THEN
    RAISE EXCEPTION 'FAIL 3C: Expected closed_short with releasedQty 11, got: %', v_res;
  END IF;

  -- Terminal transition rejected (22023)
  BEGIN
    PERFORM public.receive_warehouse_transfer_atomic(
      v_comp_a, v_xfer_1,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_line_nonser, 'receivedGoodQty', 1)),
      'After short close', NULL
    );
    RAISE EXCEPTION 'FAIL 3C-terminal: Receiving closed_short transfer succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Post-close idempotency replay: replaying v_tok_recv_1 AFTER transfer reached terminal closed_short MUST return alreadyApplied=true
  v_res_replay := public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_1,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('transferLineId', v_xfer_line_nonser, 'receivedGoodQty', 10, 'damagedInTransitQty', 0),
      pg_catalog.jsonb_build_object(
        'transferLineId', v_xfer_line_serial,
        'receivedGoodQty', 1, 'damagedInTransitQty', 1,
        'goodSerialNumbers', ARRAY['inv-001'], 'damagedSerialNumbers', ARRAY['inv-002']
      )
    ),
    'First truck arrived with 1 damaged inverter', v_tok_recv_1
  );
  IF (v_res_replay->>'alreadyApplied')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL 3C-replay: Post-close receipt replay failed.';
  END IF;

  -- 3D: Multiple consecutive partial receipts ending in full receipt
  v_res := public.dispatch_warehouse_transfer_atomic(
    v_comp_a, v_wh_a1, v_wh_a2,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 30)),
    'Multi-step staged delivery', NULL, NULL
  );
  v_xfer_multi := (v_res->>'transferId')::uuid;
  SELECT id INTO v_xfer_multi_line FROM public.inventory_transfer_lines WHERE transfer_id = v_xfer_multi;

  v_res := public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_multi,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_multi_line, 'receivedGoodQty', 10)),
    'Batch 1 of 3', v_tok_recv_multi_1
  );
  IF v_res->>'status' <> 'partially_received' THEN RAISE EXCEPTION 'FAIL 3D-1: Expected partially_received.'; END IF;

  v_res := public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_multi,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_multi_line, 'receivedGoodQty', 10)),
    'Batch 2 of 3', NULL
  );
  IF v_res->>'status' <> 'partially_received' THEN RAISE EXCEPTION 'FAIL 3D-2: Expected partially_received.'; END IF;

  v_res := public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_multi,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_multi_line, 'receivedGoodQty', 10)),
    'Batch 3 of 3', NULL
  );
  IF v_res->>'status' <> 'received' THEN RAISE EXCEPTION 'FAIL 3D-3: Expected received.'; END IF;
  SET CONSTRAINTS ALL IMMEDIATE;

  -- 3E: Direct Transfer Now (5 non-serial + serial INV-003 returned on cancel) + replay after completion
  v_res := public.transfer_inventory_direct_atomic(
    v_comp_a, v_wh_a1, v_wh_a2,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5),
      pg_catalog.jsonb_build_object('companyProductId', v_prod_serial, 'quantity', 1, 'serialNumbers', ARRAY['INV-003'])
    ),
    'Direct urgent transfer', 'Hand carried by engineer', v_tok_direct_1
  );
  IF v_res->>'status' <> 'received' OR v_res->>'transferMode' <> 'direct' THEN
    RAISE EXCEPTION 'FAIL 3E: Unexpected direct transfer payload: %', v_res;
  END IF;
  SET CONSTRAINTS ALL IMMEDIATE;

  IF (public.transfer_inventory_direct_atomic(
    v_comp_a, v_wh_a1, v_wh_a2,
    pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 5),
      pg_catalog.jsonb_build_object('companyProductId', v_prod_serial, 'quantity', 1, 'serialNumbers', ARRAY[' inv-003 '])
    ),
    'Direct urgent transfer', 'Hand carried by engineer', v_tok_direct_1
  )->>'alreadyApplied')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL 3E-replay: Direct transfer replay failed.';
  END IF;

  -- 3F: Inactive destination dispatch blocked (22023); partial receipt then destination deactivation
  -- blocks remaining receive (22023) while allowing cancel/short-close to release reservation
  BEGIN
    PERFORM public.dispatch_warehouse_transfer_atomic(
      v_comp_a, v_wh_a1, v_wh_a3_inactive,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 2)),
      'Inactive dest test', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 3F-1: Dispatch to inactive warehouse succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Dispatch 10 non-serial WH-A1 -> WH-A4_temp, receive 4, then deactivate WH-A4_temp
  v_res := public.dispatch_warehouse_transfer_atomic(
    v_comp_a, v_wh_a1, v_wh_a4_temp,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 10)),
    'Transfer to temp site', NULL, v_tok_disp_deact
  );
  v_xfer_deact := (v_res->>'transferId')::uuid;
  SELECT id INTO v_xfer_deact_line FROM public.inventory_transfer_lines WHERE transfer_id = v_xfer_deact;

  PERFORM public.receive_warehouse_transfer_atomic(
    v_comp_a, v_xfer_deact,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_deact_line, 'receivedGoodQty', 4)),
    'Partial before site retirement', NULL
  );

  -- Mark WH-A4_temp damaged before deactivating it (for Section 4 inactive-warehouse write-off verification)
  PERFORM public.mark_inventory_damaged_atomic(
    v_comp_a, v_wh_a4_temp, v_prod_nonser, 5, 'Site damage prior to closure', 'Damaged cable before yard closed', NULL, NULL
  );

  RESET ROLE;
  UPDATE public.warehouses SET is_active = false WHERE id = v_wh_a4_temp;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  -- Post-deactivation idempotency replay of dispatch token targeting WH-A4_temp MUST still replay
  IF (public.dispatch_warehouse_transfer_atomic(
    v_comp_a, v_wh_a1, v_wh_a4_temp,
    pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('companyProductId', v_prod_nonser, 'quantity', 10)),
    'Transfer to temp site', NULL, v_tok_disp_deact
  )->>'alreadyApplied')::boolean IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'FAIL 3F-replay: Replay after warehouse deactivation failed.';
  END IF;

  -- Receiving remaining 6 into inactive WH-A4_temp must fail (22023)
  BEGIN
    PERFORM public.receive_warehouse_transfer_atomic(
      v_comp_a, v_xfer_deact,
      pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('transferLineId', v_xfer_deact_line, 'receivedGoodQty', 6)),
      'After dest closed', NULL
    );
    RAISE EXCEPTION 'FAIL 3F-2: Received into deactivated warehouse.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Cancelling/short-closing after multiple partial receipts / warehouse deactivation succeeds cleanly
  v_res := public.cancel_warehouse_transfer_atomic(v_comp_a, v_xfer_deact, 'Site store deactivated', NULL);
  IF v_res->>'status' <> 'closed_short' OR (v_res->>'releasedQty')::numeric <> 6 THEN
    RAISE EXCEPTION 'FAIL 3F-3: Expected closed_short releasing 6 units, got: %', v_res;
  END IF;

  -- ==========================================================================
  -- SECTION 4: [AUTH ROLE: authenticated] Damage Quarantine, Multi-Request
  --            Reservation Isolation, Recovery & Inactive-Warehouse Write-Off
  -- ==========================================================================
  -- 4A: Operations quarantines 10 non-serial units and INV-004, INV-005 at WH-A1
  v_res := public.mark_inventory_damaged_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 10, 'Water seepage', 'Outer jacket damaged in monsoon', NULL, v_tok_dmg_1
  );
  IF (v_res->>'damagedQtyAfter')::numeric <> 10 THEN
    RAISE EXCEPTION 'FAIL 4A-nonser: Unexpected quarantine payload: %', v_res;
  END IF;

  PERFORM public.mark_inventory_damaged_atomic(
    v_comp_a, v_wh_a1, v_prod_serial, 2, 'Dropped pallet', 'Display & chassis cracked', ARRAY['INV-004', 'INV-005'], NULL
  );
  SET CONSTRAINTS ALL IMMEDIATE;

  -- 4B: Multiple pending non-serial requests R1 (4) and R2 (4) on 10 damaged units (2 unreserved)
  v_res := public.request_damage_recovery_review_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 4, 'Dry batch 1', 'First 4m passed megger test', NULL, v_tok_req_1
  );
  v_req_1 := (v_res->>'requestId')::uuid;

  v_res := public.request_damage_recovery_review_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 4, 'Dry batch 2', 'Second 4m queued for re-test', NULL, v_tok_req_2
  );
  v_req_2 := (v_res->>'requestId')::uuid;

  -- Requesting 3 more when only 2 unreserved remain must fail (22023)
  BEGIN
    PERFORM public.request_damage_recovery_review_atomic(
      v_comp_a, v_wh_a1, v_prod_nonser, 3, 'Over-reserve', 'Exceeds unreserved 2 units', NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 4B-overres: Over-reserved non-serial damaged qty.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Temp request reserving remaining 2 units, then cancelled to test cancel release
  v_res := public.request_damage_recovery_review_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 2, 'Batch 3 check', 'Checking final 2m cable', NULL, v_tok_req_cancel
  );
  v_req_temp := (v_res->>'requestId')::uuid;

  -- Serial recovery request on INV-004; duplicate pending serial request blocked (23505)
  v_res := public.request_damage_recovery_review_atomic(
    v_comp_a, v_wh_a1, v_prod_serial, 1, 'Replace display bezel', 'INV-004 internals passed', ARRAY['INV-004'], NULL
  );
  v_req_serial := (v_res->>'requestId')::uuid;

  BEGIN
    PERFORM public.request_damage_recovery_review_atomic(
      v_comp_a, v_wh_a1, v_prod_serial, 1, 'Duplicate serial request', 'Should hit unique pending index', ARRAY['INV-004'], NULL
    );
    RAISE EXCEPTION 'FAIL 4B-dupserial: Duplicate pending serial request succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '23505' THEN RAISE; END IF; END;

  -- Operations CANNOT reject, recover financially, or write off (42501)
  BEGIN
    PERFORM public.reject_damage_recovery_request_atomic(v_comp_a, v_req_1, 'Ops reject attempt', NULL);
    RAISE EXCEPTION 'FAIL 4B-role1: Operations rejected request.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.recover_damaged_inventory_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 4, 150.00, 'Ops recover', 'Should fail', NULL, v_req_1, NULL);
    RAISE EXCEPTION 'FAIL 4B-role2: Operations executed recovery.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  BEGIN
    PERFORM public.write_off_damaged_inventory_atomic(v_comp_a, v_wh_a1, v_prod_nonser, 2, 'Ops writeoff', 'Should fail', NULL, NULL, NULL, NULL);
    RAISE EXCEPTION 'FAIL 4B-role3: Operations executed writeoff.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '42501' THEN RAISE; END IF; END;

  -- Cancel temp request (releases 2 unreserved units)
  PERFORM public.cancel_damage_recovery_request_atomic(v_comp_a, v_req_temp, 'Leaving 2 units unreserved', NULL);

  -- Switch to Finance A
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_finance_a::text, 'role', 'authenticated')::text, true);

  -- 4C: Direct (NULL-request) recovery of 3 units when 8/10 are pending (only 2 unreserved) MUST fail (22023)
  BEGIN
    PERFORM public.recover_damaged_inventory_atomic(
      v_comp_a, v_wh_a1, v_prod_nonser, 3, 100.00, 'Direct exceed unreserved', 'Should fail vs R1+R2', NULL, NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 4C-1: Direct recovery consumed reserved request quantity.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Direct recovery of the 2 unreserved units succeeds cleanly (leaves R1=4 & R2=4 intact!)
  PERFORM public.recover_damaged_inventory_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 2, 80.00, 'Direct recovery unreserved', 'Recovered 2m directly', NULL, NULL, NULL
  );

  -- Now 8 damaged remain (all 8 reserved by R1+R2): write-off of 1 unit MUST fail (22023)
  BEGIN
    PERFORM public.write_off_damaged_inventory_atomic(
      v_comp_a, v_wh_a1, v_prod_nonser, 1, 'Reserved conflict', 'Blocked by R1+R2', NULL, NULL, NULL, NULL
    );
    RAISE EXCEPTION 'FAIL 4C-2: Write-off consumed pending recovery reservation.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  -- Recovering R1 with > damaged basis fails (22023); recovering R1 with partial value records impairment
  BEGIN
    PERFORM public.recover_damaged_inventory_atomic(
      v_comp_a, v_wh_a1, v_prod_nonser, 4, 200.01, 'Over recovery', 'Basis is 200.00', NULL, v_req_1, NULL
    );
    RAISE EXCEPTION 'FAIL 4D-1: Recovery > basis succeeded.';
  EXCEPTION WHEN OTHERS THEN GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE; IF v_sqlstate <> '22023' THEN RAISE; END IF; END;

  v_res := public.recover_damaged_inventory_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 4, 120.00, 'Approved R1', 'Recovered 4m at 120 INR -> 80 INR impairment', NULL, v_req_1, v_tok_recov_1
  );
  IF (v_res->>'recoveredValueInr')::numeric <> 120.00 OR (v_res->>'impairmentLossInr')::numeric <> 80.00 THEN
    RAISE EXCEPTION 'FAIL 4D-2: Unexpected recovery payload: %', v_res;
  END IF;

  -- Reject R2 -> releases remaining 4 units for write-off -> write-off clears residual basis to 0
  PERFORM public.reject_damage_recovery_request_atomic(v_comp_a, v_req_2, 'Failed final inspection', NULL);
  v_res := public.write_off_damaged_inventory_atomic(
    v_comp_a, v_wh_a1, v_prod_nonser, 4, 'Scrap remaining 4m', 'Written off after R2 rejection', NULL, 'scrap_batch', NULL, v_tok_writeoff_1
  );
  IF (v_res->>'damagedBasisAfterInr')::numeric <> 0.00 THEN
    RAISE EXCEPTION 'FAIL 4E-1: Residual damaged basis did not clear to 0.';
  END IF;

  -- Write-off on deactivated warehouse WH-A4_temp MUST succeed cleanly (5 damaged units)
  v_res := public.write_off_damaged_inventory_atomic(
    v_comp_a, v_wh_a4_temp, v_prod_nonser, 5, 'Deactivated site write-off', 'Scrap damaged cable from retired store', NULL, NULL, NULL, NULL
  );
  IF (v_res->>'damagedQtyAfter')::numeric <> 0 THEN
    RAISE EXCEPTION 'FAIL 4E-2: Write-off on inactive warehouse failed to clear damaged qty.';
  END IF;

  -- Reject serial R_ser1 and write off both INV-004 (after reject) and INV-005
  PERFORM public.reject_damage_recovery_request_atomic(v_comp_a, v_req_serial, 'Frame bent', NULL);
  PERFORM public.write_off_damaged_inventory_atomic(
    v_comp_a, v_wh_a1, v_prod_serial, 2, 'Scrap damaged inverters', 'Written off INV-004 & INV-005', ARRAY['INV-004', 'INV-005'], NULL, NULL, NULL
  );
  SET CONSTRAINTS ALL IMMEDIATE;

  SELECT COUNT(*) INTO v_cnt FROM public.inventory_serial_numbers WHERE company_id = v_comp_a AND serial_number IN ('INV-004', 'INV-005') AND status = 'written_off';
  IF v_cnt <> 2 THEN RAISE EXCEPTION 'FAIL 4F: Expected 2 written_off serials, found %.', v_cnt; END IF;

  -- ==========================================================================
  -- SECTION 5: [AUTH ROLE: authenticated] Idempotency RLS Privacy, Triggers &
  --            Deferred Constraint Failure Verification
  -- ==========================================================================
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  SELECT COUNT(*) INTO v_idemp_visible
  FROM public.inventory_action_idempotency
  WHERE company_id = v_comp_a
    AND action_name IN ('opening_stock', 'stock_adjustment_in', 'stock_adjustment_out', 'damage_recovery_reject', 'damage_recovery', 'damage_writeoff');

  IF v_idemp_visible <> 0 THEN
    RAISE EXCEPTION 'FAIL 5A: Operations user can read % financial idempotency rows via RLS!', v_idemp_visible;
  END IF;

  SELECT COUNT(*) INTO v_idemp_visible
  FROM public.inventory_action_idempotency
  WHERE company_id = v_comp_a
    AND action_name IN ('dispatch_transfer', 'direct_transfer', 'receive_transfer', 'cancel_transfer', 'damage_mark', 'damage_recovery_request', 'damage_recovery_cancel');

  IF v_idemp_visible < 6 THEN
    RAISE EXCEPTION 'FAIL 5B: Expected operational actor to see own operational idempotency rows, saw %.', v_idemp_visible;
  END IF;

  -- [PRIVILEGED TRIGGER & DEFERRED CONSTRAINT CHECK]
  RESET ROLE;

  v_failed := false;
  BEGIN
    UPDATE public.inventory_transfer_lines SET received_good_qty = 0 WHERE id = v_xfer_line_nonser;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate = 'P0001' THEN v_failed := true; ELSE RAISE; END IF;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL 5C: Guard trigger failed to reject monotonic quantity decrease.'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.inventory_transfer_serials WHERE transfer_line_id = v_xfer_line_serial;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate = 'P0001' THEN v_failed := true; ELSE RAISE; END IF;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL 5D: Guard trigger failed to block transfer serial delete.'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.inventory_damage_recovery_request_serials SET is_pending = true WHERE request_id = v_req_serial;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate = 'P0001' THEN v_failed := true; ELSE RAISE; END IF;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL 5E: Guard trigger allowed re-opening released serial reservation.'; END IF;

  -- Deferred failure test: unpaired warehouse_transfer_out MUST fail at SET CONSTRAINTS ALL IMMEDIATE
  v_failed := false;
  BEGIN
    SET CONSTRAINTS ALL DEFERRED;
    INSERT INTO public.inventory_movements (
      company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id,
      transfer_group_id, movement_type, quantity, reason, created_by
    ) VALUES (
      v_comp_a, v_prod_nonser, v_wh_a1, v_wh_a1, v_wh_a2,
      pg_catalog.gen_random_uuid(), 'warehouse_transfer_out', 1, 'Unpaired transfer test', v_owner_a
    );
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION WHEN OTHERS THEN
    GET STACKED DIAGNOSTICS v_sqlstate = RETURNED_SQLSTATE;
    IF v_sqlstate IN ('P0001', '23514') THEN v_failed := true; ELSE RAISE; END IF;
  END;
  SET CONSTRAINTS ALL DEFERRED;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL 5F: Unpaired warehouse_transfer_out passed deferred pair check.'; END IF;

  -- Final cross-table valuation reconciliation check
  SELECT COUNT(*) INTO v_cnt
  FROM public.inventory_balances ib
  LEFT JOIN public.inventory_valuations iv
    ON iv.company_id = ib.company_id AND iv.warehouse_id = ib.warehouse_id AND iv.company_product_id = ib.company_product_id
  WHERE ib.company_id = v_comp_a
    AND (
      ((ib.on_hand_qty > 0 OR ib.damaged_qty > 0) AND iv.id IS NULL)
      OR (ib.on_hand_qty = 0 AND (COALESCE(iv.usable_value_inr, 0) <> 0 OR COALESCE(iv.avg_unit_cost_inr, 0) <> 0))
      OR (ib.damaged_qty = 0 AND COALESCE(iv.damaged_cost_basis_inr, 0) <> 0)
    );
  IF v_cnt <> 0 THEN
    RAISE EXCEPTION 'FAIL 5G: Found % balance/valuation reconciliation inconsistencies.', v_cnt;
  END IF;

  RAISE NOTICE 'ALL MIGRATION 0021 SINGLE-SESSION VERIFICATION CHECKS PASSED (ROLLBACK FOLLOWS).';
END;
$$;

ROLLBACK;

-- ============================================================================
-- SECTION 6: MULTI-SESSION CONCURRENCY VERIFICATION (MANUAL PSQL RUNBOOK)
-- ============================================================================
-- Single-transaction PL/pgSQL blocks cannot test overlapping locks; run these
-- across TWO separate psql connections against a seeded staging database:
--
-- Test 6A — Bidirectional Transfer Deadlock Freedom (W1 -> W2 vs W2 -> W1):
--   Session 1: BEGIN; SELECT public.transfer_inventory_direct_atomic(company, w1, w2, ...); (hold)
--   Session 2: BEGIN; SELECT public.transfer_inventory_direct_atomic(company, w2, w1, ...);
--   Expected : Session 2 blocks on sorted inv_bal advisory lock without SQLSTATE 40P01,
--              then succeeds cleanly once Session 1 commits.
--
-- Test 6B — Concurrent Receive vs Cancel on Same Two-Step Transfer:
--   Session 1: BEGIN; SELECT public.receive_warehouse_transfer_atomic(company, trf_id, ...);
--   Session 2: BEGIN; SELECT public.cancel_warehouse_transfer_atomic(company, trf_id, 'Concurrent cancel');
--   Expected : Session 2 blocks on inv_trf lock; after Session 1 commits full receipt,
--              Session 2 raises 22023 ("in received status and cannot be cancelled").
--
-- Test 6C — Concurrent Recovery Request vs Write-Off / Second Request on Same Serial:
--   Session 1: BEGIN; SELECT public.request_damage_recovery_review_atomic(company, w1, prod_s, 1, ..., ARRAY['SN-1']);
--   Session 2: BEGIN; SELECT public.write_off_damaged_inventory_atomic(company, w1, prod_s, 1, ..., ARRAY['SN-1']);
--   Expected : Session 2 blocks on inv_bal lock; after Session 1 commits, Session 2 fails cleanly
--              with 22023 because SN-1 is reserved by the pending recovery request.
-- ============================================================================
