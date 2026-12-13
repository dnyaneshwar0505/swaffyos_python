-- ============================================================================
-- SWAFFY SOLAR OS — Milestone 3.1.1 / Migration 0018 Transactional Verification
-- Suite (PostgreSQL / RLS / Deferred Triggers / Valuation & Transfer Integrity)
--
-- IMPORTANT — EXECUTION SAFETY & ENVIRONMENT GUARD:
--   - Intended strictly for a designated staging/test PostgreSQL / Supabase
--     database with migrations 0001 through 0018 applied.
--   - Wrapped in `BEGIN; ... ROLLBACK;` using isolated UUID fixtures and zero
--     destructive mutations to existing data.
--   - Requires explicit opt-in session setting:
--       psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 \
--         -c "SET swaffy.confirm_staging_test = 'true';" \
--         -f tests/security/inventory_0018_verification.sql
--   - NOT EXECUTED IN LOCAL SANDBOX (no local PostgreSQL runtime).
--
-- CONCURRENCY LIMITATION:
--   Single-session PL/pgSQL (`DO $$ ... END $$`) tests sequential & commit-time
--   invariants via nested exception subtransactions (`SET CONSTRAINTS ALL IMMEDIATE`).
--   True parallel race conditions MUST be tested using the multi-session
--   concurrency steps documented at the bottom of this file:
--     1. Concurrent `set_default_warehouse_atomic()` calls on the same company
--     2. Concurrent `provision_default_company_warehouse()` calls
--     3. Concurrent `create_company_workspace()` onboarding under load
-- ============================================================================

BEGIN;

DO $$
DECLARE
  v_owner_a   uuid := 'aaaaaaaa-1111-4111-8111-111111111111';
  v_admin_a   uuid := 'aaaaaaaa-2222-4222-8222-222222222222';
  v_ops_a     uuid := 'aaaaaaaa-5555-4555-8555-555555555555';
  v_fin_a     uuid := 'aaaaaaaa-6666-4666-8666-666666666666';
  v_pm_a      uuid := 'aaaaaaaa-7777-4777-8777-777777777777';
  v_sales_a   uuid := 'aaaaaaaa-4444-4444-8444-444444444444';
  v_serv_a    uuid := 'aaaaaaaa-9999-4999-8999-999999999999';
  v_owner_b   uuid := 'bbbbbbbb-1111-4111-8111-111111111111';

  v_company_a uuid;
  v_company_b uuid;
  v_wh_a_def  uuid;
  v_wh_a_2    uuid;
  v_wh_a_site uuid;
  v_wh_b_def  uuid;

  v_prod_a1   uuid;
  v_prod_a2   uuid;
  v_prod_b1   uuid;
  v_lead_a    uuid;
  v_quote_a   uuid;
  v_proj_a    uuid;

  v_mov_issue uuid;
  v_mov_grn   uuid;
  v_mov_tmp   uuid;
  v_xfer_grp1 uuid := 'cccccccc-0001-4000-8000-000000000001';
  v_xfer_grp2 uuid := 'cccccccc-0002-4000-8000-000000000002';

  v_count     integer;
  v_failed    boolean;
  v_role_tag  text;
BEGIN
  -- --------------------------------------------------------------------------
  -- 1. Environment Safety Guard
  -- --------------------------------------------------------------------------
  IF COALESCE(pg_catalog.current_setting('swaffy.confirm_staging_test', true), '') <> 'true' THEN
    RAISE EXCEPTION 'Aborted: Set swaffy.confirm_staging_test = ''true'' on a staging/test database before executing.';
  END IF;

  -- --------------------------------------------------------------------------
  -- 2. Fixture Setup (Isolated Auth Users, Companies, Products, Project)
  -- --------------------------------------------------------------------------
  INSERT INTO auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
  VALUES
    (v_owner_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.owner.a@swaffy-test.example', '{"full_name":"Inv Owner A"}', now(), now()),
    (v_admin_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.admin.a@swaffy-test.example', '{"full_name":"Inv Admin A"}', now(), now()),
    (v_ops_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.ops.a@swaffy-test.example',   '{"full_name":"Inv Ops A"}',   now(), now()),
    (v_fin_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.fin.a@swaffy-test.example',   '{"full_name":"Inv Fin A"}',   now(), now()),
    (v_pm_a,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.pm.a@swaffy-test.example',    '{"full_name":"Inv PM A"}',    now(), now()),
    (v_sales_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.sales.a@swaffy-test.example', '{"full_name":"Inv Sales A"}', now(), now()),
    (v_serv_a,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.serv.a@swaffy-test.example',  '{"full_name":"Inv Serv A"}',  now(), now()),
    (v_owner_b, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'inv.owner.b@swaffy-test.example', '{"full_name":"Inv Owner B"}', now(), now());

  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_company_a := public.create_company_workspace('Inv Test Solar A', 'both', NULL, '#F59E0B');

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  v_company_b := public.create_company_workspace('Inv Test Solar B', 'both', NULL, '#0F172A');
  RESET ROLE;

  INSERT INTO public.company_memberships (company_id, user_id, role, status)
  VALUES
    (v_company_a, v_admin_a, 'company_admin',   'active'),
    (v_company_a, v_ops_a,   'operations',      'active'),
    (v_company_a, v_fin_a,   'finance',         'active'),
    (v_company_a, v_pm_a,    'project_manager', 'active'),
    (v_company_a, v_sales_a, 'sales_executive', 'active'),
    (v_company_a, v_serv_a,  'service',         'active');

  -- Verify onboarding trigger auto-provisioned active default main warehouses with 0 balances/valuations
  SELECT w.id INTO v_wh_a_def
  FROM public.warehouses w
  WHERE w.company_id = v_company_a AND w.is_default AND w.is_active AND w.warehouse_type = 'main';
  IF v_wh_a_def IS NULL THEN
    RAISE EXCEPTION 'FAIL: Company A default warehouse was not provisioned.';
  END IF;

  SELECT w.id INTO v_wh_b_def
  FROM public.warehouses w
  WHERE w.company_id = v_company_b AND w.is_default;
  IF v_wh_b_def IS NULL THEN
    RAISE EXCEPTION 'FAIL: Company B default warehouse was not provisioned.';
  END IF;

  SELECT COUNT(*) INTO v_count
  FROM public.inventory_balances b
  WHERE b.company_id IN (v_company_a, v_company_b);
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Default warehouse provisioning fabricated inventory balances.';
  END IF;

  -- Idempotency check on provisioning helper
  PERFORM private.provision_default_company_warehouse(v_company_a, v_owner_a);
  SELECT COUNT(*) INTO v_count FROM public.warehouses WHERE company_id = v_company_a;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Re-running default warehouse provisioning created duplicate rows.';
  END IF;

  -- Create secondary main and site warehouses + products + project
  INSERT INTO public.warehouses (company_id, name, code, warehouse_type, is_default, is_active, created_by)
  VALUES (v_company_a, 'Hub Main 2', 'HUB2', 'main', false, true, v_owner_a)
  RETURNING id INTO v_wh_a_2;

  INSERT INTO public.warehouses (company_id, name, code, warehouse_type, is_default, is_active, created_by)
  VALUES (v_company_a, 'Site Depot 1', 'SITE1', 'site', false, true, v_ops_a)
  RETURNING id INTO v_wh_a_site;

  INSERT INTO public.company_products (id, company_id, name, category, created_by)
  VALUES
    (pg_catalog.gen_random_uuid(), v_company_a, '550W Mono Panel', 'solar_panel', v_owner_a) RETURNING id INTO v_prod_a1;
  INSERT INTO public.company_products (id, company_id, name, category, created_by)
  VALUES
    (pg_catalog.gen_random_uuid(), v_company_a, '5kW Hybrid Inverter', 'hybrid_inverter', v_owner_a) RETURNING id INTO v_prod_a2;
  INSERT INTO public.company_products (id, company_id, name, category, created_by)
  VALUES
    (pg_catalog.gen_random_uuid(), v_company_b, 'Beta Panel', 'solar_panel', v_owner_b) RETURNING id INTO v_prod_b1;

  INSERT INTO public.leads (id, company_id, customer_name, phone, requirement_type, assigned_to, created_by)
  VALUES (pg_catalog.gen_random_uuid(), v_company_a, 'Inv Customer', '9876543210', 'residential', v_sales_a, v_owner_a)
  RETURNING id INTO v_lead_a;

  INSERT INTO public.quotations (
    id, company_id, lead_id, quotation_number, segment, status, customer_name,
    subtotal_inr, tax_total_inr, grand_total_inr, created_by
  ) VALUES (
    pg_catalog.gen_random_uuid(), v_company_a, v_lead_a, 'QT-INV-001', 'residential', 'converted',
    'Inv Customer', 100000, 18000, 118000, v_owner_a
  ) RETURNING id INTO v_quote_a;

  INSERT INTO public.projects (
    id, company_id, project_number, project_name, source_quotation_id, lead_id,
    segment, customer_name, assigned_pm_user_id, created_by
  ) VALUES (
    pg_catalog.gen_random_uuid(), v_company_a, 'PRJ-2026-9901', 'Inv Project A', v_quote_a, v_lead_a,
    'residential', 'Inv Customer', v_pm_a, v_owner_a
  ) RETURNING id INTO v_proj_a;

  -- Seed zero-qty opening balance row WITHOUT valuation (must commit cleanly!)
  INSERT INTO public.inventory_balances (company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty)
  VALUES (v_company_a, v_wh_a_site, v_prod_a2, 0, 0, 0);

  -- Seed positive balance + matching valuation in same transaction
  INSERT INTO public.inventory_balances (company_id, warehouse_id, company_product_id, on_hand_qty, reserved_qty, damaged_qty)
  VALUES (v_company_a, v_wh_a_def, v_prod_a1, 10, 2, 2);

  INSERT INTO public.inventory_valuations (company_id, warehouse_id, company_product_id, usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr)
  VALUES (v_company_a, v_wh_a_def, v_prod_a1, 10000.00, 1000.0000, 2000.00);

  -- Seed valid movements for provenance & RLS tests
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'grn_receipt', 10, v_ops_a)
  RETURNING id INTO v_mov_grn;

  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, project_id, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'project_issue', 4, v_proj_a, v_ops_a)
  RETURNING id INTO v_mov_issue;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, unit_cost_inr,
    usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr, created_by
  ) VALUES (
    v_company_a, v_mov_grn, 0, 10, 1000.0000, 0.00, 10000.00, 10000.00, v_fin_a
  );

  -- --------------------------------------------------------------------------
  -- 3. Role-Based RLS Denial & Allowance Checks + Cross-Tenant Isolation
  -- --------------------------------------------------------------------------
  -- A. project_manager must NOT see warehouses, inventory_balances, movements, valuations, or costs
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_pm_a::text, 'role', 'authenticated')::text, true);

  SELECT COUNT(*) INTO v_count FROM public.warehouses;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: PM saw warehouses rows directly.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_balances;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: PM saw inventory_balances.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_movements;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: PM saw inventory_movements.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_valuations;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: PM saw inventory_valuations.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_movement_costs;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: PM saw inventory_movement_costs.'; END IF;

  -- B. operations sees Company A warehouses/balances/movements ONLY, zero Company B, and ZERO valuations/costs
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);

  SELECT COUNT(*) INTO v_count FROM public.warehouses WHERE company_id = v_company_b;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Cross-tenant warehouse leak to operations.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.warehouses WHERE company_id = v_company_a;
  IF v_count <> 3 THEN RAISE EXCEPTION 'FAIL: Operations did not see Company A warehouses.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_valuations;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Operations read inventory_valuations.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_movement_costs;
  IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Operations read inventory_movement_costs.'; END IF;

  -- Direct client writes to operational balances must fail for operations
  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_balances (company_id, warehouse_id, company_product_id, on_hand_qty)
    VALUES (v_company_a, v_wh_a_2, v_prod_a2, 5);
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Direct client INSERT on inventory_balances succeeded.'; END IF;

  -- Operations blocked from modifying is_default or warehouse_type or creating main warehouse
  v_failed := false;
  BEGIN
    INSERT INTO public.warehouses (company_id, name, warehouse_type, is_default, created_by)
    VALUES (v_company_a, 'Rogue Main', 'main', false, v_ops_a);
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Operations created a main warehouse.'; END IF;

  v_failed := false;
  BEGIN
    UPDATE public.warehouses SET is_default = false WHERE id = v_wh_a_def;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Operations cleared is_default on default warehouse.'; END IF;

  -- C. finance sees valuations & movement_costs for Company A ONLY
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_fin_a::text, 'role', 'authenticated')::text, true);
  SELECT COUNT(*) INTO v_count FROM public.inventory_valuations WHERE company_id = v_company_a;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: Finance could not read Company A inventory_valuations.'; END IF;
  SELECT COUNT(*) INTO v_count FROM public.inventory_movement_costs WHERE company_id = v_company_a;
  IF v_count <> 1 THEN RAISE EXCEPTION 'FAIL: Finance could not read Company A inventory_movement_costs.'; END IF;

  -- D. sales_executive & service excluded from all 5 inventory tables
  FOREACH v_role_tag IN ARRAY ARRAY[v_sales_a::text, v_serv_a::text] LOOP
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_role_tag, 'role', 'authenticated')::text, true);
    SELECT COUNT(*) INTO v_count FROM public.warehouses;
    IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Unauthorized role read warehouses.'; END IF;
    SELECT COUNT(*) INTO v_count FROM public.inventory_balances;
    IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Unauthorized role read balances.'; END IF;
    SELECT COUNT(*) INTO v_count FROM public.inventory_valuations;
    IF v_count <> 0 THEN RAISE EXCEPTION 'FAIL: Unauthorized role read valuations.'; END IF;
  END LOOP;

  -- E. owner switches default warehouse via atomic RPC; non-admin fails; sole default removal rejected
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops_a::text, 'role', 'authenticated')::text, true);
  v_failed := false;
  BEGIN
    PERFORM public.set_default_warehouse_atomic(v_company_a, v_wh_a_2);
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Operations called set_default_warehouse_atomic.'; END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  PERFORM public.set_default_warehouse_atomic(v_company_a, v_wh_a_2);

  v_failed := false;
  BEGIN
    UPDATE public.warehouses SET is_default = false WHERE id = v_wh_a_2;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Clearing sole default warehouse passed commit check.'; END IF;
  RESET ROLE;

  -- --------------------------------------------------------------------------
  -- 4. Transfer Pair Commit-Time Validation (MEDIUM-1)
  -- --------------------------------------------------------------------------
  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id,
    transfer_group_id, movement_type, quantity, created_by
  ) VALUES
    (v_company_a, v_prod_a1, v_wh_a_def, v_wh_a_def, v_wh_a_2, v_xfer_grp1, 'warehouse_transfer_out', 2, v_ops_a),
    (v_company_a, v_prod_a1, v_wh_a_2,   v_wh_a_def, v_wh_a_2, v_xfer_grp1, 'warehouse_transfer_in',  2, v_ops_a);
  SET CONSTRAINTS ALL IMMEDIATE;

  -- Orphan transfer rejected
  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movements (
      company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id,
      transfer_group_id, movement_type, quantity, created_by
    ) VALUES
      (v_company_a, v_prod_a1, v_wh_a_def, v_wh_a_def, v_wh_a_2, v_xfer_grp2, 'warehouse_transfer_out', 2, v_ops_a);
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Orphan warehouse_transfer_out validated.'; END IF;

  -- Mismatched OUT vs IN quantity rejected
  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movements (
      company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id,
      transfer_group_id, movement_type, quantity, created_by
    ) VALUES
      (v_company_a, v_prod_a1, v_wh_a_def, v_wh_a_def, v_wh_a_2, v_xfer_grp2, 'warehouse_transfer_out', 2, v_ops_a),
      (v_company_a, v_prod_a1, v_wh_a_2,   v_wh_a_def, v_wh_a_2, v_xfer_grp2, 'warehouse_transfer_in',  3, v_ops_a);
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Mismatched transfer pair quantities passed validation.'; END IF;

  -- Cross-company composite FK / transfer_group_id reuse rejected
  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movements (
      company_id, company_product_id, warehouse_id, source_warehouse_id, destination_warehouse_id,
      transfer_group_id, movement_type, quantity, created_by
    ) VALUES
      (v_company_b, v_prod_b1, v_wh_b_def, v_wh_b_def, v_wh_a_2, v_xfer_grp1, 'warehouse_transfer_out', 1, v_owner_b);
  EXCEPTION
    WHEN foreign_key_violation OR unique_violation OR raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Cross-company composite FK or transfer_group_id allowed.'; END IF;

  -- --------------------------------------------------------------------------
  -- 5. Damage Recovery Conservation & Source-Issue Validation (MEDIUM-3A & 3B)
  -- --------------------------------------------------------------------------
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'damage_recovery', 1, 'Re-certified spare', v_ops_a)
  RETURNING id INTO v_mov_tmp;

  -- Invalid impaired recovery math rejected
  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
      unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
      damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
      recovered_value_inr, impairment_loss_inr, created_by
    ) VALUES (
      v_company_a, v_mov_tmp, 10, 11, 2, 1, 600.0000,
      10000.00, 10600.00, 600.00,
      2000.00, 1000.00, -1000.00,
      600.00, 100.00, v_fin_a
    );
  EXCEPTION
    WHEN check_violation OR raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Invalid recovery conservation (600 + 100 != 1000) was accepted.'; END IF;

  -- Valid zero-value recovery (100% impairment) accepted
  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, impairment_loss_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, 10, 11, 2, 1, 0.0000,
    10000.00, 10000.00, 0.00,
    2000.00, 1000.00, -1000.00,
    0.00, 1000.00, v_fin_a
  );

  -- Invalid source_issue_movement_id referencing grn_receipt (non-issue) rejected
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, project_id, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'project_return_good', 1, v_proj_a, v_ops_a)
  RETURNING id INTO v_mov_tmp;

  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, source_issue_movement_id, qty_before, qty_after, unit_cost_inr,
      usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr, created_by
    ) VALUES (
      v_company_a, v_mov_tmp, v_mov_grn, 10, 11, 1000.0000, 10000.00, 11000.00, 1000.00, v_fin_a
    );
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: source_issue_movement_id pointing to grn_receipt was accepted.'; END IF;

  -- Valid project_return_good anchored to project_issue accepted
  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, source_issue_movement_id, qty_before, qty_after, unit_cost_inr,
    usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, v_mov_issue, 10, 11, 1000.0000, 10000.00, 11000.00, 1000.00, v_fin_a
  );

  -- 5B. project_return_damaged accounting & damaged-stock balance reconciliation
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, project_id, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'project_return_damaged', 1, v_proj_a, v_ops_a)
  RETURNING id INTO v_mov_tmp;

  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, source_issue_movement_id, qty_before, qty_after,
      damaged_qty_before, damaged_qty_after, unit_cost_inr,
      usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
      damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr, created_by
    ) VALUES (
      v_company_a, v_mov_tmp, v_mov_issue, 10, 11, 2, 2, 1000.0000,
      10000.00, 11000.00, 1000.00, 2000.00, 2000.00, 0.00, v_fin_a
    );
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: project_return_damaged falsely credited usable inventory.'; END IF;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, source_issue_movement_id, qty_before, qty_after,
    damaged_qty_before, damaged_qty_after, unit_cost_inr,
    usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, v_mov_issue, 10, 10, 2, 3, 1000.0000,
    10000.00, 10000.00, 0.00, 2000.00, 3000.00, 1000.00, v_fin_a
  );

  -- 5C. damage_writeoff conservation (damaged qty, damaged basis, write-off expense)
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'damage_writeoff', 1, 'Cracked cell write-off', v_ops_a)
  RETURNING id INTO v_mov_tmp;

  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
      unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
      damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
      writeoff_expense_inr, created_by
    ) VALUES (
      v_company_a, v_mov_tmp, 10, 10, 2, 1, 1000.0000,
      10000.00, 10000.00, 0.00, 2000.00, 1000.00, -1000.00, 500.00, v_fin_a
    );
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: damage_writeoff accepted mismatched writeoff_expense_inr.'; END IF;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    writeoff_expense_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, 10, 10, 2, 1, 1000.0000,
    10000.00, 10000.00, 0.00, 2000.00, 1000.00, -1000.00, 1000.00, v_fin_a
  );

  -- 5D. stock_adjustment_out write-off conservation (mismatch rejected, exact & zero-value accepted)
  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'stock_adjustment_out', 1, 'Cycle count shrinkage', v_ops_a)
  RETURNING id INTO v_mov_tmp;

  v_failed := false;
  BEGIN
    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, qty_before, qty_after, unit_cost_inr,
      usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
      writeoff_expense_inr, created_by
    ) VALUES (
      v_company_a, v_mov_tmp, 10, 9, 500.0000, 10000.00, 9500.00, -500.00, 600.00, v_fin_a
    );
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: stock_adjustment_out accepted mismatched writeoff_expense_inr.'; END IF;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, unit_cost_inr,
    usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    writeoff_expense_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, 10, 9, 500.0000, 10000.00, 9500.00, -500.00, 500.00, v_fin_a
  );

  INSERT INTO public.inventory_movements (company_id, company_product_id, warehouse_id, movement_type, quantity, reason, created_by)
  VALUES (v_company_a, v_prod_a1, v_wh_a_def, 'stock_adjustment_out', 1, 'Zero-cost warranty adjustment', v_ops_a)
  RETURNING id INTO v_mov_tmp;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, unit_cost_inr,
    usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    writeoff_expense_inr, created_by
  ) VALUES (
    v_company_a, v_mov_tmp, 10, 9, 0.0000, 0.00, 0.00, 0.00, 0.00, v_fin_a
  );

  -- --------------------------------------------------------------------------
  -- 6. Balance <-> Valuation Deferred Consistency & Append-Only Checks
  -- --------------------------------------------------------------------------
  v_failed := false;
  BEGIN
    UPDATE public.inventory_balances
    SET on_hand_qty = 0, reserved_qty = 0
    WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_a1;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Zero on_hand_qty with non-zero usable_value_inr validated.'; END IF;

  -- Deleting valuation row while stock remains must fail at deferred commit check
  v_failed := false;
  BEGIN
    DELETE FROM public.inventory_valuations
    WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_a1;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Deleted inventory_valuations while stock remained.'; END IF;

  -- Deleting balance row while valuation remains must fail immediately via ON DELETE RESTRICT
  v_failed := false;
  BEGIN
    DELETE FROM public.inventory_balances
    WHERE company_id = v_company_a AND warehouse_id = v_wh_a_def AND company_product_id = v_prod_a1;
  EXCEPTION
    WHEN foreign_key_violation OR raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: Deleted inventory_balances while valuation remained.'; END IF;

  -- Append-only ledger UPDATE/DELETE blocked
  v_failed := false;
  BEGIN
    UPDATE public.inventory_movements SET quantity = 999 WHERE id = v_mov_grn;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: inventory_movements UPDATE succeeded.'; END IF;

  v_failed := false;
  BEGIN
    DELETE FROM public.inventory_movement_costs WHERE movement_id = v_mov_grn;
  EXCEPTION
    WHEN raise_exception THEN
      v_failed := true;
  END;
  IF NOT v_failed THEN RAISE EXCEPTION 'FAIL: inventory_movement_costs DELETE succeeded.'; END IF;

  RAISE NOTICE 'ALL STAGING MIGRATION 0018 ASSERTIONS PASSED (rolling back fixture transaction).';
END
$$;

ROLLBACK;

-- ============================================================================
-- MANUAL MULTI-SESSION CONCURRENCY VERIFICATION PROCEDURE (Staging Only)
-- ============================================================================
-- Run in two concurrent psql terminals against a clean staging database:
--
-- Test A — Concurrent Default Switch:
--   Session 1: BEGIN; SELECT public.set_default_warehouse_atomic(<company_id>, <hub_2_id>); (hold)
--   Session 2: BEGIN; SELECT public.set_default_warehouse_atomic(<company_id>, <hub_1_id>);
--   Expected: Session 2 waits on advisory/row locks without deadlock; after Session 1
--             commits, Session 2 switches cleanly; exactly 1 active default remains.
--
-- Test B — Concurrent Direct Default Removal:
--   Session 1 (admin): BEGIN; UPDATE public.warehouses SET is_default = false WHERE id = <def_id>; COMMIT;
--   Expected: COMMIT fails with 'must maintain exactly one active main default warehouse'.
-- ============================================================================
