-- ============================================================================
-- Migration 0010: Solar Product Catalogue, Company Pricing & Supplier Foundation
--
-- Security & Tenant Isolation Model:
--   - public.shared_products: centrally managed equipment catalogue; read-only
--     for authenticated active company members; zero write grants for anon or
--     authenticated sessions.
--   - public.suppliers: strictly company-isolated supplier directory with
--     composite unique (company_id, id), restricted to owner, company_admin,
--     operations, and finance (read-only for finance).
--   - public.company_products: tenant-owned product catalogue and customer-
--     facing pricing/specs with composite FKs to shared_products (optional)
--     and suppliers (same-company composite FK), plus active-SKU uniqueness
--     per company.
--   - public.company_product_costs: financially confidential 1-to-1 cost table
--     (purchase_cost_inr, internal_pricing_notes) keyed on (company_id,
--     company_product_id) with RLS restricted strictly to owner,
--     company_admin, operations, and finance so non-financial roles cannot
--     query purchase costs or margins even at the PostgreSQL layer.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Shared System Product Catalogue (Read-Only to Tenants)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.shared_products (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  catalog_code text NOT NULL,
  name text NOT NULL,
  category text NOT NULL,
  product_type text NOT NULL DEFAULT 'equipment',
  brand text,
  model_number text,
  description text,
  unit_of_measure text NOT NULL DEFAULT 'piece',
  segment_compatibility text NOT NULL DEFAULT 'both',
  image_url text,
  specifications jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT shared_products_catalog_code_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(catalog_code)) BETWEEN 2 AND 60),
  CONSTRAINT shared_products_name_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 2 AND 160),
  CONSTRAINT shared_products_category_chk
    CHECK (
      category IN (
        'solar_panel',
        'on_grid_inverter',
        'hybrid_inverter',
        'off_grid_inverter',
        'battery',
        'mounting_structure',
        'dc_cable',
        'ac_cable',
        'dcdb',
        'acdb',
        'earthing',
        'lightning_protection',
        'solar_accessory',
        'installation_material'
      )
    ),
  CONSTRAINT shared_products_type_chk
    CHECK (
      product_type IN (
        'equipment',
        'electrical_component',
        'accessory',
        'consumable',
        'service_package'
      )
    ),
  CONSTRAINT shared_products_brand_length_chk
    CHECK (
      brand IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(brand)) BETWEEN 1 AND 100
    ),
  CONSTRAINT shared_products_model_length_chk
    CHECK (
      model_number IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(model_number)) BETWEEN 1 AND 100
    ),
  CONSTRAINT shared_products_description_length_chk
    CHECK (
      description IS NULL
      OR pg_catalog.char_length(description) <= 2000
    ),
  CONSTRAINT shared_products_unit_chk
    CHECK (
      unit_of_measure IN (
        'piece',
        'panel',
        'unit',
        'set',
        'meter',
        'coil',
        'kit',
        'watt',
        'kw',
        'lot'
      )
    ),
  CONSTRAINT shared_products_segment_chk
    CHECK (segment_compatibility IN ('residential', 'commercial', 'both')),
  CONSTRAINT shared_products_image_url_valid_chk
    CHECK (
      image_url IS NULL
      OR private.is_valid_media_url(image_url)
    ),
  CONSTRAINT shared_products_specs_obj_chk
    CHECK (pg_catalog.jsonb_typeof(specifications) = 'object')
);

CREATE UNIQUE INDEX IF NOT EXISTS shared_products_catalog_code_unique_idx
  ON public.shared_products (pg_catalog.lower(pg_catalog.btrim(catalog_code)));

CREATE INDEX IF NOT EXISTS shared_products_category_active_idx
  ON public.shared_products (category, is_active);

DROP TRIGGER IF EXISTS trg_shared_products_updated_at ON public.shared_products;
CREATE TRIGGER trg_shared_products_updated_at
  BEFORE UPDATE ON public.shared_products
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 2. Company-Private Suppliers Directory
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.suppliers (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  supplier_name text NOT NULL,
  contact_person text,
  phone text,
  email text,
  address text,
  gstin text,
  notes text,
  is_archived boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT suppliers_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT suppliers_name_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(supplier_name)) BETWEEN 2 AND 160),
  CONSTRAINT suppliers_contact_length_chk
    CHECK (
      contact_person IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(contact_person)) BETWEEN 1 AND 120
    ),
  CONSTRAINT suppliers_phone_length_chk
    CHECK (
      phone IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(phone)) BETWEEN 7 AND 20
    ),
  CONSTRAINT suppliers_email_format_chk
    CHECK (
      email IS NULL
      OR (pg_catalog.char_length(email) <= 320 AND pg_catalog.strpos(email, '@') > 1)
    ),
  CONSTRAINT suppliers_address_length_chk
    CHECK (
      address IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(address)) BETWEEN 1 AND 400
    ),
  CONSTRAINT suppliers_gstin_length_chk
    CHECK (
      gstin IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(gstin)) BETWEEN 10 AND 20
    ),
  CONSTRAINT suppliers_notes_length_chk
    CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 2000)
);

CREATE UNIQUE INDEX IF NOT EXISTS suppliers_company_active_name_unique_idx
  ON public.suppliers (company_id, pg_catalog.lower(pg_catalog.btrim(supplier_name)))
  WHERE NOT is_archived;

CREATE INDEX IF NOT EXISTS suppliers_company_archived_idx
  ON public.suppliers (company_id, is_archived, created_at DESC);

DROP TRIGGER IF EXISTS trg_suppliers_updated_at ON public.suppliers;
CREATE TRIGGER trg_suppliers_updated_at
  BEFORE UPDATE ON public.suppliers
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. Company Product Catalogue & Customer-Facing Pricing
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_products (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  shared_product_id uuid REFERENCES public.shared_products(id) ON DELETE SET NULL,
  preferred_supplier_id uuid,
  name text NOT NULL,
  sku text,
  category text NOT NULL,
  product_type text NOT NULL DEFAULT 'equipment',
  brand text,
  model_number text,
  description text,
  unit_of_measure text NOT NULL DEFAULT 'piece',
  segment_compatibility text NOT NULL DEFAULT 'both',
  image_url text,
  specifications jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_available boolean NOT NULL DEFAULT true,
  is_archived boolean NOT NULL DEFAULT false,
  currency_code text NOT NULL DEFAULT 'INR',
  selling_price_inr numeric(14, 2) NOT NULL DEFAULT 0,
  gst_rate_pct numeric(5, 2) NOT NULL DEFAULT 18,
  default_discount_pct numeric(5, 2) NOT NULL DEFAULT 0,
  min_selling_price_inr numeric(14, 2),
  price_updated_at timestamptz,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_products_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT company_products_company_supplier_fkey
    FOREIGN KEY (company_id, preferred_supplier_id)
    REFERENCES public.suppliers(company_id, id)
    ON DELETE SET NULL (preferred_supplier_id),
  CONSTRAINT company_products_name_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(name)) BETWEEN 2 AND 160),
  CONSTRAINT company_products_sku_length_chk
    CHECK (
      sku IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(sku)) BETWEEN 2 AND 80
    ),
  CONSTRAINT company_products_category_chk
    CHECK (
      category IN (
        'solar_panel',
        'on_grid_inverter',
        'hybrid_inverter',
        'off_grid_inverter',
        'battery',
        'mounting_structure',
        'dc_cable',
        'ac_cable',
        'dcdb',
        'acdb',
        'earthing',
        'lightning_protection',
        'solar_accessory',
        'installation_material'
      )
    ),
  CONSTRAINT company_products_type_chk
    CHECK (
      product_type IN (
        'equipment',
        'electrical_component',
        'accessory',
        'consumable',
        'service_package'
      )
    ),
  CONSTRAINT company_products_brand_length_chk
    CHECK (
      brand IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(brand)) BETWEEN 1 AND 100
    ),
  CONSTRAINT company_products_model_length_chk
    CHECK (
      model_number IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(model_number)) BETWEEN 1 AND 100
    ),
  CONSTRAINT company_products_description_length_chk
    CHECK (
      description IS NULL
      OR pg_catalog.char_length(description) <= 2000
    ),
  CONSTRAINT company_products_unit_chk
    CHECK (
      unit_of_measure IN (
        'piece',
        'panel',
        'unit',
        'set',
        'meter',
        'coil',
        'kit',
        'watt',
        'kw',
        'lot'
      )
    ),
  CONSTRAINT company_products_segment_chk
    CHECK (segment_compatibility IN ('residential', 'commercial', 'both')),
  CONSTRAINT company_products_image_url_valid_chk
    CHECK (
      image_url IS NULL
      OR private.is_valid_media_url(image_url)
    ),
  CONSTRAINT company_products_specs_obj_chk
    CHECK (pg_catalog.jsonb_typeof(specifications) = 'object'),
  CONSTRAINT company_products_currency_chk
    CHECK (currency_code IN ('INR')),
  CONSTRAINT company_products_selling_price_non_neg_chk
    CHECK (selling_price_inr >= 0),
  CONSTRAINT company_products_gst_rate_range_chk
    CHECK (gst_rate_pct >= 0 AND gst_rate_pct <= 28),
  CONSTRAINT company_products_discount_range_chk
    CHECK (default_discount_pct >= 0 AND default_discount_pct <= 100),
  CONSTRAINT company_products_min_selling_price_chk
    CHECK (
      min_selling_price_inr IS NULL
      OR (
        min_selling_price_inr >= 0
        AND min_selling_price_inr <= selling_price_inr
        AND pg_catalog.round(
          selling_price_inr * (1.0 - (default_discount_pct / 100.0)),
          2
        ) >= min_selling_price_inr
      )
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS company_products_company_active_sku_unique_idx
  ON public.company_products (company_id, pg_catalog.lower(pg_catalog.btrim(sku)))
  WHERE sku IS NOT NULL AND NOT is_archived;

CREATE INDEX IF NOT EXISTS company_products_company_cat_arch_idx
  ON public.company_products (company_id, is_archived, category, created_at DESC);

CREATE INDEX IF NOT EXISTS company_products_company_segment_idx
  ON public.company_products (company_id, segment_compatibility)
  WHERE NOT is_archived;

CREATE INDEX IF NOT EXISTS company_products_company_supplier_idx
  ON public.company_products (company_id, preferred_supplier_id)
  WHERE preferred_supplier_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS company_products_company_shared_idx
  ON public.company_products (company_id, shared_product_id)
  WHERE shared_product_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_company_products_updated_at ON public.company_products;
CREATE TRIGGER trg_company_products_updated_at
  BEFORE UPDATE ON public.company_products
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. Financially Confidential Product Costing Table (1-to-1)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_product_costs (
  company_product_id uuid PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  purchase_cost_inr numeric(14, 2) NOT NULL DEFAULT 0,
  internal_pricing_notes text,
  last_cost_updated_at timestamptz,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_product_costs_product_fkey
    FOREIGN KEY (company_id, company_product_id)
    REFERENCES public.company_products(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT company_product_costs_purchase_non_neg_chk
    CHECK (purchase_cost_inr >= 0),
  CONSTRAINT company_product_costs_notes_length_chk
    CHECK (
      internal_pricing_notes IS NULL
      OR pg_catalog.char_length(internal_pricing_notes) <= 2000
    )
);

CREATE INDEX IF NOT EXISTS company_product_costs_company_idx
  ON public.company_product_costs (company_id);

DROP TRIGGER IF EXISTS trg_company_product_costs_updated_at ON public.company_product_costs;
CREATE TRIGGER trg_company_product_costs_updated_at
  BEFORE UPDATE ON public.company_product_costs
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 5. Integrity & Authorization Trigger Guards (SECURITY DEFINER, SET search_path = '')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_supplier_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Supplier id cannot be changed.';
    END IF;

    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Supplier created_at cannot be changed.';
    END IF;

    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Supplier company_id cannot be changed.';
    END IF;

    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Supplier created_by cannot be changed.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_supplier_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_supplier_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_suppliers_guard_write ON public.suppliers;
CREATE TRIGGER trg_suppliers_guard_write
  BEFORE INSERT OR UPDATE ON public.suppliers
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_supplier_write();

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
      -- can update selling pricing fields only, not currency or catalogue specifications.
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
           OR NEW.is_archived IS DISTINCT FROM OLD.is_archived THEN
          RAISE EXCEPTION 'Only company admins or operations can edit catalogue specifications or archive status.';
        END IF;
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

DROP TRIGGER IF EXISTS trg_company_products_guard_write ON public.company_products;
CREATE TRIGGER trg_company_products_guard_write
  BEFORE INSERT OR UPDATE ON public.company_products
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_company_product_write();

CREATE OR REPLACE FUNCTION private.guard_company_product_cost_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
      NEW.last_cost_updated_at := pg_catalog.now();
    ELSE
      NEW.last_cost_updated_at := COALESCE(NEW.last_cost_updated_at, pg_catalog.now());
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Product cost created_at cannot be changed.';
    END IF;

    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.company_product_id IS DISTINCT FROM OLD.company_product_id THEN
      RAISE EXCEPTION 'Product cost record ownership cannot be reassigned.';
    END IF;

    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;

    IF NEW.purchase_cost_inr IS DISTINCT FROM OLD.purchase_cost_inr
       OR NEW.internal_pricing_notes IS DISTINCT FROM OLD.internal_pricing_notes THEN
      NEW.last_cost_updated_at := pg_catalog.now();
    ELSIF auth.uid() IS NOT NULL THEN
      NEW.last_cost_updated_at := OLD.last_cost_updated_at;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_company_product_cost_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_company_product_cost_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_product_costs_guard_write ON public.company_product_costs;
CREATE TRIGGER trg_company_product_costs_guard_write
  BEFORE INSERT OR UPDATE ON public.company_product_costs
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_company_product_cost_write();

-- ----------------------------------------------------------------------------
-- 6. Enable RLS & Least-Privilege Table Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.shared_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_product_costs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.shared_products FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.suppliers FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.company_products FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.company_product_costs FROM PUBLIC, anon, authenticated;

-- Shared products: strict read-only SELECT for authenticated sessions
GRANT SELECT ON public.shared_products TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.suppliers TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_products TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_product_costs TO authenticated;

-- ----------------------------------------------------------------------------
-- 7. Row Level Security Policies
-- ----------------------------------------------------------------------------

-- A. SHARED PRODUCTS (Active products:read members read-only; excludes service, suspended & invited)
CREATE POLICY shared_products_select_active_members
  ON public.shared_products
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.user_id = auth.uid()
        AND cm.status = 'active'
        AND cm.role IN (
          'owner',
          'company_admin',
          'operations',
          'finance',
          'sales_manager',
          'sales_executive',
          'surveyor',
          'project_manager'
        )
    )
    AND (
      is_active = true
      OR EXISTS (
        SELECT 1
        FROM public.company_products cp
        WHERE cp.shared_product_id = shared_products.id
          AND private.has_active_company_role(
            cp.company_id,
            ARRAY[
              'owner',
              'company_admin',
              'operations',
              'finance',
              'sales_manager',
              'sales_executive',
              'surveyor',
              'project_manager'
            ]
          )
      )
    )
  );

-- B. SUPPLIERS (owner, company_admin, operations, finance view; owner/admin/operations write)
CREATE POLICY suppliers_select_scoped
  ON public.suppliers
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY suppliers_insert_scoped
  ON public.suppliers
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations']
    )
  );

CREATE POLICY suppliers_update_scoped
  ON public.suppliers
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

CREATE POLICY suppliers_delete_admin_only
  ON public.suppliers
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- C. COMPANY PRODUCTS
-- Read: products:read roles (excludes service role and suspended/invited users)
-- Insert: products:manage roles (owner, company_admin, operations)
-- Update: products:manage + products:manage_pricing (trigger blocks finance from catalog edits)
CREATE POLICY company_products_select_scoped
  ON public.company_products
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY[
        'owner',
        'company_admin',
        'operations',
        'finance',
        'sales_manager',
        'sales_executive',
        'surveyor',
        'project_manager'
      ]
    )
  );

CREATE POLICY company_products_insert_scoped
  ON public.company_products
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations']
    )
  );

CREATE POLICY company_products_update_scoped
  ON public.company_products
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY company_products_delete_admin_only
  ON public.company_products
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- D. COMPANY PRODUCT COSTS (Strict financial cost isolation: owner, company_admin, operations, finance ONLY)
CREATE POLICY company_product_costs_select_financial_only
  ON public.company_product_costs
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY company_product_costs_insert_financial_only
  ON public.company_product_costs
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY company_product_costs_update_financial_only
  ON public.company_product_costs
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'operations', 'finance']
    )
  );

CREATE POLICY company_product_costs_delete_admin_only
  ON public.company_product_costs
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- ----------------------------------------------------------------------------
-- 8. Atomic Transactional RPCs (SECURITY INVOKER, SET search_path = '')
--    Run strictly with the caller's privileges and full PostgreSQL RLS
--    enforcement so company_products and company_product_costs commit or
--    roll back together without weakening isolation or financial privacy.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_company_product_with_cost(
  p_company_id uuid,
  p_shared_product_id uuid,
  p_preferred_supplier_id uuid,
  p_name text,
  p_sku text,
  p_category text,
  p_product_type text,
  p_brand text,
  p_model_number text,
  p_description text,
  p_unit_of_measure text,
  p_segment_compatibility text,
  p_image_url text,
  p_specifications jsonb,
  p_is_available boolean,
  p_currency_code text,
  p_selling_price_inr numeric,
  p_gst_rate_pct numeric,
  p_default_discount_pct numeric,
  p_min_selling_price_inr numeric,
  p_write_cost boolean,
  p_purchase_cost_inr numeric,
  p_internal_pricing_notes text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_product_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  INSERT INTO public.company_products (
    company_id,
    shared_product_id,
    preferred_supplier_id,
    name,
    sku,
    category,
    product_type,
    brand,
    model_number,
    description,
    unit_of_measure,
    segment_compatibility,
    image_url,
    specifications,
    is_available,
    is_archived,
    currency_code,
    selling_price_inr,
    gst_rate_pct,
    default_discount_pct,
    min_selling_price_inr,
    created_by,
    updated_by
  )
  VALUES (
    p_company_id,
    p_shared_product_id,
    p_preferred_supplier_id,
    p_name,
    p_sku,
    p_category,
    p_product_type,
    p_brand,
    p_model_number,
    p_description,
    p_unit_of_measure,
    p_segment_compatibility,
    p_image_url,
    COALESCE(p_specifications, '{}'::jsonb),
    COALESCE(p_is_available, true),
    false,
    COALESCE(p_currency_code, 'INR'),
    p_selling_price_inr,
    p_gst_rate_pct,
    COALESCE(p_default_discount_pct, 0),
    p_min_selling_price_inr,
    auth.uid(),
    auth.uid()
  )
  RETURNING id INTO v_product_id;

  IF COALESCE(p_write_cost, false) THEN
    INSERT INTO public.company_product_costs (
      company_product_id,
      company_id,
      purchase_cost_inr,
      internal_pricing_notes,
      updated_by
    )
    VALUES (
      v_product_id,
      p_company_id,
      COALESCE(p_purchase_cost_inr, 0),
      p_internal_pricing_notes,
      auth.uid()
    );
  END IF;

  RETURN v_product_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_company_product_with_cost(
  uuid, uuid, uuid, text, text, text, text, text, text, text, text, text,
  text, jsonb, boolean, text, numeric, numeric, numeric, numeric, boolean,
  numeric, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.create_company_product_with_cost(
  uuid, uuid, uuid, text, text, text, text, text, text, text, text, text,
  text, jsonb, boolean, text, numeric, numeric, numeric, numeric, boolean,
  numeric, text
) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_company_product_with_cost(
  p_company_id uuid,
  p_product_id uuid,
  p_preferred_supplier_id uuid,
  p_name text,
  p_sku text,
  p_category text,
  p_product_type text,
  p_brand text,
  p_model_number text,
  p_description text,
  p_unit_of_measure text,
  p_segment_compatibility text,
  p_image_url text,
  p_specifications jsonb,
  p_is_available boolean,
  p_selling_price_inr numeric,
  p_gst_rate_pct numeric,
  p_default_discount_pct numeric,
  p_min_selling_price_inr numeric,
  p_write_cost boolean,
  p_purchase_cost_inr numeric,
  p_internal_pricing_notes text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_updated_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  UPDATE public.company_products
  SET preferred_supplier_id = p_preferred_supplier_id,
      name = p_name,
      sku = p_sku,
      category = p_category,
      product_type = p_product_type,
      brand = p_brand,
      model_number = p_model_number,
      description = p_description,
      unit_of_measure = p_unit_of_measure,
      segment_compatibility = p_segment_compatibility,
      image_url = p_image_url,
      specifications = COALESCE(p_specifications, '{}'::jsonb),
      is_available = COALESCE(p_is_available, true),
      selling_price_inr = p_selling_price_inr,
      gst_rate_pct = p_gst_rate_pct,
      default_discount_pct = COALESCE(p_default_discount_pct, 0),
      min_selling_price_inr = p_min_selling_price_inr,
      updated_by = auth.uid()
  WHERE company_id = p_company_id
    AND id = p_product_id
  RETURNING id INTO v_updated_id;

  IF v_updated_id IS NULL THEN
    RAISE EXCEPTION 'Product was not found in your active workspace or permission was denied.';
  END IF;

  IF COALESCE(p_write_cost, false) THEN
    INSERT INTO public.company_product_costs (
      company_product_id,
      company_id,
      purchase_cost_inr,
      internal_pricing_notes,
      updated_by
    )
    VALUES (
      v_updated_id,
      p_company_id,
      COALESCE(p_purchase_cost_inr, 0),
      p_internal_pricing_notes,
      auth.uid()
    )
    ON CONFLICT (company_product_id) DO UPDATE
    SET purchase_cost_inr = EXCLUDED.purchase_cost_inr,
        internal_pricing_notes = EXCLUDED.internal_pricing_notes,
        updated_by = auth.uid();
  END IF;

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.update_company_product_with_cost(
  uuid, uuid, uuid, text, text, text, text, text, text, text, text, text,
  text, jsonb, boolean, numeric, numeric, numeric, numeric, boolean,
  numeric, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.update_company_product_with_cost(
  uuid, uuid, uuid, text, text, text, text, text, text, text, text, text,
  text, jsonb, boolean, numeric, numeric, numeric, numeric, boolean,
  numeric, text
) TO authenticated;

CREATE OR REPLACE FUNCTION public.update_company_product_pricing_with_cost(
  p_company_id uuid,
  p_product_id uuid,
  p_selling_price_inr numeric,
  p_gst_rate_pct numeric,
  p_default_discount_pct numeric,
  p_min_selling_price_inr numeric,
  p_write_cost boolean,
  p_purchase_cost_inr numeric,
  p_internal_pricing_notes text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_updated_id uuid;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  UPDATE public.company_products
  SET selling_price_inr = p_selling_price_inr,
      gst_rate_pct = p_gst_rate_pct,
      default_discount_pct = COALESCE(p_default_discount_pct, 0),
      min_selling_price_inr = p_min_selling_price_inr,
      updated_by = auth.uid()
  WHERE company_id = p_company_id
    AND id = p_product_id
  RETURNING id INTO v_updated_id;

  IF v_updated_id IS NULL THEN
    RAISE EXCEPTION 'Product was not found in your active workspace or permission was denied.';
  END IF;

  IF COALESCE(p_write_cost, false) THEN
    INSERT INTO public.company_product_costs (
      company_product_id,
      company_id,
      purchase_cost_inr,
      internal_pricing_notes,
      updated_by
    )
    VALUES (
      v_updated_id,
      p_company_id,
      COALESCE(p_purchase_cost_inr, 0),
      p_internal_pricing_notes,
      auth.uid()
    )
    ON CONFLICT (company_product_id) DO UPDATE
    SET purchase_cost_inr = EXCLUDED.purchase_cost_inr,
        internal_pricing_notes = EXCLUDED.internal_pricing_notes,
        updated_by = auth.uid();
  END IF;

  RETURN v_updated_id;
END;
$$;

REVOKE ALL ON FUNCTION public.update_company_product_pricing_with_cost(
  uuid, uuid, numeric, numeric, numeric, numeric, boolean, numeric, text
) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.update_company_product_pricing_with_cost(
  uuid, uuid, numeric, numeric, numeric, numeric, boolean, numeric, text
) TO authenticated;
