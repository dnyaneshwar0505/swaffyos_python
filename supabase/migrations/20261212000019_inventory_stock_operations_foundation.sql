-- ============================================================================
-- SWAFFY SOLAR OS — MIGRATION 0019 (LOCAL ONLY — NOT DEPLOYED)
-- Milestone 3.1.3.2: Stock Operations Database Foundation
-- ============================================================================
-- Adds the server-authoritative database foundation for Milestone 3.1.3 stock
-- operations while keeping frozen migrations 0001–0018 untouched:
--   A. Inventory Action Idempotency (public.inventory_action_idempotency +
--      advisory lock / lookup / record helpers)
--   B. Reorder-Level Audit History (public.inventory_reorder_audit_logs +
--      public.set_inventory_reorder_level_atomic)
--   C. Serial-Number Foundation (company_products.is_serial_tracked,
--      public.inventory_serial_numbers, public.inventory_movement_serials,
--      deferred parity enforcement & product toggle freeze after stock/serials)
--   D. Opening Stock RPC (public.record_opening_stock_atomic)
--   E. Positive & Negative Stock Adjustment RPCs
--      (public.record_stock_adjustment_in_atomic,
--       public.record_stock_adjustment_out_atomic)
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. Shared Immutability Guard Helper & Schema Compatibility
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.prevent_inventory_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only and cannot be modified or deleted.', TG_TABLE_NAME;
END;
$$;

ALTER FUNCTION private.prevent_inventory_log_mutation() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.prevent_inventory_log_mutation() FROM PUBLIC;

-- Composite identity key on inventory_movements for product-matching serial links
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'inventory_movements_company_id_id_product_unique'
      AND conrelid = 'public.inventory_movements'::regclass
  ) THEN
    ALTER TABLE public.inventory_movements
      ADD CONSTRAINT inventory_movements_company_id_id_product_unique
      UNIQUE (company_id, id, company_product_id);
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- A. Inventory Action Idempotency
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_action_idempotency (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  submission_token uuid NOT NULL,
  action_name text NOT NULL,
  actor_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  target_fingerprint text NOT NULL,
  movement_id uuid,
  response_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_action_idempotency_action_chk CHECK (
    action_name IN (
      'set_reorder_level',
      'opening_stock',
      'stock_adjustment_in',
      'stock_adjustment_out'
    )
  ),
  CONSTRAINT inventory_action_idempotency_fingerprint_chk CHECK (
    pg_catalog.length(pg_catalog.btrim(target_fingerprint)) >= 1
    AND pg_catalog.length(target_fingerprint) <= 4096
  ),
  CONSTRAINT inventory_action_idempotency_payload_obj_chk CHECK (
    pg_catalog.jsonb_typeof(response_payload) = 'object'
  ),
  CONSTRAINT inventory_action_idempotency_movement_fk
    FOREIGN KEY (company_id, movement_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_action_idempotency_token_unique
    UNIQUE (company_id, submission_token)
);

CREATE INDEX IF NOT EXISTS inventory_action_idempotency_company_created_idx
  ON public.inventory_action_idempotency (company_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_inventory_action_idempotency_immutable
  ON public.inventory_action_idempotency;
CREATE TRIGGER trg_inventory_action_idempotency_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_action_idempotency
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_inventory_log_mutation();

ALTER TABLE public.inventory_action_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_action_idempotency FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.inventory_action_idempotency FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_action_idempotency TO authenticated;

-- Operations cannot read financial response payloads captured by opening_stock or adjustments.
DROP POLICY IF EXISTS inventory_action_idempotency_select_scoped
  ON public.inventory_action_idempotency;
CREATE POLICY inventory_action_idempotency_select_scoped
  ON public.inventory_action_idempotency
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'finance']
      )
      OR (
        action_name = 'set_reorder_level'
        AND private.has_active_company_role(company_id, ARRAY['operations'])
        AND actor_user_id = auth.uid()
      )
    )
  );

CREATE OR REPLACE FUNCTION private.acquire_inventory_idempotency_lock(
  _company_id uuid,
  _submission_token uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF _company_id IS NULL OR _submission_token IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'inv_idem:' || _company_id::text || ':' || _submission_token::text,
      0
    )
  );
END;
$$;

ALTER FUNCTION private.acquire_inventory_idempotency_lock(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.acquire_inventory_idempotency_lock(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.lookup_inventory_idempotency(
  _company_id uuid,
  _submission_token uuid,
  _action_name text,
  _actor_user_id uuid,
  _target_fingerprint text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_existing public.inventory_action_idempotency%ROWTYPE;
BEGIN
  IF _submission_token IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
  INTO v_existing
  FROM public.inventory_action_idempotency iai
  WHERE iai.company_id = _company_id
    AND iai.submission_token = _submission_token;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF v_existing.action_name IS DISTINCT FROM _action_name
     OR v_existing.actor_user_id IS DISTINCT FROM _actor_user_id
     OR v_existing.target_fingerprint IS DISTINCT FROM _target_fingerprint THEN
    RAISE EXCEPTION
      'Submission token % has already been used for a different inventory action or parameters.',
      _submission_token
      USING ERRCODE = '23505';
  END IF;

  RETURN v_existing.response_payload || pg_catalog.jsonb_build_object('alreadyApplied', true);
END;
$$;

ALTER FUNCTION private.lookup_inventory_idempotency(uuid, uuid, text, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.lookup_inventory_idempotency(uuid, uuid, text, uuid, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.record_inventory_idempotency(
  _company_id uuid,
  _submission_token uuid,
  _action_name text,
  _actor_user_id uuid,
  _target_fingerprint text,
  _movement_id uuid,
  _response_payload jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF _submission_token IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO public.inventory_action_idempotency (
    company_id,
    submission_token,
    action_name,
    actor_user_id,
    target_fingerprint,
    movement_id,
    response_payload
  )
  VALUES (
    _company_id,
    _submission_token,
    _action_name,
    _actor_user_id,
    _target_fingerprint,
    _movement_id,
    COALESCE(_response_payload, '{}'::jsonb)
  );
END;
$$;

ALTER FUNCTION private.record_inventory_idempotency(uuid, uuid, text, uuid, text, uuid, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.record_inventory_idempotency(uuid, uuid, text, uuid, text, uuid, jsonb) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- B. Reorder-Level Audit History
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_reorder_audit_logs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  balance_id uuid NOT NULL,
  previous_reorder_level numeric(12, 3),
  new_reorder_level numeric(12, 3),
  reason text,
  changed_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_reorder_audit_logs_prev_nonneg_chk CHECK (
    previous_reorder_level IS NULL OR previous_reorder_level >= 0
  ),
  CONSTRAINT inventory_reorder_audit_logs_new_nonneg_chk CHECK (
    new_reorder_level IS NULL OR new_reorder_level >= 0
  ),
  CONSTRAINT inventory_reorder_audit_logs_reason_chk CHECK (
    reason IS NULL OR (pg_catalog.length(pg_catalog.btrim(reason)) BETWEEN 1 AND 300)
  ),
  CONSTRAINT inventory_reorder_audit_logs_warehouse_fk
    FOREIGN KEY (company_id, warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_reorder_audit_logs_product_fk
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_reorder_audit_logs_balance_fk
    FOREIGN KEY (company_id, balance_id)
    REFERENCES public.inventory_balances(company_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS inventory_reorder_audit_logs_lookup_idx
  ON public.inventory_reorder_audit_logs (company_id, warehouse_id, company_product_id, changed_at DESC);

DROP TRIGGER IF EXISTS trg_inventory_reorder_audit_logs_immutable
  ON public.inventory_reorder_audit_logs;
CREATE TRIGGER trg_inventory_reorder_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_reorder_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_inventory_log_mutation();

ALTER TABLE public.inventory_reorder_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_reorder_audit_logs FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.inventory_reorder_audit_logs FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_reorder_audit_logs TO authenticated;

DROP POLICY IF EXISTS inventory_reorder_audit_logs_select_scoped
  ON public.inventory_reorder_audit_logs;
CREATE POLICY inventory_reorder_audit_logs_select_scoped
  ON public.inventory_reorder_audit_logs
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

-- ----------------------------------------------------------------------------
-- C. Serial-Number Foundation
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_products
  ADD COLUMN IF NOT EXISTS is_serial_tracked boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.inventory_serial_numbers (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  company_product_id uuid NOT NULL,
  warehouse_id uuid,
  serial_number text NOT NULL,
  normalized_serial text GENERATED ALWAYS AS (pg_catalog.lower(pg_catalog.btrim(serial_number))) STORED,
  status text NOT NULL DEFAULT 'available',
  notes text,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_serial_numbers_serial_nonempty_chk CHECK (
    pg_catalog.length(pg_catalog.btrim(serial_number)) BETWEEN 1 AND 120
    AND serial_number = pg_catalog.btrim(serial_number)
  ),
  CONSTRAINT inventory_serial_numbers_status_chk CHECK (
    status IN (
      'available',
      'reserved',
      'damaged',
      'issued',
      'supplier_returned',
      'written_off',
      'adjusted_out'
    )
  ),
  CONSTRAINT inventory_serial_numbers_warehouse_required_chk CHECK (
    (status IN ('available', 'reserved', 'damaged') AND warehouse_id IS NOT NULL)
    OR status IN ('issued', 'supplier_returned', 'written_off', 'adjusted_out')
  ),
  CONSTRAINT inventory_serial_numbers_notes_chk CHECK (
    notes IS NULL OR pg_catalog.length(pg_catalog.btrim(notes)) <= 2000
  ),
  CONSTRAINT inventory_serial_numbers_product_fk
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_serial_numbers_warehouse_fk
    FOREIGN KEY (company_id, warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_serial_numbers_company_id_id_product_unique
    UNIQUE (company_id, id, company_product_id),
  CONSTRAINT inventory_serial_numbers_company_product_serial_unique
    UNIQUE (company_id, company_product_id, normalized_serial)
);

CREATE INDEX IF NOT EXISTS inventory_serial_numbers_wh_status_idx
  ON public.inventory_serial_numbers (company_id, company_product_id, warehouse_id, status);

DROP TRIGGER IF EXISTS trg_inventory_serial_numbers_updated_at
  ON public.inventory_serial_numbers;
CREATE TRIGGER trg_inventory_serial_numbers_updated_at
  BEFORE UPDATE ON public.inventory_serial_numbers
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.inventory_serial_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_serial_numbers FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.inventory_serial_numbers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_serial_numbers TO authenticated;

DROP POLICY IF EXISTS inventory_serial_numbers_select_scoped
  ON public.inventory_serial_numbers;
CREATE POLICY inventory_serial_numbers_select_scoped
  ON public.inventory_serial_numbers
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

CREATE TABLE IF NOT EXISTS public.inventory_movement_serials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  movement_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_movement_serials_movement_fk
    FOREIGN KEY (company_id, movement_id, company_product_id)
    REFERENCES public.inventory_movements(company_id, id, company_product_id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movement_serials_serial_fk
    FOREIGN KEY (company_id, company_product_id, serial_id)
    REFERENCES public.inventory_serial_numbers(company_id, company_product_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movement_serials_movement_serial_unique
    UNIQUE (company_id, movement_id, serial_id)
);

CREATE INDEX IF NOT EXISTS inventory_movement_serials_movement_idx
  ON public.inventory_movement_serials (company_id, movement_id);

CREATE INDEX IF NOT EXISTS inventory_movement_serials_serial_idx
  ON public.inventory_movement_serials (company_id, serial_id);

DROP TRIGGER IF EXISTS trg_inventory_movement_serials_immutable
  ON public.inventory_movement_serials;
CREATE TRIGGER trg_inventory_movement_serials_immutable
  BEFORE UPDATE OR DELETE ON public.inventory_movement_serials
  FOR EACH ROW
  EXECUTE FUNCTION private.prevent_inventory_log_mutation();

ALTER TABLE public.inventory_movement_serials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_movement_serials FORCE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.inventory_movement_serials FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_movement_serials TO authenticated;

DROP POLICY IF EXISTS inventory_movement_serials_select_scoped
  ON public.inventory_movement_serials;
CREATE POLICY inventory_movement_serials_select_scoped
  ON public.inventory_movement_serials
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

-- Harden company_products write guard so finance cannot flip is_serial_tracked
-- and nobody can toggle is_serial_tracked after stock balances, movements, or serials exist.
CREATE OR REPLACE FUNCTION private.guard_company_product_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_supplier_archived boolean;
  v_shared_active boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
      IF NEW.selling_price_inr > 0 OR NEW.min_selling_price_inr IS NOT NULL THEN
        NEW.price_updated_at := pg_catalog.now();
      ELSE
        NEW.price_updated_at := NULL;
      END IF;
    ELSIF NEW.selling_price_inr > 0 OR NEW.min_selling_price_inr IS NOT NULL THEN
      NEW.price_updated_at := COALESCE(NEW.price_updated_at, pg_catalog.now());
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Product id cannot be changed.';
    END IF;

    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Product created_at cannot be changed.';
    END IF;

    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Product company_id cannot be changed.';
    END IF;

    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Product created_by cannot be changed.';
    END IF;

    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();

      -- Roles holding products:manage_pricing without products:manage (i.e. finance)
      -- can update selling pricing fields only, not currency, catalogue specs, or serial tracking.
      IF NOT private.has_active_company_role(
        NEW.company_id,
        ARRAY['owner', 'company_admin', 'operations']
      ) THEN
        IF NEW.shared_product_id IS DISTINCT FROM OLD.shared_product_id
           OR NEW.preferred_supplier_id IS DISTINCT FROM OLD.preferred_supplier_id
           OR NEW.name IS DISTINCT FROM OLD.name
           OR NEW.sku IS DISTINCT FROM OLD.sku
           OR NEW.category IS DISTINCT FROM OLD.category
           OR NEW.product_type IS DISTINCT FROM OLD.product_type
           OR NEW.brand IS DISTINCT FROM OLD.brand
           OR NEW.model_number IS DISTINCT FROM OLD.model_number
           OR NEW.description IS DISTINCT FROM OLD.description
           OR NEW.unit_of_measure IS DISTINCT FROM OLD.unit_of_measure
           OR NEW.segment_compatibility IS DISTINCT FROM OLD.segment_compatibility
           OR NEW.image_url IS DISTINCT FROM OLD.image_url
           OR NEW.specifications IS DISTINCT FROM OLD.specifications
           OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
           OR NEW.is_available IS DISTINCT FROM OLD.is_available
           OR NEW.is_archived IS DISTINCT FROM OLD.is_archived
           OR NEW.is_serial_tracked IS DISTINCT FROM OLD.is_serial_tracked THEN
          RAISE EXCEPTION 'Only company admins or operations can edit catalogue specifications or archive status.';
        END IF;
      END IF;
    END IF;

    IF NEW.is_serial_tracked IS DISTINCT FROM OLD.is_serial_tracked THEN
      IF EXISTS (
        SELECT 1
        FROM public.inventory_movements im
        WHERE im.company_id = NEW.company_id
          AND im.company_product_id = NEW.id
      ) OR EXISTS (
        SELECT 1
        FROM public.inventory_serial_numbers isn
        WHERE isn.company_id = NEW.company_id
          AND isn.company_product_id = NEW.id
      ) OR EXISTS (
        SELECT 1
        FROM public.inventory_balances ib
        WHERE ib.company_id = NEW.company_id
          AND ib.company_product_id = NEW.id
          AND (ib.on_hand_qty > 0 OR ib.reserved_qty > 0 OR ib.damaged_qty > 0)
      ) THEN
        RAISE EXCEPTION 'Product serial tracking setting cannot be changed after stock balances, movements, or serial records exist.';
      END IF;
    END IF;

    IF NEW.selling_price_inr IS DISTINCT FROM OLD.selling_price_inr
       OR NEW.gst_rate_pct IS DISTINCT FROM OLD.gst_rate_pct
       OR NEW.default_discount_pct IS DISTINCT FROM OLD.default_discount_pct
       OR NEW.min_selling_price_inr IS DISTINCT FROM OLD.min_selling_price_inr THEN
      NEW.price_updated_at := pg_catalog.now();
    ELSIF auth.uid() IS NOT NULL THEN
      NEW.price_updated_at := OLD.price_updated_at;
    END IF;
  END IF;

  IF NEW.shared_product_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR NEW.shared_product_id IS DISTINCT FROM OLD.shared_product_id) THEN
    SELECT sp.is_active
    INTO v_shared_active
    FROM public.shared_products sp
    WHERE sp.id = NEW.shared_product_id;

    IF NOT FOUND OR NOT v_shared_active THEN
      RAISE EXCEPTION 'Inactive or unknown shared catalogue products cannot be linked.';
    END IF;
  END IF;

  IF NEW.preferred_supplier_id IS NOT NULL THEN
    SELECT s.is_archived
    INTO v_supplier_archived
    FROM public.suppliers s
    WHERE s.company_id = NEW.company_id
      AND s.id = NEW.preferred_supplier_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked supplier does not belong to this company.';
    END IF;

    IF v_supplier_archived
       AND (TG_OP = 'INSERT' OR NEW.preferred_supplier_id IS DISTINCT FROM OLD.preferred_supplier_id) THEN
      RAISE EXCEPTION 'Archived suppliers cannot be newly linked to products.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_company_product_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_company_product_write() FROM PUBLIC;

-- Deferred trigger enforcing exact serial parity so no write path can bypass serial tracking.
CREATE OR REPLACE FUNCTION private.assert_inventory_movement_serial_parity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_movement_id uuid;
  v_mov public.inventory_movements%ROWTYPE;
  v_is_serial_tracked boolean;
  v_serial_count integer;
BEGIN
  IF TG_TABLE_NAME = 'inventory_movements' THEN
    v_company_id := NEW.company_id;
    v_movement_id := NEW.id;
  ELSE
    v_company_id := COALESCE(NEW.company_id, OLD.company_id);
    v_movement_id := COALESCE(NEW.movement_id, OLD.movement_id);
  END IF;

  IF v_company_id IS NULL OR v_movement_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT *
  INTO v_mov
  FROM public.inventory_movements m
  WHERE m.company_id = v_company_id
    AND m.id = v_movement_id;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT cp.is_serial_tracked
  INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = v_mov.company_id
    AND cp.id = v_mov.company_product_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced company product does not exist for movement %.', v_mov.id;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_serial_count
  FROM public.inventory_movement_serials ims
  WHERE ims.company_id = v_mov.company_id
    AND ims.movement_id = v_mov.id;

  IF v_is_serial_tracked THEN
    IF v_mov.quantity <> pg_catalog.trunc(v_mov.quantity) THEN
      RAISE EXCEPTION 'Serial-tracked products require whole-number stock quantities.'
        USING ERRCODE = '22023';
    END IF;

    IF v_serial_count <> v_mov.quantity::integer THEN
      RAISE EXCEPTION
        'Serial numbers must match movement quantity (%) for serial-tracked products (received %).',
        v_mov.quantity::integer,
        v_serial_count
        USING ERRCODE = '23514';
    END IF;
  ELSIF v_serial_count <> 0 THEN
    RAISE EXCEPTION 'Serial numbers cannot be supplied for a product that is not serial-tracked.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.assert_inventory_movement_serial_parity() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.assert_inventory_movement_serial_parity() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_movements_serial_parity_deferred
  ON public.inventory_movements;
CREATE CONSTRAINT TRIGGER trg_inventory_movements_serial_parity_deferred
  AFTER INSERT ON public.inventory_movements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.assert_inventory_movement_serial_parity();

DROP TRIGGER IF EXISTS trg_inventory_movement_serials_parity_deferred
  ON public.inventory_movement_serials;
CREATE CONSTRAINT TRIGGER trg_inventory_movement_serials_parity_deferred
  AFTER INSERT OR UPDATE OR DELETE ON public.inventory_movement_serials
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.assert_inventory_movement_serial_parity();

-- Helper: validate and canonicalize serial array cleanly without duplicates or blanks
CREATE OR REPLACE FUNCTION private.canonicalize_inventory_serial_numbers(
  _serial_numbers text[],
  _is_serial_tracked boolean,
  _quantity numeric
)
RETURNS TABLE (
  cleaned_serials text[],
  serial_fingerprint text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw text;
  v_trimmed text;
  v_normalized text;
  v_cleaned text[] := ARRAY[]::text[];
  v_seen text[] := ARRAY[]::text[];
  v_expected_count integer;
  v_fingerprint text := '[]';
BEGIN
  IF NOT _is_serial_tracked THEN
    IF _serial_numbers IS NOT NULL AND COALESCE(pg_catalog.array_length(_serial_numbers, 1), 0) > 0 THEN
      RAISE EXCEPTION 'Serial numbers cannot be supplied for a product that is not serial-tracked.'
        USING ERRCODE = '22023';
    END IF;
    RETURN QUERY SELECT ARRAY[]::text[], '[]'::text;
    RETURN;
  END IF;

  IF _quantity <> pg_catalog.trunc(_quantity) THEN
    RAISE EXCEPTION 'Serial-tracked products require whole-number stock quantities.'
      USING ERRCODE = '22023';
  END IF;

  IF _quantity > 10000 THEN
    RAISE EXCEPTION 'Cannot process more than 10,000 serial numbers in a single operation.'
      USING ERRCODE = '22023';
  END IF;

  v_expected_count := _quantity::integer;

  IF _serial_numbers IS NULL OR COALESCE(pg_catalog.array_length(_serial_numbers, 1), 0) <> v_expected_count THEN
    RAISE EXCEPTION
      'Serial-tracked products require exactly % serial number(s) matching the movement quantity.',
      v_expected_count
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
    v_cleaned := pg_catalog.array_append(v_cleaned, v_trimmed);
  END LOOP;

  SELECT COALESCE(pg_catalog.jsonb_agg(s ORDER BY s)::text, '[]')
  INTO v_fingerprint
  FROM pg_catalog.unnest(v_seen) AS s;

  RETURN QUERY SELECT v_cleaned, v_fingerprint;
END;
$$;

ALTER FUNCTION private.canonicalize_inventory_serial_numbers(text[], boolean, numeric) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.canonicalize_inventory_serial_numbers(text[], boolean, numeric) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- B (RPC). public.set_inventory_reorder_level_atomic
-- ----------------------------------------------------------------------------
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

  -- Deterministic lock order: warehouses -> company_products -> inventory_balances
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

-- ----------------------------------------------------------------------------
-- D. Opening Stock RPC: public.record_opening_stock_atomic
-- ----------------------------------------------------------------------------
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
  v_wh_active boolean;
  v_prod_archived boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_bal public.inventory_balances%ROWTYPE;
  v_balance_id uuid;
  v_val public.inventory_valuations%ROWTYPE;
  v_movement_id uuid;
  v_value_delta numeric(16, 2);
  v_avg_after numeric(16, 4);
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

  SELECT cs.cleaned_serials, cs.serial_fingerprint
  INTO v_clean_serials, v_serial_fp
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || v_unit_cost::text || '|'
    || COALESCE(v_serial_fp, '[]') || '|' || v_reason || '|' || COALESCE(v_notes, '');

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

  v_value_delta := pg_catalog.round((v_qty * v_unit_cost)::numeric, 2)::numeric(16, 2);
  v_avg_after := pg_catalog.round(v_value_delta / v_qty, 4)::numeric(16, 4);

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

-- ----------------------------------------------------------------------------
-- E1. Positive Stock Adjustment RPC: public.record_stock_adjustment_in_atomic
-- ----------------------------------------------------------------------------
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
  v_wh_active boolean;
  v_prod_archived boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_balance_id uuid;
  v_qty_before numeric(12, 3) := 0;
  v_qty_after numeric(12, 3);
  v_damaged_before numeric(12, 3) := 0;
  v_usable_before numeric(16, 2) := 0;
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

  SELECT cs.cleaned_serials, cs.serial_fingerprint
  INTO v_clean_serials, v_serial_fp
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || v_unit_cost::text || '|'
    || COALESCE(v_serial_fp, '[]') || '|' || v_reason || '|' || v_notes;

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

  v_qty_after := (v_qty_before + v_qty)::numeric(12, 3);
  v_usable_delta := pg_catalog.round((v_qty * v_unit_cost)::numeric, 2)::numeric(16, 2);
  v_usable_after := (v_usable_before + v_usable_delta)::numeric(16, 2);
  v_avg_after := pg_catalog.round(v_usable_after / v_qty_after, 4)::numeric(16, 4);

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

-- ----------------------------------------------------------------------------
-- E2. Negative Stock Adjustment RPC: public.record_stock_adjustment_out_atomic
-- ----------------------------------------------------------------------------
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
  v_wh_active boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_available numeric(12, 3);
  v_qty_before numeric(12, 3);
  v_qty_after numeric(12, 3);
  v_usable_before numeric(16, 2);
  v_avg_before numeric(16, 4);
  v_raw_reduction numeric(16, 2);
  v_reduction numeric(16, 2);
  v_usable_delta numeric(16, 2);
  v_usable_after numeric(16, 2);
  v_avg_after numeric(16, 4);
  v_unit_cost_applied numeric(16, 4);
  v_writeoff_expense numeric(16, 2);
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

  SELECT cs.cleaned_serials, cs.serial_fingerprint
  INTO v_clean_serials, v_serial_fp
  FROM private.canonicalize_inventory_serial_numbers(
    p_serial_numbers,
    v_is_serial_tracked,
    v_qty
  ) cs;

  v_fingerprint := p_warehouse_id::text || '|' || p_company_product_id::text || '|'
    || v_qty::text || '|' || COALESCE(v_serial_fp, '[]') || '|'
    || v_reason || '|' || v_notes;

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
    END IF;
  END IF;

  v_qty_before := v_bal.on_hand_qty;
  v_qty_after := (v_qty_before - v_qty)::numeric(12, 3);
  v_usable_before := v_val.usable_value_inr;
  v_avg_before := v_val.avg_unit_cost_inr;

  -- Authoritative server-side WAC deduction with exact last-unit residual clearing
  IF v_qty_after = 0 THEN
    v_reduction := v_usable_before;
    v_usable_delta := (-v_usable_before)::numeric(16, 2);
    v_usable_after := 0::numeric(16, 2);
    v_avg_after := 0::numeric(16, 4);
    v_unit_cost_applied := pg_catalog.round(v_usable_before / v_qty, 4)::numeric(16, 4);
    v_writeoff_expense := v_usable_before;
  ELSE
    v_raw_reduction := pg_catalog.round((v_qty * v_avg_before)::numeric, 2)::numeric(16, 2);
    v_reduction := LEAST(v_usable_before, GREATEST(0::numeric(16, 2), v_raw_reduction));
    v_usable_delta := (-v_reduction)::numeric(16, 2);
    v_usable_after := (v_usable_before - v_reduction)::numeric(16, 2);
    v_avg_after := pg_catalog.round(v_usable_after / v_qty_after, 4)::numeric(16, 4);
    v_unit_cost_applied := v_avg_before;
    v_writeoff_expense := v_reduction;
  END IF;

  UPDATE public.inventory_balances ib
  SET on_hand_qty = v_qty_after,
      last_movement_at = v_now,
      updated_by = v_actor
  WHERE ib.id = v_bal.id;

  UPDATE public.inventory_valuations iv
  SET usable_value_inr = v_usable_after,
      avg_unit_cost_inr = v_avg_after,
      cumulative_writeoff_inr = (iv.cumulative_writeoff_inr + v_writeoff_expense)::numeric(16, 2),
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
