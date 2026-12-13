-- ============================================================================
-- Migration 0018: Milestone 3.1.1 — Inventory Foundation (Remediated)
--
-- Scope (Foundation Only):
--   - public.warehouses (company-scoped storage locations + safe provisioning)
--   - public.inventory_balances (operational stock quantities only; no costs)
--   - public.inventory_movements (append-only operational stock ledger)
--   - public.inventory_valuations (confidential INR valuations; finance/admin)
--   - public.inventory_movement_costs (confidential append-only cost ledger)
--
-- Remediations Integrated:
--   - MEDIUM-1: Deferred commit-time constraint trigger enforcing complete,
--     matching warehouse transfer pairs and banning cross-company group reuse.
--   - MEDIUM-2: Project manager excluded from direct warehouses SELECT;
--     column-level UPDATE grants, role guard preventing operations from
--     changing is_default/warehouse_type, deferred active-default invariant,
--     and atomic public.set_default_warehouse_atomic() RPC.
--   - MEDIUM-3: Damage recovery conservation checks, source_issue_movement_id
--     validation, movement-type quantity snapshot checks, and deferred
--     balance <-> valuation reconciliation triggers.
--   - LOW-1: Targeted ON CONFLICT (company_id) WHERE is_default DO NOTHING
--     with advisory lock & bounded suffix collision retry.
--   - LOW-2: Removed premature project_install/project_uninstall types,
--     made warehouse_id NOT NULL, and paired reference_id with reference_type.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Warehouses Table (public.warehouses)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.warehouses (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  name text NOT NULL,
  code text,
  warehouse_type text NOT NULL DEFAULT 'main',
  address text,
  city text,
  state text,
  pin_code text,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT warehouses_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT warehouses_name_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 2 AND 120),
  CONSTRAINT warehouses_code_chk
    CHECK (
      code IS NULL
      OR pg_catalog.btrim(code) ~ '^[A-Za-z0-9][A-Za-z0-9_-]{1,23}$'
    ),
  CONSTRAINT warehouses_type_chk
    CHECK (warehouse_type IN ('main', 'site', 'transit')),
  CONSTRAINT warehouses_address_length_chk
    CHECK (
      address IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(address)) BETWEEN 2 AND 400
    ),
  CONSTRAINT warehouses_city_length_chk
    CHECK (
      city IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(city)) BETWEEN 1 AND 80
    ),
  CONSTRAINT warehouses_state_length_chk
    CHECK (
      state IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(state)) BETWEEN 1 AND 80
    ),
  CONSTRAINT warehouses_pin_code_chk
    CHECK (pin_code IS NULL OR pin_code ~ '^[1-9][0-9]{5}$'),
  CONSTRAINT warehouses_default_must_be_active_chk
    CHECK (NOT is_default OR (is_active AND warehouse_type = 'main'))
);

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_name_unique_idx
  ON public.warehouses (company_id, pg_catalog.lower(pg_catalog.btrim(name)));

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_code_unique_idx
  ON public.warehouses (company_id, pg_catalog.lower(pg_catalog.btrim(code)))
  WHERE code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS warehouses_company_single_default_idx
  ON public.warehouses (company_id)
  WHERE is_default;

CREATE INDEX IF NOT EXISTS warehouses_company_active_type_idx
  ON public.warehouses (company_id, is_active, warehouse_type, created_at ASC);

DROP TRIGGER IF EXISTS trg_warehouses_updated_at ON public.warehouses;
CREATE TRIGGER trg_warehouses_updated_at
  BEFORE UPDATE ON public.warehouses
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Operational Stock Balances (public.inventory_balances — Quantities Only)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_balances (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  warehouse_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  on_hand_qty numeric(12, 3) NOT NULL DEFAULT 0,
  reserved_qty numeric(12, 3) NOT NULL DEFAULT 0,
  damaged_qty numeric(12, 3) NOT NULL DEFAULT 0,
  reorder_level numeric(12, 3),
  last_movement_at timestamptz,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_balances_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT inventory_balances_company_wh_prod_unique
    UNIQUE (company_id, warehouse_id, company_product_id),
  CONSTRAINT inventory_balances_company_warehouse_fkey
    FOREIGN KEY (company_id, warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_balances_company_product_fkey
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT inventory_balances_on_hand_non_neg_chk CHECK (on_hand_qty >= 0),
  CONSTRAINT inventory_balances_reserved_non_neg_chk CHECK (reserved_qty >= 0),
  CONSTRAINT inventory_balances_damaged_non_neg_chk CHECK (damaged_qty >= 0),
  CONSTRAINT inventory_balances_reserved_lte_on_hand_chk CHECK (reserved_qty <= on_hand_qty),
  CONSTRAINT inventory_balances_reorder_non_neg_chk
    CHECK (reorder_level IS NULL OR reorder_level >= 0)
);

CREATE INDEX IF NOT EXISTS inventory_balances_company_product_idx
  ON public.inventory_balances (company_id, company_product_id, warehouse_id);

CREATE INDEX IF NOT EXISTS inventory_balances_company_warehouse_idx
  ON public.inventory_balances (company_id, warehouse_id, updated_at DESC);

DROP TRIGGER IF EXISTS trg_inventory_balances_updated_at ON public.inventory_balances;
CREATE TRIGGER trg_inventory_balances_updated_at
  BEFORE UPDATE ON public.inventory_balances
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. Immutable Operational Movement Ledger (public.inventory_movements)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_movements (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  company_product_id uuid NOT NULL,
  warehouse_id uuid NOT NULL,
  source_warehouse_id uuid,
  destination_warehouse_id uuid,
  transfer_group_id uuid,
  movement_type text NOT NULL,
  quantity numeric(12, 3) NOT NULL,
  project_id uuid,
  reference_type text,
  reference_id uuid,
  reason text,
  notes text,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_movements_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT inventory_movements_company_product_fkey
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_company_warehouse_fkey
    FOREIGN KEY (company_id, warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_company_src_warehouse_fkey
    FOREIGN KEY (company_id, source_warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_company_dst_warehouse_fkey
    FOREIGN KEY (company_id, destination_warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movements_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT inventory_movements_type_chk
    CHECK (
      movement_type IN (
        'opening_stock',
        'grn_receipt',
        'project_issue',
        'project_return_good',
        'project_return_damaged',
        'supplier_return_usable',
        'supplier_return_damaged',
        'warehouse_transfer_out',
        'warehouse_transfer_in',
        'stock_adjustment_in',
        'stock_adjustment_out',
        'damage_mark',
        'damage_recovery',
        'damage_writeoff'
      )
    ),
  CONSTRAINT inventory_movements_quantity_pos_chk CHECK (quantity > 0),
  CONSTRAINT inventory_movements_warehouse_context_chk
    CHECK (
      (
        movement_type = 'warehouse_transfer_out'
        AND source_warehouse_id IS NOT NULL
        AND destination_warehouse_id IS NOT NULL
        AND source_warehouse_id <> destination_warehouse_id
        AND warehouse_id = source_warehouse_id
        AND transfer_group_id IS NOT NULL
      )
      OR (
        movement_type = 'warehouse_transfer_in'
        AND source_warehouse_id IS NOT NULL
        AND destination_warehouse_id IS NOT NULL
        AND source_warehouse_id <> destination_warehouse_id
        AND warehouse_id = destination_warehouse_id
        AND transfer_group_id IS NOT NULL
      )
      OR (
        movement_type NOT IN ('warehouse_transfer_out', 'warehouse_transfer_in')
        AND source_warehouse_id IS NULL
        AND destination_warehouse_id IS NULL
        AND transfer_group_id IS NULL
      )
    ),
  CONSTRAINT inventory_movements_project_context_chk
    CHECK (
      (
        movement_type IN ('project_issue', 'project_return_good', 'project_return_damaged')
        AND project_id IS NOT NULL
      )
      OR movement_type NOT IN ('project_issue', 'project_return_good', 'project_return_damaged')
    ),
  CONSTRAINT inventory_movements_reason_length_chk
    CHECK (reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(reason)) <= 500),
  CONSTRAINT inventory_movements_notes_length_chk
    CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 2000),
  CONSTRAINT inventory_movements_ref_type_chk
    CHECK (
      reference_type IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(reference_type)) BETWEEN 2 AND 64
    ),
  CONSTRAINT inventory_movements_ref_pair_chk
    CHECK (reference_id IS NULL OR reference_type IS NOT NULL)
);

-- Prevent duplicate transfer sides AND prevent cross-company transfer_group_id reuse
CREATE UNIQUE INDEX IF NOT EXISTS inventory_movements_transfer_pair_unique_idx
  ON public.inventory_movements (transfer_group_id, movement_type)
  WHERE transfer_group_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS inventory_movements_company_created_idx
  ON public.inventory_movements (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS inventory_movements_company_wh_prod_idx
  ON public.inventory_movements (company_id, warehouse_id, company_product_id, created_at DESC);

CREATE INDEX IF NOT EXISTS inventory_movements_company_project_idx
  ON public.inventory_movements (company_id, project_id, created_at DESC)
  WHERE project_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 4. Confidential Inventory Valuations (public.inventory_valuations)
--    Separated structurally from inventory_balances; Finance/Admin/Owner ONLY
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_valuations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  warehouse_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  usable_value_inr numeric(16, 2) NOT NULL DEFAULT 0,
  avg_unit_cost_inr numeric(16, 4) NOT NULL DEFAULT 0,
  damaged_cost_basis_inr numeric(16, 2) NOT NULL DEFAULT 0,
  cumulative_writeoff_inr numeric(16, 2) NOT NULL DEFAULT 0,
  cumulative_impairment_inr numeric(16, 2) NOT NULL DEFAULT 0,
  currency_code text NOT NULL DEFAULT 'INR',
  last_valued_at timestamptz,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_valuations_company_wh_prod_unique
    UNIQUE (company_id, warehouse_id, company_product_id),
  CONSTRAINT inventory_valuations_balance_fkey
    FOREIGN KEY (company_id, warehouse_id, company_product_id)
    REFERENCES public.inventory_balances(company_id, warehouse_id, company_product_id)
    ON DELETE RESTRICT,

  CONSTRAINT inventory_valuations_currency_chk CHECK (currency_code = 'INR'),
  CONSTRAINT inventory_valuations_usable_value_non_neg_chk CHECK (usable_value_inr >= 0),
  CONSTRAINT inventory_valuations_avg_cost_non_neg_chk CHECK (avg_unit_cost_inr >= 0),
  CONSTRAINT inventory_valuations_damaged_basis_non_neg_chk CHECK (damaged_cost_basis_inr >= 0),
  CONSTRAINT inventory_valuations_writeoff_non_neg_chk CHECK (cumulative_writeoff_inr >= 0),
  CONSTRAINT inventory_valuations_impairment_non_neg_chk CHECK (cumulative_impairment_inr >= 0)
);

CREATE INDEX IF NOT EXISTS inventory_valuations_company_product_idx
  ON public.inventory_valuations (company_id, company_product_id, warehouse_id);

DROP TRIGGER IF EXISTS trg_inventory_valuations_updated_at ON public.inventory_valuations;
CREATE TRIGGER trg_inventory_valuations_updated_at
  BEFORE UPDATE ON public.inventory_valuations
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. Confidential Append-Only Cost Ledger (public.inventory_movement_costs)
--    1:1 with inventory_movements; Finance/Admin/Owner ONLY
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_movement_costs (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  movement_id uuid NOT NULL,
  source_issue_movement_id uuid,
  qty_before numeric(12, 3) NOT NULL,
  qty_after numeric(12, 3) NOT NULL,
  damaged_qty_before numeric(12, 3) NOT NULL DEFAULT 0,
  damaged_qty_after numeric(12, 3) NOT NULL DEFAULT 0,
  unit_cost_inr numeric(16, 4) NOT NULL,
  usable_value_before_inr numeric(16, 2) NOT NULL,
  usable_value_after_inr numeric(16, 2) NOT NULL,
  usable_value_delta_inr numeric(16, 2) NOT NULL,
  damaged_basis_before_inr numeric(16, 2) NOT NULL DEFAULT 0,
  damaged_basis_after_inr numeric(16, 2) NOT NULL DEFAULT 0,
  damaged_basis_delta_inr numeric(16, 2) NOT NULL DEFAULT 0,
  recovered_value_inr numeric(16, 2),
  writeoff_expense_inr numeric(16, 2) NOT NULL DEFAULT 0,
  impairment_loss_inr numeric(16, 2) NOT NULL DEFAULT 0,
  currency_code text NOT NULL DEFAULT 'INR',
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_movement_costs_movement_unique UNIQUE (movement_id),
  CONSTRAINT inventory_movement_costs_company_movement_fkey
    FOREIGN KEY (company_id, movement_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_movement_costs_company_source_issue_fkey
    FOREIGN KEY (company_id, source_issue_movement_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT inventory_movement_costs_currency_chk CHECK (currency_code = 'INR'),
  CONSTRAINT inventory_movement_costs_source_issue_not_self_chk
    CHECK (source_issue_movement_id IS NULL OR source_issue_movement_id <> movement_id),
  CONSTRAINT inventory_movement_costs_qty_non_neg_chk
    CHECK (
      qty_before >= 0
      AND qty_after >= 0
      AND damaged_qty_before >= 0
      AND damaged_qty_after >= 0
    ),
  CONSTRAINT inventory_movement_costs_unit_cost_non_neg_chk CHECK (unit_cost_inr >= 0),
  CONSTRAINT inventory_movement_costs_usable_val_non_neg_chk
    CHECK (usable_value_before_inr >= 0 AND usable_value_after_inr >= 0),
  CONSTRAINT inventory_movement_costs_usable_delta_exact_chk
    CHECK (usable_value_after_inr - usable_value_before_inr = usable_value_delta_inr),
  CONSTRAINT inventory_movement_costs_damaged_basis_non_neg_chk
    CHECK (damaged_basis_before_inr >= 0 AND damaged_basis_after_inr >= 0),
  CONSTRAINT inventory_movement_costs_damaged_delta_exact_chk
    CHECK (damaged_basis_after_inr - damaged_basis_before_inr = damaged_basis_delta_inr),
  CONSTRAINT inventory_movement_costs_recovered_non_neg_chk
    CHECK (recovered_value_inr IS NULL OR recovered_value_inr >= 0),
  CONSTRAINT inventory_movement_costs_writeoff_non_neg_chk CHECK (writeoff_expense_inr >= 0),
  CONSTRAINT inventory_movement_costs_impairment_non_neg_chk CHECK (impairment_loss_inr >= 0),
  CONSTRAINT inventory_movement_costs_expense_mutex_chk
    CHECK (NOT (writeoff_expense_inr > 0 AND impairment_loss_inr > 0)),
  CONSTRAINT inventory_movement_costs_recovery_conservation_chk
    CHECK (
      recovered_value_inr IS NULL
      OR (
        damaged_basis_delta_inr <= 0
        AND recovered_value_inr <= (-damaged_basis_delta_inr)
        AND usable_value_delta_inr = recovered_value_inr
        AND impairment_loss_inr = (-damaged_basis_delta_inr) - recovered_value_inr
      )
    ),
  CONSTRAINT inventory_movement_costs_impairment_requires_recovery_chk
    CHECK (impairment_loss_inr = 0 OR recovered_value_inr IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS inventory_movement_costs_company_created_idx
  ON public.inventory_movement_costs (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS inventory_movement_costs_source_issue_idx
  ON public.inventory_movement_costs (company_id, source_issue_movement_id)
  WHERE source_issue_movement_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 6. Trigger Guards, Deferred Invariants & Append-Only Enforcement
-- ----------------------------------------------------------------------------

-- A. Warehouse write guard (MEDIUM-2: role separation on is_default & warehouse_type)
CREATE OR REPLACE FUNCTION private.guard_warehouse_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_is_trusted_provision boolean := false;
BEGIN
  NEW.name := pg_catalog.btrim(NEW.name);
  NEW.code := NULLIF(pg_catalog.upper(pg_catalog.btrim(COALESCE(NEW.code, ''))), '');

  v_is_trusted_provision :=
    pg_catalog.current_user = 'postgres'
    AND pg_catalog.current_setting('swaffy.internal_warehouse_provision', true) = 'true';

  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL AND NOT v_is_trusted_provision THEN
      IF NOT private.is_company_admin(NEW.company_id) THEN
        IF NEW.is_default OR NEW.warehouse_type = 'main' THEN
          RAISE EXCEPTION 'Only company owners or admins may create a main or default warehouse.'
            USING ERRCODE = '42501';
        END IF;
      END IF;

      NEW.created_by := auth.uid();
      NEW.updated_by := auth.uid();
    ELSIF auth.uid() IS NOT NULL THEN
      NEW.created_by := COALESCE(NEW.created_by, auth.uid());
      NEW.updated_by := COALESCE(NEW.updated_by, auth.uid());
    END IF;

    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Warehouse identity and audit metadata cannot be modified.';
    END IF;

    IF auth.uid() IS NOT NULL AND NOT v_is_trusted_provision THEN
      IF NOT private.is_company_admin(NEW.company_id) THEN
        IF NEW.is_default IS DISTINCT FROM OLD.is_default
           OR NEW.warehouse_type IS DISTINCT FROM OLD.warehouse_type THEN
          RAISE EXCEPTION 'Only company owners or admins may change default status or warehouse type.'
            USING ERRCODE = '42501';
        END IF;
      END IF;

      NEW.updated_by := auth.uid();
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_warehouse_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_warehouse_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_warehouses_guard_write ON public.warehouses;
CREATE TRIGGER trg_warehouses_guard_write
  BEFORE INSERT OR UPDATE ON public.warehouses
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_warehouse_write();

-- B. Deferred active default warehouse invariant (MEDIUM-2)
CREATE OR REPLACE FUNCTION private.assert_company_default_warehouse(_company_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_default_count integer;
  v_active_default_count integer;
BEGIN
  IF _company_id IS NULL THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.companies c
    WHERE c.id = _company_id
  ) THEN
    RETURN;
  END IF;

  SELECT
    pg_catalog.count(*) FILTER (WHERE w.is_default)::integer,
    pg_catalog.count(*) FILTER (
      WHERE w.is_default AND w.is_active AND w.warehouse_type = 'main'
    )::integer
  INTO v_default_count, v_active_default_count
  FROM public.warehouses w
  WHERE w.company_id = _company_id;

  IF v_default_count <> 1 OR v_active_default_count <> 1 THEN
    RAISE EXCEPTION 'Company % must maintain exactly one active main default warehouse.', _company_id;
  END IF;
END;
$$;

ALTER FUNCTION private.assert_company_default_warehouse(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.assert_company_default_warehouse(uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.verify_company_default_warehouse_invariant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM private.assert_company_default_warehouse(OLD.company_id);
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.company_id IS DISTINCT FROM NEW.company_id THEN
      PERFORM private.assert_company_default_warehouse(OLD.company_id);
    END IF;
    PERFORM private.assert_company_default_warehouse(NEW.company_id);
  ELSE
    PERFORM private.assert_company_default_warehouse(NEW.company_id);
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.verify_company_default_warehouse_invariant() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.verify_company_default_warehouse_invariant() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_warehouses_verify_default_invariant ON public.warehouses;
CREATE CONSTRAINT TRIGGER trg_warehouses_verify_default_invariant
  AFTER INSERT OR UPDATE OR DELETE ON public.warehouses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_company_default_warehouse_invariant();

-- C. Inventory balance & valuation key immutability guards
CREATE OR REPLACE FUNCTION private.guard_inventory_balance_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Inventory balance key identity cannot be modified.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_balance_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_balance_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_balances_guard_write ON public.inventory_balances;
CREATE TRIGGER trg_inventory_balances_guard_write
  BEFORE UPDATE ON public.inventory_balances
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_balance_write();

CREATE OR REPLACE FUNCTION private.guard_inventory_valuation_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Inventory valuation key identity cannot be modified.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_valuation_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_valuation_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_valuations_guard_write ON public.inventory_valuations;
CREATE TRIGGER trg_inventory_valuations_guard_write
  BEFORE UPDATE ON public.inventory_valuations
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_valuation_write();

-- D. Deferred balance <-> valuation reconciliation (MEDIUM-3C)
CREATE OR REPLACE FUNCTION private.assert_balance_valuation_reconciled(
  _company_id uuid,
  _warehouse_id uuid,
  _company_product_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_has_val boolean := false;
BEGIN
  SELECT *
  INTO v_bal
  FROM public.inventory_balances b
  WHERE b.company_id = _company_id
    AND b.warehouse_id = _warehouse_id
    AND b.company_product_id = _company_product_id;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT *
  INTO v_val
  FROM public.inventory_valuations v
  WHERE v.company_id = _company_id
    AND v.warehouse_id = _warehouse_id
    AND v.company_product_id = _company_product_id;

  v_has_val := FOUND;

  IF NOT v_has_val THEN
    IF v_bal.on_hand_qty > 0 OR v_bal.damaged_qty > 0 THEN
      RAISE EXCEPTION 'Valuation row is required when on_hand_qty (%) or damaged_qty (%) is positive.',
        v_bal.on_hand_qty, v_bal.damaged_qty;
    END IF;
    RETURN;
  END IF;

  IF v_bal.on_hand_qty = 0
     AND (v_val.usable_value_inr <> 0 OR v_val.avg_unit_cost_inr <> 0) THEN
    RAISE EXCEPTION 'Zero on_hand_qty requires usable_value_inr (%) and avg_unit_cost_inr (%) to be zero.',
      v_val.usable_value_inr, v_val.avg_unit_cost_inr;
  END IF;

  IF v_bal.damaged_qty = 0 AND v_val.damaged_cost_basis_inr <> 0 THEN
    RAISE EXCEPTION 'Zero damaged_qty requires damaged_cost_basis_inr (%) to be zero.',
      v_val.damaged_cost_basis_inr;
  END IF;
END;
$$;

ALTER FUNCTION private.assert_balance_valuation_reconciled(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.assert_balance_valuation_reconciled(uuid, uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.verify_balance_valuation_reconciliation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM private.assert_balance_valuation_reconciled(
      OLD.company_id, OLD.warehouse_id, OLD.company_product_id
    );
  ELSE
    PERFORM private.assert_balance_valuation_reconciled(
      NEW.company_id, NEW.warehouse_id, NEW.company_product_id
    );
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.verify_balance_valuation_reconciliation() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.verify_balance_valuation_reconciliation() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_balances_verify_valuation ON public.inventory_balances;
CREATE CONSTRAINT TRIGGER trg_inventory_balances_verify_valuation
  AFTER INSERT OR UPDATE ON public.inventory_balances
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_balance_valuation_reconciliation();

DROP TRIGGER IF EXISTS trg_inventory_valuations_verify_balance ON public.inventory_valuations;
CREATE CONSTRAINT TRIGGER trg_inventory_valuations_verify_balance
  AFTER INSERT OR UPDATE OR DELETE ON public.inventory_valuations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.verify_balance_valuation_reconciliation();

-- E. Append-only operational movement guard + deferred transfer-pair check (MEDIUM-1)
CREATE OR REPLACE FUNCTION private.guard_inventory_movement_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Inventory movement records are append-only and immutable.';
  END IF;

  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_movement_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_movement_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_movements_append_only ON public.inventory_movements;
CREATE TRIGGER trg_inventory_movements_append_only
  BEFORE INSERT OR UPDATE OR DELETE ON public.inventory_movements
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_movement_write();

CREATE OR REPLACE FUNCTION private.verify_inventory_transfer_pair()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_total_count integer;
  v_out_row public.inventory_movements%ROWTYPE;
  v_in_row public.inventory_movements%ROWTYPE;
BEGIN
  IF NEW.transfer_group_id IS NULL THEN
    RETURN NULL;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.inventory_movements m_other
    WHERE m_other.transfer_group_id = NEW.transfer_group_id
      AND m_other.company_id <> NEW.company_id
  ) THEN
    RAISE EXCEPTION 'Transfer group % cannot span multiple companies.', NEW.transfer_group_id;
  END IF;

  SELECT pg_catalog.count(*)::integer
  INTO v_total_count
  FROM public.inventory_movements m
  WHERE m.company_id = NEW.company_id
    AND m.transfer_group_id = NEW.transfer_group_id;

  IF v_total_count <> 2 THEN
    RAISE EXCEPTION 'Transfer group % must commit with exactly one OUT and one IN movement (found %).',
      NEW.transfer_group_id, v_total_count;
  END IF;

  SELECT *
  INTO v_out_row
  FROM public.inventory_movements m
  WHERE m.company_id = NEW.company_id
    AND m.transfer_group_id = NEW.transfer_group_id
    AND m.movement_type = 'warehouse_transfer_out';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer group % is missing warehouse_transfer_out.', NEW.transfer_group_id;
  END IF;

  SELECT *
  INTO v_in_row
  FROM public.inventory_movements m
  WHERE m.company_id = NEW.company_id
    AND m.transfer_group_id = NEW.transfer_group_id
    AND m.movement_type = 'warehouse_transfer_in';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Transfer group % is missing warehouse_transfer_in.', NEW.transfer_group_id;
  END IF;

  IF v_out_row.company_product_id IS DISTINCT FROM v_in_row.company_product_id
     OR v_out_row.quantity IS DISTINCT FROM v_in_row.quantity
     OR v_out_row.source_warehouse_id IS DISTINCT FROM v_in_row.source_warehouse_id
     OR v_out_row.destination_warehouse_id IS DISTINCT FROM v_in_row.destination_warehouse_id THEN
    RAISE EXCEPTION 'Transfer group % OUT and IN rows must agree on product, quantity, source, and destination warehouses.',
      NEW.transfer_group_id;
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.verify_inventory_transfer_pair() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.verify_inventory_transfer_pair() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_movements_verify_transfer_pair ON public.inventory_movements;
CREATE CONSTRAINT TRIGGER trg_inventory_movements_verify_transfer_pair
  AFTER INSERT ON public.inventory_movements
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.transfer_group_id IS NOT NULL)
  EXECUTE FUNCTION private.verify_inventory_transfer_pair();

-- F. Append-only movement-cost guard + recovery, source-issue & qty snapshot checks (MEDIUM-3A, 3B, 3D)
CREATE OR REPLACE FUNCTION private.guard_inventory_movement_cost_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_mov public.inventory_movements%ROWTYPE;
  v_src public.inventory_movements%ROWTYPE;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Inventory movement cost snapshots are append-only and immutable.';
  END IF;

  SELECT *
  INTO v_mov
  FROM public.inventory_movements m
  WHERE m.company_id = NEW.company_id
    AND m.id = NEW.movement_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Referenced inventory movement % does not exist in company %.',
      NEW.movement_id, NEW.company_id;
  END IF;

  -- MEDIUM-3B: source_issue_movement_id cross-table provenance check
  IF NEW.source_issue_movement_id IS NOT NULL THEN
    IF v_mov.movement_type NOT IN ('project_return_good', 'project_return_damaged') THEN
      RAISE EXCEPTION 'source_issue_movement_id is only allowed on project_return_good or project_return_damaged movements.';
    END IF;

    SELECT *
    INTO v_src
    FROM public.inventory_movements m_src
    WHERE m_src.company_id = NEW.company_id
      AND m_src.id = NEW.source_issue_movement_id;

    IF NOT FOUND
       OR v_src.movement_type <> 'project_issue'
       OR v_src.company_product_id IS DISTINCT FROM v_mov.company_product_id
       OR v_src.project_id IS DISTINCT FROM v_mov.project_id THEN
      RAISE EXCEPTION 'source_issue_movement_id must reference a project_issue movement for the same company, product, and project.';
    END IF;
  END IF;

  -- MEDIUM-3A & 3D: Movement-type-specific recovery, expense & quantity snapshot checks
  IF v_mov.movement_type IN (
    'opening_stock',
    'grn_receipt',
    'project_return_good',
    'warehouse_transfer_in',
    'stock_adjustment_in'
  ) THEN
    IF NEW.qty_after <> NEW.qty_before + v_mov.quantity
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before
       OR NEW.usable_value_delta_inr < 0
       OR NEW.damaged_basis_delta_inr <> 0
       OR NEW.recovered_value_inr IS NOT NULL
       OR NEW.writeoff_expense_inr <> 0
       OR NEW.impairment_loss_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates usable-inflow invariant for movement type %.', v_mov.movement_type;
    END IF;

  ELSIF v_mov.movement_type IN (
    'project_issue',
    'supplier_return_usable',
    'warehouse_transfer_out',
    'stock_adjustment_out'
  ) THEN
    IF NEW.qty_before < v_mov.quantity
       OR NEW.qty_after <> NEW.qty_before - v_mov.quantity
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before
       OR NEW.usable_value_delta_inr > 0
       OR NEW.damaged_basis_delta_inr <> 0
       OR NEW.recovered_value_inr IS NOT NULL
       OR NEW.impairment_loss_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates usable-outflow invariant for movement type %.', v_mov.movement_type;
    END IF;

    IF v_mov.movement_type = 'stock_adjustment_out'
       AND NEW.writeoff_expense_inr <> (-NEW.usable_value_delta_inr) THEN
      RAISE EXCEPTION 'stock_adjustment_out requires writeoff_expense_inr to equal usable inventory value removed.';
    ELSIF v_mov.movement_type <> 'stock_adjustment_out' AND NEW.writeoff_expense_inr <> 0 THEN
      RAISE EXCEPTION 'writeoff_expense_inr must be zero for movement type %.', v_mov.movement_type;
    END IF;

  ELSIF v_mov.movement_type = 'project_return_damaged' THEN
    IF NEW.qty_after <> NEW.qty_before
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before + v_mov.quantity
       OR NEW.usable_value_delta_inr <> 0
       OR NEW.damaged_basis_delta_inr < 0
       OR NEW.recovered_value_inr IS NOT NULL
       OR NEW.writeoff_expense_inr <> 0
       OR NEW.impairment_loss_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates damaged-return invariant.';
    END IF;

  ELSIF v_mov.movement_type = 'damage_mark' THEN
    IF NEW.qty_before < v_mov.quantity
       OR NEW.qty_after <> NEW.qty_before - v_mov.quantity
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before + v_mov.quantity
       OR NEW.usable_value_delta_inr > 0
       OR NEW.damaged_basis_delta_inr <> (-NEW.usable_value_delta_inr)
       OR NEW.recovered_value_inr IS NOT NULL
       OR NEW.writeoff_expense_inr <> 0
       OR NEW.impairment_loss_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates damage_mark basis-transfer invariant.';
    END IF;

  ELSIF v_mov.movement_type = 'damage_recovery' THEN
    IF NEW.qty_after <> NEW.qty_before + v_mov.quantity
       OR NEW.damaged_qty_before < v_mov.quantity
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before - v_mov.quantity
       OR NEW.recovered_value_inr IS NULL
       OR NEW.recovered_value_inr < 0
       OR NEW.damaged_basis_delta_inr > 0
       OR NEW.recovered_value_inr > (-NEW.damaged_basis_delta_inr)
       OR NEW.usable_value_delta_inr <> NEW.recovered_value_inr
       OR NEW.impairment_loss_inr <> (-NEW.damaged_basis_delta_inr) - NEW.recovered_value_inr
       OR NEW.writeoff_expense_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates damage_recovery conservation invariant.';
    END IF;

  ELSIF v_mov.movement_type IN ('supplier_return_damaged', 'damage_writeoff') THEN
    IF NEW.qty_after <> NEW.qty_before
       OR NEW.damaged_qty_before < v_mov.quantity
       OR NEW.damaged_qty_after <> NEW.damaged_qty_before - v_mov.quantity
       OR NEW.usable_value_delta_inr <> 0
       OR NEW.damaged_basis_delta_inr > 0
       OR NEW.recovered_value_inr IS NOT NULL
       OR NEW.impairment_loss_inr <> 0 THEN
      RAISE EXCEPTION 'Movement cost snapshot violates damaged-outflow invariant for movement type %.', v_mov.movement_type;
    END IF;

    IF v_mov.movement_type = 'damage_writeoff'
       AND NEW.writeoff_expense_inr <> (-NEW.damaged_basis_delta_inr) THEN
      RAISE EXCEPTION 'damage_writeoff requires writeoff_expense_inr to equal damaged basis removed.';
    ELSIF v_mov.movement_type = 'supplier_return_damaged'
       AND NEW.writeoff_expense_inr <> 0 THEN
      RAISE EXCEPTION 'supplier_return_damaged must leave writeoff_expense_inr at zero until financial credit settlement.';
    END IF;
  END IF;

  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_movement_cost_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_movement_cost_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_movement_costs_append_only ON public.inventory_movement_costs;
CREATE TRIGGER trg_inventory_movement_costs_append_only
  BEFORE INSERT OR UPDATE OR DELETE ON public.inventory_movement_costs
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_movement_cost_write();

-- ----------------------------------------------------------------------------
-- 7. Safe Default Warehouse Provisioning & Atomic Switching
--    - LOW-1: Advisory lock + targeted ON CONFLICT (company_id) WHERE is_default
--    - Zero fabricated inventory_balances or inventory_valuations rows.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.provision_default_company_warehouse(
  _company_id uuid,
  _owner_user_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_name text;
  v_code text;
  v_short_id text;
  v_attempt integer;
  v_inserted boolean := false;
BEGIN
  IF _company_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('warehouse_default:' || _company_id::text, 0)
  );

  IF EXISTS (
    SELECT 1
    FROM public.warehouses w
    WHERE w.company_id = _company_id
      AND w.is_default
  ) THEN
    RETURN;
  END IF;

  IF _owner_user_id IS NOT NULL THEN
    SELECT p.id
    INTO v_actor_id
    FROM public.profiles p
    WHERE p.id = _owner_user_id;
  END IF;

  v_short_id := pg_catalog.upper(pg_catalog.substr(pg_catalog.replace(_company_id::text, '-', ''), 1, 6));

  FOR v_attempt IN 0..5 LOOP
    IF v_attempt = 0 THEN
      v_name := 'Main Warehouse';
      v_code := 'MAIN';
    ELSIF v_attempt = 1 THEN
      v_name := 'Default Warehouse (' || pg_catalog.lower(v_short_id) || ')';
      v_code := 'WH-' || v_short_id;
    ELSE
      v_name := 'Default Warehouse (' || pg_catalog.lower(v_short_id) || '-' || v_attempt::text || ')';
      v_code := 'WH-' || v_short_id || '-' || v_attempt::text;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.warehouses w
      WHERE w.company_id = _company_id
        AND (
          pg_catalog.lower(pg_catalog.btrim(w.name)) = pg_catalog.lower(v_name)
          OR (w.code IS NOT NULL AND pg_catalog.lower(pg_catalog.btrim(w.code)) = pg_catalog.lower(v_code))
        )
    ) THEN
      CONTINUE;
    END IF;

    PERFORM pg_catalog.set_config('swaffy.internal_warehouse_provision', 'true', true);
    BEGIN
      INSERT INTO public.warehouses (
        company_id,
        name,
        code,
        warehouse_type,
        is_default,
        is_active,
        created_by,
        updated_by
      )
      VALUES (
        _company_id,
        v_name,
        v_code,
        'main',
        true,
        true,
        v_actor_id,
        v_actor_id
      )
      ON CONFLICT (company_id) WHERE is_default DO NOTHING;

      v_inserted := true;
    EXCEPTION
      WHEN OTHERS THEN
        PERFORM pg_catalog.set_config('swaffy.internal_warehouse_provision', 'false', true);
        RAISE;
    END;
    PERFORM pg_catalog.set_config('swaffy.internal_warehouse_provision', 'false', true);

    EXIT WHEN v_inserted;
  END LOOP;

  IF NOT v_inserted THEN
    RAISE EXCEPTION 'Unable to provision unique default warehouse name/code for company %.', _company_id;
  END IF;
END;
$$;

ALTER FUNCTION private.provision_default_company_warehouse(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.provision_default_company_warehouse(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.handle_new_company_warehouse()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  PERFORM private.provision_default_company_warehouse(NEW.id, NEW.owner_user_id);
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.handle_new_company_warehouse() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.handle_new_company_warehouse() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_companies_provision_default_warehouse ON public.companies;
CREATE TRIGGER trg_companies_provision_default_warehouse
  AFTER INSERT ON public.companies
  FOR EACH ROW
  EXECUTE FUNCTION private.handle_new_company_warehouse();

-- Idempotent backfill for existing companies
DO $$
DECLARE
  v_company record;
BEGIN
  FOR v_company IN
    SELECT c.id, c.owner_user_id
    FROM public.companies c
    ORDER BY c.created_at ASC, c.id ASC
  LOOP
    PERFORM private.provision_default_company_warehouse(
      v_company.id,
      v_company.owner_user_id
    );
  END LOOP;
END
$$;

-- Atomic default-warehouse switch RPC (owner / company_admin only)
CREATE OR REPLACE FUNCTION public.set_default_warehouse_atomic(
  p_company_id uuid,
  p_warehouse_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_target public.warehouses%ROWTYPE;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'Company ID and Warehouse ID are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_company_admin(p_company_id) THEN
    RAISE EXCEPTION 'Only company owners or admins can change the default warehouse.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('warehouse_default:' || p_company_id::text, 0)
  );

  -- Deterministically lock all warehouses of this company before switching
  PERFORM 1
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
  ORDER BY w.id ASC
  FOR UPDATE;

  SELECT *
  INTO v_target
  FROM public.warehouses w
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.';
  END IF;

  IF NOT v_target.is_active OR v_target.warehouse_type <> 'main' THEN
    RAISE EXCEPTION 'Default warehouse must be an active main warehouse.';
  END IF;

  IF v_target.is_default THEN
    RETURN v_target.id;
  END IF;

  UPDATE public.warehouses w
  SET
    is_default = false,
    updated_by = v_actor_id
  WHERE w.company_id = p_company_id
    AND w.is_default
    AND w.id <> p_warehouse_id;

  UPDATE public.warehouses w
  SET
    is_default = true,
    updated_by = v_actor_id
  WHERE w.company_id = p_company_id
    AND w.id = p_warehouse_id;

  RETURN v_target.id;
END;
$$;

ALTER FUNCTION public.set_default_warehouse_atomic(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.set_default_warehouse_atomic(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_default_warehouse_atomic(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. Row Level Security (ENABLE + FORCE) & Least-Privilege Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.warehouses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.warehouses FORCE ROW LEVEL SECURITY;

ALTER TABLE public.inventory_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_balances FORCE ROW LEVEL SECURITY;

ALTER TABLE public.inventory_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_movements FORCE ROW LEVEL SECURITY;

ALTER TABLE public.inventory_valuations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_valuations FORCE ROW LEVEL SECURITY;

ALTER TABLE public.inventory_movement_costs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_movement_costs FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.warehouses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.inventory_balances FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.inventory_movements FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.inventory_valuations FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.inventory_movement_costs FROM PUBLIC, anon, authenticated;

-- Warehouses: column-level UPDATE grants (no DELETE grant; no audit/identity column UPDATE)
GRANT SELECT ON public.warehouses TO authenticated;
GRANT INSERT (
  company_id,
  name,
  code,
  warehouse_type,
  address,
  city,
  state,
  pin_code,
  is_default,
  is_active,
  created_by
) ON public.warehouses TO authenticated;
GRANT UPDATE (
  name,
  code,
  warehouse_type,
  address,
  city,
  state,
  pin_code,
  is_default,
  is_active
) ON public.warehouses TO authenticated;

-- Balances & ledgers: SELECT only (zero direct client INSERT/UPDATE/DELETE)
GRANT SELECT ON public.inventory_balances TO authenticated;
GRANT SELECT ON public.inventory_movements TO authenticated;
GRANT SELECT ON public.inventory_valuations TO authenticated;
GRANT SELECT ON public.inventory_movement_costs TO authenticated;

-- Policies: warehouses (MEDIUM-2A: project_manager excluded from direct table SELECT)
CREATE POLICY warehouses_select_scoped
  ON public.warehouses
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY warehouses_insert_scoped
  ON public.warehouses
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND (
      private.is_company_admin(company_id)
      OR (
        private.has_active_company_role(company_id, ARRAY['operations'])
        AND NOT is_default
        AND warehouse_type <> 'main'
      )
    )
  );

CREATE POLICY warehouses_update_scoped
  ON public.warehouses
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations']
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations']
    )
  );

-- Policies: inventory_balances (operational stock only; excludes PM, service, sales, surveyor)
CREATE POLICY inventory_balances_select_scoped
  ON public.inventory_balances
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

-- Policies: inventory_movements (operational ledger only; excludes PM, service, sales, surveyor)
CREATE POLICY inventory_movements_select_scoped
  ON public.inventory_movements
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

-- Policies: inventory_valuations (strictly confidential; owner, company_admin, finance ONLY)
CREATE POLICY inventory_valuations_select_financial_only
  ON public.inventory_valuations
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );

-- Policies: inventory_movement_costs (strictly confidential; owner, company_admin, finance ONLY)
CREATE POLICY inventory_movement_costs_select_financial_only
  ON public.inventory_movement_costs
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance']
    )
  );
