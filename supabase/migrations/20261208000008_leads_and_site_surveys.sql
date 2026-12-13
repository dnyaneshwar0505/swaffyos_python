-- ============================================================================
-- Migration 0008: Leads, Lead Activities, Site Surveys & Survey Attachments
--
-- Security & Tenant Isolation Model:
--   - Every table includes company_id NOT NULL referencing public.companies(id)
--   - Composite foreign keys (company_id, lead_id) and (company_id, survey_id)
--     prevent cross-tenant parent/child linking at the relational layer.
--   - All tables enable Row Level Security with REVOKE ALL from anon & PUBLIC.
--   - Role-scoped private SECURITY DEFINER helpers align strictly with the
--     centralized application permission model:
--       owner, company_admin, sales_manager, sales_executive, surveyor,
--       project_manager, operations.
--   - Cross-company user assignments (assigned_to, surveyor_user_id) and
--     cross-company membership probing are blocked at the database layer.
--   - surveys:approve is enforced in both RLS and private.guard_site_survey_write().
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Core Domain Tables
-- ----------------------------------------------------------------------------

-- A. public.leads
CREATE TABLE IF NOT EXISTS public.leads (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  customer_name text NOT NULL,
  phone text NOT NULL,
  email text,
  city text,
  state text,
  address text,
  customer_type text NOT NULL DEFAULT 'homeowner',
  requirement_type text NOT NULL DEFAULT 'residential',
  monthly_bill_inr numeric(12, 2),
  monthly_consumption_kwh numeric(12, 2),
  expected_capacity_kw numeric(10, 2),
  commercial_business_name text,
  gst_number text,
  roof_ownership text,
  lead_source text NOT NULL DEFAULT 'manual',
  status text NOT NULL DEFAULT 'new',
  assigned_to uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  follow_up_at timestamptz,
  notes text,
  lost_reason text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT leads_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT leads_customer_name_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(customer_name)) BETWEEN 2 AND 120),
  CONSTRAINT leads_phone_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(phone)) BETWEEN 7 AND 20),
  CONSTRAINT leads_email_format_chk
    CHECK (
      email IS NULL
      OR (pg_catalog.char_length(email) <= 320 AND pg_catalog.strpos(email, '@') > 1)
    ),
  CONSTRAINT leads_city_length_chk
    CHECK (city IS NULL OR pg_catalog.char_length(pg_catalog.btrim(city)) BETWEEN 1 AND 80),
  CONSTRAINT leads_state_length_chk
    CHECK (state IS NULL OR pg_catalog.char_length(pg_catalog.btrim(state)) BETWEEN 1 AND 80),
  CONSTRAINT leads_address_length_chk
    CHECK (address IS NULL OR pg_catalog.char_length(pg_catalog.btrim(address)) BETWEEN 1 AND 300),
  CONSTRAINT leads_customer_type_chk
    CHECK (
      customer_type IN (
        'homeowner',
        'housing_society',
        'business',
        'industrial',
        'institution',
        'other'
      )
    ),
  CONSTRAINT leads_requirement_type_chk
    CHECK (requirement_type IN ('residential', 'commercial')),
  CONSTRAINT leads_monthly_bill_non_neg_chk
    CHECK (monthly_bill_inr IS NULL OR monthly_bill_inr >= 0),
  CONSTRAINT leads_monthly_kwh_non_neg_chk
    CHECK (monthly_consumption_kwh IS NULL OR monthly_consumption_kwh >= 0),
  CONSTRAINT leads_expected_capacity_pos_chk
    CHECK (expected_capacity_kw IS NULL OR expected_capacity_kw > 0),
  CONSTRAINT leads_commercial_name_length_chk
    CHECK (
      commercial_business_name IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(commercial_business_name)) BETWEEN 1 AND 120
    ),
  CONSTRAINT leads_gst_length_chk
    CHECK (gst_number IS NULL OR pg_catalog.char_length(pg_catalog.btrim(gst_number)) BETWEEN 1 AND 20),
  CONSTRAINT leads_roof_ownership_chk
    CHECK (roof_ownership IS NULL OR roof_ownership IN ('owned', 'rented', 'shared')),
  CONSTRAINT leads_source_chk
    CHECK (
      lead_source IN (
        'website',
        'referral',
        'walk_in',
        'phone_inquiry',
        'social_media',
        'partner',
        'advertisement',
        'manual',
        'other'
      )
    ),
  CONSTRAINT leads_status_chk
    CHECK (
      status IN (
        'new',
        'contacted',
        'qualified',
        'survey_scheduled',
        'survey_completed',
        'quoted',
        'won',
        'lost'
      )
    ),
  CONSTRAINT leads_notes_length_chk
    CHECK (
      notes IS NULL
      OR (pg_catalog.char_length(pg_catalog.btrim(notes)) >= 1 AND pg_catalog.char_length(notes) <= 4000)
    ),
  CONSTRAINT leads_lost_reason_length_chk
    CHECK (lost_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(lost_reason)) BETWEEN 1 AND 300)
);

CREATE INDEX IF NOT EXISTS leads_company_created_idx
  ON public.leads (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS leads_company_status_idx
  ON public.leads (company_id, status);

CREATE INDEX IF NOT EXISTS leads_company_assigned_idx
  ON public.leads (company_id, assigned_to);

CREATE INDEX IF NOT EXISTS leads_company_followup_idx
  ON public.leads (company_id, follow_up_at)
  WHERE follow_up_at IS NOT NULL;

DROP TRIGGER IF EXISTS trg_leads_updated_at ON public.leads;
CREATE TRIGGER trg_leads_updated_at
  BEFORE UPDATE ON public.leads
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- B. public.lead_activities (append-only timeline per lead)
CREATE TABLE IF NOT EXISTS public.lead_activities (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  lead_id uuid NOT NULL,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  activity_type text NOT NULL,
  summary text NOT NULL,
  details text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT lead_activities_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT lead_activities_type_chk
    CHECK (
      activity_type IN (
        'lead_created',
        'status_changed',
        'note_added',
        'follow_up_scheduled',
        'assigned',
        'survey_scheduled',
        'survey_updated',
        'survey_completed',
        'lead_updated'
      )
    ),
  CONSTRAINT lead_activities_summary_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(summary)) BETWEEN 1 AND 240),
  CONSTRAINT lead_activities_details_length_chk
    CHECK (
      details IS NULL
      OR (pg_catalog.char_length(pg_catalog.btrim(details)) >= 1 AND pg_catalog.char_length(details) <= 2000)
    ),
  CONSTRAINT lead_activities_metadata_obj_chk
    CHECK (pg_catalog.jsonb_typeof(metadata) = 'object')
);

CREATE INDEX IF NOT EXISTS lead_activities_company_lead_created_idx
  ON public.lead_activities (company_id, lead_id, created_at DESC);

-- C. public.site_surveys
CREATE TABLE IF NOT EXISTS public.site_surveys (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  lead_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'scheduled',
  scheduled_for timestamptz,
  completed_at timestamptz,
  surveyor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  site_address text NOT NULL,
  roof_type text,
  available_roof_area_sqft numeric(10, 2),
  shading_assessment text,
  electricity_connection_type text,
  discom_name text,
  sanctioned_load_kw numeric(10, 2),
  recommended_capacity_kw numeric(10, 2),
  survey_notes text,
  completion_checklist jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT site_surveys_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT site_surveys_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT site_surveys_status_chk
    CHECK (status IN ('scheduled', 'in_progress', 'completed', 'approved', 'cancelled')),
  CONSTRAINT site_surveys_address_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(site_address)) BETWEEN 3 AND 300),
  CONSTRAINT site_surveys_roof_type_chk
    CHECK (
      roof_type IS NULL
      OR roof_type IN ('rcc_flat', 'tin_shed', 'sloped_tile', 'ground_mount', 'carport', 'other')
    ),
  CONSTRAINT site_surveys_roof_area_non_neg_chk
    CHECK (available_roof_area_sqft IS NULL OR available_roof_area_sqft >= 0),
  CONSTRAINT site_surveys_shading_chk
    CHECK (
      shading_assessment IS NULL
      OR shading_assessment IN ('none', 'partial', 'heavy', 'unknown')
    ),
  CONSTRAINT site_surveys_connection_type_chk
    CHECK (
      electricity_connection_type IS NULL
      OR electricity_connection_type IN (
        'single_phase',
        'three_phase',
        'lt_commercial',
        'ht_industrial',
        'off_grid',
        'unknown'
      )
    ),
  CONSTRAINT site_surveys_discom_length_chk
    CHECK (discom_name IS NULL OR pg_catalog.char_length(pg_catalog.btrim(discom_name)) BETWEEN 1 AND 120),
  CONSTRAINT site_surveys_sanctioned_load_non_neg_chk
    CHECK (sanctioned_load_kw IS NULL OR sanctioned_load_kw >= 0),
  CONSTRAINT site_surveys_recommended_cap_pos_chk
    CHECK (recommended_capacity_kw IS NULL OR recommended_capacity_kw > 0),
  CONSTRAINT site_surveys_notes_length_chk
    CHECK (
      survey_notes IS NULL
      OR (pg_catalog.char_length(pg_catalog.btrim(survey_notes)) >= 1 AND pg_catalog.char_length(survey_notes) <= 4000)
    ),
  CONSTRAINT site_surveys_checklist_obj_chk
    CHECK (pg_catalog.jsonb_typeof(completion_checklist) = 'object')
);

CREATE INDEX IF NOT EXISTS site_surveys_company_status_idx
  ON public.site_surveys (company_id, status);

CREATE INDEX IF NOT EXISTS site_surveys_company_scheduled_idx
  ON public.site_surveys (company_id, scheduled_for)
  WHERE scheduled_for IS NOT NULL;

CREATE INDEX IF NOT EXISTS site_surveys_company_lead_idx
  ON public.site_surveys (company_id, lead_id, created_at DESC);

CREATE INDEX IF NOT EXISTS site_surveys_company_surveyor_idx
  ON public.site_surveys (company_id, surveyor_user_id);

DROP TRIGGER IF EXISTS trg_site_surveys_updated_at ON public.site_surveys;
CREATE TRIGGER trg_site_surveys_updated_at
  BEFORE UPDATE ON public.site_surveys
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- D. public.site_survey_attachments (site photos & document references)
CREATE TABLE IF NOT EXISTS public.site_survey_attachments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  survey_id uuid NOT NULL,
  lead_id uuid NOT NULL,
  attachment_kind text NOT NULL DEFAULT 'site_photo',
  title text NOT NULL,
  file_url text NOT NULL,
  notes text,
  uploaded_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT site_survey_attachments_company_survey_fkey
    FOREIGN KEY (company_id, survey_id)
    REFERENCES public.site_surveys(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT site_survey_attachments_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT site_survey_attachments_kind_chk
    CHECK (
      attachment_kind IN ('site_photo', 'electricity_bill', 'roof_layout', 'document', 'other')
    ),
  CONSTRAINT site_survey_attachments_title_length_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(title)) BETWEEN 1 AND 120),
  CONSTRAINT site_survey_attachments_url_valid_chk
    CHECK (private.is_valid_media_url(file_url)),
  CONSTRAINT site_survey_attachments_notes_length_chk
    CHECK (notes IS NULL OR pg_catalog.char_length(pg_catalog.btrim(notes)) BETWEEN 1 AND 300)
);

CREATE INDEX IF NOT EXISTS site_survey_attachments_company_survey_idx
  ON public.site_survey_attachments (company_id, survey_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 2. Private Role & Tenant Guard Helpers (SECURITY DEFINER, SET search_path = '')
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.has_active_company_role(
  _company_id uuid,
  _allowed_roles text[]
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = _company_id
        AND cm.user_id = auth.uid()
        AND cm.status = 'active'
        AND cm.role = ANY(_allowed_roles)
    );
$$;

ALTER FUNCTION private.has_active_company_role(uuid, text[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.has_active_company_role(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.has_active_company_role(uuid, text[]) TO authenticated;

-- Restricts authenticated callers from probing membership status in companies
-- they do not belong to, while preserving internal SECURITY DEFINER/postgres calls.
CREATE OR REPLACE FUNCTION private.is_active_member_of_company(
  _company_id uuid,
  _user_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT _company_id IS NOT NULL
    AND _user_id IS NOT NULL
    AND (
      auth.uid() IS NULL
      OR EXISTS (
        SELECT 1
        FROM public.company_memberships caller_cm
        WHERE caller_cm.company_id = _company_id
          AND caller_cm.user_id = auth.uid()
          AND caller_cm.status = 'active'
      )
    )
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = _company_id
        AND cm.user_id = _user_id
        AND cm.status = 'active'
    );
$$;

ALTER FUNCTION private.is_active_member_of_company(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.is_active_member_of_company(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.is_active_member_of_company(uuid, uuid) TO authenticated;

-- Internal helper for leads_select_scoped without triggering site_surveys RLS recursion.
-- Grants read-only lead visibility for survey-scoped roles:
--   - surveyor: leads linked to surveys assigned to or created by auth.uid()
--   - project_manager / operations: leads linked to any survey in the same company
CREATE OR REPLACE FUNCTION private.can_read_lead_via_survey(
  _company_id uuid,
  _lead_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      JOIN public.site_surveys s
        ON s.company_id = cm.company_id
       AND s.lead_id = _lead_id
      WHERE cm.company_id = _company_id
        AND cm.user_id = auth.uid()
        AND cm.status = 'active'
        AND (
          cm.role IN ('project_manager', 'operations')
          OR (
            cm.role = 'surveyor'
            AND (s.surveyor_user_id = auth.uid() OR s.created_by = auth.uid())
          )
        )
    );
$$;

ALTER FUNCTION private.can_read_lead_via_survey(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.can_read_lead_via_survey(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_read_lead_via_survey(uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.can_access_lead(
  _company_id uuid,
  _lead_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.leads l
      JOIN public.company_memberships cm
        ON cm.company_id = l.company_id
       AND cm.user_id = auth.uid()
       AND cm.status = 'active'
      WHERE l.company_id = _company_id
        AND l.id = _lead_id
        AND (
          cm.role IN ('owner', 'company_admin', 'sales_manager')
          OR (
            cm.role IN ('sales_executive', 'surveyor')
            AND (l.assigned_to = auth.uid() OR l.created_by = auth.uid())
          )
          OR (
            cm.role = 'surveyor'
            AND EXISTS (
              SELECT 1
              FROM public.site_surveys s
              WHERE s.company_id = l.company_id
                AND s.lead_id = l.id
                AND (s.surveyor_user_id = auth.uid() OR s.created_by = auth.uid())
            )
          )
          OR (
            cm.role IN ('project_manager', 'operations')
            AND EXISTS (
              SELECT 1
              FROM public.site_surveys s
              WHERE s.company_id = l.company_id
                AND s.lead_id = l.id
            )
          )
        )
    );
$$;

ALTER FUNCTION private.can_access_lead(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.can_access_lead(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_access_lead(uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.can_access_survey(
  _company_id uuid,
  _survey_id uuid
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.site_surveys s
      JOIN public.leads l
        ON l.company_id = s.company_id
       AND l.id = s.lead_id
      JOIN public.company_memberships cm
        ON cm.company_id = s.company_id
       AND cm.user_id = auth.uid()
       AND cm.status = 'active'
      WHERE s.company_id = _company_id
        AND s.id = _survey_id
        AND (
          cm.role IN ('owner', 'company_admin', 'sales_manager', 'operations', 'project_manager')
          OR (
            cm.role = 'sales_executive'
            AND (l.assigned_to = auth.uid() OR l.created_by = auth.uid())
          )
          OR (
            cm.role = 'surveyor'
            AND (
              s.surveyor_user_id = auth.uid()
              OR s.created_by = auth.uid()
              OR l.assigned_to = auth.uid()
              OR l.created_by = auth.uid()
            )
          )
        )
    );
$$;

ALTER FUNCTION private.can_access_survey(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.can_access_survey(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_access_survey(uuid, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 3. Integrity Guard Triggers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_lead_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Lead company_id cannot be changed.';
    END IF;

    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Lead created_by cannot be changed.';
    END IF;

    IF auth.uid() IS NOT NULL
       AND NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
       AND NOT private.has_active_company_role(
         NEW.company_id,
         ARRAY['owner', 'company_admin', 'sales_manager']
       ) THEN
      RAISE EXCEPTION 'Only managers or admins can reassign leads to another team member.';
    END IF;
  END IF;

  IF NEW.assigned_to IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.assigned_to) THEN
    RAISE EXCEPTION 'Assigned user must be an active member of the same company.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_lead_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_lead_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_leads_guard_write ON public.leads;
CREATE TRIGGER trg_leads_guard_write
  BEFORE INSERT OR UPDATE ON public.leads
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_lead_write();

CREATE OR REPLACE FUNCTION private.guard_site_survey_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.lead_id IS DISTINCT FROM OLD.lead_id THEN
      RAISE EXCEPTION 'Site survey company_id and lead_id cannot be changed.';
    END IF;

    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Site survey created_by cannot be changed.';
    END IF;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF (TG_OP = 'INSERT' AND NEW.status = 'approved')
       OR (TG_OP = 'UPDATE' AND NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved') THEN
      IF NOT private.has_active_company_role(
        NEW.company_id,
        ARRAY['owner', 'company_admin', 'project_manager']
      ) THEN
        RAISE EXCEPTION 'Only owners, company admins, or project managers can approve site surveys.';
      END IF;
    END IF;
  END IF;

  IF NEW.surveyor_user_id IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.surveyor_user_id) THEN
    RAISE EXCEPTION 'Assigned surveyor must be an active member of the same company.';
  END IF;

  IF NEW.status IN ('completed', 'approved') THEN
    IF NEW.completed_at IS NULL THEN
      NEW.completed_at := pg_catalog.now();
    END IF;
  ELSE
    NEW.completed_at := NULL;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_site_survey_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_site_survey_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_site_surveys_guard_write ON public.site_surveys;
CREATE TRIGGER trg_site_surveys_guard_write
  BEFORE INSERT OR UPDATE ON public.site_surveys
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_site_survey_write();

CREATE OR REPLACE FUNCTION private.guard_site_survey_attachment_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_survey_lead_id uuid;
BEGIN
  SELECT s.lead_id
  INTO v_survey_lead_id
  FROM public.site_surveys s
  WHERE s.company_id = NEW.company_id
    AND s.id = NEW.survey_id;

  IF NOT FOUND OR v_survey_lead_id IS DISTINCT FROM NEW.lead_id THEN
    RAISE EXCEPTION 'Survey attachment must reference a survey belonging to the same company and lead.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_site_survey_attachment_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_site_survey_attachment_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_site_survey_attachments_guard_write ON public.site_survey_attachments;
CREATE TRIGGER trg_site_survey_attachments_guard_write
  BEFORE INSERT OR UPDATE ON public.site_survey_attachments
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_site_survey_attachment_write();

-- ----------------------------------------------------------------------------
-- 4. Enable RLS & Least-Privilege Grants
-- ----------------------------------------------------------------------------
ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.lead_activities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.site_surveys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.site_survey_attachments ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.leads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.lead_activities FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.site_surveys FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.site_survey_attachments FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.leads TO authenticated;
GRANT SELECT, INSERT ON public.lead_activities TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.site_surveys TO authenticated;
GRANT SELECT, INSERT, DELETE ON public.site_survey_attachments TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. RLS Policies (Tenant Isolation + Strict Role Matrix Alignment)
-- ----------------------------------------------------------------------------

-- LEADS
CREATE POLICY leads_select_scoped
  ON public.leads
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
        AND (assigned_to = auth.uid() OR created_by = auth.uid())
      )
      OR private.can_read_lead_via_survey(company_id, id)
    )
  );

CREATE POLICY leads_insert_scoped
  ON public.leads
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager']
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND (assigned_to IS NULL OR assigned_to = auth.uid())
      )
    )
    AND (
      assigned_to IS NULL
      OR private.is_active_member_of_company(company_id, assigned_to)
    )
  );

CREATE POLICY leads_update_scoped
  ON public.leads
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
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND (assigned_to = auth.uid() OR created_by = auth.uid())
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
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND (assigned_to = auth.uid() OR created_by = auth.uid())
      )
    )
    AND (
      assigned_to IS NULL
      OR private.is_active_member_of_company(company_id, assigned_to)
    )
  );

CREATE POLICY leads_delete_admin_only
  ON public.leads
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- LEAD ACTIVITIES (append-only; visible & insertable by authorized lead/survey participants)
CREATE POLICY lead_activities_select_scoped
  ON public.lead_activities
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_lead(company_id, lead_id)
  );

CREATE POLICY lead_activities_insert_scoped
  ON public.lead_activities
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND actor_user_id = auth.uid()
    AND private.can_access_lead(company_id, lead_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive', 'surveyor', 'project_manager']
    )
  );

-- SITE SURVEYS
-- Permissions alignment:
--   - owner, company_admin: read_all, submit, approve
--   - sales_manager, operations: read_all only
--   - sales_executive: read_assigned only
--   - surveyor: read_assigned, submit (non-approved; assigned/created surveys)
--   - project_manager: read_assigned, approve (manage & approve company surveys)
CREATE POLICY site_surveys_select_scoped
  ON public.site_surveys
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'sales_manager', 'operations', 'project_manager']
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['sales_executive'])
        AND private.can_access_lead(company_id, lead_id)
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['surveyor'])
        AND (
          surveyor_user_id = auth.uid()
          OR created_by = auth.uid()
          OR private.can_access_lead(company_id, lead_id)
        )
      )
    )
  );

CREATE POLICY site_surveys_insert_scoped
  ON public.site_surveys
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND created_by = auth.uid()
    AND (
      (
        private.has_active_company_role(
          company_id,
          ARRAY['owner', 'company_admin']
        )
        AND private.can_access_lead(company_id, lead_id)
        AND (
          surveyor_user_id IS NULL
          OR private.is_active_member_of_company(company_id, surveyor_user_id)
        )
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['surveyor'])
        AND status <> 'approved'
        AND private.can_access_lead(company_id, lead_id)
        AND (surveyor_user_id IS NULL OR surveyor_user_id = auth.uid())
      )
    )
  );

CREATE POLICY site_surveys_update_scoped
  ON public.site_surveys
  FOR UPDATE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND (
      private.has_active_company_role(
        company_id,
        ARRAY['owner', 'company_admin', 'project_manager']
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['surveyor'])
        AND (surveyor_user_id = auth.uid() OR created_by = auth.uid())
      )
    )
  )
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND (
      (
        private.has_active_company_role(
          company_id,
          ARRAY['owner', 'company_admin', 'project_manager']
        )
        AND (
          surveyor_user_id IS NULL
          OR private.is_active_member_of_company(company_id, surveyor_user_id)
        )
      )
      OR (
        private.has_active_company_role(company_id, ARRAY['surveyor'])
        AND status <> 'approved'
        AND (surveyor_user_id IS NULL OR surveyor_user_id = auth.uid())
      )
    )
  );

CREATE POLICY site_surveys_delete_admin_only
  ON public.site_surveys
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.is_company_admin(company_id)
  );

-- SITE SURVEY ATTACHMENTS
-- Aligned strictly with surveys:submit / surveys:approve roles:
--   owner, company_admin, surveyor, project_manager
CREATE POLICY site_survey_attachments_select_scoped
  ON public.site_survey_attachments
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_survey(company_id, survey_id)
  );

CREATE POLICY site_survey_attachments_insert_scoped
  ON public.site_survey_attachments
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() IS NOT NULL
    AND uploaded_by = auth.uid()
    AND private.can_access_survey(company_id, survey_id)
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'surveyor', 'project_manager']
    )
  );

CREATE POLICY site_survey_attachments_delete_scoped
  ON public.site_survey_attachments
  FOR DELETE
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_survey(company_id, survey_id)
    AND (
      private.is_company_admin(company_id)
      OR (
        uploaded_by = auth.uid()
        AND private.has_active_company_role(
          company_id,
          ARRAY['owner', 'company_admin', 'surveyor', 'project_manager']
        )
      )
    )
  );
