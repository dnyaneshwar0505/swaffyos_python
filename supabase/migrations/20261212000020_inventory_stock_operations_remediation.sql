-- ============================================================================
-- SWAFFY SOLAR OS — MIGRATION 0020 (LOCAL ONLY — NOT DEPLOYED)
-- Milestone 3.1.3.2 Remediation: Concurrency, Idempotency Replay Order,
-- Numeric Bounds & Serial Identity Protection
-- ============================================================================
-- Forward-only remediation for Migration 0019 independent audit findings:
--   - M-01: Run idempotency lock & lookup BEFORE mutable warehouse/product
--           checks and FOR SHARE row locks in opening_stock and adjustment RPCs,
--           using canonical serial fingerprint extraction directly from input.
--   - M-02: Acquire deterministic transaction-scoped advisory lock per
--           (company_id, warehouse_id, company_product_id) consistently across all
--           4 stock RPCs after idempotency lookup to serialize cold-start rows.
--   - L-01: Enforce explicit resulting usable_value_inr (numeric(16,2)),
--           avg_unit_cost_inr (numeric(16,4)), on_hand_qty (numeric(12,3)), and
--           cumulative_writeoff_inr (numeric(16,2)) bounds prior to casts.
--   - L-02: Guard immutable identity columns on public.inventory_serial_numbers
--           via BEFORE UPDATE trigger private.guard_inventory_serial_write().
-- Note: Migrations 0001–0019 remain strictly unmodified.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. L-02: Serial Identity Field Immutability Guard
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_inventory_serial_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.serial_number IS DISTINCT FROM OLD.serial_number
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Serial number identity fields cannot be modified.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_serial_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_serial_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_serial_numbers_guard_write
  ON public.inventory_serial_numbers;
CREATE TRIGGER trg_inventory_serial_numbers_guard_write
  BEFORE UPDATE ON public.inventory_serial_numbers
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_serial_write();

-- ----------------------------------------------------------------------------
-- 2. M-01 & M-02 Shared Private Helpers
-- ----------------------------------------------------------------------------
-- Transaction-scoped advisory lock for a single (company, warehouse, product) key.
-- Hash collisions can only serialize distinct keys without compromising correctness,
-- and Migration 0018 unique indexes remain enforced as the final DB guard.
CREATE OR REPLACE FUNCTION private.acquire_inventory_balance_lock(
  _company_id uuid,
  _warehouse_id uuid,
  _company_product_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF _company_id IS NULL OR _warehouse_id IS NULL OR _company_product_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'inv_bal:' || _company_id::text || ':' || _warehouse_id::text || ':' || _company_product_id::text,
      0
    )
  );
END;
$$;

ALTER FUNCTION private.acquire_inventory_balance_lock(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.acquire_inventory_balance_lock(uuid, uuid, uuid) FROM PUBLIC;

-- Pure pre-lock serial normalization & deterministic sorted fingerprint helper.
-- Rejects nulls, blanks, oversized strings, and case-insensitive duplicates
-- without needing to read or lock public.company_products first.
CREATE OR REPLACE FUNCTION private.build_inventory_serial_fingerprint(
  _serial_numbers text[]
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw text;
  v_trimmed text;
  v_normalized text;
  v_seen text[] := ARRAY[]::text[];
  v_fingerprint text := '[]';
BEGIN
  IF _serial_numbers IS NULL OR COALESCE(pg_catalog.array_length(_serial_numbers, 1), 0) = 0 THEN
    RETURN '[]';
  END IF;

  IF pg_catalog.array_length(_serial_numbers, 1) > 10000 THEN
    RAISE EXCEPTION 'Cannot process more than 10,000 serial numbers in a single operation.'
      USING ERRCODE = '22023';
  END IF;

  FOREACH v_raw IN ARRAY _serial_numbers LOOP
    IF v_raw IS NULL THEN
      RAISE EXCEPTION 'Serial numbers cannot contain null values.'
        USING ERRCODE = '22023';
    END IF;

    v_trimmed := pg_catalog.btrim(v_raw);
    IF pg_catalog.length(v_trimmed) < 1 OR pg_catalog.length(v_trimmed) > 120 THEN
      RAISE EXCEPTION 'Each serial number must be between 1 and 120 non-whitespace characters.'
        USING ERRCODE = '22023';
    END IF;

    v_normalized := pg_catalog.lower(v_trimmed);
    IF v_normalized = ANY(v_seen) THEN
      RAISE EXCEPTION 'Duplicate serial number "%" submitted in request.', v_trimmed
        USING ERRCODE = '23505';
    END IF;

    v_seen := pg_catalog.array_append(v_seen, v_normalized);
  END LOOP;

  SELECT COALESCE(pg_catalog.jsonb_agg(s ORDER BY s)::text, '[]')
  INTO v_fingerprint
  FROM pg_catalog.unnest(v_seen) AS s;

  RETURN v_fingerprint;
END;
$$;

ALTER FUNCTION private.build_inventory_serial_fingerprint(text[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.build_inventory_serial_fingerprint(text[]) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. Remediated RPCs with Uniform Lock Ordering:
--    1) Auth + Active Membership + Role + Basic Request Validation
--    2) inv_idem advisory lock + lookup_inventory_idempotency (M-01)
--    3) inv_bal advisory lock on (company_id, warehouse_id, company_product_id) (M-02)
--    4) warehouses (FOR SHARE) -> company_products (FOR SHARE)
--    5) inventory_balances (FOR UPDATE) -> inventory_valuations (FOR UPDATE)
--    6) inventory_serial_numbers (ORDER BY id FOR UPDATE)
-- ----------------------------------------------------------------------------

-- A. public.set_inventory_reorder_level_atomic (M-02 cold-start serialization)
CREATE OR REPLACE FUNCTION public.set_inventory_reorder_level_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_reorder_level numeric DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_reorder_level numeric(12, 3);
  v_reason text;
  v_fingerprint text;
  v_cached jsonb;
  v_wh_active boolean;
  v_prod_archived boolean;
  v_bal public.inventory_balances%ROWTYPE;
  v_balance_id uuid;
  v_prev_reorder numeric(12, 3);
  v_changed boolean := false;
  v_audit_id uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance', 'operations']
     ) THEN
    RAISE EXCEPTION 'Only authorized inventory operators can update reorder levels.'
      USING ERRCODE = '42501';
  END IF;

  IF p_reorder_level IS NOT NULL THEN
    IF p_reorder_level < 0 OR p_reorder_level > 999999999.999 THEN
      RAISE EXCEPTION 'Reorder level must be between 0 and 999999999.999.'
        USING ERRCODE = '22023';
    END IF;
    IF p_reorder_level <> pg_catalog.round(p_reorder_level, 3) THEN
      RAISE EXCEPTION 'Reorder level supports at most 3 decimal places.'
        USING ERRCODE = '22023';
    END IF;
    v_reorder_level := pg_catalog.round(p_reorder_level, 3)::numeric(12, 3);
  ELSE
    v_reorder_level := NULL;
  END IF;

  IF p_reason IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_reason)) > 0 THEN
    v_reason := pg_catalog.btrim(p_reason);
    IF pg_catalog.length(v_reason) > 300 THEN
      RAISE EXCEPTION 'Reorder level reason must be 300 characters or fewer.'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_reason := NULL;
  END IF;

  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || COALESCE(v_reorder_level::text, 'NULL') || '|' || COALESCE(v_reason, '');

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'set_reorder_level',
      v_actor,
      v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  SELECT w.is_active
  INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Reorder levels cannot be updated for an inactive warehouse.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_archived
  INTO v_prod_archived
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id
    AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF v_prod_archived AND v_reorder_level IS NOT NULL THEN
    RAISE EXCEPTION 'Cannot configure a positive or zero reorder level for an archived product.'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id
    AND ib.warehouse_id = p_warehouse_id
    AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    v_prev_reorder := NULL;
    INSERT INTO public.inventory_balances (
      company_id,
      warehouse_id,
      company_product_id,
      on_hand_qty,
      reserved_qty,
      damaged_qty,
      reorder_level,
      updated_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      0,
      0,
      0,
      v_reorder_level,
      v_actor
    )
    RETURNING id INTO v_balance_id;
  ELSE
    v_balance_id := v_bal.id;
    v_prev_reorder := v_bal.reorder_level;

    UPDATE public.inventory_balances ib
    SET reorder_level = v_reorder_level,
        updated_by = v_actor
    WHERE ib.id = v_balance_id;
  END IF;

  v_changed := (v_prev_reorder IS DISTINCT FROM v_reorder_level);

  IF v_changed THEN
    INSERT INTO public.inventory_reorder_audit_logs (
      company_id,
      warehouse_id,
      company_product_id,
      balance_id,
      previous_reorder_level,
      new_reorder_level,
      reason,
      changed_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      v_balance_id,
      v_prev_reorder,
      v_reorder_level,
      v_reason,
      v_actor
    )
    RETURNING id INTO v_audit_id;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_balance_id,
    'auditLogId', v_audit_id,
    'previousReorderLevel', v_prev_reorder,
    'newReorderLevel', v_reorder_level,
    'changed', v_changed,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'set_reorder_level',
      v_actor,
      v_fingerprint,
      NULL,
      v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.set_inventory_reorder_level_atomic(uuid, uuid, uuid, numeric, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_inventory_reorder_level_atomic(uuid, uuid, uuid, numeric, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_inventory_reorder_level_atomic(uuid, uuid, uuid, numeric, text, uuid) TO authenticated;

-- B. public.record_opening_stock_atomic (M-01, M-02, L-01)
CREATE OR REPLACE FUNCTION public.record_opening_stock_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_quantity numeric,
  p_unit_cost_inr numeric,
  p_serial_numbers text[] DEFAULT NULL,
  p_reason text DEFAULT 'Opening stock balance',
  p_notes text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_qty numeric(12, 3);
  v_unit_cost numeric(16, 4);
  v_reason text;
  v_notes text;
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_raw_value numeric;
  v_raw_avg numeric;
  v_value_delta numeric(16, 2);
  v_avg_after numeric(16, 4);
  v_wh_active boolean;
  v_prod_archived boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_bal public.inventory_balances%ROWTYPE;
  v_balance_id uuid;
  v_val public.inventory_valuations%ROWTYPE;
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_serial_text text;
  v_serial_id uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can record opening stock.'
      USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 THEN
    RAISE EXCEPTION 'Opening stock quantity must be greater than zero and within supported limits.'
      USING ERRCODE = '22023';
  END IF;
  IF p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Opening stock quantity supports at most 3 decimal places.'
      USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  IF p_unit_cost_inr IS NULL OR p_unit_cost_inr < 0 OR p_unit_cost_inr > 999999999999.9999 THEN
    RAISE EXCEPTION 'Explicit non-negative unit cost is required for opening stock.'
      USING ERRCODE = '22023';
  END IF;
  IF p_unit_cost_inr <> pg_catalog.round(p_unit_cost_inr, 4) THEN
    RAISE EXCEPTION 'Unit cost supports at most 4 decimal places.'
      USING ERRCODE = '22023';
  END IF;
  v_unit_cost := pg_catalog.round(p_unit_cost_inr, 4)::numeric(16, 4);

  v_reason := COALESCE(NULLIF(pg_catalog.btrim(p_reason), ''), 'Opening stock balance');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Opening stock reason must be between 3 and 300 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF p_notes IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_notes)) > 0 THEN
    v_notes := pg_catalog.btrim(p_notes);
    IF pg_catalog.length(v_notes) > 2000 THEN
      RAISE EXCEPTION 'Notes must be 2000 characters or fewer.'
        USING ERRCODE = '22023';
    END IF;
  ELSE
    v_notes := NULL;
  END IF;

  -- L-01: Validate resulting value and avg cost before acquiring locks or mutating
  v_raw_value := pg_catalog.round((v_qty::numeric * v_unit_cost::numeric), 2);
  IF v_raw_value < 0 OR v_raw_value > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting usable stock value exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;
  v_value_delta := v_raw_value::numeric(16, 2);

  v_raw_avg := pg_catalog.round(v_raw_value / v_qty::numeric, 4);
  IF v_raw_avg < 0 OR v_raw_avg > 999999999999.9999 THEN
    RAISE EXCEPTION 'Resulting average unit cost exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;
  v_avg_after := v_raw_avg::numeric(16, 4);

  -- M-01: Build canonical serial fingerprint directly from input and resolve idempotency
  -- BEFORE locking or checking mutable warehouse/product state.
  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || v_unit_cost::text || '|'
    || v_serial_fp || '|' || v_reason || '|' || COALESCE(v_notes, '');

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'opening_stock',
      v_actor,
      v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- M-02: Serialize cold-start and existing-row mutations per (company, warehouse, product)
  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  -- Deterministic lock order: warehouses -> company_products -> inventory_balances -> inventory_valuations
  SELECT w.is_active
  INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Opening stock cannot be recorded for an inactive warehouse.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_archived, cp.is_serial_tracked
  INTO v_prod_archived, v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id
    AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF v_prod_archived THEN
    RAISE EXCEPTION 'Opening stock cannot be recorded for an archived product.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cs.cleaned_serials
  INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  SELECT *
  INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id
    AND ib.warehouse_id = p_warehouse_id
    AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF FOUND AND (v_bal.on_hand_qty <> 0 OR v_bal.reserved_qty <> 0 OR v_bal.damaged_qty <> 0) THEN
    RAISE EXCEPTION 'Opening stock can only be recorded before non-zero stock exists for this warehouse product.'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.inventory_movements im
    WHERE im.company_id = p_company_id
      AND im.warehouse_id = p_warehouse_id
      AND im.company_product_id = p_company_product_id
  ) THEN
    RAISE EXCEPTION 'Opening stock cannot be recorded because stock movements already exist for this warehouse product.'
      USING ERRCODE = '22023';
  END IF;

  IF v_bal.id IS NULL THEN
    INSERT INTO public.inventory_balances (
      company_id,
      warehouse_id,
      company_product_id,
      on_hand_qty,
      reserved_qty,
      damaged_qty,
      last_movement_at,
      updated_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      v_qty,
      0,
      0,
      v_now,
      v_actor
    )
    RETURNING id INTO v_balance_id;
  ELSE
    v_balance_id := v_bal.id;
    UPDATE public.inventory_balances ib
    SET on_hand_qty = v_qty,
        last_movement_at = v_now,
        updated_by = v_actor
    WHERE ib.id = v_balance_id;
  END IF;

  SELECT *
  INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id
    AND iv.warehouse_id = p_warehouse_id
    AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.inventory_valuations (
      company_id,
      warehouse_id,
      company_product_id,
      usable_value_inr,
      avg_unit_cost_inr,
      damaged_cost_basis_inr,
      cumulative_writeoff_inr,
      cumulative_impairment_inr,
      last_valued_at,
      updated_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      v_value_delta,
      v_avg_after,
      0,
      0,
      0,
      v_now,
      v_actor
    );
  ELSE
    UPDATE public.inventory_valuations iv
    SET usable_value_inr = v_value_delta,
        avg_unit_cost_inr = v_avg_after,
        last_valued_at = v_now,
        updated_by = v_actor
    WHERE iv.id = v_val.id;
  END IF;

  INSERT INTO public.inventory_movements (
    company_id,
    company_product_id,
    warehouse_id,
    movement_type,
    quantity,
    reason,
    notes,
    created_by
  )
  VALUES (
    p_company_id,
    p_company_product_id,
    p_warehouse_id,
    'opening_stock',
    v_qty,
    v_reason,
    v_notes,
    v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id,
    movement_id,
    qty_before,
    qty_after,
    damaged_qty_before,
    damaged_qty_after,
    unit_cost_inr,
    usable_value_before_inr,
    usable_value_after_inr,
    usable_value_delta_inr,
    damaged_basis_before_inr,
    damaged_basis_after_inr,
    damaged_basis_delta_inr,
    recovered_value_inr,
    writeoff_expense_inr,
    impairment_loss_inr,
    created_by
  )
  VALUES (
    p_company_id,
    v_movement_id,
    0,
    v_qty,
    0,
    0,
    v_unit_cost,
    0,
    v_value_delta,
    v_value_delta,
    0,
    0,
    0,
    NULL,
    0,
    0,
    v_actor
  );

  IF v_is_serial_tracked THEN
    FOREACH v_serial_text IN ARRAY v_clean_serials LOOP
      INSERT INTO public.inventory_serial_numbers (
        company_id,
        company_product_id,
        warehouse_id,
        serial_number,
        status,
        notes,
        created_by,
        updated_by
      )
      VALUES (
        p_company_id,
        p_company_product_id,
        p_warehouse_id,
        v_serial_text,
        'available',
        v_notes,
        v_actor,
        v_actor
      )
      RETURNING id INTO v_serial_id;

      INSERT INTO public.inventory_movement_serials (
        company_id,
        movement_id,
        company_product_id,
        serial_id
      )
      VALUES (
        p_company_id,
        v_movement_id,
        p_company_product_id,
        v_serial_id
      );
    END LOOP;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_balance_id,
    'movementId', v_movement_id,
    'movementType', 'opening_stock',
    'quantity', v_qty,
    'unitCostInr', v_unit_cost,
    'usableValueAfterInr', v_value_delta,
    'avgUnitCostAfterInr', v_avg_after,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'opening_stock',
      v_actor,
      v_fingerprint,
      v_movement_id,
      v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.record_opening_stock_atomic(uuid, uuid, uuid, numeric, numeric, text[], text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_opening_stock_atomic(uuid, uuid, uuid, numeric, numeric, text[], text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_opening_stock_atomic(uuid, uuid, uuid, numeric, numeric, text[], text, text, uuid) TO authenticated;

-- C. public.record_stock_adjustment_in_atomic (M-01, M-02, L-01)
CREATE OR REPLACE FUNCTION public.record_stock_adjustment_in_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_quantity numeric,
  p_unit_cost_inr numeric,
  p_reason text,
  p_notes text,
  p_serial_numbers text[] DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_qty numeric(12, 3);
  v_unit_cost numeric(16, 4);
  v_reason text;
  v_notes text;
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_wh_active boolean;
  v_prod_archived boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_balance_id uuid;
  v_qty_before numeric(12, 3) := 0;
  v_raw_qty_after numeric;
  v_qty_after numeric(12, 3);
  v_damaged_before numeric(12, 3) := 0;
  v_usable_before numeric(16, 2) := 0;
  v_raw_usable_delta numeric;
  v_raw_usable_after numeric;
  v_raw_avg_after numeric;
  v_usable_delta numeric(16, 2);
  v_usable_after numeric(16, 2);
  v_avg_after numeric(16, 4);
  v_damaged_basis_before numeric(16, 2) := 0;
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_serial_text text;
  v_serial_id uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can record positive stock adjustments.'
      USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 THEN
    RAISE EXCEPTION 'Adjustment quantity must be greater than zero and within supported limits.'
      USING ERRCODE = '22023';
  END IF;
  IF p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Adjustment quantity supports at most 3 decimal places.'
      USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  IF p_unit_cost_inr IS NULL OR p_unit_cost_inr < 0 OR p_unit_cost_inr > 999999999999.9999 THEN
    RAISE EXCEPTION 'Explicit non-negative unit cost is required for positive stock adjustments.'
      USING ERRCODE = '22023';
  END IF;
  IF p_unit_cost_inr <> pg_catalog.round(p_unit_cost_inr, 4) THEN
    RAISE EXCEPTION 'Unit cost supports at most 4 decimal places.'
      USING ERRCODE = '22023';
  END IF;
  v_unit_cost := pg_catalog.round(p_unit_cost_inr, 4)::numeric(16, 4);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Adjustment reason is required (3 to 300 characters).'
      USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Detailed adjustment notes are required (5 to 2000 characters).'
      USING ERRCODE = '22023';
  END IF;

  -- L-01: Pre-check adjustment value delta bound before locks
  v_raw_usable_delta := pg_catalog.round((v_qty::numeric * v_unit_cost::numeric), 2);
  IF v_raw_usable_delta < 0 OR v_raw_usable_delta > 99999999999999.99 THEN
    RAISE EXCEPTION 'Adjustment stock value exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;
  v_usable_delta := v_raw_usable_delta::numeric(16, 2);

  -- M-01: Idempotency check BEFORE mutable state validation & row locks
  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || v_unit_cost::text || '|'
    || v_serial_fp || '|' || v_reason || '|' || v_notes;

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'stock_adjustment_in',
      v_actor,
      v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- M-02: Uniform per-balance lock order
  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  SELECT w.is_active
  INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Stock adjustments cannot be recorded for an inactive warehouse.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_archived, cp.is_serial_tracked
  INTO v_prod_archived, v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id
    AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF v_prod_archived THEN
    RAISE EXCEPTION 'Positive stock adjustments cannot be recorded for an archived product.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cs.cleaned_serials
  INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  SELECT *
  INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id
    AND ib.warehouse_id = p_warehouse_id
    AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF FOUND THEN
    v_balance_id := v_bal.id;
    v_qty_before := v_bal.on_hand_qty;
    v_damaged_before := v_bal.damaged_qty;
  END IF;

  SELECT *
  INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id
    AND iv.warehouse_id = p_warehouse_id
    AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF FOUND THEN
    v_usable_before := v_val.usable_value_inr;
    v_damaged_basis_before := v_val.damaged_cost_basis_inr;
  END IF;

  -- L-01: Validate cumulative quantity, total usable value, and resulting WAC
  v_raw_qty_after := v_qty_before::numeric + v_qty::numeric;
  IF v_raw_qty_after > 999999999.999 THEN
    RAISE EXCEPTION 'Resulting stock quantity exceeds maximum supported limit (999,999,999.999).'
      USING ERRCODE = '22023';
  END IF;
  v_qty_after := v_raw_qty_after::numeric(12, 3);

  v_raw_usable_after := v_usable_before::numeric + v_raw_usable_delta;
  IF v_raw_usable_after < 0 OR v_raw_usable_after > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting usable stock value exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;
  v_usable_after := v_raw_usable_after::numeric(16, 2);

  v_raw_avg_after := pg_catalog.round(v_raw_usable_after / v_raw_qty_after, 4);
  IF v_raw_avg_after < 0 OR v_raw_avg_after > 999999999999.9999 THEN
    RAISE EXCEPTION 'Resulting average unit cost exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;
  v_avg_after := v_raw_avg_after::numeric(16, 4);

  IF v_balance_id IS NULL THEN
    INSERT INTO public.inventory_balances (
      company_id,
      warehouse_id,
      company_product_id,
      on_hand_qty,
      reserved_qty,
      damaged_qty,
      last_movement_at,
      updated_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      v_qty_after,
      0,
      0,
      v_now,
      v_actor
    )
    RETURNING id INTO v_balance_id;
  ELSE
    UPDATE public.inventory_balances ib
    SET on_hand_qty = v_qty_after,
        last_movement_at = v_now,
        updated_by = v_actor
    WHERE ib.id = v_balance_id;
  END IF;

  IF v_val.id IS NULL THEN
    INSERT INTO public.inventory_valuations (
      company_id,
      warehouse_id,
      company_product_id,
      usable_value_inr,
      avg_unit_cost_inr,
      damaged_cost_basis_inr,
      cumulative_writeoff_inr,
      cumulative_impairment_inr,
      last_valued_at,
      updated_by
    )
    VALUES (
      p_company_id,
      p_warehouse_id,
      p_company_product_id,
      v_usable_after,
      v_avg_after,
      0,
      0,
      0,
      v_now,
      v_actor
    );
  ELSE
    UPDATE public.inventory_valuations iv
    SET usable_value_inr = v_usable_after,
        avg_unit_cost_inr = v_avg_after,
        last_valued_at = v_now,
        updated_by = v_actor
    WHERE iv.id = v_val.id;
  END IF;

  INSERT INTO public.inventory_movements (
    company_id,
    company_product_id,
    warehouse_id,
    movement_type,
    quantity,
    reason,
    notes,
    created_by
  )
  VALUES (
    p_company_id,
    p_company_product_id,
    p_warehouse_id,
    'stock_adjustment_in',
    v_qty,
    v_reason,
    v_notes,
    v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id,
    movement_id,
    qty_before,
    qty_after,
    damaged_qty_before,
    damaged_qty_after,
    unit_cost_inr,
    usable_value_before_inr,
    usable_value_after_inr,
    usable_value_delta_inr,
    damaged_basis_before_inr,
    damaged_basis_after_inr,
    damaged_basis_delta_inr,
    recovered_value_inr,
    writeoff_expense_inr,
    impairment_loss_inr,
    created_by
  )
  VALUES (
    p_company_id,
    v_movement_id,
    v_qty_before,
    v_qty_after,
    v_damaged_before,
    v_damaged_before,
    v_unit_cost,
    v_usable_before,
    v_usable_after,
    v_usable_delta,
    v_damaged_basis_before,
    v_damaged_basis_before,
    0,
    NULL,
    0,
    0,
    v_actor
  );

  IF v_is_serial_tracked THEN
    FOREACH v_serial_text IN ARRAY v_clean_serials LOOP
      INSERT INTO public.inventory_serial_numbers (
        company_id,
        company_product_id,
        warehouse_id,
        serial_number,
        status,
        notes,
        created_by,
        updated_by
      )
      VALUES (
        p_company_id,
        p_company_product_id,
        p_warehouse_id,
        v_serial_text,
        'available',
        v_notes,
        v_actor,
        v_actor
      )
      RETURNING id INTO v_serial_id;

      INSERT INTO public.inventory_movement_serials (
        company_id,
        movement_id,
        company_product_id,
        serial_id
      )
      VALUES (
        p_company_id,
        v_movement_id,
        p_company_product_id,
        v_serial_id
      );
    END LOOP;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_balance_id,
    'movementId', v_movement_id,
    'movementType', 'stock_adjustment_in',
    'quantity', v_qty,
    'unitCostInr', v_unit_cost,
    'qtyAfter', v_qty_after,
    'usableValueAfterInr', v_usable_after,
    'avgUnitCostAfterInr', v_avg_after,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'stock_adjustment_in',
      v_actor,
      v_fingerprint,
      v_movement_id,
      v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.record_stock_adjustment_in_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_stock_adjustment_in_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_adjustment_in_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid) TO authenticated;

-- D. public.record_stock_adjustment_out_atomic (M-01, M-02, L-01)
CREATE OR REPLACE FUNCTION public.record_stock_adjustment_out_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_quantity numeric,
  p_reason text,
  p_notes text,
  p_serial_numbers text[] DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_qty numeric(12, 3);
  v_reason text;
  v_notes text;
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_wh_active boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_available numeric(12, 3);
  v_qty_before numeric(12, 3);
  v_qty_after numeric(12, 3);
  v_usable_before numeric(16, 2);
  v_avg_before numeric(16, 4);
  v_raw_reduction numeric;
  v_reduction numeric(16, 2);
  v_usable_delta numeric(16, 2);
  v_usable_after numeric(16, 2);
  v_raw_avg numeric;
  v_avg_after numeric(16, 4);
  v_unit_cost_applied numeric(16, 4);
  v_writeoff_expense numeric(16, 2);
  v_raw_cum_writeoff numeric;
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_serial_text text;
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_serial_ids uuid[] := ARRAY[]::uuid[];
  v_serial_id uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can record negative stock adjustments.'
      USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 THEN
    RAISE EXCEPTION 'Adjustment quantity must be greater than zero and within supported limits.'
      USING ERRCODE = '22023';
  END IF;
  IF p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Adjustment quantity supports at most 3 decimal places.'
      USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Adjustment reason is required (3 to 300 characters).'
      USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Detailed adjustment notes are required (5 to 2000 characters).'
      USING ERRCODE = '22023';
  END IF;

  -- M-01: Idempotency check BEFORE mutable state validation & row locks
  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || v_serial_fp || '|' || v_reason || '|' || v_notes;

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'stock_adjustment_out',
      v_actor,
      v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- M-02: Uniform per-balance lock discipline across all stock RPCs
  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  -- Deterministic lock order: warehouses -> company_products -> inventory_balances -> inventory_valuations -> serials
  SELECT w.is_active
  INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Stock adjustments cannot be recorded for an inactive warehouse.'
      USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_serial_tracked
  INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id
    AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;

  SELECT cs.cleaned_serials
  INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  SELECT *
  INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id
    AND ib.warehouse_id = p_warehouse_id
    AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Adjusted quantity exceeds available unreserved stock.'
      USING ERRCODE = '22023';
  END IF;

  v_available := (v_bal.on_hand_qty - v_bal.reserved_qty)::numeric(12, 3);
  IF v_qty > v_available THEN
    RAISE EXCEPTION 'Adjusted quantity exceeds available unreserved stock.'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
  INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id
    AND iv.warehouse_id = p_warehouse_id
    AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventory valuation record is missing for positive usable stock.'
      USING ERRCODE = '23514';
  END IF;

  -- Lock & verify all serials deterministically by serial id before mutating state
  IF v_is_serial_tracked THEN
    FOR v_serial_rec IN
      SELECT isn.*
      FROM public.inventory_serial_numbers isn
      WHERE isn.company_id = p_company_id
        AND isn.company_product_id = p_company_product_id
        AND isn.normalized_serial = ANY(
          SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s
        )
      ORDER BY isn.id
      FOR UPDATE
    LOOP
      IF v_serial_rec.warehouse_id IS DISTINCT FROM p_warehouse_id THEN
        RAISE EXCEPTION 'Serial number "%" is not located in the selected warehouse.', v_serial_rec.serial_number
          USING ERRCODE = '22023';
      END IF;

      IF v_serial_rec.status <> 'available' THEN
        RAISE EXCEPTION 'Serial number "%" is not available (current status: %).', v_serial_rec.serial_number, v_serial_rec.status
          USING ERRCODE = '22023';
      END IF;

      v_matched_serial_ids := pg_catalog.array_append(v_matched_serial_ids, v_serial_rec.id);
    END LOOP;

    IF COALESCE(pg_catalog.array_length(v_matched_serial_ids, 1), 0) <> v_qty::integer THEN
      FOREACH v_serial_text IN ARRAY v_clean_serials LOOP
        IF NOT EXISTS (
          SELECT 1
          FROM public.inventory_serial_numbers isn
          WHERE isn.company_id = p_company_id
            AND isn.company_product_id = p_company_product_id
            AND isn.normalized_serial = pg_catalog.lower(v_serial_text)
        ) THEN
          RAISE EXCEPTION 'Serial number "%" does not exist for this product.', v_serial_text
            USING ERRCODE = '23503';
        END IF;
      END LOOP;

      RAISE EXCEPTION 'Submitted serial numbers could not be matched to available warehouse units.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  v_qty_before := v_bal.on_hand_qty;
  v_qty_after := (v_qty_before - v_qty)::numeric(12, 3);
  v_usable_before := v_val.usable_value_inr;
  v_avg_before := v_val.avg_unit_cost_inr;

  -- Authoritative server-side WAC deduction with exact last-unit residual clearing & overflow checks (L-01)
  IF v_qty_after = 0 THEN
    v_reduction := v_usable_before;
    v_usable_delta := (-v_usable_before)::numeric(16, 2);
    v_usable_after := 0::numeric(16, 2);
    v_avg_after := 0::numeric(16, 4);
    v_raw_avg := pg_catalog.round(v_usable_before::numeric / v_qty::numeric, 4);
    IF v_raw_avg < 0 OR v_raw_avg > 999999999999.9999 THEN
      RAISE EXCEPTION 'Resulting applied unit cost exceeds maximum supported INR limit.'
        USING ERRCODE = '22023';
    END IF;
    v_unit_cost_applied := v_raw_avg::numeric(16, 4);
    v_writeoff_expense := v_usable_before;
  ELSE
    v_raw_reduction := pg_catalog.round((v_qty::numeric * v_avg_before::numeric), 2);
    v_reduction := CASE
      WHEN v_raw_reduction <= 0 THEN 0::numeric(16, 2)
      WHEN v_raw_reduction >= v_usable_before::numeric THEN v_usable_before
      ELSE v_raw_reduction::numeric(16, 2)
    END;
    v_usable_delta := (-v_reduction)::numeric(16, 2);
    v_usable_after := (v_usable_before - v_reduction)::numeric(16, 2);
    v_raw_avg := pg_catalog.round(v_usable_after::numeric / v_qty_after::numeric, 4);
    IF v_raw_avg < 0 OR v_raw_avg > 999999999999.9999 THEN
      RAISE EXCEPTION 'Resulting average unit cost exceeds maximum supported INR limit.'
        USING ERRCODE = '22023';
    END IF;
    v_avg_after := v_raw_avg::numeric(16, 4);
    v_unit_cost_applied := v_avg_before;
    v_writeoff_expense := v_reduction;
  END IF;

  v_raw_cum_writeoff := v_val.cumulative_writeoff_inr::numeric + v_writeoff_expense::numeric;
  IF v_raw_cum_writeoff > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting cumulative write-off exceeds maximum supported INR limit.'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.inventory_balances ib
  SET on_hand_qty = v_qty_after,
      last_movement_at = v_now,
      updated_by = v_actor
  WHERE ib.id = v_bal.id;

  UPDATE public.inventory_valuations iv
  SET usable_value_inr = v_usable_after,
      avg_unit_cost_inr = v_avg_after,
      cumulative_writeoff_inr = v_raw_cum_writeoff::numeric(16, 2),
      last_valued_at = v_now,
      updated_by = v_actor
  WHERE iv.id = v_val.id;

  INSERT INTO public.inventory_movements (
    company_id,
    company_product_id,
    warehouse_id,
    movement_type,
    quantity,
    reason,
    notes,
    created_by
  )
  VALUES (
    p_company_id,
    p_company_product_id,
    p_warehouse_id,
    'stock_adjustment_out',
    v_qty,
    v_reason,
    v_notes,
    v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id,
    movement_id,
    qty_before,
    qty_after,
    damaged_qty_before,
    damaged_qty_after,
    unit_cost_inr,
    usable_value_before_inr,
    usable_value_after_inr,
    usable_value_delta_inr,
    damaged_basis_before_inr,
    damaged_basis_after_inr,
    damaged_basis_delta_inr,
    recovered_value_inr,
    writeoff_expense_inr,
    impairment_loss_inr,
    created_by
  )
  VALUES (
    p_company_id,
    v_movement_id,
    v_qty_before,
    v_qty_after,
    v_bal.damaged_qty,
    v_bal.damaged_qty,
    v_unit_cost_applied,
    v_usable_before,
    v_usable_after,
    v_usable_delta,
    v_val.damaged_cost_basis_inr,
    v_val.damaged_cost_basis_inr,
    0,
    NULL,
    v_writeoff_expense,
    0,
    v_actor
  );

  IF v_is_serial_tracked THEN
    UPDATE public.inventory_serial_numbers isn
    SET status = 'adjusted_out',
        notes = v_notes,
        updated_by = v_actor
    WHERE isn.company_id = p_company_id
      AND isn.id = ANY(v_matched_serial_ids);

    FOREACH v_serial_id IN ARRAY v_matched_serial_ids LOOP
      INSERT INTO public.inventory_movement_serials (
        company_id,
        movement_id,
        company_product_id,
        serial_id
      )
      VALUES (
        p_company_id,
        v_movement_id,
        p_company_product_id,
        v_serial_id
      );
    END LOOP;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_bal.id,
    'movementId', v_movement_id,
    'movementType', 'stock_adjustment_out',
    'quantity', v_qty,
    'unitCostAppliedInr', v_unit_cost_applied,
    'writeoffExpenseInr', v_writeoff_expense,
    'qtyAfter', v_qty_after,
    'usableValueAfterInr', v_usable_after,
    'avgUnitCostAfterInr', v_avg_after,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id,
      p_submission_token,
      'stock_adjustment_out',
      v_actor,
      v_fingerprint,
      v_movement_id,
      v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.record_stock_adjustment_out_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_stock_adjustment_out_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_stock_adjustment_out_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) TO authenticated;
