-- ============================================================================
-- SWAFFY SOLAR OS — MIGRATION 0021 (LOCAL ONLY — NOT DEPLOYED)
-- Milestone 3.1.3.3.3: Warehouse Transfers & Damage Lifecycle Foundation
-- ============================================================================
-- Forward-only migration extending frozen Migrations 0018–0020 cleanly:
--   1. public.company_transfer_counters + private.allocate_transfer_number()
--   2. public.inventory_transfers, public.inventory_transfer_lines,
--      public.inventory_transfer_serials (with immutability & state guards)
--   3. public.inventory_damage_recovery_requests,
--      public.inventory_damage_recovery_request_serials (quantity & per-serial
--      pending-reservation integrity)
--   4. Expanded public.inventory_action_idempotency constraints & RLS separating
--      operational replays (no cost payloads) from financial operations
--   5. Shared private transfer-line settlement & lock helpers
--   6. Atomic SECURITY DEFINER RPCs:
--      - public.dispatch_warehouse_transfer_atomic
--      - public.transfer_inventory_direct_atomic
--      - public.receive_warehouse_transfer_atomic
--      - public.cancel_warehouse_transfer_atomic
--      - public.mark_inventory_damaged_atomic
--      - public.request_damage_recovery_review_atomic
--      - public.cancel_damage_recovery_request_atomic
--      - public.reject_damage_recovery_request_atomic
--      - public.recover_damaged_inventory_atomic
--      - public.write_off_damaged_inventory_atomic
-- Note: Migrations 0001–0020 remain strictly unmodified.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Concurrency-Safe Company Transfer Number Counters
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_transfer_counters (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE RESTRICT,
  last_sequence integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_transfer_counters_seq_non_neg_chk CHECK (last_sequence >= 0)
);

DROP TRIGGER IF EXISTS trg_company_transfer_counters_updated_at
  ON public.company_transfer_counters;
CREATE TRIGGER trg_company_transfer_counters_updated_at
  BEFORE UPDATE ON public.company_transfer_counters
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.company_transfer_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_transfer_counters FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.company_transfer_counters FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION private.allocate_transfer_number(_company_id uuid)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_seq integer;
  v_year text;
BEGIN
  IF _company_id IS NULL THEN
    RAISE EXCEPTION 'Company ID is required to allocate a transfer number.';
  END IF;

  INSERT INTO public.company_transfer_counters (company_id, last_sequence)
  VALUES (_company_id, 1)
  ON CONFLICT (company_id) DO UPDATE
  SET last_sequence = public.company_transfer_counters.last_sequence + 1
  RETURNING last_sequence INTO v_seq;

  v_year := pg_catalog.to_char(pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()), 'YYYY');
  RETURN 'TRF-' || v_year || '-' || pg_catalog.lpad(v_seq::text, 4, '0');
END;
$$;

ALTER FUNCTION private.allocate_transfer_number(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.allocate_transfer_number(uuid) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 2. Transfer Workflow Tables (Header, Lines, Serial Tracking)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_transfers (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  transfer_number text NOT NULL,
  source_warehouse_id uuid NOT NULL,
  destination_warehouse_id uuid NOT NULL,
  transfer_mode text NOT NULL DEFAULT 'two_step',
  status text NOT NULL DEFAULT 'dispatched',
  reason text NOT NULL,
  notes text,
  dispatched_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  dispatched_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  last_received_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  last_received_at timestamptz,
  completed_at timestamptz,
  cancelled_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  cancelled_at timestamptz,
  cancellation_reason text,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_transfers_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT inventory_transfers_company_number_unique UNIQUE (company_id, transfer_number),
  CONSTRAINT inventory_transfers_number_len_chk CHECK (
    pg_catalog.char_length(pg_catalog.btrim(transfer_number)) BETWEEN 5 AND 40
  ),
  CONSTRAINT inventory_transfers_src_dst_distinct_chk CHECK (
    source_warehouse_id <> destination_warehouse_id
  ),
  CONSTRAINT inventory_transfers_mode_chk CHECK (
    transfer_mode IN ('two_step', 'direct')
  ),
  CONSTRAINT inventory_transfers_status_chk CHECK (
    status IN ('dispatched', 'partially_received', 'received', 'closed_short', 'cancelled')
  ),
  CONSTRAINT inventory_transfers_reason_chk CHECK (
    pg_catalog.char_length(pg_catalog.btrim(reason)) BETWEEN 3 AND 300
  ),
  CONSTRAINT inventory_transfers_notes_chk CHECK (
    notes IS NULL OR pg_catalog.char_length(pg_catalog.btrim(notes)) <= 2000
  ),
  CONSTRAINT inventory_transfers_cancel_reason_chk CHECK (
    cancellation_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(cancellation_reason)) BETWEEN 3 AND 300
  ),
  CONSTRAINT inventory_transfers_src_warehouse_fk
    FOREIGN KEY (company_id, source_warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfers_dst_warehouse_fk
    FOREIGN KEY (company_id, destination_warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS inventory_transfers_company_status_idx
  ON public.inventory_transfers (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS inventory_transfers_company_src_status_idx
  ON public.inventory_transfers (company_id, source_warehouse_id, status);

CREATE INDEX IF NOT EXISTS inventory_transfers_company_dst_status_idx
  ON public.inventory_transfers (company_id, destination_warehouse_id, status);

CREATE OR REPLACE FUNCTION private.guard_inventory_transfer_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.transfer_number IS DISTINCT FROM OLD.transfer_number
       OR NEW.source_warehouse_id IS DISTINCT FROM OLD.source_warehouse_id
       OR NEW.destination_warehouse_id IS DISTINCT FROM OLD.destination_warehouse_id
       OR NEW.transfer_mode IS DISTINCT FROM OLD.transfer_mode
       OR NEW.dispatched_by IS DISTINCT FROM OLD.dispatched_by
       OR NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Transfer identity and dispatch audit fields cannot be modified.';
    END IF;

    IF OLD.status IN ('received', 'closed_short', 'cancelled')
       AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Terminal transfer status (%) cannot be transitioned.', OLD.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.status IS DISTINCT FROM OLD.status THEN
      IF OLD.status = 'dispatched'
         AND NEW.status NOT IN ('partially_received', 'received', 'cancelled') THEN
        RAISE EXCEPTION 'Invalid transfer transition from dispatched to %.', NEW.status
          USING ERRCODE = '22023';
      ELSIF OLD.status = 'partially_received'
         AND NEW.status NOT IN ('partially_received', 'received', 'closed_short') THEN
        RAISE EXCEPTION 'Invalid transfer transition from partially_received to %.', NEW.status
          USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_transfer_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_transfer_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_transfers_guard_write
  ON public.inventory_transfers;
CREATE TRIGGER trg_inventory_transfers_guard_write
  BEFORE UPDATE ON public.inventory_transfers
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_transfer_write();

DROP TRIGGER IF EXISTS trg_inventory_transfers_updated_at
  ON public.inventory_transfers;
CREATE TRIGGER trg_inventory_transfers_updated_at
  BEFORE UPDATE ON public.inventory_transfers
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.inventory_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transfers FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inventory_transfers FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_transfers TO authenticated;

DROP POLICY IF EXISTS inventory_transfers_select_scoped ON public.inventory_transfers;
CREATE POLICY inventory_transfers_select_scoped
  ON public.inventory_transfers
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

-- Transfer Lines
CREATE TABLE IF NOT EXISTS public.inventory_transfer_lines (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  transfer_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  dispatched_qty numeric(12, 3) NOT NULL,
  received_good_qty numeric(12, 3) NOT NULL DEFAULT 0,
  damaged_in_transit_qty numeric(12, 3) NOT NULL DEFAULT 0,
  cancelled_remaining_qty numeric(12, 3) NOT NULL DEFAULT 0,
  notes text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_transfer_lines_company_id_id_prod_unique
    UNIQUE (company_id, id, company_product_id),
  CONSTRAINT inventory_transfer_lines_transfer_product_unique
    UNIQUE (company_id, transfer_id, company_product_id),
  CONSTRAINT inventory_transfer_lines_dispatched_pos_chk CHECK (dispatched_qty > 0),
  CONSTRAINT inventory_transfer_lines_non_neg_chk CHECK (
    received_good_qty >= 0
    AND damaged_in_transit_qty >= 0
    AND cancelled_remaining_qty >= 0
  ),
  CONSTRAINT inventory_transfer_lines_settlement_lte_dispatched_chk CHECK (
    received_good_qty + damaged_in_transit_qty + cancelled_remaining_qty <= dispatched_qty
  ),
  CONSTRAINT inventory_transfer_lines_notes_chk CHECK (
    notes IS NULL OR pg_catalog.char_length(pg_catalog.btrim(notes)) <= 2000
  ),
  CONSTRAINT inventory_transfer_lines_transfer_fk
    FOREIGN KEY (company_id, transfer_id)
    REFERENCES public.inventory_transfers(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfer_lines_product_fk
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS inventory_transfer_lines_transfer_idx
  ON public.inventory_transfer_lines (company_id, transfer_id);

CREATE INDEX IF NOT EXISTS inventory_transfer_lines_product_idx
  ON public.inventory_transfer_lines (company_id, company_product_id);

CREATE OR REPLACE FUNCTION private.guard_inventory_transfer_line_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.transfer_id IS DISTINCT FROM OLD.transfer_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.dispatched_qty IS DISTINCT FROM OLD.dispatched_qty
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Transfer line identity and dispatched quantity cannot be modified.';
    END IF;

    IF NEW.received_good_qty < OLD.received_good_qty
       OR NEW.damaged_in_transit_qty < OLD.damaged_in_transit_qty
       OR NEW.cancelled_remaining_qty < OLD.cancelled_remaining_qty THEN
      RAISE EXCEPTION 'Settled transfer line quantities are monotonic and cannot decrease.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_transfer_line_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_transfer_line_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_transfer_lines_guard_write
  ON public.inventory_transfer_lines;
CREATE TRIGGER trg_inventory_transfer_lines_guard_write
  BEFORE UPDATE ON public.inventory_transfer_lines
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_transfer_line_write();

DROP TRIGGER IF EXISTS trg_inventory_transfer_lines_updated_at
  ON public.inventory_transfer_lines;
CREATE TRIGGER trg_inventory_transfer_lines_updated_at
  BEFORE UPDATE ON public.inventory_transfer_lines
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.inventory_transfer_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transfer_lines FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inventory_transfer_lines FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_transfer_lines TO authenticated;

DROP POLICY IF EXISTS inventory_transfer_lines_select_scoped ON public.inventory_transfer_lines;
CREATE POLICY inventory_transfer_lines_select_scoped
  ON public.inventory_transfer_lines
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

-- Transfer Line Serial Provenance
CREATE TABLE IF NOT EXISTS public.inventory_transfer_serials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  transfer_line_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  disposition text NOT NULL DEFAULT 'in_transit',
  movement_out_id uuid,
  movement_in_id uuid,
  damage_movement_id uuid,
  settled_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_transfer_serials_line_serial_unique
    UNIQUE (company_id, transfer_line_id, serial_id),
  CONSTRAINT inventory_transfer_serials_disposition_chk CHECK (
    disposition IN ('in_transit', 'received_good', 'damaged_in_transit', 'cancelled_returned')
  ),
  CONSTRAINT inventory_transfer_serials_line_fk
    FOREIGN KEY (company_id, transfer_line_id, company_product_id)
    REFERENCES public.inventory_transfer_lines(company_id, id, company_product_id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfer_serials_serial_fk
    FOREIGN KEY (company_id, company_product_id, serial_id)
    REFERENCES public.inventory_serial_numbers(company_id, company_product_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfer_serials_mov_out_fk
    FOREIGN KEY (company_id, movement_out_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfer_serials_mov_in_fk
    FOREIGN KEY (company_id, movement_in_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_transfer_serials_mov_dmg_fk
    FOREIGN KEY (company_id, damage_movement_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS inventory_transfer_serials_line_disp_idx
  ON public.inventory_transfer_serials (company_id, transfer_line_id, disposition);

CREATE INDEX IF NOT EXISTS inventory_transfer_serials_serial_idx
  ON public.inventory_transfer_serials (company_id, serial_id);

CREATE OR REPLACE FUNCTION private.guard_inventory_transfer_serial_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Transfer serial provenance rows cannot be deleted.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.transfer_line_id IS DISTINCT FROM OLD.transfer_line_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.serial_id IS DISTINCT FROM OLD.serial_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Transfer serial identity fields cannot be modified.';
    END IF;

    IF OLD.disposition <> 'in_transit' THEN
      RAISE EXCEPTION 'Settled transfer serial disposition (%) is terminal and immutable.', OLD.disposition
        USING ERRCODE = '22023';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_transfer_serial_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_transfer_serial_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_transfer_serials_guard_write
  ON public.inventory_transfer_serials;
CREATE TRIGGER trg_inventory_transfer_serials_guard_write
  BEFORE UPDATE OR DELETE ON public.inventory_transfer_serials
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_transfer_serial_write();

DROP TRIGGER IF EXISTS trg_inventory_transfer_serials_updated_at
  ON public.inventory_transfer_serials;
CREATE TRIGGER trg_inventory_transfer_serials_updated_at
  BEFORE UPDATE ON public.inventory_transfer_serials
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.inventory_transfer_serials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_transfer_serials FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inventory_transfer_serials FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_transfer_serials TO authenticated;

DROP POLICY IF EXISTS inventory_transfer_serials_select_scoped ON public.inventory_transfer_serials;
CREATE POLICY inventory_transfer_serials_select_scoped
  ON public.inventory_transfer_serials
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
-- 3. Damage Recovery Review Requests & Reserved Damaged Serials (Decision #1)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inventory_damage_recovery_requests (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  requested_qty numeric(12, 3) NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  request_reason text NOT NULL,
  request_notes text NOT NULL,
  requested_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  reviewed_by uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  review_notes text,
  recovery_movement_id uuid,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_damage_recovery_requests_company_id_id_prod_unique
    UNIQUE (company_id, id, company_product_id),
  CONSTRAINT inventory_damage_recovery_requests_qty_pos_chk CHECK (requested_qty > 0),
  CONSTRAINT inventory_damage_recovery_requests_status_chk CHECK (
    status IN ('pending', 'approved', 'rejected', 'cancelled')
  ),
  CONSTRAINT inventory_damage_recovery_requests_reason_chk CHECK (
    pg_catalog.char_length(pg_catalog.btrim(request_reason)) BETWEEN 3 AND 300
  ),
  CONSTRAINT inventory_damage_recovery_requests_notes_chk CHECK (
    pg_catalog.char_length(pg_catalog.btrim(request_notes)) BETWEEN 5 AND 2000
  ),
  CONSTRAINT inventory_damage_recovery_requests_review_notes_chk CHECK (
    review_notes IS NULL OR pg_catalog.char_length(pg_catalog.btrim(review_notes)) <= 2000
  ),
  CONSTRAINT inventory_damage_recovery_requests_wh_fk
    FOREIGN KEY (company_id, warehouse_id)
    REFERENCES public.warehouses(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_damage_recovery_requests_prod_fk
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_damage_recovery_requests_mov_fk
    FOREIGN KEY (company_id, recovery_movement_id)
    REFERENCES public.inventory_movements(company_id, id)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS inventory_damage_recovery_requests_pending_idx
  ON public.inventory_damage_recovery_requests (company_id, warehouse_id, company_product_id, status);

CREATE OR REPLACE FUNCTION private.guard_inventory_damage_recovery_request_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Damage recovery request audit rows cannot be deleted.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.warehouse_id IS DISTINCT FROM OLD.warehouse_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.requested_qty IS DISTINCT FROM OLD.requested_qty
       OR NEW.request_reason IS DISTINCT FROM OLD.request_reason
       OR NEW.request_notes IS DISTINCT FROM OLD.request_notes
       OR NEW.requested_by IS DISTINCT FROM OLD.requested_by
       OR NEW.requested_at IS DISTINCT FROM OLD.requested_at
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Damage recovery request scope and payload cannot be modified.';
    END IF;

    IF OLD.status <> 'pending' AND NEW.status IS DISTINCT FROM OLD.status THEN
      RAISE EXCEPTION 'Recovery request in terminal status (%) cannot change status.', OLD.status
        USING ERRCODE = '22023';
    END IF;

    IF NEW.status = 'approved' AND NEW.recovery_movement_id IS NULL THEN
      RAISE EXCEPTION 'Approved recovery request must link to a damage_recovery movement.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_damage_recovery_request_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_damage_recovery_request_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_damage_recovery_requests_guard_write
  ON public.inventory_damage_recovery_requests;
CREATE TRIGGER trg_inventory_damage_recovery_requests_guard_write
  BEFORE UPDATE OR DELETE ON public.inventory_damage_recovery_requests
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_damage_recovery_request_write();

DROP TRIGGER IF EXISTS trg_inventory_damage_recovery_requests_updated_at
  ON public.inventory_damage_recovery_requests;
CREATE TRIGGER trg_inventory_damage_recovery_requests_updated_at
  BEFORE UPDATE ON public.inventory_damage_recovery_requests
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

ALTER TABLE public.inventory_damage_recovery_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_damage_recovery_requests FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inventory_damage_recovery_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_damage_recovery_requests TO authenticated;

DROP POLICY IF EXISTS inventory_damage_recovery_requests_select_scoped
  ON public.inventory_damage_recovery_requests;
CREATE POLICY inventory_damage_recovery_requests_select_scoped
  ON public.inventory_damage_recovery_requests
  FOR SELECT
  TO authenticated
  USING (
    private.is_active_company_member(company_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'finance', 'operations']
    )
  );

-- Request Serial Junction enforcing 1-pending-request-per-serial in DDL
CREATE TABLE IF NOT EXISTS public.inventory_damage_recovery_request_serials (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  company_product_id uuid NOT NULL,
  serial_id uuid NOT NULL,
  is_pending boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT inventory_damage_recovery_req_serials_unique
    UNIQUE (company_id, request_id, serial_id),
  CONSTRAINT inventory_damage_recovery_req_serials_req_fk
    FOREIGN KEY (company_id, request_id, company_product_id)
    REFERENCES public.inventory_damage_recovery_requests(company_id, id, company_product_id)
    ON DELETE RESTRICT,
  CONSTRAINT inventory_damage_recovery_req_serials_serial_fk
    FOREIGN KEY (company_id, company_product_id, serial_id)
    REFERENCES public.inventory_serial_numbers(company_id, company_product_id, id)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS inventory_damage_recovery_req_serials_one_pending_idx
  ON public.inventory_damage_recovery_request_serials (company_id, serial_id)
  WHERE is_pending = true;

CREATE OR REPLACE FUNCTION private.guard_inventory_damage_recovery_req_serial_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_req_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Recovery request serial audit rows cannot be deleted.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.request_id IS DISTINCT FROM OLD.request_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id
       OR NEW.serial_id IS DISTINCT FROM OLD.serial_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Recovery request serial identity fields cannot be modified.';
    END IF;

    IF OLD.is_pending = false AND NEW.is_pending = true THEN
      RAISE EXCEPTION 'Released recovery request serial cannot be re-opened.';
    END IF;

    IF OLD.is_pending = true AND NEW.is_pending = false THEN
      SELECT r.status
      INTO v_req_status
      FROM public.inventory_damage_recovery_requests r
      WHERE r.company_id = NEW.company_id
        AND r.id = NEW.request_id;

      IF NOT FOUND OR v_req_status = 'pending' THEN
        RAISE EXCEPTION 'Serial reservation cannot be released while parent recovery request remains pending.';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_inventory_damage_recovery_req_serial_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_inventory_damage_recovery_req_serial_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_inventory_damage_recovery_req_serials_guard_write
  ON public.inventory_damage_recovery_request_serials;
CREATE TRIGGER trg_inventory_damage_recovery_req_serials_guard_write
  BEFORE UPDATE OR DELETE ON public.inventory_damage_recovery_request_serials
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_inventory_damage_recovery_req_serial_write();

ALTER TABLE public.inventory_damage_recovery_request_serials ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.inventory_damage_recovery_request_serials FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.inventory_damage_recovery_request_serials FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.inventory_damage_recovery_request_serials TO authenticated;

DROP POLICY IF EXISTS inventory_damage_recovery_req_serials_select_scoped
  ON public.inventory_damage_recovery_request_serials;
CREATE POLICY inventory_damage_recovery_req_serials_select_scoped
  ON public.inventory_damage_recovery_request_serials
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
-- 4. Expand Idempotency Actions & Scoped Operational Privacy RLS
-- ----------------------------------------------------------------------------
ALTER TABLE public.inventory_action_idempotency
  DROP CONSTRAINT IF EXISTS inventory_action_idempotency_action_chk;

ALTER TABLE public.inventory_action_idempotency
  ADD CONSTRAINT inventory_action_idempotency_action_chk CHECK (
    action_name IN (
      'set_reorder_level',
      'opening_stock',
      'stock_adjustment_in',
      'stock_adjustment_out',
      'dispatch_transfer',
      'direct_transfer',
      'receive_transfer',
      'cancel_transfer',
      'damage_mark',
      'damage_recovery_request',
      'damage_recovery_cancel',
      'damage_recovery_reject',
      'damage_recovery',
      'damage_writeoff'
    )
  );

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
        action_name IN (
          'set_reorder_level',
          'dispatch_transfer',
          'direct_transfer',
          'receive_transfer',
          'cancel_transfer',
          'damage_mark',
          'damage_recovery_request',
          'damage_recovery_cancel'
        )
        AND private.has_active_company_role(company_id, ARRAY['operations'])
        AND actor_user_id = auth.uid()
      )
    )
  );

-- ----------------------------------------------------------------------------
-- 5. Advisory Lock & Transfer-Line Settlement Helpers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.acquire_inventory_transfer_lock(
  _company_id uuid,
  _transfer_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF _company_id IS NULL OR _transfer_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'inv_trf:' || _company_id::text || ':' || _transfer_id::text,
      0
    )
  );
END;
$$;

ALTER FUNCTION private.acquire_inventory_transfer_lock(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.acquire_inventory_transfer_lock(uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.acquire_inventory_recovery_request_lock(
  _company_id uuid,
  _request_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF _company_id IS NULL OR _request_id IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      'inv_req:' || _company_id::text || ':' || _request_id::text,
      0
    )
  );
END;
$$;

ALTER FUNCTION private.acquire_inventory_recovery_request_lock(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.acquire_inventory_recovery_request_lock(uuid, uuid) FROM PUBLIC;

-- Deterministic SHA-256 hex digest helper keeping stored idempotency fingerprints
-- fixed at 64 chars (well within inventory_action_idempotency_fingerprint_chk <= 4096)
-- regardless of multi-line or large serial-number counts.
CREATE OR REPLACE FUNCTION private.hash_inventory_fingerprint(_raw_payload text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(COALESCE(_raw_payload, ''), 'UTF8')),
    'hex'
  );
$$;

ALTER FUNCTION private.hash_inventory_fingerprint(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.hash_inventory_fingerprint(text) FROM PUBLIC;

-- Bounds-checked numeric(16, 4) unit-cost derivation raising ERRCODE 22023 on overflow.
CREATE OR REPLACE FUNCTION private.safe_unit_cost_inr(
  _amount numeric,
  _qty numeric
)
RETURNS numeric(16, 4)
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_raw numeric;
BEGIN
  IF _qty IS NULL OR _qty <= 0 THEN
    RAISE EXCEPTION 'Divisor quantity must be positive when computing unit cost.' USING ERRCODE = '22023';
  END IF;

  v_raw := pg_catalog.round(COALESCE(_amount, 0) / _qty, 4);
  IF v_raw < 0 OR v_raw > 999999999999.9999 THEN
    RAISE EXCEPTION 'Resulting unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;

  RETURN v_raw::numeric(16, 4);
END;
$$;

ALTER FUNCTION private.safe_unit_cost_inr(numeric, numeric) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.safe_unit_cost_inr(numeric, numeric) FROM PUBLIC;

-- Core internal settlement helper shared by direct_transfer and receive_transfer.
-- Assumes caller has already acquired inv_bal locks in sorted (warehouse, product) order
-- and verified warehouse/product/serial validity and transfer line eligibility.
CREATE OR REPLACE FUNCTION private.settle_warehouse_transfer_line_stock(
  _company_id uuid,
  _actor uuid,
  _src_wh_id uuid,
  _dst_wh_id uuid,
  _product_id uuid,
  _transfer_id uuid,
  _good_qty numeric(12, 3),
  _dmg_qty numeric(12, 3),
  _good_serial_ids uuid[],
  _dmg_serial_ids uuid[],
  _release_reservation boolean,
  _transfer_reason text,
  _damage_notes text,
  _now timestamptz
)
RETURNS TABLE (
  movement_out_id uuid,
  movement_in_id uuid,
  damage_movement_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_total_qty numeric(12, 3);
  v_group_id uuid := pg_catalog.gen_random_uuid();
  v_src_bal public.inventory_balances%ROWTYPE;
  v_dst_bal public.inventory_balances%ROWTYPE;
  v_src_val public.inventory_valuations%ROWTYPE;
  v_dst_val public.inventory_valuations%ROWTYPE;
  v_src_qty_after numeric(12, 3);
  v_src_res_after numeric(12, 3);
  v_raw_xfer_val numeric;
  v_xfer_value numeric(16, 2);
  v_src_usable_after numeric(16, 2);
  v_raw_src_avg numeric;
  v_src_avg_after numeric(16, 4);
  v_raw_xfer_unit numeric;
  v_xfer_unit_cost numeric(16, 4);
  v_dst_qty_before numeric(12, 3) := 0;
  v_dst_dmg_before numeric(12, 3) := 0;
  v_dst_usable_before numeric(16, 2) := 0;
  v_dst_dmg_basis_before numeric(16, 2) := 0;
  v_raw_dst_qty_in numeric;
  v_dst_qty_after_in numeric(12, 3);
  v_raw_dst_usable_in numeric;
  v_dst_usable_after_in numeric(16, 2);
  v_raw_dst_avg_in numeric;
  v_dst_avg_after_in numeric(16, 4);
  v_dst_qty_after_dmg numeric(12, 3);
  v_raw_dmg_basis numeric;
  v_dmg_basis numeric(16, 2) := 0;
  v_dst_usable_after_dmg numeric(16, 2);
  v_raw_dst_avg_dmg numeric;
  v_dst_avg_after_dmg numeric(16, 4);
  v_dst_dmg_basis_after numeric(16, 2);
  v_mov_out_id uuid;
  v_mov_in_id uuid;
  v_mov_dmg_id uuid := NULL;
  v_sid uuid;
BEGIN
  v_total_qty := (_good_qty + _dmg_qty)::numeric(12, 3);
  IF v_total_qty <= 0 THEN
    RAISE EXCEPTION 'Settled transfer quantity must be positive.' USING ERRCODE = '22023';
  END IF;

  -- Lock inventory_balances in deterministic (warehouse_id ASC, company_product_id) order
  IF _src_wh_id::text <= _dst_wh_id::text THEN
    SELECT * INTO v_src_bal FROM public.inventory_balances ib
    WHERE ib.company_id = _company_id AND ib.warehouse_id = _src_wh_id AND ib.company_product_id = _product_id
    FOR UPDATE;
    SELECT * INTO v_dst_bal FROM public.inventory_balances ib
    WHERE ib.company_id = _company_id AND ib.warehouse_id = _dst_wh_id AND ib.company_product_id = _product_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_dst_bal FROM public.inventory_balances ib
    WHERE ib.company_id = _company_id AND ib.warehouse_id = _dst_wh_id AND ib.company_product_id = _product_id
    FOR UPDATE;
    SELECT * INTO v_src_bal FROM public.inventory_balances ib
    WHERE ib.company_id = _company_id AND ib.warehouse_id = _src_wh_id AND ib.company_product_id = _product_id
    FOR UPDATE;
  END IF;

  IF v_src_bal.id IS NULL THEN
    RAISE EXCEPTION 'Source balance is missing for transfer.' USING ERRCODE = '22023';
  END IF;

  IF _release_reservation THEN
    IF v_src_bal.reserved_qty < v_total_qty OR v_src_bal.on_hand_qty < v_total_qty THEN
      RAISE EXCEPTION 'Source reserved balance is insufficient for transfer receipt.'
        USING ERRCODE = '22023';
    END IF;
    v_src_res_after := (v_src_bal.reserved_qty - v_total_qty)::numeric(12, 3);
  ELSE
    IF (v_src_bal.on_hand_qty - v_src_bal.reserved_qty) < v_total_qty THEN
      RAISE EXCEPTION 'Transfer quantity exceeds available unreserved stock at source warehouse.'
        USING ERRCODE = '22023';
    END IF;
    v_src_res_after := v_src_bal.reserved_qty;
  END IF;

  -- Lock inventory_valuations in deterministic warehouse order
  IF _src_wh_id::text <= _dst_wh_id::text THEN
    SELECT * INTO v_src_val FROM public.inventory_valuations iv
    WHERE iv.company_id = _company_id AND iv.warehouse_id = _src_wh_id AND iv.company_product_id = _product_id
    FOR UPDATE;
    SELECT * INTO v_dst_val FROM public.inventory_valuations iv
    WHERE iv.company_id = _company_id AND iv.warehouse_id = _dst_wh_id AND iv.company_product_id = _product_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_dst_val FROM public.inventory_valuations iv
    WHERE iv.company_id = _company_id AND iv.warehouse_id = _dst_wh_id AND iv.company_product_id = _product_id
    FOR UPDATE;
    SELECT * INTO v_src_val FROM public.inventory_valuations iv
    WHERE iv.company_id = _company_id AND iv.warehouse_id = _src_wh_id AND iv.company_product_id = _product_id
    FOR UPDATE;
  END IF;

  IF v_src_val.id IS NULL THEN
    RAISE EXCEPTION 'Source valuation record is missing for positive usable stock.'
      USING ERRCODE = '23514';
  END IF;

  v_src_qty_after := (v_src_bal.on_hand_qty - v_total_qty)::numeric(12, 3);
  IF v_src_qty_after = 0 THEN
    v_xfer_value := v_src_val.usable_value_inr;
    v_src_usable_after := 0::numeric(16, 2);
    v_src_avg_after := 0::numeric(16, 4);
  ELSE
    v_raw_xfer_val := pg_catalog.round((v_total_qty::numeric * v_src_val.avg_unit_cost_inr::numeric), 2);
    v_xfer_value := CASE
      WHEN v_raw_xfer_val <= 0 THEN 0::numeric(16, 2)
      WHEN v_raw_xfer_val >= v_src_val.usable_value_inr::numeric THEN v_src_val.usable_value_inr
      ELSE v_raw_xfer_val::numeric(16, 2)
    END;
    v_src_usable_after := (v_src_val.usable_value_inr - v_xfer_value)::numeric(16, 2);
    v_raw_src_avg := pg_catalog.round(v_src_usable_after::numeric / v_src_qty_after::numeric, 4);
    IF v_raw_src_avg < 0 OR v_raw_src_avg > 999999999999.9999 THEN
      RAISE EXCEPTION 'Resulting source average unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
    END IF;
    v_src_avg_after := v_raw_src_avg::numeric(16, 4);
  END IF;

  v_raw_xfer_unit := pg_catalog.round(v_xfer_value::numeric / v_total_qty::numeric, 4);
  IF v_raw_xfer_unit < 0 OR v_raw_xfer_unit > 999999999999.9999 THEN
    RAISE EXCEPTION 'Resulting transfer unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_xfer_unit_cost := v_raw_xfer_unit::numeric(16, 4);

  IF v_dst_bal.id IS NOT NULL THEN
    v_dst_qty_before := v_dst_bal.on_hand_qty;
    v_dst_dmg_before := v_dst_bal.damaged_qty;
  END IF;
  IF v_dst_val.id IS NOT NULL THEN
    v_dst_usable_before := v_dst_val.usable_value_inr;
    v_dst_dmg_basis_before := v_dst_val.damaged_cost_basis_inr;
  END IF;

  v_raw_dst_qty_in := v_dst_qty_before::numeric + v_total_qty::numeric;
  IF v_raw_dst_qty_in > 999999999.999 THEN
    RAISE EXCEPTION 'Destination stock quantity exceeds maximum supported limit (999,999,999.999).' USING ERRCODE = '22023';
  END IF;
  v_dst_qty_after_in := v_raw_dst_qty_in::numeric(12, 3);

  v_raw_dst_usable_in := v_dst_usable_before::numeric + v_xfer_value::numeric;
  IF v_raw_dst_usable_in > 99999999999999.99 THEN
    RAISE EXCEPTION 'Destination usable stock value exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_dst_usable_after_in := v_raw_dst_usable_in::numeric(16, 2);

  v_raw_dst_avg_in := pg_catalog.round(v_dst_usable_after_in::numeric / v_dst_qty_after_in::numeric, 4);
  IF v_raw_dst_avg_in < 0 OR v_raw_dst_avg_in > 999999999999.9999 THEN
    RAISE EXCEPTION 'Destination average unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_dst_avg_after_in := v_raw_dst_avg_in::numeric(16, 4);

  -- Compute destination post-damage quantities & carrying basis if damaged_in_transit > 0
  v_dst_qty_after_dmg := (v_dst_qty_after_in - _dmg_qty)::numeric(12, 3);
  IF _dmg_qty > 0 THEN
    IF v_dst_qty_after_dmg = 0 THEN
      v_dmg_basis := v_dst_usable_after_in;
      v_dst_usable_after_dmg := 0::numeric(16, 2);
      v_dst_avg_after_dmg := 0::numeric(16, 4);
    ELSE
      v_raw_dmg_basis := pg_catalog.round((_dmg_qty::numeric * v_xfer_unit_cost::numeric), 2);
      v_dmg_basis := CASE
        WHEN v_raw_dmg_basis <= 0 THEN 0::numeric(16, 2)
        WHEN v_raw_dmg_basis >= v_dst_usable_after_in::numeric THEN v_dst_usable_after_in
        ELSE v_raw_dmg_basis::numeric(16, 2)
      END;
      v_dst_usable_after_dmg := (v_dst_usable_after_in - v_dmg_basis)::numeric(16, 2);
      v_raw_dst_avg_dmg := pg_catalog.round(v_dst_usable_after_dmg::numeric / v_dst_qty_after_dmg::numeric, 4);
      IF v_raw_dst_avg_dmg < 0 OR v_raw_dst_avg_dmg > 999999999999.9999 THEN
        RAISE EXCEPTION 'Destination post-damage average unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
      END IF;
      v_dst_avg_after_dmg := v_raw_dst_avg_dmg::numeric(16, 4);
    END IF;

    IF v_dst_dmg_basis_before::numeric + v_dmg_basis::numeric > 99999999999999.99 THEN
      RAISE EXCEPTION 'Destination damaged cost basis exceeds supported INR limit.' USING ERRCODE = '22023';
    END IF;
    v_dst_dmg_basis_after := (v_dst_dmg_basis_before + v_dmg_basis)::numeric(16, 2);
  ELSE
    v_dst_usable_after_dmg := v_dst_usable_after_in;
    v_dst_avg_after_dmg := v_dst_avg_after_in;
    v_dst_dmg_basis_after := v_dst_dmg_basis_before;
  END IF;

  -- Update source balance & valuation
  UPDATE public.inventory_balances ib
  SET on_hand_qty = v_src_qty_after,
      reserved_qty = v_src_res_after,
      last_movement_at = _now,
      updated_by = _actor
  WHERE ib.id = v_src_bal.id;

  UPDATE public.inventory_valuations iv
  SET usable_value_inr = v_src_usable_after,
      avg_unit_cost_inr = v_src_avg_after,
      last_valued_at = _now,
      updated_by = _actor
  WHERE iv.id = v_src_val.id;

  -- Upsert destination balance & valuation cleanly
  IF v_dst_bal.id IS NULL THEN
    INSERT INTO public.inventory_balances (
      company_id, warehouse_id, company_product_id,
      on_hand_qty, reserved_qty, damaged_qty, last_movement_at, updated_by
    ) VALUES (
      _company_id, _dst_wh_id, _product_id,
      v_dst_qty_after_dmg, 0, _dmg_qty, _now, _actor
    );
  ELSE
    UPDATE public.inventory_balances ib
    SET on_hand_qty = v_dst_qty_after_dmg,
        damaged_qty = (v_dst_dmg_before + _dmg_qty)::numeric(12, 3),
        last_movement_at = _now,
        updated_by = _actor
    WHERE ib.id = v_dst_bal.id;
  END IF;

  IF v_dst_val.id IS NULL THEN
    INSERT INTO public.inventory_valuations (
      company_id, warehouse_id, company_product_id,
      usable_value_inr, avg_unit_cost_inr, damaged_cost_basis_inr,
      cumulative_writeoff_inr, cumulative_impairment_inr, last_valued_at, updated_by
    ) VALUES (
      _company_id, _dst_wh_id, _product_id,
      v_dst_usable_after_dmg, v_dst_avg_after_dmg, v_dst_dmg_basis_after,
      0, 0, _now, _actor
    );
  ELSE
    UPDATE public.inventory_valuations iv
    SET usable_value_inr = v_dst_usable_after_dmg,
        avg_unit_cost_inr = v_dst_avg_after_dmg,
        damaged_cost_basis_inr = v_dst_dmg_basis_after,
        last_valued_at = _now,
        updated_by = _actor
    WHERE iv.id = v_dst_val.id;
  END IF;

  -- Insert paired OUT & IN movements (unique transfer_group_id per line batch)
  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id,
    source_warehouse_id, destination_warehouse_id, transfer_group_id,
    movement_type, quantity, reference_type, reference_id, reason, notes, created_by
  ) VALUES (
    _company_id, _product_id, _src_wh_id,
    _src_wh_id, _dst_wh_id, v_group_id,
    'warehouse_transfer_out', v_total_qty, 'warehouse_transfer', _transfer_id, _transfer_reason, _damage_notes, _actor
  )
  RETURNING id INTO v_mov_out_id;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
  ) VALUES (
    _company_id, v_mov_out_id, v_src_bal.on_hand_qty, v_src_qty_after, v_src_bal.damaged_qty, v_src_bal.damaged_qty,
    v_xfer_unit_cost, v_src_val.usable_value_inr, v_src_usable_after, (-v_xfer_value)::numeric(16, 2),
    v_src_val.damaged_cost_basis_inr, v_src_val.damaged_cost_basis_inr, 0,
    NULL, 0, 0, _actor
  );

  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id,
    source_warehouse_id, destination_warehouse_id, transfer_group_id,
    movement_type, quantity, reference_type, reference_id, reason, notes, created_by
  ) VALUES (
    _company_id, _product_id, _dst_wh_id,
    _src_wh_id, _dst_wh_id, v_group_id,
    'warehouse_transfer_in', v_total_qty, 'warehouse_transfer', _transfer_id, _transfer_reason, _damage_notes, _actor
  )
  RETURNING id INTO v_mov_in_id;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
  ) VALUES (
    _company_id, v_mov_in_id, v_dst_qty_before, v_dst_qty_after_in, v_dst_dmg_before, v_dst_dmg_before,
    v_xfer_unit_cost, v_dst_usable_before, v_dst_usable_after_in, v_xfer_value,
    v_dst_dmg_basis_before, v_dst_dmg_basis_before, 0,
    NULL, 0, 0, _actor
  );

  -- Optional damaged-in-transit quarantine movement at destination
  IF _dmg_qty > 0 THEN
    INSERT INTO public.inventory_movements (
      company_id, company_product_id, warehouse_id,
      movement_type, quantity, reference_type, reference_id, reason, notes, created_by
    ) VALUES (
      _company_id, _product_id, _dst_wh_id,
      'damage_mark', _dmg_qty, 'warehouse_transfer', _transfer_id, 'Damaged in transit', _damage_notes, _actor
    )
    RETURNING id INTO v_mov_dmg_id;

    INSERT INTO public.inventory_movement_costs (
      company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
      unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
      damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
      recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
    ) VALUES (
      _company_id, v_mov_dmg_id, v_dst_qty_after_in, v_dst_qty_after_dmg,
      v_dst_dmg_before, (v_dst_dmg_before + _dmg_qty)::numeric(12, 3),
      private.safe_unit_cost_inr(v_dmg_basis, _dmg_qty),
      v_dst_usable_after_in, v_dst_usable_after_dmg, (-v_dmg_basis)::numeric(16, 2),
      v_dst_dmg_basis_before, v_dst_dmg_basis_after, v_dmg_basis,
      NULL, 0, 0, _actor
    );
  END IF;

  -- Move serials & attach movement serial parity links
  IF _good_serial_ids IS NOT NULL AND COALESCE(pg_catalog.array_length(_good_serial_ids, 1), 0) > 0 THEN
    UPDATE public.inventory_serial_numbers isn
    SET warehouse_id = _dst_wh_id,
        status = 'available',
        updated_by = _actor
    WHERE isn.company_id = _company_id
      AND isn.id = ANY(_good_serial_ids);

    FOREACH v_sid IN ARRAY _good_serial_ids LOOP
      INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
      VALUES
        (_company_id, v_mov_out_id, _product_id, v_sid),
        (_company_id, v_mov_in_id, _product_id, v_sid);
    END LOOP;
  END IF;

  IF _dmg_serial_ids IS NOT NULL AND COALESCE(pg_catalog.array_length(_dmg_serial_ids, 1), 0) > 0 THEN
    UPDATE public.inventory_serial_numbers isn
    SET warehouse_id = _dst_wh_id,
        status = 'damaged',
        notes = _damage_notes,
        updated_by = _actor
    WHERE isn.company_id = _company_id
      AND isn.id = ANY(_dmg_serial_ids);

    FOREACH v_sid IN ARRAY _dmg_serial_ids LOOP
      INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
      VALUES
        (_company_id, v_mov_out_id, _product_id, v_sid),
        (_company_id, v_mov_in_id, _product_id, v_sid),
        (_company_id, v_mov_dmg_id, _product_id, v_sid);
    END LOOP;
  END IF;

  RETURN QUERY SELECT v_mov_out_id, v_mov_in_id, v_mov_dmg_id;
END;
$$;

ALTER FUNCTION private.settle_warehouse_transfer_line_stock(
  uuid, uuid, uuid, uuid, uuid, uuid, numeric, numeric, uuid[], uuid[], boolean, text, text, timestamptz
) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.settle_warehouse_transfer_line_stock(
  uuid, uuid, uuid, uuid, uuid, uuid, numeric, numeric, uuid[], uuid[], boolean, text, text, timestamptz
) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 6. Transfer Lifecycle RPCs
-- ----------------------------------------------------------------------------

-- A. public.dispatch_warehouse_transfer_atomic (two-step initiation -> status = 'dispatched')
CREATE OR REPLACE FUNCTION public.dispatch_warehouse_transfer_atomic(
  p_company_id uuid,
  p_source_warehouse_id uuid,
  p_destination_warehouse_id uuid,
  p_lines jsonb,
  p_reason text,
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
  v_reason text;
  v_notes text;
  v_line jsonb;
  v_prod_id uuid;
  v_qty numeric(12, 3);
  v_raw_qty numeric;
  v_line_notes text;
  v_serials text[];
  v_serial_fp text;
  v_norm_lines jsonb := '[]'::jsonb;
  v_fp_lines jsonb := '[]'::jsonb;
  v_seen_prods uuid[] := ARRAY[]::uuid[];
  v_fingerprint text;
  v_cached jsonb;
  v_src_active boolean;
  v_dst_active boolean;
  v_rec record;
  v_cp_archived boolean;
  v_cp_serial boolean;
  v_bal public.inventory_balances%ROWTYPE;
  v_clean_serials text[];
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[];
  v_transfer_id uuid;
  v_transfer_number text;
  v_line_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_total_qty numeric(12, 3) := 0;
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_source_warehouse_id IS NULL OR p_destination_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'Company, source warehouse, and destination warehouse are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_source_warehouse_id = p_destination_warehouse_id THEN
    RAISE EXCEPTION 'Source and destination warehouses must be different.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or operations users can dispatch transfers.'
      USING ERRCODE = '42501';
  END IF;

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Transfer reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  IF p_notes IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_notes)) > 0 THEN
    v_notes := pg_catalog.btrim(p_notes);
    IF pg_catalog.length(v_notes) > 2000 THEN
      RAISE EXCEPTION 'Notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_notes := NULL;
  END IF;

  IF p_lines IS NULL OR pg_catalog.jsonb_typeof(p_lines) <> 'array'
     OR pg_catalog.jsonb_array_length(p_lines) < 1
     OR pg_catalog.jsonb_array_length(p_lines) > 100 THEN
    RAISE EXCEPTION 'Between 1 and 100 transfer line items are required.' USING ERRCODE = '22023';
  END IF;

  FOR v_line IN SELECT pg_catalog.jsonb_array_elements(p_lines) LOOP
    IF pg_catalog.jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'Each transfer line must be an object.' USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_prod_id := (v_line->>'companyProductId')::uuid;
      v_raw_qty := (v_line->>'quantity')::numeric;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Invalid product ID or quantity in transfer lines.' USING ERRCODE = '22023';
    END;

    IF v_prod_id IS NULL OR v_raw_qty IS NULL OR v_raw_qty <= 0 OR v_raw_qty > 999999999.999
       OR v_raw_qty <> pg_catalog.round(v_raw_qty, 3) THEN
      RAISE EXCEPTION 'Each transfer line requires a positive quantity (up to 3 decimals).'
        USING ERRCODE = '22023';
    END IF;
    v_qty := pg_catalog.round(v_raw_qty, 3)::numeric(12, 3);

    IF v_prod_id = ANY(v_seen_prods) THEN
      RAISE EXCEPTION 'Duplicate product % in transfer lines.', v_prod_id USING ERRCODE = '22023';
    END IF;
    v_seen_prods := pg_catalog.array_append(v_seen_prods, v_prod_id);

    IF v_line ? 'serialNumbers' AND pg_catalog.jsonb_typeof(v_line->'serialNumbers') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_line->'serialNumbers') <> 'array' THEN
        RAISE EXCEPTION 'serialNumbers must be an array of strings.' USING ERRCODE = '22023';
      END IF;
      SELECT ARRAY(
        SELECT pg_catalog.jsonb_array_elements_text(v_line->'serialNumbers')
      ) INTO v_serials;
    ELSE
      v_serials := NULL;
    END IF;

    v_serial_fp := private.build_inventory_serial_fingerprint(v_serials);
    v_line_notes := NULLIF(pg_catalog.btrim(COALESCE(v_line->>'notes', '')), '');
    IF v_line_notes IS NOT NULL AND pg_catalog.length(v_line_notes) > 2000 THEN
      RAISE EXCEPTION 'Line notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
    END IF;

    v_norm_lines := v_norm_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'productId', v_prod_id,
        'qty', v_qty::text,
        'serialFp', v_serial_fp,
        'serials', COALESCE(pg_catalog.to_jsonb(v_serials), 'null'::jsonb),
        'notes', v_line_notes
      )
    );
    v_fp_lines := v_fp_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'productId', v_prod_id,
        'qty', v_qty::text,
        'serialFp', v_serial_fp,
        'notes', v_line_notes
      )
    );
    v_total_qty := (v_total_qty + v_qty)::numeric(12, 3);
  END LOOP;

  SELECT pg_catalog.jsonb_agg(item ORDER BY item->>'productId')
  INTO v_fp_lines
  FROM pg_catalog.jsonb_array_elements(v_fp_lines) AS item;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(
      p_source_warehouse_id,
      p_destination_warehouse_id,
      v_reason,
      v_notes,
      v_fp_lines
    )::text
  );

  -- Lock 1: Idempotency check BEFORE mutable state validation & row locks
  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'dispatch_transfer', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- Lock 2: Sorted inv_bal advisory locks on (source_warehouse_id, product_id ASC)
  FOR v_rec IN
    SELECT DISTINCT (item->>'productId')::uuid AS prod_id
    FROM pg_catalog.jsonb_array_elements(v_norm_lines) AS item
    ORDER BY (item->>'productId')::uuid
  LOOP
    PERFORM private.acquire_inventory_balance_lock(p_company_id, p_source_warehouse_id, v_rec.prod_id);
  END LOOP;

  -- Lock 3: Warehouses in deterministic ID order (FOR SHARE)
  FOR v_rec IN
    SELECT w.id, w.is_active
    FROM public.warehouses w
    WHERE w.company_id = p_company_id
      AND w.id IN (p_source_warehouse_id, p_destination_warehouse_id)
    ORDER BY w.id
    FOR SHARE
  LOOP
    IF v_rec.id = p_source_warehouse_id THEN v_src_active := v_rec.is_active; END IF;
    IF v_rec.id = p_destination_warehouse_id THEN v_dst_active := v_rec.is_active; END IF;
  END LOOP;

  IF v_src_active IS NULL OR v_dst_active IS NULL THEN
    RAISE EXCEPTION 'Source or destination warehouse does not exist in this company.'
      USING ERRCODE = '23503';
  END IF;
  IF NOT v_src_active OR NOT v_dst_active THEN
    RAISE EXCEPTION 'Transfers require both source and destination warehouses to be active.'
      USING ERRCODE = '22023';
  END IF;

  -- Allocate transfer number & create header after validations
  -- Lock products + balances + serials in deterministic sorted order first
  FOR v_rec IN
    SELECT (item->>'productId')::uuid AS prod_id, (item->>'qty')::numeric(12, 3) AS qty, item
    FROM pg_catalog.jsonb_array_elements(v_norm_lines) AS item
    ORDER BY (item->>'productId')::uuid
  LOOP
    SELECT cp.is_archived, cp.is_serial_tracked
    INTO v_cp_archived, v_cp_serial
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = v_rec.prod_id
    FOR SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Product % does not exist in this company.', v_rec.prod_id USING ERRCODE = '23503';
    END IF;
    IF v_cp_archived THEN
      RAISE EXCEPTION 'Archived product % cannot be transferred.', v_rec.prod_id USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_bal
    FROM public.inventory_balances ib
    WHERE ib.company_id = p_company_id
      AND ib.warehouse_id = p_source_warehouse_id
      AND ib.company_product_id = v_rec.prod_id
    FOR UPDATE;

    IF NOT FOUND OR (v_bal.on_hand_qty - v_bal.reserved_qty) < v_rec.qty THEN
      RAISE EXCEPTION 'Transfer quantity exceeds available unreserved stock at source warehouse.'
        USING ERRCODE = '22023';
    END IF;
  END LOOP;

  v_transfer_number := private.allocate_transfer_number(p_company_id);

  INSERT INTO public.inventory_transfers (
    company_id, transfer_number, source_warehouse_id, destination_warehouse_id,
    transfer_mode, status, reason, notes,
    dispatched_by, dispatched_at, created_by, updated_by
  ) VALUES (
    p_company_id, v_transfer_number, p_source_warehouse_id, p_destination_warehouse_id,
    'two_step', 'dispatched', v_reason, v_notes,
    v_actor, v_now, v_actor, v_actor
  )
  RETURNING id INTO v_transfer_id;

  FOR v_rec IN
    SELECT (item->>'productId')::uuid AS prod_id, (item->>'qty')::numeric(12, 3) AS qty, item
    FROM pg_catalog.jsonb_array_elements(v_norm_lines) AS item
    ORDER BY (item->>'productId')::uuid
  LOOP
    SELECT cp.is_serial_tracked INTO v_cp_serial
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = v_rec.prod_id;

    IF pg_catalog.jsonb_typeof(v_rec.item->'serials') = 'array' THEN
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_rec.item->'serials')) INTO v_serials;
    ELSE
      v_serials := NULL;
    END IF;

    SELECT cs.cleaned_serials INTO v_clean_serials
    FROM private.canonicalize_inventory_serial_numbers(v_serials, v_cp_serial, v_rec.qty) cs;

    INSERT INTO public.inventory_transfer_lines (
      company_id, transfer_id, company_product_id, dispatched_qty, notes
    ) VALUES (
      p_company_id, v_transfer_id, v_rec.prod_id, v_rec.qty, NULLIF(v_rec.item->>'notes', '')
    )
    RETURNING id INTO v_line_id;

    UPDATE public.inventory_balances ib
    SET reserved_qty = (ib.reserved_qty + v_rec.qty)::numeric(12, 3),
        updated_by = v_actor
    WHERE ib.company_id = p_company_id
      AND ib.warehouse_id = p_source_warehouse_id
      AND ib.company_product_id = v_rec.prod_id;

    IF v_cp_serial THEN
      v_matched_ids := ARRAY[]::uuid[];
      FOR v_serial_rec IN
        SELECT isn.*
        FROM public.inventory_serial_numbers isn
        WHERE isn.company_id = p_company_id
          AND isn.company_product_id = v_rec.prod_id
          AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
        ORDER BY isn.id
        FOR UPDATE
      LOOP
        IF v_serial_rec.warehouse_id IS DISTINCT FROM p_source_warehouse_id THEN
          RAISE EXCEPTION 'Serial number "%" is not located at source warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
        END IF;
        IF v_serial_rec.status <> 'available' THEN
          RAISE EXCEPTION 'Serial number "%" is not available (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
        END IF;
        v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
      END LOOP;

      IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_rec.qty::integer THEN
        RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
      END IF;

      UPDATE public.inventory_serial_numbers isn
      SET status = 'reserved', updated_by = v_actor
      WHERE isn.company_id = p_company_id AND isn.id = ANY(v_matched_ids);

      FOREACH v_sid IN ARRAY v_matched_ids LOOP
        INSERT INTO public.inventory_transfer_serials (
          company_id, transfer_line_id, company_product_id, serial_id, disposition
        ) VALUES (
          p_company_id, v_line_id, v_rec.prod_id, v_sid, 'in_transit'
        );
      END LOOP;
    END IF;
  END LOOP;

  -- Strictly operational response payload (NO financial fields)
  v_payload := pg_catalog.jsonb_build_object(
    'transferId', v_transfer_id,
    'transferNumber', v_transfer_number,
    'status', 'dispatched',
    'transferMode', 'two_step',
    'lineCount', pg_catalog.array_length(v_seen_prods, 1),
    'totalDispatchedQty', v_total_qty,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'dispatch_transfer', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.dispatch_warehouse_transfer_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.dispatch_warehouse_transfer_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.dispatch_warehouse_transfer_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) TO authenticated;

-- B. public.transfer_inventory_direct_atomic (Direct Transfer Now -> status = 'received')
CREATE OR REPLACE FUNCTION public.transfer_inventory_direct_atomic(
  p_company_id uuid,
  p_source_warehouse_id uuid,
  p_destination_warehouse_id uuid,
  p_lines jsonb,
  p_reason text,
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
  v_reason text;
  v_notes text;
  v_line jsonb;
  v_prod_id uuid;
  v_qty numeric(12, 3);
  v_raw_qty numeric;
  v_line_notes text;
  v_serials text[];
  v_serial_fp text;
  v_norm_lines jsonb := '[]'::jsonb;
  v_fp_lines jsonb := '[]'::jsonb;
  v_seen_prods uuid[] := ARRAY[]::uuid[];
  v_fingerprint text;
  v_cached jsonb;
  v_src_active boolean;
  v_dst_active boolean;
  v_wh_id uuid;
  v_rec record;
  v_cp_archived boolean;
  v_cp_serial boolean;
  v_clean_serials text[];
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[];
  v_transfer_id uuid;
  v_transfer_number text;
  v_line_id uuid;
  v_settled record;
  v_settled_lines jsonb := '[]'::jsonb;
  v_now timestamptz := pg_catalog.now();
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_source_warehouse_id IS NULL OR p_destination_warehouse_id IS NULL THEN
    RAISE EXCEPTION 'Company, source warehouse, and destination warehouse are required.' USING ERRCODE = '22023';
  END IF;

  IF p_source_warehouse_id = p_destination_warehouse_id THEN
    RAISE EXCEPTION 'Source and destination warehouses must be different.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or operations users can execute warehouse transfers.'
      USING ERRCODE = '42501';
  END IF;

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Transfer reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  IF p_notes IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_notes)) > 0 THEN
    v_notes := pg_catalog.btrim(p_notes);
    IF pg_catalog.length(v_notes) > 2000 THEN
      RAISE EXCEPTION 'Notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_notes := NULL;
  END IF;

  IF p_lines IS NULL OR pg_catalog.jsonb_typeof(p_lines) <> 'array'
     OR pg_catalog.jsonb_array_length(p_lines) < 1
     OR pg_catalog.jsonb_array_length(p_lines) > 100 THEN
    RAISE EXCEPTION 'Between 1 and 100 transfer line items are required.' USING ERRCODE = '22023';
  END IF;

  FOR v_line IN SELECT pg_catalog.jsonb_array_elements(p_lines) LOOP
    IF pg_catalog.jsonb_typeof(v_line) <> 'object' THEN
      RAISE EXCEPTION 'Each transfer line must be an object.' USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_prod_id := (v_line->>'companyProductId')::uuid;
      v_raw_qty := (v_line->>'quantity')::numeric;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Invalid product ID or quantity in transfer lines.' USING ERRCODE = '22023';
    END;

    IF v_prod_id IS NULL OR v_raw_qty IS NULL OR v_raw_qty <= 0 OR v_raw_qty > 999999999.999
       OR v_raw_qty <> pg_catalog.round(v_raw_qty, 3) THEN
      RAISE EXCEPTION 'Each transfer line requires a positive quantity (up to 3 decimals).' USING ERRCODE = '22023';
    END IF;
    v_qty := pg_catalog.round(v_raw_qty, 3)::numeric(12, 3);

    IF v_prod_id = ANY(v_seen_prods) THEN
      RAISE EXCEPTION 'Duplicate product % in transfer lines.', v_prod_id USING ERRCODE = '22023';
    END IF;
    v_seen_prods := pg_catalog.array_append(v_seen_prods, v_prod_id);

    IF v_line ? 'serialNumbers' AND pg_catalog.jsonb_typeof(v_line->'serialNumbers') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_line->'serialNumbers') <> 'array' THEN
        RAISE EXCEPTION 'serialNumbers must be an array of strings.' USING ERRCODE = '22023';
      END IF;
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_line->'serialNumbers')) INTO v_serials;
    ELSE
      v_serials := NULL;
    END IF;

    v_serial_fp := private.build_inventory_serial_fingerprint(v_serials);
    v_line_notes := NULLIF(pg_catalog.btrim(COALESCE(v_line->>'notes', '')), '');
    IF v_line_notes IS NOT NULL AND pg_catalog.length(v_line_notes) > 2000 THEN
      RAISE EXCEPTION 'Line notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
    END IF;

    v_norm_lines := v_norm_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'productId', v_prod_id,
        'qty', v_qty::text,
        'serialFp', v_serial_fp,
        'serials', COALESCE(pg_catalog.to_jsonb(v_serials), 'null'::jsonb),
        'notes', v_line_notes
      )
    );
    v_fp_lines := v_fp_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'productId', v_prod_id,
        'qty', v_qty::text,
        'serialFp', v_serial_fp,
        'notes', v_line_notes
      )
    );
  END LOOP;

  SELECT pg_catalog.jsonb_agg(item ORDER BY item->>'productId')
  INTO v_fp_lines
  FROM pg_catalog.jsonb_array_elements(v_fp_lines) AS item;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(
      p_source_warehouse_id,
      p_destination_warehouse_id,
      v_reason,
      v_notes,
      v_fp_lines
    )::text
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'direct_transfer', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- Sorted inv_bal locks across BOTH source and destination (prevents bidirectional deadlock)
  FOR v_rec IN
    SELECT wh_id, prod_id
    FROM pg_catalog.unnest(ARRAY[p_source_warehouse_id, p_destination_warehouse_id]) AS wh_id
    CROSS JOIN pg_catalog.unnest(v_seen_prods) AS prod_id
    ORDER BY wh_id ASC, prod_id ASC
  LOOP
    PERFORM private.acquire_inventory_balance_lock(p_company_id, v_rec.wh_id, v_rec.prod_id);
  END LOOP;

  -- Lock warehouses (sorted FOR SHARE)
  FOR v_rec IN
    SELECT w.id, w.is_active
    FROM public.warehouses w
    WHERE w.company_id = p_company_id
      AND w.id IN (p_source_warehouse_id, p_destination_warehouse_id)
    ORDER BY w.id
    FOR SHARE
  LOOP
    IF v_rec.id = p_source_warehouse_id THEN v_src_active := v_rec.is_active; END IF;
    IF v_rec.id = p_destination_warehouse_id THEN v_dst_active := v_rec.is_active; END IF;
  END LOOP;

  IF v_src_active IS NULL OR v_dst_active IS NULL THEN
    RAISE EXCEPTION 'Source or destination warehouse does not exist in this company.' USING ERRCODE = '23503';
  END IF;
  IF NOT v_src_active OR NOT v_dst_active THEN
    RAISE EXCEPTION 'Direct transfers require both source and destination warehouses to be active.' USING ERRCODE = '22023';
  END IF;

  -- Lock & validate all products first in deterministic order
  FOR v_rec IN
    SELECT cp.id, cp.is_archived
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = ANY(v_seen_prods)
    ORDER BY cp.id
    FOR SHARE
  LOOP
    IF v_rec.is_archived THEN
      RAISE EXCEPTION 'Archived product % cannot be transferred.', v_rec.id USING ERRCODE = '22023';
    END IF;
  END LOOP;

  IF (
    SELECT pg_catalog.count(*)::integer
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = ANY(v_seen_prods)
  ) <> pg_catalog.array_length(v_seen_prods, 1) THEN
    RAISE EXCEPTION 'One or more products do not exist in this company.' USING ERRCODE = '23503';
  END IF;

  v_transfer_number := private.allocate_transfer_number(p_company_id);

  INSERT INTO public.inventory_transfers (
    company_id, transfer_number, source_warehouse_id, destination_warehouse_id,
    transfer_mode, status, reason, notes,
    dispatched_by, dispatched_at, last_received_by, last_received_at, completed_at,
    created_by, updated_by
  ) VALUES (
    p_company_id, v_transfer_number, p_source_warehouse_id, p_destination_warehouse_id,
    'direct', 'received', v_reason, v_notes,
    v_actor, v_now, v_actor, v_now, v_now,
    v_actor, v_actor
  )
  RETURNING id INTO v_transfer_id;

  FOR v_rec IN
    SELECT (item->>'productId')::uuid AS prod_id, (item->>'qty')::numeric(12, 3) AS qty, item
    FROM pg_catalog.jsonb_array_elements(v_norm_lines) AS item
    ORDER BY (item->>'productId')::uuid
  LOOP
    SELECT cp.is_serial_tracked INTO v_cp_serial
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = v_rec.prod_id;

    IF pg_catalog.jsonb_typeof(v_rec.item->'serials') = 'array' THEN
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_rec.item->'serials')) INTO v_serials;
    ELSE
      v_serials := NULL;
    END IF;

    SELECT cs.cleaned_serials INTO v_clean_serials
    FROM private.canonicalize_inventory_serial_numbers(v_serials, v_cp_serial, v_rec.qty) cs;

    v_matched_ids := ARRAY[]::uuid[];
    IF v_cp_serial THEN
      FOR v_serial_rec IN
        SELECT isn.*
        FROM public.inventory_serial_numbers isn
        WHERE isn.company_id = p_company_id
          AND isn.company_product_id = v_rec.prod_id
          AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
        ORDER BY isn.id
        FOR UPDATE
      LOOP
        IF v_serial_rec.warehouse_id IS DISTINCT FROM p_source_warehouse_id THEN
          RAISE EXCEPTION 'Serial number "%" is not located at source warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
        END IF;
        IF v_serial_rec.status <> 'available' THEN
          RAISE EXCEPTION 'Serial number "%" is not available (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
        END IF;
        v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
      END LOOP;

      IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_rec.qty::integer THEN
        RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
      END IF;
    END IF;

    INSERT INTO public.inventory_transfer_lines (
      company_id, transfer_id, company_product_id, dispatched_qty, received_good_qty, notes
    ) VALUES (
      p_company_id, v_transfer_id, v_rec.prod_id, v_rec.qty, v_rec.qty, NULLIF(v_rec.item->>'notes', '')
    )
    RETURNING id INTO v_line_id;

    SELECT * INTO v_settled
    FROM private.settle_warehouse_transfer_line_stock(
      p_company_id, v_actor, p_source_warehouse_id, p_destination_warehouse_id,
      v_rec.prod_id, v_transfer_id, v_rec.qty, 0::numeric(12, 3),
      v_matched_ids, ARRAY[]::uuid[], false, v_reason, COALESCE(NULLIF(v_rec.item->>'notes', ''), v_notes), v_now
    );

    IF v_cp_serial THEN
      FOREACH v_sid IN ARRAY v_matched_ids LOOP
        INSERT INTO public.inventory_transfer_serials (
          company_id, transfer_line_id, company_product_id, serial_id,
          disposition, movement_out_id, movement_in_id, settled_by, settled_at
        ) VALUES (
          p_company_id, v_line_id, v_rec.prod_id, v_sid,
          'received_good', v_settled.movement_out_id, v_settled.movement_in_id, v_actor, v_now
        );
      END LOOP;
    END IF;

    v_settled_lines := v_settled_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'transferLineId', v_line_id,
        'companyProductId', v_rec.prod_id,
        'quantity', v_rec.qty,
        'movementOutId', v_settled.movement_out_id,
        'movementInId', v_settled.movement_in_id
      )
    );
  END LOOP;

  v_payload := pg_catalog.jsonb_build_object(
    'transferId', v_transfer_id,
    'transferNumber', v_transfer_number,
    'status', 'received',
    'transferMode', 'direct',
    'settledLines', v_settled_lines,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'direct_transfer', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.transfer_inventory_direct_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.transfer_inventory_direct_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_inventory_direct_atomic(uuid, uuid, uuid, jsonb, text, text, uuid) TO authenticated;

-- C. public.receive_warehouse_transfer_atomic (Full/Partial Receipt + Damaged-in-Transit)
CREATE OR REPLACE FUNCTION public.receive_warehouse_transfer_atomic(
  p_company_id uuid,
  p_transfer_id uuid,
  p_line_receipts jsonb,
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
  v_notes text;
  v_item jsonb;
  v_line_id uuid;
  v_good_qty numeric(12, 3);
  v_dmg_qty numeric(12, 3);
  v_raw_good numeric;
  v_raw_dmg numeric;
  v_good_serials text[];
  v_dmg_serials text[];
  v_good_fp text;
  v_dmg_fp text;
  v_norm_receipts jsonb := '[]'::jsonb;
  v_fp_receipts jsonb := '[]'::jsonb;
  v_seen_lines uuid[] := ARRAY[]::uuid[];
  v_fingerprint text;
  v_cached jsonb;
  v_xfer public.inventory_transfers%ROWTYPE;
  v_line_prods uuid[];
  v_rec record;
  v_dst_active boolean;
  v_tline public.inventory_transfer_lines%ROWTYPE;
  v_remaining numeric(12, 3);
  v_cp_serial boolean;
  v_clean_good text[];
  v_clean_dmg text[];
  v_combined_serials text[];
  v_good_ids uuid[];
  v_dmg_ids uuid[];
  v_tser record;
  v_settled record;
  v_settled_lines jsonb := '[]'::jsonb;
  v_remaining_total numeric(12, 3);
  v_new_status text;
  v_now timestamptz := pg_catalog.now();
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_transfer_id IS NULL THEN
    RAISE EXCEPTION 'Company and transfer identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or operations users can receive transfers.'
      USING ERRCODE = '42501';
  END IF;

  IF p_notes IS NOT NULL AND pg_catalog.length(pg_catalog.btrim(p_notes)) > 0 THEN
    v_notes := pg_catalog.btrim(p_notes);
    IF pg_catalog.length(v_notes) > 2000 THEN
      RAISE EXCEPTION 'Notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_notes := NULL;
  END IF;

  IF p_line_receipts IS NULL OR pg_catalog.jsonb_typeof(p_line_receipts) <> 'array'
     OR pg_catalog.jsonb_array_length(p_line_receipts) < 1
     OR pg_catalog.jsonb_array_length(p_line_receipts) > 100 THEN
    RAISE EXCEPTION 'Between 1 and 100 line receipts are required.' USING ERRCODE = '22023';
  END IF;

  FOR v_item IN SELECT pg_catalog.jsonb_array_elements(p_line_receipts) LOOP
    IF pg_catalog.jsonb_typeof(v_item) <> 'object' THEN
      RAISE EXCEPTION 'Each receipt entry must be an object.' USING ERRCODE = '22023';
    END IF;

    BEGIN
      v_line_id := (v_item->>'transferLineId')::uuid;
      v_raw_good := COALESCE((v_item->>'receivedGoodQty')::numeric, 0);
      v_raw_dmg := COALESCE((v_item->>'damagedInTransitQty')::numeric, 0);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'Invalid line receipt identifier or quantity.' USING ERRCODE = '22023';
    END;

    IF v_line_id IS NULL OR v_raw_good < 0 OR v_raw_dmg < 0
       OR (v_raw_good + v_raw_dmg) <= 0 OR (v_raw_good + v_raw_dmg) > 999999999.999
       OR v_raw_good <> pg_catalog.round(v_raw_good, 3)
       OR v_raw_dmg <> pg_catalog.round(v_raw_dmg, 3) THEN
      RAISE EXCEPTION 'Each receipt line requires non-negative quantities (up to 3 decimals) with a positive total.'
        USING ERRCODE = '22023';
    END IF;

    v_good_qty := pg_catalog.round(v_raw_good, 3)::numeric(12, 3);
    v_dmg_qty := pg_catalog.round(v_raw_dmg, 3)::numeric(12, 3);

    IF v_line_id = ANY(v_seen_lines) THEN
      RAISE EXCEPTION 'Duplicate transferLineId % in receipt payload.', v_line_id USING ERRCODE = '22023';
    END IF;
    v_seen_lines := pg_catalog.array_append(v_seen_lines, v_line_id);

    IF v_item ? 'goodSerialNumbers' AND pg_catalog.jsonb_typeof(v_item->'goodSerialNumbers') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_item->'goodSerialNumbers') <> 'array' THEN
        RAISE EXCEPTION 'goodSerialNumbers must be an array of strings.' USING ERRCODE = '22023';
      END IF;
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_item->'goodSerialNumbers')) INTO v_good_serials;
    ELSE
      v_good_serials := NULL;
    END IF;

    IF v_item ? 'damagedSerialNumbers' AND pg_catalog.jsonb_typeof(v_item->'damagedSerialNumbers') <> 'null' THEN
      IF pg_catalog.jsonb_typeof(v_item->'damagedSerialNumbers') <> 'array' THEN
        RAISE EXCEPTION 'damagedSerialNumbers must be an array of strings.' USING ERRCODE = '22023';
      END IF;
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_item->'damagedSerialNumbers')) INTO v_dmg_serials;
    ELSE
      v_dmg_serials := NULL;
    END IF;

    v_good_fp := private.build_inventory_serial_fingerprint(v_good_serials);
    v_dmg_fp := private.build_inventory_serial_fingerprint(v_dmg_serials);

    -- Reject overlap between goodSerialNumbers and damagedSerialNumbers early
    IF v_good_serials IS NOT NULL AND v_dmg_serials IS NOT NULL THEN
      PERFORM private.build_inventory_serial_fingerprint(v_good_serials || v_dmg_serials);
    END IF;

    v_norm_receipts := v_norm_receipts || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineId', v_line_id,
        'goodQty', v_good_qty::text,
        'dmgQty', v_dmg_qty::text,
        'goodFp', v_good_fp,
        'dmgFp', v_dmg_fp,
        'goodSerials', COALESCE(pg_catalog.to_jsonb(v_good_serials), 'null'::jsonb),
        'dmgSerials', COALESCE(pg_catalog.to_jsonb(v_dmg_serials), 'null'::jsonb)
      )
    );
    v_fp_receipts := v_fp_receipts || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'lineId', v_line_id,
        'goodQty', v_good_qty::text,
        'dmgQty', v_dmg_qty::text,
        'goodFp', v_good_fp,
        'dmgFp', v_dmg_fp
      )
    );
  END LOOP;

  SELECT pg_catalog.jsonb_agg(item ORDER BY item->>'lineId')
  INTO v_fp_receipts
  FROM pg_catalog.jsonb_array_elements(v_fp_receipts) AS item;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(
      p_transfer_id,
      v_notes,
      v_fp_receipts
    )::text
  );

  -- Lock 1: Idempotency BEFORE row locks & mutable warehouse state checks
  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'receive_transfer', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  -- Lock 2: Per-transfer advisory lock
  PERFORM private.acquire_inventory_transfer_lock(p_company_id, p_transfer_id);

  SELECT * INTO v_xfer
  FROM public.inventory_transfers it
  WHERE it.company_id = p_company_id AND it.id = p_transfer_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Warehouse transfer does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT itl.company_product_id
    FROM public.inventory_transfer_lines itl
    WHERE itl.company_id = p_company_id AND itl.transfer_id = p_transfer_id
    ORDER BY itl.company_product_id
  ) INTO v_line_prods;

  -- Lock 3: Sorted inv_bal locks across (source, dest) x all transfer line products
  FOR v_rec IN
    SELECT wh_id, prod_id
    FROM pg_catalog.unnest(ARRAY[v_xfer.source_warehouse_id, v_xfer.destination_warehouse_id]) AS wh_id
    CROSS JOIN pg_catalog.unnest(v_line_prods) AS prod_id
    ORDER BY wh_id ASC, prod_id ASC
  LOOP
    PERFORM private.acquire_inventory_balance_lock(p_company_id, v_rec.wh_id, v_rec.prod_id);
  END LOOP;

  -- Lock 4: Warehouses (FOR SHARE) + Products (FOR SHARE) + Transfer Header/Lines (FOR UPDATE)
  FOR v_rec IN
    SELECT w.id, w.is_active
    FROM public.warehouses w
    WHERE w.company_id = p_company_id
      AND w.id IN (v_xfer.source_warehouse_id, v_xfer.destination_warehouse_id)
    ORDER BY w.id
    FOR SHARE
  LOOP
    IF v_rec.id = v_xfer.destination_warehouse_id THEN v_dst_active := v_rec.is_active; END IF;
  END LOOP;

  IF NOT COALESCE(v_dst_active, false) THEN
    RAISE EXCEPTION 'Transfer cannot be received because the destination warehouse is inactive.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = ANY(v_line_prods)
  ORDER BY cp.id
  FOR SHARE;

  SELECT * INTO v_xfer
  FROM public.inventory_transfers it
  WHERE it.company_id = p_company_id AND it.id = p_transfer_id
  FOR UPDATE;

  IF v_xfer.status NOT IN ('dispatched', 'partially_received') THEN
    RAISE EXCEPTION 'Transfer % is in % status and cannot receive further stock.', v_xfer.transfer_number, v_xfer.status
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.inventory_transfer_lines itl
  WHERE itl.company_id = p_company_id AND itl.transfer_id = p_transfer_id
  ORDER BY itl.id
  FOR UPDATE;

  -- Process each receipt entry in deterministic lineId order
  FOR v_rec IN
    SELECT (item->>'lineId')::uuid AS line_id,
           (item->>'goodQty')::numeric(12, 3) AS good_qty,
           (item->>'dmgQty')::numeric(12, 3) AS dmg_qty,
           item
    FROM pg_catalog.jsonb_array_elements(v_norm_receipts) AS item
    ORDER BY (item->>'lineId')::uuid
  LOOP
    SELECT * INTO v_tline
    FROM public.inventory_transfer_lines itl
    WHERE itl.company_id = p_company_id
      AND itl.transfer_id = p_transfer_id
      AND itl.id = v_rec.line_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Transfer line % does not belong to this transfer.', v_rec.line_id USING ERRCODE = '23503';
    END IF;

    v_remaining := (
      v_tline.dispatched_qty
      - v_tline.received_good_qty
      - v_tline.damaged_in_transit_qty
      - v_tline.cancelled_remaining_qty
    )::numeric(12, 3);

    IF (v_rec.good_qty + v_rec.dmg_qty) > v_remaining THEN
      RAISE EXCEPTION 'Receipt quantity exceeds remaining unsettled quantity on transfer line.'
        USING ERRCODE = '22023';
    END IF;

    SELECT cp.is_serial_tracked INTO v_cp_serial
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id AND cp.id = v_tline.company_product_id;

    IF pg_catalog.jsonb_typeof(v_rec.item->'goodSerials') = 'array' THEN
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_rec.item->'goodSerials')) INTO v_good_serials;
    ELSE
      v_good_serials := NULL;
    END IF;

    IF pg_catalog.jsonb_typeof(v_rec.item->'dmgSerials') = 'array' THEN
      SELECT ARRAY(SELECT pg_catalog.jsonb_array_elements_text(v_rec.item->'dmgSerials')) INTO v_dmg_serials;
    ELSE
      v_dmg_serials := NULL;
    END IF;

    v_good_ids := ARRAY[]::uuid[];
    v_dmg_ids := ARRAY[]::uuid[];

    IF v_cp_serial THEN
      IF v_rec.good_qty > 0 THEN
        SELECT cs.cleaned_serials INTO v_clean_good
        FROM private.canonicalize_inventory_serial_numbers(v_good_serials, true, v_rec.good_qty) cs;
      ELSE
        PERFORM private.canonicalize_inventory_serial_numbers(v_good_serials, false, 0);
        v_clean_good := ARRAY[]::text[];
      END IF;

      IF v_rec.dmg_qty > 0 THEN
        SELECT cs.cleaned_serials INTO v_clean_dmg
        FROM private.canonicalize_inventory_serial_numbers(v_dmg_serials, true, v_rec.dmg_qty) cs;
      ELSE
        PERFORM private.canonicalize_inventory_serial_numbers(v_dmg_serials, false, 0);
        v_clean_dmg := ARRAY[]::text[];
      END IF;

      v_combined_serials := v_clean_good || v_clean_dmg;

      FOR v_tser IN
        SELECT its.id AS tser_id, its.disposition, isn.id AS serial_id, isn.normalized_serial
        FROM public.inventory_transfer_serials its
        JOIN public.inventory_serial_numbers isn
          ON isn.company_id = its.company_id AND isn.id = its.serial_id
        WHERE its.company_id = p_company_id
          AND its.transfer_line_id = v_tline.id
          AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_combined_serials) AS s)
        ORDER BY isn.id
        FOR UPDATE OF isn, its
      LOOP
        IF v_tser.disposition <> 'in_transit' THEN
          RAISE EXCEPTION 'Serial number on transfer line has already been settled (%).', v_tser.disposition
            USING ERRCODE = '22023';
        END IF;

        IF v_tser.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_good) AS s) THEN
          v_good_ids := pg_catalog.array_append(v_good_ids, v_tser.serial_id);
        ELSE
          v_dmg_ids := pg_catalog.array_append(v_dmg_ids, v_tser.serial_id);
        END IF;
      END LOOP;

      IF COALESCE(pg_catalog.array_length(v_good_ids, 1), 0) <> v_rec.good_qty::integer
         OR COALESCE(pg_catalog.array_length(v_dmg_ids, 1), 0) <> v_rec.dmg_qty::integer THEN
        RAISE EXCEPTION 'All received and damaged serial numbers must match in-transit serials on this transfer line.'
          USING ERRCODE = '22023';
      END IF;
    ELSE
      PERFORM private.canonicalize_inventory_serial_numbers(v_good_serials, false, 0);
      PERFORM private.canonicalize_inventory_serial_numbers(v_dmg_serials, false, 0);
    END IF;

    SELECT * INTO v_settled
    FROM private.settle_warehouse_transfer_line_stock(
      p_company_id, v_actor, v_xfer.source_warehouse_id, v_xfer.destination_warehouse_id,
      v_tline.company_product_id, p_transfer_id, v_rec.good_qty, v_rec.dmg_qty,
      v_good_ids, v_dmg_ids, true,
      COALESCE(v_xfer.reason, 'Warehouse transfer'), COALESCE(v_notes, v_xfer.notes, 'Transfer receipt'), v_now
    );

    UPDATE public.inventory_transfer_lines itl
    SET received_good_qty = (itl.received_good_qty + v_rec.good_qty)::numeric(12, 3),
        damaged_in_transit_qty = (itl.damaged_in_transit_qty + v_rec.dmg_qty)::numeric(12, 3)
    WHERE itl.id = v_tline.id;

    IF v_cp_serial THEN
      IF pg_catalog.array_length(v_good_ids, 1) > 0 THEN
        UPDATE public.inventory_transfer_serials its
        SET disposition = 'received_good',
            movement_out_id = v_settled.movement_out_id,
            movement_in_id = v_settled.movement_in_id,
            settled_by = v_actor,
            settled_at = v_now
        WHERE its.company_id = p_company_id
          AND its.transfer_line_id = v_tline.id
          AND its.serial_id = ANY(v_good_ids);
      END IF;

      IF pg_catalog.array_length(v_dmg_ids, 1) > 0 THEN
        UPDATE public.inventory_transfer_serials its
        SET disposition = 'damaged_in_transit',
            movement_out_id = v_settled.movement_out_id,
            movement_in_id = v_settled.movement_in_id,
            damage_movement_id = v_settled.damage_movement_id,
            settled_by = v_actor,
            settled_at = v_now
        WHERE its.company_id = p_company_id
          AND its.transfer_line_id = v_tline.id
          AND its.serial_id = ANY(v_dmg_ids);
      END IF;
    END IF;

    v_settled_lines := v_settled_lines || pg_catalog.jsonb_build_array(
      pg_catalog.jsonb_build_object(
        'transferLineId', v_tline.id,
        'receivedGoodQty', v_rec.good_qty,
        'damagedInTransitQty', v_rec.dmg_qty,
        'movementOutId', v_settled.movement_out_id,
        'movementInId', v_settled.movement_in_id,
        'damageMovementId', v_settled.damage_movement_id
      )
    );
  END LOOP;

  SELECT COALESCE(
    pg_catalog.sum(itl.dispatched_qty - itl.received_good_qty - itl.damaged_in_transit_qty - itl.cancelled_remaining_qty),
    0
  )::numeric(12, 3)
  INTO v_remaining_total
  FROM public.inventory_transfer_lines itl
  WHERE itl.company_id = p_company_id AND itl.transfer_id = p_transfer_id;

  v_new_status := CASE WHEN v_remaining_total = 0 THEN 'received' ELSE 'partially_received' END;

  UPDATE public.inventory_transfers it
  SET status = v_new_status,
      last_received_by = v_actor,
      last_received_at = v_now,
      completed_at = CASE WHEN v_remaining_total = 0 THEN v_now ELSE NULL END,
      updated_by = v_actor
  WHERE it.id = p_transfer_id;

  v_payload := pg_catalog.jsonb_build_object(
    'transferId', p_transfer_id,
    'transferNumber', v_xfer.transfer_number,
    'status', v_new_status,
    'settledLines', v_settled_lines,
    'remainingTotalQty', v_remaining_total,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'receive_transfer', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.receive_warehouse_transfer_atomic(uuid, uuid, jsonb, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.receive_warehouse_transfer_atomic(uuid, uuid, jsonb, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.receive_warehouse_transfer_atomic(uuid, uuid, jsonb, text, uuid) TO authenticated;

-- D. public.cancel_warehouse_transfer_atomic (Remaining quantity release; works even if warehouse deactivated)
CREATE OR REPLACE FUNCTION public.cancel_warehouse_transfer_atomic(
  p_company_id uuid,
  p_transfer_id uuid,
  p_reason text,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_reason text;
  v_fingerprint text;
  v_cached jsonb;
  v_xfer public.inventory_transfers%ROWTYPE;
  v_line_prods uuid[];
  v_rec record;
  v_line public.inventory_transfer_lines%ROWTYPE;
  v_remaining numeric(12, 3);
  v_bal public.inventory_balances%ROWTYPE;
  v_released_total numeric(12, 3) := 0;
  v_received_total numeric(12, 3) := 0;
  v_new_status text;
  v_now timestamptz := pg_catalog.now();
  v_serial_ids uuid[];
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_transfer_id IS NULL THEN
    RAISE EXCEPTION 'Company and transfer identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or operations users can cancel transfers.'
      USING ERRCODE = '42501';
  END IF;

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Cancellation reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(p_transfer_id, v_reason)::text
  );
  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'cancel_transfer', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_transfer_lock(p_company_id, p_transfer_id);

  SELECT * INTO v_xfer
  FROM public.inventory_transfers it
  WHERE it.company_id = p_company_id AND it.id = p_transfer_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Warehouse transfer does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT ARRAY(
    SELECT DISTINCT itl.company_product_id
    FROM public.inventory_transfer_lines itl
    WHERE itl.company_id = p_company_id AND itl.transfer_id = p_transfer_id
    ORDER BY itl.company_product_id
  ) INTO v_line_prods;

  FOR v_rec IN
    SELECT prod_id FROM pg_catalog.unnest(v_line_prods) AS prod_id ORDER BY prod_id
  LOOP
    PERFORM private.acquire_inventory_balance_lock(p_company_id, v_xfer.source_warehouse_id, v_rec.prod_id);
  END LOOP;

  -- Lock warehouses & products (no is_active check so inactive warehouses cannot strand reservations)
  PERFORM 1 FROM public.warehouses w
  WHERE w.company_id = p_company_id AND w.id IN (v_xfer.source_warehouse_id, v_xfer.destination_warehouse_id)
  ORDER BY w.id FOR SHARE;

  PERFORM 1 FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = ANY(v_line_prods)
  ORDER BY cp.id FOR SHARE;

  SELECT * INTO v_xfer FROM public.inventory_transfers it
  WHERE it.company_id = p_company_id AND it.id = p_transfer_id FOR UPDATE;

  IF v_xfer.status NOT IN ('dispatched', 'partially_received') THEN
    RAISE EXCEPTION 'Transfer % in status % cannot be cancelled.', v_xfer.transfer_number, v_xfer.status
      USING ERRCODE = '22023';
  END IF;

  FOR v_line IN
    SELECT * FROM public.inventory_transfer_lines itl
    WHERE itl.company_id = p_company_id AND itl.transfer_id = p_transfer_id
    ORDER BY itl.id FOR UPDATE
  LOOP
    v_received_total := (v_received_total + v_line.received_good_qty + v_line.damaged_in_transit_qty)::numeric(12, 3);
    v_remaining := (
      v_line.dispatched_qty - v_line.received_good_qty - v_line.damaged_in_transit_qty - v_line.cancelled_remaining_qty
    )::numeric(12, 3);

    IF v_remaining > 0 THEN
      SELECT * INTO v_bal
      FROM public.inventory_balances ib
      WHERE ib.company_id = p_company_id
        AND ib.warehouse_id = v_xfer.source_warehouse_id
        AND ib.company_product_id = v_line.company_product_id
      FOR UPDATE;

      IF NOT FOUND OR v_bal.reserved_qty < v_remaining THEN
        RAISE EXCEPTION 'Source reserved balance is insufficient to release remaining transfer quantity.'
          USING ERRCODE = '22023';
      END IF;

      UPDATE public.inventory_balances ib
      SET reserved_qty = (ib.reserved_qty - v_remaining)::numeric(12, 3),
          updated_by = v_actor
      WHERE ib.id = v_bal.id;

      UPDATE public.inventory_transfer_lines itl
      SET cancelled_remaining_qty = (itl.cancelled_remaining_qty + v_remaining)::numeric(12, 3)
      WHERE itl.id = v_line.id;

      SELECT ARRAY(
        SELECT its.serial_id
        FROM public.inventory_transfer_serials its
        WHERE its.company_id = p_company_id
          AND its.transfer_line_id = v_line.id
          AND its.disposition = 'in_transit'
        ORDER BY its.serial_id
        FOR UPDATE
      ) INTO v_serial_ids;

      IF v_serial_ids IS NOT NULL AND pg_catalog.array_length(v_serial_ids, 1) > 0 THEN
        PERFORM 1 FROM public.inventory_serial_numbers isn
        WHERE isn.company_id = p_company_id AND isn.id = ANY(v_serial_ids)
        ORDER BY isn.id FOR UPDATE;

        UPDATE public.inventory_serial_numbers isn
        SET status = 'available',
            warehouse_id = v_xfer.source_warehouse_id,
            updated_by = v_actor
        WHERE isn.company_id = p_company_id AND isn.id = ANY(v_serial_ids);

        UPDATE public.inventory_transfer_serials its
        SET disposition = 'cancelled_returned',
            settled_by = v_actor,
            settled_at = v_now
        WHERE its.company_id = p_company_id
          AND its.transfer_line_id = v_line.id
          AND its.serial_id = ANY(v_serial_ids);
      END IF;

      v_released_total := (v_released_total + v_remaining)::numeric(12, 3);
    END IF;
  END LOOP;

  v_new_status := CASE WHEN v_received_total > 0 THEN 'closed_short' ELSE 'cancelled' END;

  UPDATE public.inventory_transfers it
  SET status = v_new_status,
      cancelled_by = v_actor,
      cancelled_at = v_now,
      cancellation_reason = v_reason,
      completed_at = v_now,
      updated_by = v_actor
  WHERE it.id = p_transfer_id;

  v_payload := pg_catalog.jsonb_build_object(
    'transferId', p_transfer_id,
    'transferNumber', v_xfer.transfer_number,
    'status', v_new_status,
    'releasedQty', v_released_total,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'cancel_transfer', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.cancel_warehouse_transfer_atomic(uuid, uuid, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cancel_warehouse_transfer_atomic(uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_warehouse_transfer_atomic(uuid, uuid, text, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Damage Lifecycle & Recovery Review RPCs
-- ----------------------------------------------------------------------------

-- E. public.mark_inventory_damaged_atomic (Physical quarantine: owner, company_admin, operations, finance)
CREATE OR REPLACE FUNCTION public.mark_inventory_damaged_atomic(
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
  v_qty_after numeric(12, 3);
  v_dmg_after numeric(12, 3);
  v_raw_basis numeric;
  v_basis numeric(16, 2);
  v_usable_after numeric(16, 2);
  v_raw_avg numeric;
  v_avg_after numeric(16, 4);
  v_dmg_basis_after numeric(16, 2);
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[] := ARRAY[]::uuid[];
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only authorized inventory operators can quarantine damaged stock.' USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 OR p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Quarantine quantity must be positive with at most 3 decimal places.' USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Damage reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Detailed damage notes are required (5 to 2000 characters).' USING ERRCODE = '22023';
  END IF;

  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(p_warehouse_id, p_company_product_id, v_qty::text, v_serial_fp, v_reason, v_notes)::text
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_mark', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  SELECT w.is_active INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.' USING ERRCODE = '23503';
  END IF;
  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Damage quarantine cannot be recorded on an inactive warehouse.' USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_serial_tracked INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT cs.cleaned_serials INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(p_serial_numbers, v_is_serial_tracked, v_qty) cs;

  SELECT * INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id AND ib.warehouse_id = p_warehouse_id AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quarantine quantity exceeds available unreserved stock.' USING ERRCODE = '22023';
  END IF;

  v_available := (v_bal.on_hand_qty - v_bal.reserved_qty)::numeric(12, 3);
  IF v_qty > v_available THEN
    RAISE EXCEPTION 'Quarantine quantity exceeds available unreserved stock.' USING ERRCODE = '22023';
  END IF;

  IF v_bal.damaged_qty::numeric + v_qty::numeric > 999999999.999 THEN
    RAISE EXCEPTION 'Resulting damaged quantity exceeds supported limit.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id AND iv.warehouse_id = p_warehouse_id AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventory valuation record is missing for positive usable stock.' USING ERRCODE = '23514';
  END IF;

  IF v_is_serial_tracked THEN
    FOR v_serial_rec IN
      SELECT isn.*
      FROM public.inventory_serial_numbers isn
      WHERE isn.company_id = p_company_id
        AND isn.company_product_id = p_company_product_id
        AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
      ORDER BY isn.id
      FOR UPDATE
    LOOP
      IF v_serial_rec.warehouse_id IS DISTINCT FROM p_warehouse_id THEN
        RAISE EXCEPTION 'Serial number "%" is not located in the selected warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
      END IF;
      IF v_serial_rec.status <> 'available' THEN
        RAISE EXCEPTION 'Serial number "%" is not available (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
      END IF;
      v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
    END LOOP;

    IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_qty::integer THEN
      RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
    END IF;
  END IF;

  v_qty_after := (v_bal.on_hand_qty - v_qty)::numeric(12, 3);
  v_dmg_after := (v_bal.damaged_qty + v_qty)::numeric(12, 3);

  IF v_qty_after = 0 THEN
    v_basis := v_val.usable_value_inr;
    v_usable_after := 0::numeric(16, 2);
    v_avg_after := 0::numeric(16, 4);
  ELSE
    v_raw_basis := pg_catalog.round((v_qty::numeric * v_val.avg_unit_cost_inr::numeric), 2);
    v_basis := CASE
      WHEN v_raw_basis <= 0 THEN 0::numeric(16, 2)
      WHEN v_raw_basis >= v_val.usable_value_inr::numeric THEN v_val.usable_value_inr
      ELSE v_raw_basis::numeric(16, 2)
    END;
    v_usable_after := (v_val.usable_value_inr - v_basis)::numeric(16, 2);
    v_raw_avg := pg_catalog.round(v_usable_after::numeric / v_qty_after::numeric, 4);
    IF v_raw_avg < 0 OR v_raw_avg > 999999999999.9999 THEN
      RAISE EXCEPTION 'Resulting average unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
    END IF;
    v_avg_after := v_raw_avg::numeric(16, 4);
  END IF;

  IF v_val.damaged_cost_basis_inr::numeric + v_basis::numeric > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting damaged carrying cost basis exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_dmg_basis_after := (v_val.damaged_cost_basis_inr + v_basis)::numeric(16, 2);

  UPDATE public.inventory_balances ib
  SET on_hand_qty = v_qty_after,
      damaged_qty = v_dmg_after,
      last_movement_at = v_now,
      updated_by = v_actor
  WHERE ib.id = v_bal.id;

  UPDATE public.inventory_valuations iv
  SET usable_value_inr = v_usable_after,
      avg_unit_cost_inr = v_avg_after,
      damaged_cost_basis_inr = v_dmg_basis_after,
      last_valued_at = v_now,
      updated_by = v_actor
  WHERE iv.id = v_val.id;

  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id, movement_type, quantity, reason, notes, created_by
  ) VALUES (
    p_company_id, p_company_product_id, p_warehouse_id, 'damage_mark', v_qty, v_reason, v_notes, v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
  ) VALUES (
    p_company_id, v_movement_id, v_bal.on_hand_qty, v_qty_after, v_bal.damaged_qty, v_dmg_after,
    private.safe_unit_cost_inr(v_basis, v_qty),
    v_val.usable_value_inr, v_usable_after, (-v_basis)::numeric(16, 2),
    v_val.damaged_cost_basis_inr, v_dmg_basis_after, v_basis,
    NULL, 0, 0, v_actor
  );

  IF v_is_serial_tracked THEN
    UPDATE public.inventory_serial_numbers isn
    SET status = 'damaged', notes = v_notes, updated_by = v_actor
    WHERE isn.company_id = p_company_id AND isn.id = ANY(v_matched_ids);

    FOREACH v_sid IN ARRAY v_matched_ids LOOP
      INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
      VALUES (p_company_id, v_movement_id, p_company_product_id, v_sid);
    END LOOP;
  END IF;

  -- Strictly non-financial response payload
  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_bal.id,
    'movementId', v_movement_id,
    'movementType', 'damage_mark',
    'quantity', v_qty,
    'onHandQtyAfter', v_qty_after,
    'damagedQtyAfter', v_dmg_after,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_mark', v_actor, v_fingerprint, v_movement_id, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.mark_inventory_damaged_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.mark_inventory_damaged_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_inventory_damaged_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) TO authenticated;

-- F. public.request_damage_recovery_review_atomic (Operations/Admin/Finance request recovery without valuation)
CREATE OR REPLACE FUNCTION public.request_damage_recovery_review_atomic(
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
  v_pending_qty numeric(12, 3);
  v_avail_damaged numeric(12, 3);
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[] := ARRAY[]::uuid[];
  v_request_id uuid;
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only authorized inventory operators can request damage recovery review.' USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 OR p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Requested recovery quantity must be positive with at most 3 decimal places.' USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Recovery request reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Recovery request notes are required (5 to 2000 characters).' USING ERRCODE = '22023';
  END IF;

  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(p_warehouse_id, p_company_product_id, v_qty::text, v_serial_fp, v_reason, v_notes)::text
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_request', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  SELECT w.is_active INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.' USING ERRCODE = '23503';
  END IF;
  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Recovery requests cannot be created for an inactive warehouse.' USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_serial_tracked INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT cs.cleaned_serials INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(p_serial_numbers, v_is_serial_tracked, v_qty) cs;

  SELECT * INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id AND ib.warehouse_id = p_warehouse_id AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No damaged stock exists for this warehouse product.' USING ERRCODE = '22023';
  END IF;

  -- Lock existing pending recovery requests for this key before summing reservation
  PERFORM 1
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending'
  ORDER BY r.id
  FOR UPDATE;

  SELECT COALESCE(pg_catalog.sum(r.requested_qty), 0)::numeric(12, 3)
  INTO v_pending_qty
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending';

  v_avail_damaged := (v_bal.damaged_qty - v_pending_qty)::numeric(12, 3);
  IF v_qty > v_avail_damaged THEN
    RAISE EXCEPTION 'Requested recovery quantity exceeds unreserved damaged stock.' USING ERRCODE = '22023';
  END IF;

  IF v_is_serial_tracked THEN
    FOR v_serial_rec IN
      SELECT isn.*
      FROM public.inventory_serial_numbers isn
      WHERE isn.company_id = p_company_id
        AND isn.company_product_id = p_company_product_id
        AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
      ORDER BY isn.id
      FOR UPDATE
    LOOP
      IF v_serial_rec.warehouse_id IS DISTINCT FROM p_warehouse_id THEN
        RAISE EXCEPTION 'Serial number "%" is not located in the selected warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
      END IF;
      IF v_serial_rec.status <> 'damaged' THEN
        RAISE EXCEPTION 'Serial number "%" is not in damaged status (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.inventory_damage_recovery_request_serials rs
        WHERE rs.company_id = p_company_id AND rs.serial_id = v_serial_rec.id AND rs.is_pending = true
      ) THEN
        RAISE EXCEPTION 'Serial number "%" is already reserved by a pending recovery review request.', v_serial_rec.serial_number
          USING ERRCODE = '23505';
      END IF;
      v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
    END LOOP;

    IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_qty::integer THEN
      RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
    END IF;
  END IF;

  INSERT INTO public.inventory_damage_recovery_requests (
    company_id, warehouse_id, company_product_id, requested_qty,
    status, request_reason, request_notes, requested_by
  ) VALUES (
    p_company_id, p_warehouse_id, p_company_product_id, v_qty,
    'pending', v_reason, v_notes, v_actor
  )
  RETURNING id INTO v_request_id;

  IF v_is_serial_tracked THEN
    FOREACH v_sid IN ARRAY v_matched_ids LOOP
      INSERT INTO public.inventory_damage_recovery_request_serials (
        company_id, request_id, company_product_id, serial_id, is_pending
      ) VALUES (
        p_company_id, v_request_id, p_company_product_id, v_sid, true
      );
    END LOOP;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'requestId', v_request_id,
    'status', 'pending',
    'requestedQty', v_qty,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_request', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.request_damage_recovery_review_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.request_damage_recovery_review_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_damage_recovery_review_atomic(uuid, uuid, uuid, numeric, text, text, text[], uuid) TO authenticated;

-- G. public.cancel_damage_recovery_request_atomic (owner, company_admin, operations, finance)
CREATE OR REPLACE FUNCTION public.cancel_damage_recovery_request_atomic(
  p_company_id uuid,
  p_request_id uuid,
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
  v_notes text;
  v_fingerprint text;
  v_cached jsonb;
  v_req public.inventory_damage_recovery_requests%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'Company and request identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'operations', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only authorized inventory operators can cancel recovery requests.' USING ERRCODE = '42501';
  END IF;

  v_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  IF v_notes IS NOT NULL AND pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Cancellation notes must be 2000 characters or fewer.' USING ERRCODE = '22023';
  END IF;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(p_request_id, v_notes)::text
  );
  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_cancel', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_recovery_request_lock(p_company_id, p_request_id);

  SELECT * INTO v_req
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id AND r.id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery request does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, v_req.warehouse_id, v_req.company_product_id);

  SELECT * INTO v_req
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id AND r.id = p_request_id
  FOR UPDATE;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Only pending recovery requests can be cancelled (current status: %).', v_req.status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.inventory_damage_recovery_requests r
  SET status = 'cancelled',
      reviewed_by = v_actor,
      reviewed_at = v_now,
      review_notes = COALESCE(v_notes, r.review_notes)
  WHERE r.id = v_req.id;

  UPDATE public.inventory_damage_recovery_request_serials rs
  SET is_pending = false
  WHERE rs.company_id = p_company_id AND rs.request_id = v_req.id AND rs.is_pending = true;

  v_payload := pg_catalog.jsonb_build_object(
    'requestId', v_req.id,
    'status', 'cancelled',
    'releasedQty', v_req.requested_qty,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_cancel', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.cancel_damage_recovery_request_atomic(uuid, uuid, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cancel_damage_recovery_request_atomic(uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_damage_recovery_request_atomic(uuid, uuid, text, uuid) TO authenticated;

-- H. public.reject_damage_recovery_request_atomic (Finance / Admin / Owner ONLY)
CREATE OR REPLACE FUNCTION public.reject_damage_recovery_request_atomic(
  p_company_id uuid,
  p_request_id uuid,
  p_review_notes text,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_notes text;
  v_fingerprint text;
  v_cached jsonb;
  v_req public.inventory_damage_recovery_requests%ROWTYPE;
  v_now timestamptz := pg_catalog.now();
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'Company and request identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can reject recovery requests.' USING ERRCODE = '42501';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_review_notes), '');
  IF pg_catalog.length(v_notes) < 3 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Review notes are required to reject a recovery request (3 to 2000 characters).' USING ERRCODE = '22023';
  END IF;

  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(p_request_id, v_notes)::text
  );
  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_reject', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_recovery_request_lock(p_company_id, p_request_id);

  SELECT * INTO v_req
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id AND r.id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery request does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, v_req.warehouse_id, v_req.company_product_id);

  SELECT * INTO v_req
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id AND r.id = p_request_id
  FOR UPDATE;

  IF v_req.status <> 'pending' THEN
    RAISE EXCEPTION 'Only pending recovery requests can be rejected (current status: %).', v_req.status
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.inventory_damage_recovery_requests r
  SET status = 'rejected',
      reviewed_by = v_actor,
      reviewed_at = v_now,
      review_notes = v_notes
  WHERE r.id = v_req.id;

  UPDATE public.inventory_damage_recovery_request_serials rs
  SET is_pending = false
  WHERE rs.company_id = p_company_id AND rs.request_id = v_req.id AND rs.is_pending = true;

  v_payload := pg_catalog.jsonb_build_object(
    'requestId', v_req.id,
    'status', 'rejected',
    'releasedQty', v_req.requested_qty,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery_reject', v_actor, v_fingerprint, NULL, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.reject_damage_recovery_request_atomic(uuid, uuid, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reject_damage_recovery_request_atomic(uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reject_damage_recovery_request_atomic(uuid, uuid, text, uuid) TO authenticated;

-- I. public.recover_damaged_inventory_atomic (Finance / Admin / Owner ONLY)
CREATE OR REPLACE FUNCTION public.recover_damaged_inventory_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_quantity numeric,
  p_recovered_value_inr numeric,
  p_reason text,
  p_notes text,
  p_serial_numbers text[] DEFAULT NULL,
  p_recovery_request_id uuid DEFAULT NULL,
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
  v_recovered numeric(16, 2);
  v_reason text;
  v_notes text;
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_req public.inventory_damage_recovery_requests%ROWTYPE;
  v_wh_active boolean;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_other_pending_qty numeric(12, 3);
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[] := ARRAY[]::uuid[];
  v_req_serial_ids uuid[];
  v_dmg_after numeric(12, 3);
  v_raw_qty_after numeric;
  v_qty_after numeric(12, 3);
  v_raw_basis numeric;
  v_basis_removed numeric(16, 2);
  v_impairment numeric(16, 2);
  v_raw_usable_after numeric;
  v_usable_after numeric(16, 2);
  v_raw_avg_after numeric;
  v_avg_after numeric(16, 4);
  v_dmg_basis_after numeric(16, 2);
  v_raw_cum_imp numeric;
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can authorize financial damage recovery.'
      USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 OR p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Recovery quantity must be positive with at most 3 decimal places.' USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  IF p_recovered_value_inr IS NULL OR p_recovered_value_inr < 0 OR p_recovered_value_inr > 99999999999999.99
     OR p_recovered_value_inr <> pg_catalog.round(p_recovered_value_inr, 2) THEN
    RAISE EXCEPTION 'Explicit non-negative recovered INR value (up to 2 decimals) is required.' USING ERRCODE = '22023';
  END IF;
  v_recovered := pg_catalog.round(p_recovered_value_inr, 2)::numeric(16, 2);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Recovery reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Detailed recovery notes are required (5 to 2000 characters).' USING ERRCODE = '22023';
  END IF;

  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(
      p_warehouse_id,
      p_company_product_id,
      v_qty::text,
      v_recovered::text,
      p_recovery_request_id,
      v_serial_fp,
      v_reason,
      v_notes
    )::text
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  IF p_recovery_request_id IS NOT NULL THEN
    PERFORM private.acquire_inventory_recovery_request_lock(p_company_id, p_recovery_request_id);
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  SELECT w.is_active INTO v_wh_active
  FROM public.warehouses w
  WHERE w.company_id = p_company_id AND w.id = p_warehouse_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.' USING ERRCODE = '23503';
  END IF;
  IF NOT v_wh_active THEN
    RAISE EXCEPTION 'Damage recovery cannot be recorded on an inactive warehouse.' USING ERRCODE = '22023';
  END IF;

  SELECT cp.is_serial_tracked INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = p_company_product_id
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT cs.cleaned_serials INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(p_serial_numbers, v_is_serial_tracked, v_qty) cs;

  IF p_recovery_request_id IS NOT NULL THEN
    SELECT * INTO v_req
    FROM public.inventory_damage_recovery_requests r
    WHERE r.company_id = p_company_id AND r.id = p_recovery_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Recovery request does not exist in this company.' USING ERRCODE = '23503';
    END IF;
    IF v_req.warehouse_id IS DISTINCT FROM p_warehouse_id OR v_req.company_product_id IS DISTINCT FROM p_company_product_id THEN
      RAISE EXCEPTION 'Recovery request does not match warehouse or product.' USING ERRCODE = '22023';
    END IF;
    IF v_req.status <> 'pending' THEN
      RAISE EXCEPTION 'Recovery request is not pending (status: %).', v_req.status USING ERRCODE = '22023';
    END IF;
    IF v_req.requested_qty IS DISTINCT FROM v_qty THEN
      RAISE EXCEPTION 'Recovery quantity (%) must match requested quantity (%).', v_qty, v_req.requested_qty USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT * INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id AND ib.warehouse_id = p_warehouse_id AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND OR v_qty > v_bal.damaged_qty THEN
    RAISE EXCEPTION 'Recovery quantity exceeds available damaged stock.' USING ERRCODE = '22023';
  END IF;

  -- Protect other pending recovery requests from having their reserved damaged stock consumed
  PERFORM 1
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending'
    AND (p_recovery_request_id IS NULL OR r.id <> p_recovery_request_id)
  ORDER BY r.id
  FOR UPDATE;

  SELECT COALESCE(pg_catalog.sum(r.requested_qty), 0)::numeric(12, 3)
  INTO v_other_pending_qty
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending'
    AND (p_recovery_request_id IS NULL OR r.id <> p_recovery_request_id);

  IF v_qty > (v_bal.damaged_qty - v_other_pending_qty) THEN
    RAISE EXCEPTION 'Recovery quantity conflicts with other pending recovery review request(s).' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id AND iv.warehouse_id = p_warehouse_id AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventory valuation record is missing for damaged stock.' USING ERRCODE = '23514';
  END IF;

  IF v_is_serial_tracked THEN
    FOR v_serial_rec IN
      SELECT isn.*
      FROM public.inventory_serial_numbers isn
      WHERE isn.company_id = p_company_id
        AND isn.company_product_id = p_company_product_id
        AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
      ORDER BY isn.id
      FOR UPDATE
    LOOP
      IF v_serial_rec.warehouse_id IS DISTINCT FROM p_warehouse_id THEN
        RAISE EXCEPTION 'Serial number "%" is not located in the selected warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
      END IF;
      IF v_serial_rec.status <> 'damaged' THEN
        RAISE EXCEPTION 'Serial number "%" is not in damaged status (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.inventory_damage_recovery_request_serials rs
        WHERE rs.company_id = p_company_id
          AND rs.serial_id = v_serial_rec.id
          AND rs.is_pending = true
          AND (p_recovery_request_id IS NULL OR rs.request_id <> p_recovery_request_id)
      ) THEN
        RAISE EXCEPTION 'Serial number "%" is reserved by another pending recovery request.', v_serial_rec.serial_number USING ERRCODE = '22023';
      END IF;
      v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
    END LOOP;

    IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_qty::integer THEN
      RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
    END IF;

    IF p_recovery_request_id IS NOT NULL THEN
      SELECT ARRAY(
        SELECT rs.serial_id FROM public.inventory_damage_recovery_request_serials rs
        WHERE rs.company_id = p_company_id AND rs.request_id = p_recovery_request_id AND rs.is_pending = true
        ORDER BY rs.serial_id
      ) INTO v_req_serial_ids;

      IF v_matched_ids IS DISTINCT FROM v_req_serial_ids THEN
        RAISE EXCEPTION 'Recovered serial numbers must match the serials attached to the recovery request.' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;

  -- Damaged basis conservation & final-unit residual clearing (0018 L659-662 & L923-935)
  v_dmg_after := (v_bal.damaged_qty - v_qty)::numeric(12, 3);
  IF v_dmg_after = 0 THEN
    v_basis_removed := v_val.damaged_cost_basis_inr;
  ELSE
    v_raw_basis := pg_catalog.round(
      (v_qty::numeric * (v_val.damaged_cost_basis_inr::numeric / v_bal.damaged_qty::numeric)),
      2
    );
    v_basis_removed := CASE
      WHEN v_raw_basis <= 0 THEN 0::numeric(16, 2)
      WHEN v_raw_basis >= v_val.damaged_cost_basis_inr::numeric THEN v_val.damaged_cost_basis_inr
      ELSE v_raw_basis::numeric(16, 2)
    END;
  END IF;

  IF v_recovered > v_basis_removed THEN
    RAISE EXCEPTION 'Recovered INR value cannot exceed damaged carrying cost basis.' USING ERRCODE = '22023';
  END IF;

  v_impairment := (v_basis_removed - v_recovered)::numeric(16, 2);
  v_dmg_basis_after := (v_val.damaged_cost_basis_inr - v_basis_removed)::numeric(16, 2);

  v_raw_qty_after := v_bal.on_hand_qty::numeric + v_qty::numeric;
  IF v_raw_qty_after > 999999999.999 THEN
    RAISE EXCEPTION 'Resulting stock quantity exceeds supported limit (999,999,999.999).' USING ERRCODE = '22023';
  END IF;
  v_qty_after := v_raw_qty_after::numeric(12, 3);

  v_raw_usable_after := v_val.usable_value_inr::numeric + v_recovered::numeric;
  IF v_raw_usable_after > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting usable stock value exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_usable_after := v_raw_usable_after::numeric(16, 2);

  v_raw_avg_after := pg_catalog.round(v_raw_usable_after / v_raw_qty_after, 4);
  IF v_raw_avg_after < 0 OR v_raw_avg_after > 999999999999.9999 THEN
    RAISE EXCEPTION 'Resulting average unit cost exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;
  v_avg_after := v_raw_avg_after::numeric(16, 4);

  v_raw_cum_imp := v_val.cumulative_impairment_inr::numeric + v_impairment::numeric;
  IF v_raw_cum_imp > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting cumulative impairment exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.inventory_balances ib
  SET on_hand_qty = v_qty_after,
      damaged_qty = v_dmg_after,
      last_movement_at = v_now,
      updated_by = v_actor
  WHERE ib.id = v_bal.id;

  UPDATE public.inventory_valuations iv
  SET usable_value_inr = v_usable_after,
      avg_unit_cost_inr = v_avg_after,
      damaged_cost_basis_inr = v_dmg_basis_after,
      cumulative_impairment_inr = v_raw_cum_imp::numeric(16, 2),
      last_valued_at = v_now,
      updated_by = v_actor
  WHERE iv.id = v_val.id;

  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id, movement_type, quantity,
    reference_type, reference_id, reason, notes, created_by
  ) VALUES (
    p_company_id, p_company_product_id, p_warehouse_id, 'damage_recovery', v_qty,
    CASE WHEN p_recovery_request_id IS NOT NULL THEN 'damage_recovery_request' ELSE NULL END,
    p_recovery_request_id, v_reason, v_notes, v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
  ) VALUES (
    p_company_id, v_movement_id, v_bal.on_hand_qty, v_qty_after, v_bal.damaged_qty, v_dmg_after,
    private.safe_unit_cost_inr(v_recovered, v_qty),
    v_val.usable_value_inr, v_usable_after, v_recovered,
    v_val.damaged_cost_basis_inr, v_dmg_basis_after, (-v_basis_removed)::numeric(16, 2),
    v_recovered, 0, v_impairment, v_actor
  );

  IF v_is_serial_tracked THEN
    UPDATE public.inventory_serial_numbers isn
    SET status = 'available', notes = v_notes, updated_by = v_actor
    WHERE isn.company_id = p_company_id AND isn.id = ANY(v_matched_ids);

    FOREACH v_sid IN ARRAY v_matched_ids LOOP
      INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
      VALUES (p_company_id, v_movement_id, p_company_product_id, v_sid);
    END LOOP;
  END IF;

  IF p_recovery_request_id IS NOT NULL THEN
    UPDATE public.inventory_damage_recovery_requests r
    SET status = 'approved',
        reviewed_by = v_actor,
        reviewed_at = v_now,
        review_notes = v_notes,
        recovery_movement_id = v_movement_id
    WHERE r.id = p_recovery_request_id;

    UPDATE public.inventory_damage_recovery_request_serials rs
    SET is_pending = false
    WHERE rs.company_id = p_company_id AND rs.request_id = p_recovery_request_id AND rs.is_pending = true;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_bal.id,
    'movementId', v_movement_id,
    'movementType', 'damage_recovery',
    'quantity', v_qty,
    'recoveredValueInr', v_recovered,
    'impairmentLossInr', v_impairment,
    'damagedBasisRemovedInr', v_basis_removed,
    'onHandQtyAfter', v_qty_after,
    'damagedQtyAfter', v_dmg_after,
    'usableValueAfterInr', v_usable_after,
    'avgUnitCostAfterInr', v_avg_after,
    'recoveryRequestId', p_recovery_request_id,
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_recovery', v_actor, v_fingerprint, v_movement_id, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.recover_damaged_inventory_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.recover_damaged_inventory_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.recover_damaged_inventory_atomic(uuid, uuid, uuid, numeric, numeric, text, text, text[], uuid, uuid) TO authenticated;

-- J. public.write_off_damaged_inventory_atomic (Finance / Admin / Owner ONLY; respects pending recovery requests & inactive warehouses)
CREATE OR REPLACE FUNCTION public.write_off_damaged_inventory_atomic(
  p_company_id uuid,
  p_warehouse_id uuid,
  p_company_product_id uuid,
  p_quantity numeric,
  p_reason text,
  p_notes text,
  p_serial_numbers text[] DEFAULT NULL,
  p_reference_type text DEFAULT NULL,
  p_reference_id uuid DEFAULT NULL,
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
  v_ref_type text;
  v_serial_fp text;
  v_fingerprint text;
  v_cached jsonb;
  v_is_serial_tracked boolean;
  v_clean_serials text[];
  v_bal public.inventory_balances%ROWTYPE;
  v_val public.inventory_valuations%ROWTYPE;
  v_pending_qty numeric(12, 3);
  v_serial_rec public.inventory_serial_numbers%ROWTYPE;
  v_matched_ids uuid[] := ARRAY[]::uuid[];
  v_dmg_after numeric(12, 3);
  v_raw_basis numeric;
  v_basis_removed numeric(16, 2);
  v_dmg_basis_after numeric(16, 2);
  v_raw_cum_writeoff numeric;
  v_movement_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_sid uuid;
  v_payload jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_warehouse_id IS NULL OR p_company_product_id IS NULL THEN
    RAISE EXCEPTION 'Company, warehouse, and product identifiers are required.' USING ERRCODE = '22023';
  END IF;

  IF NOT private.is_active_company_member(p_company_id)
     OR NOT private.has_active_company_role(
       p_company_id,
       ARRAY['owner', 'company_admin', 'finance']
     ) THEN
    RAISE EXCEPTION 'Only company owners, admins, or finance users can write off damaged stock.'
      USING ERRCODE = '42501';
  END IF;

  IF p_quantity IS NULL OR p_quantity <= 0 OR p_quantity > 999999999.999 OR p_quantity <> pg_catalog.round(p_quantity, 3) THEN
    RAISE EXCEPTION 'Write-off quantity must be positive with at most 3 decimal places.' USING ERRCODE = '22023';
  END IF;
  v_qty := pg_catalog.round(p_quantity, 3)::numeric(12, 3);

  v_reason := COALESCE(pg_catalog.btrim(p_reason), '');
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 300 THEN
    RAISE EXCEPTION 'Write-off reason is required (3 to 300 characters).' USING ERRCODE = '22023';
  END IF;

  v_notes := COALESCE(pg_catalog.btrim(p_notes), '');
  IF pg_catalog.length(v_notes) < 5 OR pg_catalog.length(v_notes) > 2000 THEN
    RAISE EXCEPTION 'Detailed write-off notes are required (5 to 2000 characters).' USING ERRCODE = '22023';
  END IF;

  v_ref_type := NULLIF(pg_catalog.btrim(COALESCE(p_reference_type, '')), '');
  IF v_ref_type IS NOT NULL AND pg_catalog.char_length(v_ref_type) NOT BETWEEN 2 AND 64 THEN
    RAISE EXCEPTION 'Reference type must be between 2 and 64 characters.' USING ERRCODE = '22023';
  END IF;
  IF p_reference_id IS NOT NULL AND v_ref_type IS NULL THEN
    RAISE EXCEPTION 'Reference type is required when reference ID is provided.' USING ERRCODE = '22023';
  END IF;

  v_serial_fp := private.build_inventory_serial_fingerprint(p_serial_numbers);
  v_fingerprint := private.hash_inventory_fingerprint(
    pg_catalog.jsonb_build_array(
      p_warehouse_id,
      p_company_product_id,
      v_qty::text,
      v_serial_fp,
      v_ref_type,
      p_reference_id,
      v_reason,
      v_notes
    )::text
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.acquire_inventory_idempotency_lock(p_company_id, p_submission_token);
    v_cached := private.lookup_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_writeoff', v_actor, v_fingerprint
    );
    IF v_cached IS NOT NULL THEN
      RETURN v_cached;
    END IF;
  END IF;

  PERFORM private.acquire_inventory_balance_lock(p_company_id, p_warehouse_id, p_company_product_id);

  -- Lock warehouse & product (allow write-off even if warehouse was deactivated cleanly)
  PERFORM 1 FROM public.warehouses w
  WHERE w.company_id = p_company_id AND w.id = p_warehouse_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target warehouse does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT cp.is_serial_tracked INTO v_is_serial_tracked
  FROM public.company_products cp
  WHERE cp.company_id = p_company_id AND cp.id = p_company_product_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Product does not exist in this company.' USING ERRCODE = '23503';
  END IF;

  SELECT cs.cleaned_serials INTO v_clean_serials
  FROM private.canonicalize_inventory_serial_numbers(p_serial_numbers, v_is_serial_tracked, v_qty) cs;

  SELECT * INTO v_bal
  FROM public.inventory_balances ib
  WHERE ib.company_id = p_company_id AND ib.warehouse_id = p_warehouse_id AND ib.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND OR v_qty > v_bal.damaged_qty THEN
    RAISE EXCEPTION 'Write-off quantity exceeds damaged stock at this warehouse.' USING ERRCODE = '22023';
  END IF;

  -- B-8: Prevent write-off from consuming damaged stock reserved by pending recovery requests
  PERFORM 1
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending'
  ORDER BY r.id
  FOR UPDATE;

  SELECT COALESCE(pg_catalog.sum(r.requested_qty), 0)::numeric(12, 3)
  INTO v_pending_qty
  FROM public.inventory_damage_recovery_requests r
  WHERE r.company_id = p_company_id
    AND r.warehouse_id = p_warehouse_id
    AND r.company_product_id = p_company_product_id
    AND r.status = 'pending';

  IF v_qty > (v_bal.damaged_qty - v_pending_qty) THEN
    RAISE EXCEPTION 'Damaged quantity is reserved by pending recovery review request(s); reject or cancel pending requests before write-off.'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_val
  FROM public.inventory_valuations iv
  WHERE iv.company_id = p_company_id AND iv.warehouse_id = p_warehouse_id AND iv.company_product_id = p_company_product_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Inventory valuation record is missing for damaged stock.' USING ERRCODE = '23514';
  END IF;

  IF v_is_serial_tracked THEN
    FOR v_serial_rec IN
      SELECT isn.*
      FROM public.inventory_serial_numbers isn
      WHERE isn.company_id = p_company_id
        AND isn.company_product_id = p_company_product_id
        AND isn.normalized_serial = ANY(SELECT pg_catalog.lower(s) FROM pg_catalog.unnest(v_clean_serials) AS s)
      ORDER BY isn.id
      FOR UPDATE
    LOOP
      IF v_serial_rec.warehouse_id IS DISTINCT FROM p_warehouse_id THEN
        RAISE EXCEPTION 'Serial number "%" is not located in the selected warehouse.', v_serial_rec.serial_number USING ERRCODE = '22023';
      END IF;
      IF v_serial_rec.status <> 'damaged' THEN
        RAISE EXCEPTION 'Serial number "%" is not in damaged status (status: %).', v_serial_rec.serial_number, v_serial_rec.status USING ERRCODE = '22023';
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.inventory_damage_recovery_request_serials rs
        WHERE rs.company_id = p_company_id AND rs.serial_id = v_serial_rec.id AND rs.is_pending = true
      ) THEN
        RAISE EXCEPTION 'Serial number "%" is reserved by a pending recovery review request; reject or cancel it before write-off.', v_serial_rec.serial_number
          USING ERRCODE = '22023';
      END IF;
      v_matched_ids := pg_catalog.array_append(v_matched_ids, v_serial_rec.id);
    END LOOP;

    IF COALESCE(pg_catalog.array_length(v_matched_ids, 1), 0) <> v_qty::integer THEN
      RAISE EXCEPTION 'One or more supplied serial numbers do not exist for this product.' USING ERRCODE = '23503';
    END IF;
  END IF;

  v_dmg_after := (v_bal.damaged_qty - v_qty)::numeric(12, 3);
  IF v_dmg_after = 0 THEN
    v_basis_removed := v_val.damaged_cost_basis_inr;
  ELSE
    v_raw_basis := pg_catalog.round(
      (v_qty::numeric * (v_val.damaged_cost_basis_inr::numeric / v_bal.damaged_qty::numeric)),
      2
    );
    v_basis_removed := CASE
      WHEN v_raw_basis <= 0 THEN 0::numeric(16, 2)
      WHEN v_raw_basis >= v_val.damaged_cost_basis_inr::numeric THEN v_val.damaged_cost_basis_inr
      ELSE v_raw_basis::numeric(16, 2)
    END;
  END IF;

  v_dmg_basis_after := (v_val.damaged_cost_basis_inr - v_basis_removed)::numeric(16, 2);

  v_raw_cum_writeoff := v_val.cumulative_writeoff_inr::numeric + v_basis_removed::numeric;
  IF v_raw_cum_writeoff > 99999999999999.99 THEN
    RAISE EXCEPTION 'Resulting cumulative write-off exceeds supported INR limit.' USING ERRCODE = '22023';
  END IF;

  UPDATE public.inventory_balances ib
  SET damaged_qty = v_dmg_after,
      last_movement_at = v_now,
      updated_by = v_actor
  WHERE ib.id = v_bal.id;

  UPDATE public.inventory_valuations iv
  SET damaged_cost_basis_inr = v_dmg_basis_after,
      cumulative_writeoff_inr = v_raw_cum_writeoff::numeric(16, 2),
      last_valued_at = v_now,
      updated_by = v_actor
  WHERE iv.id = v_val.id;

  INSERT INTO public.inventory_movements (
    company_id, company_product_id, warehouse_id, movement_type, quantity,
    reference_type, reference_id, reason, notes, created_by
  ) VALUES (
    p_company_id, p_company_product_id, p_warehouse_id, 'damage_writeoff', v_qty,
    v_ref_type, p_reference_id, v_reason, v_notes, v_actor
  )
  RETURNING id INTO v_movement_id;

  INSERT INTO public.inventory_movement_costs (
    company_id, movement_id, qty_before, qty_after, damaged_qty_before, damaged_qty_after,
    unit_cost_inr, usable_value_before_inr, usable_value_after_inr, usable_value_delta_inr,
    damaged_basis_before_inr, damaged_basis_after_inr, damaged_basis_delta_inr,
    recovered_value_inr, writeoff_expense_inr, impairment_loss_inr, created_by
  ) VALUES (
    p_company_id, v_movement_id, v_bal.on_hand_qty, v_bal.on_hand_qty, v_bal.damaged_qty, v_dmg_after,
    private.safe_unit_cost_inr(v_basis_removed, v_qty),
    v_val.usable_value_inr, v_val.usable_value_inr, 0,
    v_val.damaged_cost_basis_inr, v_dmg_basis_after, (-v_basis_removed)::numeric(16, 2),
    NULL, v_basis_removed, 0, v_actor
  );

  IF v_is_serial_tracked THEN
    UPDATE public.inventory_serial_numbers isn
    SET status = 'written_off', notes = v_notes, updated_by = v_actor
    WHERE isn.company_id = p_company_id AND isn.id = ANY(v_matched_ids);

    FOREACH v_sid IN ARRAY v_matched_ids LOOP
      INSERT INTO public.inventory_movement_serials (company_id, movement_id, company_product_id, serial_id)
      VALUES (p_company_id, v_movement_id, p_company_product_id, v_sid);
    END LOOP;
  END IF;

  v_payload := pg_catalog.jsonb_build_object(
    'balanceId', v_bal.id,
    'movementId', v_movement_id,
    'movementType', 'damage_writeoff',
    'quantity', v_qty,
    'writeoffExpenseInr', v_basis_removed,
    'damagedQtyAfter', v_dmg_after,
    'damagedBasisAfterInr', v_dmg_basis_after,
    'cumulativeWriteoffAfterInr', v_raw_cum_writeoff::numeric(16, 2),
    'alreadyApplied', false
  );

  IF p_submission_token IS NOT NULL THEN
    PERFORM private.record_inventory_idempotency(
      p_company_id, p_submission_token, 'damage_writeoff', v_actor, v_fingerprint, v_movement_id, v_payload
    );
  END IF;

  RETURN v_payload;
END;
$$;

ALTER FUNCTION public.write_off_damaged_inventory_atomic(uuid, uuid, uuid, numeric, text, text, text[], text, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.write_off_damaged_inventory_atomic(uuid, uuid, uuid, numeric, text, text, text[], text, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.write_off_damaged_inventory_atomic(uuid, uuid, uuid, numeric, text, text, text[], text, uuid, uuid) TO authenticated;
