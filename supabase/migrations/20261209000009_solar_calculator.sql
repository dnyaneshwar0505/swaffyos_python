-- ============================================================================
-- Migration 0009: Solar Calculator Persistence & Company Calculator Defaults
--
-- Security & Tenant Isolation Model:
--   - Adds nullable `calculator_defaults` JSONB column to `public.company_settings`
--     with object-type check and column-level UPDATE grant restricted via
--     existing `company_settings_update_admin` policy (owner & company_admin).
--   - Creates `public.solar_calculations` with `company_id NOT NULL` and
--     composite tenant foreign keys `(company_id, lead_id)` and
--     `(company_id, survey_id)` referencing `public.leads` and `public.site_surveys`.
--   - Enforces same-company + same-lead consistency between `lead_id` and
--     `survey_id` and blocks mutations to `company_id` and `created_by` in
--     `private.guard_solar_calculation_write()`.
--   - Enables RLS and scopes SELECT/INSERT/UPDATE/DELETE strictly to active
--     company members holding `calculator:use` permissions:
--       owner, company_admin, sales_manager, sales_executive, surveyor.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Company-Level Calculator Defaults on public.company_settings
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS calculator_defaults jsonb DEFAULT NULL;

ALTER TABLE public.company_settings
  DROP CONSTRAINT IF EXISTS company_settings_calculator_defaults_obj_chk,
  ADD CONSTRAINT company_settings_calculator_defaults_obj_chk
    CHECK (
      calculator_defaults IS NULL
      OR pg_catalog.jsonb_typeof(calculator_defaults) = 'object'
    );

-- Preserve least-privilege column grants from migration 0003:
-- Existing RLS policy `company_settings_update_admin` restricts updates to
-- active company owner and company_admin members only.
GRANT UPDATE (calculator_defaults) ON public.company_settings TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Saved Solar Calculations Table (public.solar_calculations)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.solar_calculations (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  lead_id uuid,
  survey_id uuid,
  segment text NOT NULL,
  title text,
  inputs jsonb NOT NULL,
  assumptions jsonb NOT NULL,
  outputs jsonb NOT NULL,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT solar_calculations_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT solar_calculations_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE SET NULL (lead_id),
  CONSTRAINT solar_calculations_company_survey_fkey
    FOREIGN KEY (company_id, survey_id)
    REFERENCES public.site_surveys(company_id, id)
    ON DELETE SET NULL (survey_id),
  CONSTRAINT solar_calculations_segment_chk
    CHECK (segment IN ('residential', 'commercial')),
  CONSTRAINT solar_calculations_title_length_chk
    CHECK (
      title IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 160
    ),
  CONSTRAINT solar_calculations_inputs_obj_chk
    CHECK (pg_catalog.jsonb_typeof(inputs) = 'object'),
  CONSTRAINT solar_calculations_assumptions_obj_chk
    CHECK (pg_catalog.jsonb_typeof(assumptions) = 'object'),
  CONSTRAINT solar_calculations_outputs_obj_chk
    CHECK (pg_catalog.jsonb_typeof(outputs) = 'object')
);

CREATE INDEX IF NOT EXISTS solar_calculations_company_created_idx
  ON public.solar_calculations (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS solar_calculations_company_lead_idx
  ON public.solar_calculations (company_id, lead_id, created_at DESC)
  WHERE lead_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS solar_calculations_company_survey_idx
  ON public.solar_calculations (company_id, survey_id, created_at DESC)
  WHERE survey_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS solar_calculations_company_creator_idx
  ON public.solar_calculations (company_id, created_by, created_at DESC);

CREATE INDEX IF NOT EXISTS solar_calculations_company_segment_idx
  ON public.solar_calculations (company_id, segment);

DROP TRIGGER IF EXISTS trg_solar_calculations_updated_at ON public.solar_calculations;
CREATE TRIGGER trg_solar_calculations_updated_at
  BEFORE UPDATE ON public.solar_calculations
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 3. Integrity Guard Trigger (SECURITY DEFINER, SET search_path = '')
--    - Blocks tampering with company_id or created_by on UPDATE.
--    - Ensures any linked survey belongs to the same company and matches lead_id.
--    - Auto-binds lead_id from survey when survey_id is supplied without lead_id.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_solar_calculation_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_survey_lead_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Solar calculation company_id cannot be changed.';
    END IF;

    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Solar calculation created_by cannot be changed.';
    END IF;
  END IF;

  IF NEW.survey_id IS NOT NULL THEN
    SELECT s.lead_id
    INTO v_survey_lead_id
    FROM public.site_surveys s
    WHERE s.company_id = NEW.company_id
      AND s.id = NEW.survey_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked site survey does not belong to this company.';
    END IF;

    IF NEW.lead_id IS NULL THEN
      IF TG_OP = 'UPDATE' AND OLD.lead_id IS NOT NULL AND NEW.survey_id IS NOT DISTINCT FROM OLD.survey_id THEN
        RAISE EXCEPTION 'Cannot clear lead_id while a linked site survey remains attached.';
      END IF;
      NEW.lead_id := v_survey_lead_id;
    ELSIF v_survey_lead_id IS DISTINCT FROM NEW.lead_id THEN
      RAISE EXCEPTION 'Linked site survey does not belong to the selected lead.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_solar_calculation_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_solar_calculation_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_solar_calculations_guard_write ON public.solar_calculations;
CREATE TRIGGER trg_solar_calculations_guard_write
  BEFORE INSERT OR UPDATE ON public.solar_calculations
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_solar_calculation_write();

-- ----------------------------------------------------------------------------
-- 4. Enable RLS & Least-Privilege Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.solar_calculations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.solar_calculations FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.solar_calculations TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. RLS Policies (Aligned with calculator:use permission matrix)
--    calculator:use roles:
--      owner, company_admin, sales_manager, sales_executive, surveyor
-- ----------------------------------------------------------------------------
CREATE POLICY solar_calculations_select_scoped
  ON public.solar_calculations
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(
          company_id,
          ARRAY['sales_executive', 'surveyor']
        )
        AND (
          created_by = auth.uid()
          OR (lead_id IS NOT NULL AND private.can_access_lead(company_id, lead_id))
          OR (survey_id IS NOT NULL AND private.can_access_survey(company_id, survey_id))
        )
      )
    )
  );

CREATE POLICY solar_calculations_insert_scoped
  ON public.solar_calculations
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive', 'surveyor']
    )
    AND (
      lead_id IS NULL
      OR private.can_access_lead(company_id, lead_id)
    )
    AND (
      survey_id IS NULL
      OR private.can_access_survey(company_id, survey_id)
    )
  );

CREATE POLICY solar_calculations_update_scoped
  ON public.solar_calculations
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(
          company_id,
          ARRAY['sales_executive', 'surveyor']
        )
        AND created_by = auth.uid()
      )
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(
          company_id,
          ARRAY['sales_executive', 'surveyor']
        )
        AND created_by = auth.uid()
      )
    )
    AND (
      lead_id IS NULL
      OR private.can_access_lead(company_id, lead_id)
    )
    AND (
      survey_id IS NULL
      OR private.can_access_survey(company_id, survey_id)
    )
  );

CREATE POLICY solar_calculations_delete_scoped
  ON public.solar_calculations
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.is_company_admin(company_id)
      OR (
        created_by = auth.uid()
        AND private.has_active_company_role(
          company_id,
          ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive', 'surveyor']
        )
      )
    )
  );
