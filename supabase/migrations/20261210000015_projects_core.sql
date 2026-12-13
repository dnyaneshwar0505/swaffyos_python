-- ============================================================================
-- Migration 0015: Milestone 2 — Solar Projects Core, EPC Execution Stages,
--                 Team Assignments, Stage Audit History & Atomic Conversion
--
-- Scope:
--   - `public.company_project_counters`: Concurrency-safe PRJ-YYYY-0001 numbering
--   - `public.company_project_stage_templates`: Optional per-company EPC stages
--   - `public.projects`: Tenant-isolated project header linked 1:1 to source
--     accepted quotation via UNIQUE (company_id, source_quotation_id)
--   - `public.project_stages`: Per-project ordered EPC stages & status tracking
--   - `public.project_team_members`: Company-scoped project staff assignments
--   - `public.project_stage_history`: Immutable append-only stage audit log
--   - `public.project_action_idempotency`: Transactional idempotency tokens
--   - Atomic SECURITY DEFINER RPCs (with `SET search_path = ''` and explicit
--     active-membership + RBAC + tenant-isolation enforcement) for conversion,
--     project metadata updates, team assignment, and stage progression.
--
-- Security design:
--   - `REVOKE ALL` on all project write operations from `anon`/`authenticated`;
--     `authenticated` holds strictly `SELECT` guarded by `private.can_access_project`.
--   - All mutations execute through hardened atomic RPCs following strict
--     parent -> child lock order (`quotations -> projects -> project_stages -> history`).
--   - Does not modify migrations 0001–0014.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend Activity & Quotation Idempotency Constraints Safely (Additive)
-- ----------------------------------------------------------------------------
ALTER TABLE public.lead_activities
  DROP CONSTRAINT IF EXISTS lead_activities_type_chk,
  ADD CONSTRAINT lead_activities_type_chk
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
        'lead_updated',
        'quotation_created',
        'quotation_updated',
        'quotation_submitted',
        'quotation_approved',
        'quotation_sent',
        'quotation_accepted',
        'quotation_rejected',
        'quotation_expired',
        'quotation_revised',
        'quotation_converted',
        'quotation_pdf_generated',
        'quotation_share_created',
        'quotation_share_revoked',
        'quotation_viewed_by_customer',
        'quotation_change_requested',
        'project_created',
        'project_updated',
        'project_assigned',
        'project_stage_updated',
        'project_completed'
      )
    );

ALTER TABLE public.quotation_action_idempotency
  DROP CONSTRAINT IF EXISTS quotation_action_idempotency_action_chk,
  ADD CONSTRAINT quotation_action_idempotency_action_chk
    CHECK (
      action_name IN (
        'create_draft_quotation',
        'update_draft_header',
        'add_product_line_item',
        'add_custom_line_item',
        'update_line_item',
        'remove_line_item',
        'add_custom_charge',
        'update_custom_charge',
        'remove_custom_charge',
        'transition_status',
        'create_revision',
        'generate_pdf',
        'create_share_link',
        'revoke_share_link',
        'convert_to_project'
      )
    );

-- ----------------------------------------------------------------------------
-- 2. Company Project Number Counters
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_project_counters (
  company_id uuid PRIMARY KEY REFERENCES public.companies(id) ON DELETE RESTRICT,
  last_sequence integer NOT NULL DEFAULT 0,
  last_prefix text NOT NULL DEFAULT 'PRJ',
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_project_counters_seq_non_neg_chk CHECK (last_sequence >= 0),
  CONSTRAINT company_project_counters_prefix_chk CHECK (last_prefix ~ '^[A-Z0-9][A-Z0-9-]{0,11}$')
);

DROP TRIGGER IF EXISTS trg_company_project_counters_updated_at ON public.company_project_counters;
CREATE TRIGGER trg_company_project_counters_updated_at
  BEFORE UPDATE ON public.company_project_counters
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

CREATE OR REPLACE FUNCTION private.allocate_project_number(_company_id uuid)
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
    RAISE EXCEPTION 'Company ID is required to allocate a project number.';
  END IF;

  INSERT INTO public.company_project_counters (
    company_id,
    last_sequence,
    last_prefix
  )
  VALUES (_company_id, 1, 'PRJ')
  ON CONFLICT (company_id) DO UPDATE
  SET last_sequence = public.company_project_counters.last_sequence + 1
  RETURNING last_sequence INTO v_seq;

  v_year := pg_catalog.to_char(pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()), 'YYYY');
  RETURN 'PRJ-' || v_year || '-' || pg_catalog.lpad(v_seq::text, 4, '0');
END;
$$;

ALTER FUNCTION private.allocate_project_number(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.allocate_project_number(uuid) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. Configurable Company Project Stage Templates (Optional per company/segment)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_project_stage_templates (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  segment text NOT NULL DEFAULT 'all',
  stage_order integer NOT NULL,
  stage_key text NOT NULL,
  stage_label text NOT NULL,
  description text,
  is_terminal boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT company_project_stage_templates_segment_chk
    CHECK (segment IN ('all', 'residential', 'commercial')),
  CONSTRAINT company_project_stage_templates_order_chk
    CHECK (stage_order BETWEEN 1 AND 50),
  CONSTRAINT company_project_stage_templates_key_chk
    CHECK (stage_key ~ '^[a-z0-9]+(?:_[a-z0-9]+)*$' AND pg_catalog.char_length(stage_key) BETWEEN 2 AND 64),
  CONSTRAINT company_project_stage_templates_label_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(stage_label)) BETWEEN 2 AND 100),
  CONSTRAINT company_project_stage_templates_unique_key
    UNIQUE (company_id, segment, stage_key),
  CONSTRAINT company_project_stage_templates_unique_order
    UNIQUE (company_id, segment, stage_order)
);

DROP TRIGGER IF EXISTS trg_company_project_stage_templates_updated_at ON public.company_project_stage_templates;
CREATE TRIGGER trg_company_project_stage_templates_updated_at
  BEFORE UPDATE ON public.company_project_stage_templates
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 4. Core Projects Table (public.projects)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.projects (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  project_number text NOT NULL,
  project_name text NOT NULL,
  source_quotation_id uuid NOT NULL,
  lead_id uuid,
  site_survey_id uuid,
  segment text NOT NULL,

  system_capacity_kw numeric(10, 2),
  panel_summary text,
  inverter_summary text,

  customer_name text NOT NULL,
  customer_phone text,
  customer_email text,
  site_address text,
  city text,
  state text,
  roof_type text,
  discom_name text,
  sanctioned_load_kw numeric(10, 2),

  status text NOT NULL DEFAULT 'active',
  current_stage_key text NOT NULL DEFAULT 'handover',
  current_stage_label text NOT NULL DEFAULT 'Handover',
  completed_stages_count integer NOT NULL DEFAULT 0,
  total_stages_count integer NOT NULL DEFAULT 6,
  progress_pct numeric(5, 2) NOT NULL DEFAULT 0,

  assigned_pm_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  target_start_date date,
  expected_completion_date date,
  actual_start_date date,
  actual_completion_date date,
  notes text,

  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT projects_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT projects_company_number_unique UNIQUE (company_id, project_number),
  CONSTRAINT projects_company_source_quote_unique UNIQUE (company_id, source_quotation_id),

  CONSTRAINT projects_company_quote_fkey
    FOREIGN KEY (company_id, source_quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT projects_company_lead_fkey
    FOREIGN KEY (company_id, lead_id)
    REFERENCES public.leads(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT projects_company_survey_fkey
    FOREIGN KEY (company_id, site_survey_id)
    REFERENCES public.site_surveys(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT projects_number_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(project_number)) BETWEEN 4 AND 64),
  CONSTRAINT projects_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(project_name)) BETWEEN 2 AND 160),
  CONSTRAINT projects_segment_chk
    CHECK (segment IN ('residential', 'commercial')),
  CONSTRAINT projects_status_chk
    CHECK (status IN ('active', 'on_hold', 'completed', 'cancelled')),
  CONSTRAINT projects_capacity_chk
    CHECK (system_capacity_kw IS NULL OR (system_capacity_kw >= 0 AND system_capacity_kw <= 100000)),
  CONSTRAINT projects_sanctioned_load_chk
    CHECK (sanctioned_load_kw IS NULL OR (sanctioned_load_kw >= 0 AND sanctioned_load_kw <= 100000)),
  CONSTRAINT projects_customer_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(customer_name)) BETWEEN 2 AND 160),
  CONSTRAINT projects_stage_counts_chk
    CHECK (
      completed_stages_count >= 0
      AND total_stages_count >= 1
      AND completed_stages_count <= total_stages_count
    ),
  CONSTRAINT projects_progress_pct_chk
    CHECK (progress_pct >= 0 AND progress_pct <= 100),
  CONSTRAINT projects_target_dates_chk
    CHECK (
      expected_completion_date IS NULL
      OR target_start_date IS NULL
      OR expected_completion_date >= target_start_date
    ),
  CONSTRAINT projects_actual_dates_chk
    CHECK (
      actual_completion_date IS NULL
      OR actual_start_date IS NULL
      OR actual_completion_date >= actual_start_date
    ),
  CONSTRAINT projects_notes_chk
    CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 2000)
);

CREATE INDEX IF NOT EXISTS projects_company_status_created_idx
  ON public.projects (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS projects_company_pm_idx
  ON public.projects (company_id, assigned_pm_user_id)
  WHERE assigned_pm_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS projects_company_lead_idx
  ON public.projects (company_id, lead_id)
  WHERE lead_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_projects_updated_at ON public.projects;
CREATE TRIGGER trg_projects_updated_at
  BEFORE UPDATE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- Add composite FK on quotations.converted_project_id -> projects(company_id, id)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'quotations_company_converted_project_fkey'
      AND conrelid = 'public.quotations'::regclass
  ) THEN
    ALTER TABLE public.quotations
      ADD CONSTRAINT quotations_company_converted_project_fkey
      FOREIGN KEY (company_id, converted_project_id)
      REFERENCES public.projects(company_id, id)
      ON DELETE RESTRICT;
  END IF;
END
$$;

-- ----------------------------------------------------------------------------
-- 5. Project Execution Stages (public.project_stages)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_stages (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  stage_order integer NOT NULL,
  stage_key text NOT NULL,
  stage_label text NOT NULL,
  description text,
  status text NOT NULL DEFAULT 'pending',
  is_terminal boolean NOT NULL DEFAULT false,
  responsible_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  target_due_date date,
  started_at timestamptz,
  completed_at timestamptz,
  completed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  blocker_reason text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT project_stages_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT project_stages_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_stages_unique_order UNIQUE (company_id, project_id, stage_order),
  CONSTRAINT project_stages_unique_key UNIQUE (company_id, project_id, stage_key),

  CONSTRAINT project_stages_order_chk CHECK (stage_order BETWEEN 1 AND 50),
  CONSTRAINT project_stages_key_chk
    CHECK (stage_key ~ '^[a-z0-9]+(?:_[a-z0-9]+)*$' AND pg_catalog.char_length(stage_key) BETWEEN 2 AND 64),
  CONSTRAINT project_stages_label_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(stage_label)) BETWEEN 2 AND 100),
  CONSTRAINT project_stages_status_chk
    CHECK (status IN ('pending', 'in_progress', 'blocked', 'delayed', 'completed', 'skipped')),
  CONSTRAINT project_stages_blocker_reason_chk
    CHECK (
      (status IN ('blocked', 'delayed') AND blocker_reason IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(blocker_reason)) BETWEEN 5 AND 1000)
      OR (status NOT IN ('blocked', 'delayed') AND (blocker_reason IS NULL OR pg_catalog.char_length(blocker_reason) <= 1000))
    ),
  CONSTRAINT project_stages_notes_chk
    CHECK (notes IS NULL OR pg_catalog.char_length(notes) <= 1500),
  CONSTRAINT project_stages_terminal_not_skipped_chk
    CHECK (NOT (is_terminal AND status = 'skipped'))
);

CREATE INDEX IF NOT EXISTS project_stages_company_project_order_idx
  ON public.project_stages (company_id, project_id, stage_order ASC);

DROP TRIGGER IF EXISTS trg_project_stages_updated_at ON public.project_stages;
CREATE TRIGGER trg_project_stages_updated_at
  BEFORE UPDATE ON public.project_stages
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

-- ----------------------------------------------------------------------------
-- 6. Project Team Assignments (public.project_team_members)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_team_members (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  assignment_role text NOT NULL,
  assigned_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT project_team_members_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_team_members_unique UNIQUE (company_id, project_id, user_id),
  CONSTRAINT project_team_members_role_chk
    CHECK (assignment_role IN ('project_manager', 'site_engineer', 'coordinator', 'technician', 'observer'))
);

CREATE INDEX IF NOT EXISTS project_team_members_user_idx
  ON public.project_team_members (company_id, user_id);

-- ----------------------------------------------------------------------------
-- 7. Append-Only Project Stage History (public.project_stage_history)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_stage_history (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  project_id uuid NOT NULL,
  project_stage_id uuid NOT NULL,
  stage_key text NOT NULL,
  stage_label text NOT NULL,
  from_status text,
  to_status text NOT NULL,
  from_responsible_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  to_responsible_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  reason text,
  notes text,
  changed_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT project_stage_history_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_stage_history_company_stage_fkey
    FOREIGN KEY (company_id, project_stage_id)
    REFERENCES public.project_stages(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT project_stage_history_to_status_chk
    CHECK (to_status IN ('pending', 'in_progress', 'blocked', 'delayed', 'completed', 'skipped'))
);

CREATE INDEX IF NOT EXISTS project_stage_history_company_project_idx
  ON public.project_stage_history (company_id, project_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 8. Project Action Idempotency Table (public.project_action_idempotency)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.project_action_idempotency (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  actor_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  action_name text NOT NULL,
  submission_token uuid NOT NULL,
  project_id uuid NOT NULL,
  project_number text NOT NULL,
  resource_id uuid NOT NULL,
  response_message text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT project_action_idempotency_company_project_fkey
    FOREIGN KEY (company_id, project_id)
    REFERENCES public.projects(company_id, id)
    ON DELETE CASCADE,
  CONSTRAINT project_action_idempotency_unique
    UNIQUE (company_id, action_name, submission_token),
  CONSTRAINT project_action_idempotency_action_chk
    CHECK (
      action_name IN (
        'update_project_details',
        'assign_project_member',
        'remove_project_member',
        'transition_project_stage'
      )
    )
);

CREATE INDEX IF NOT EXISTS project_action_idempotency_project_idx
  ON public.project_action_idempotency (company_id, project_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 9. Private Access Helper & Write Guard Triggers
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.can_access_project(
  _company_id uuid,
  _project_id uuid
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
      FROM public.projects p
      JOIN public.company_memberships cm
        ON cm.company_id = p.company_id
       AND cm.user_id = auth.uid()
       AND cm.status = 'active'
      WHERE p.company_id = _company_id
        AND p.id = _project_id
        AND (
          cm.role IN ('owner', 'company_admin', 'operations', 'finance')
          OR (
            cm.role IN ('project_manager', 'service')
            AND (
              p.assigned_pm_user_id = auth.uid()
              OR p.created_by = auth.uid()
              OR EXISTS (
                SELECT 1
                FROM public.project_team_members ptm
                WHERE ptm.company_id = p.company_id
                  AND ptm.project_id = p.id
                  AND ptm.user_id = auth.uid()
              )
            )
          )
        )
    );
$$;

ALTER FUNCTION private.can_access_project(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.can_access_project(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.can_access_project(uuid, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION private.guard_project_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_business_type text;
  v_quote_lead_id uuid;
  v_quote_survey_id uuid;
  v_quote_segment text;
  v_survey_lead_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Solar project records are audit-retained and cannot be deleted.';
  END IF;

  SELECT c.business_type
  INTO v_business_type
  FROM public.companies c
  WHERE c.id = NEW.company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace does not exist.';
  END IF;

  IF v_business_type <> 'both' AND v_business_type IS DISTINCT FROM NEW.segment THEN
    RAISE EXCEPTION 'Project segment % is not enabled for this company business type (%).', NEW.segment, v_business_type;
  END IF;

  SELECT q.lead_id, q.site_survey_id, q.segment
  INTO v_quote_lead_id, v_quote_survey_id, v_quote_segment
  FROM public.quotations q
  WHERE q.company_id = NEW.company_id
    AND q.id = NEW.source_quotation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source quotation does not belong to this company.';
  END IF;

  IF NEW.segment IS DISTINCT FROM v_quote_segment THEN
    RAISE EXCEPTION 'Project segment must match the accepted source quotation segment.';
  END IF;

  IF NEW.lead_id IS DISTINCT FROM v_quote_lead_id THEN
    RAISE EXCEPTION 'Project lead reference must match the accepted source quotation lead.';
  END IF;

  IF NEW.site_survey_id IS DISTINCT FROM v_quote_survey_id THEN
    RAISE EXCEPTION 'Project site survey reference must match the accepted source quotation survey.';
  END IF;

  IF NEW.site_survey_id IS NOT NULL THEN
    SELECT s.lead_id
    INTO v_survey_lead_id
    FROM public.site_surveys s
    WHERE s.company_id = NEW.company_id
      AND s.id = NEW.site_survey_id;

    IF NOT FOUND OR (NEW.lead_id IS NOT NULL AND v_survey_lead_id IS DISTINCT FROM NEW.lead_id) THEN
      RAISE EXCEPTION 'Linked site survey must belong to the same company and lead.';
    END IF;
  END IF;

  IF NEW.assigned_pm_user_id IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.assigned_pm_user_id) THEN
    RAISE EXCEPTION 'Assigned project manager must be an active member of this company.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.project_number IS DISTINCT FROM OLD.project_number
     OR NEW.source_quotation_id IS DISTINCT FROM OLD.source_quotation_id
     OR NEW.segment IS DISTINCT FROM OLD.segment
     OR NEW.lead_id IS DISTINCT FROM OLD.lead_id
     OR NEW.site_survey_id IS DISTINCT FROM OLD.site_survey_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project identity, source quotation, and creation metadata cannot be modified.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_project_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_project_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_projects_guard_write ON public.projects;
CREATE TRIGGER trg_projects_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_project_write();

CREATE OR REPLACE FUNCTION private.guard_project_stage_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Project execution stages cannot be deleted directly.';
  END IF;

  IF NEW.responsible_user_id IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.responsible_user_id) THEN
    RAISE EXCEPTION 'Responsible employee must be an active member of this company.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.stage_order IS DISTINCT FROM OLD.stage_order
     OR NEW.stage_key IS DISTINCT FROM OLD.stage_key
     OR NEW.is_terminal IS DISTINCT FROM OLD.is_terminal
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project stage identity and ordering keys cannot be changed.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_project_stage_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_project_stage_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_project_stages_guard_write ON public.project_stages;
CREATE TRIGGER trg_project_stages_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.project_stages
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_project_stage_write();

CREATE OR REPLACE FUNCTION private.guard_project_team_member_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NOT private.is_active_member_of_company(NEW.company_id, NEW.user_id) THEN
    RAISE EXCEPTION 'Project team member must be an active employee of this company.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
  ELSIF NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.project_id IS DISTINCT FROM OLD.project_id
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project team assignment identity cannot be modified.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_project_team_member_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_project_team_member_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_project_team_members_guard_write ON public.project_team_members;
CREATE TRIGGER trg_project_team_members_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.project_team_members
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_project_team_member_write();

CREATE OR REPLACE FUNCTION private.guard_project_stage_history_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Project stage history records are append-only and immutable.';
  END IF;

  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_project_stage_history_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_project_stage_history_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_project_stage_history_guard_write ON public.project_stage_history;
CREATE TRIGGER trg_project_stage_history_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.project_stage_history
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_project_stage_history_write();

-- ----------------------------------------------------------------------------
-- 10. Enable RLS & Least-Privilege Read Grants (Zero Direct Client Writes)
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_project_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_project_counters FORCE ROW LEVEL SECURITY;
ALTER TABLE public.company_project_stage_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_project_stage_templates FORCE ROW LEVEL SECURITY;
ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.projects FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_stages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_stages FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_team_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_team_members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_stage_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_stage_history FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_action_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_action_idempotency FORCE ROW LEVEL SECURITY;

REVOKE ALL ON public.company_project_counters FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.company_project_stage_templates FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.projects FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.project_stages FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.project_team_members FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.project_stage_history FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.project_action_idempotency FROM PUBLIC, anon, authenticated;

GRANT SELECT ON public.company_project_counters TO authenticated;
GRANT SELECT ON public.company_project_stage_templates TO authenticated;
GRANT SELECT ON public.projects TO authenticated;
GRANT SELECT ON public.project_stages TO authenticated;
GRANT SELECT ON public.project_team_members TO authenticated;
GRANT SELECT ON public.project_stage_history TO authenticated;
GRANT SELECT ON public.project_action_idempotency TO authenticated;

-- RLS Policies
CREATE POLICY company_project_counters_select_scoped
  ON public.company_project_counters
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'project_manager', 'operations', 'finance', 'service']
    )
  );

CREATE POLICY company_project_stage_templates_select_scoped
  ON public.company_project_stage_templates
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'project_manager', 'operations', 'finance', 'service']
    )
  );

CREATE POLICY projects_select_scoped
  ON public.projects
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_project(company_id, id)
  );

CREATE POLICY project_stages_select_scoped
  ON public.project_stages
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_project(company_id, project_id)
  );

CREATE POLICY project_team_members_select_scoped
  ON public.project_team_members
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_project(company_id, project_id)
  );

CREATE POLICY project_stage_history_select_scoped
  ON public.project_stage_history
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_project(company_id, project_id)
  );

CREATE POLICY project_action_idempotency_select_scoped
  ON public.project_action_idempotency
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.has_active_company_role(
      company_id,
      ARRAY['owner', 'company_admin', 'project_manager']
    )
    AND private.can_access_project(company_id, project_id)
  );

-- ----------------------------------------------------------------------------
-- 11. Internal Stage Synchronization Helper (Recomputes Derived Progress)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.sync_locked_project_progress(
  _company_id uuid,
  _project_id uuid,
  _actor_user_id uuid
)
RETURNS public.projects
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_project public.projects%ROWTYPE;
  v_completed integer := 0;
  v_effective_total integer := 0;
  v_progress numeric(5, 2) := 0;
  v_curr_key text;
  v_curr_label text;
  v_terminal_completed boolean := false;
  v_any_started boolean := false;
  v_next_status text;
  v_actual_start date;
  v_actual_completion date;
  v_ist_today date;
BEGIN
  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = _company_id
    AND p.id = _project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project does not exist in active company workspace.';
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE ps.status = 'completed')::integer,
    COUNT(*) FILTER (WHERE ps.status <> 'skipped')::integer,
    BOOL_OR(ps.is_terminal AND ps.status = 'completed'),
    BOOL_OR(ps.status <> 'pending')
  INTO v_completed, v_effective_total, v_terminal_completed, v_any_started
  FROM public.project_stages ps
  WHERE ps.company_id = _company_id
    AND ps.project_id = _project_id;

  v_effective_total := GREATEST(COALESCE(v_effective_total, 0), 1);
  v_completed := COALESCE(v_completed, 0);
  v_progress := pg_catalog.round((v_completed::numeric * 100.0) / v_effective_total::numeric, 2);

  -- Current stage: first stage in sequence not completed/skipped, or terminal stage when finished
  SELECT ps.stage_key, ps.stage_label
  INTO v_curr_key, v_curr_label
  FROM public.project_stages ps
  WHERE ps.company_id = _company_id
    AND ps.project_id = _project_id
    AND ps.status NOT IN ('completed', 'skipped')
  ORDER BY ps.stage_order ASC
  LIMIT 1;

  IF NOT FOUND THEN
    SELECT ps.stage_key, ps.stage_label
    INTO v_curr_key, v_curr_label
    FROM public.project_stages ps
    WHERE ps.company_id = _company_id
      AND ps.project_id = _project_id
    ORDER BY ps.stage_order DESC
    LIMIT 1;
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  v_actual_start := COALESCE(
    v_project.actual_start_date,
    CASE WHEN COALESCE(v_any_started, false) THEN v_ist_today ELSE NULL END
  );

  IF v_project.status = 'cancelled' THEN
    v_next_status := 'cancelled';
    v_actual_completion := v_project.actual_completion_date;
  ELSIF COALESCE(v_terminal_completed, false) THEN
    v_next_status := 'completed';
    v_actual_completion := COALESCE(v_project.actual_completion_date, v_ist_today);
    IF v_actual_start IS NOT NULL AND v_actual_completion < v_actual_start THEN
      v_actual_completion := v_actual_start;
    END IF;
  ELSE
    v_next_status := v_project.status;
    v_actual_completion := NULL;
  END IF;

  UPDATE public.projects p
  SET
    current_stage_key = COALESCE(v_curr_key, v_project.current_stage_key),
    current_stage_label = COALESCE(v_curr_label, v_project.current_stage_label),
    completed_stages_count = v_completed,
    total_stages_count = v_effective_total,
    progress_pct = v_progress,
    status = v_next_status,
    actual_start_date = v_actual_start,
    actual_completion_date = v_actual_completion,
    updated_by = COALESCE(_actor_user_id, v_project.updated_by)
  WHERE p.company_id = _company_id
    AND p.id = _project_id
  RETURNING * INTO v_project;

  RETURN v_project;
END;
$$;

ALTER FUNCTION private.sync_locked_project_progress(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.sync_locked_project_progress(uuid, uuid, uuid) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 12. Atomic Security-Definer RPCs (`SET search_path = ''`, authenticated only)
-- ----------------------------------------------------------------------------

-- A. Atomic Accepted Quotation -> Project Conversion
CREATE OR REPLACE FUNCTION public.convert_quotation_to_project_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_project_name text DEFAULT NULL,
  p_assigned_pm_user_id uuid DEFAULT NULL,
  p_target_start_date date DEFAULT NULL,
  p_expected_completion_date date DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_quote public.quotations%ROWTYPE;
  v_idemp record;
  v_existing_project public.projects%ROWTYPE;
  v_project public.projects%ROWTYPE;
  v_project_number text;
  v_clean_name text;
  v_clean_notes text;
  v_site_address text;
  v_roof_type text;
  v_discom_name text;
  v_sanctioned_load numeric(10, 2);
  v_ist_today date;
  v_template_count integer := 0;
  v_stage_rec record;
  v_first_stage public.project_stages%ROWTYPE;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_quotation_id IS NULL THEN
    RAISE EXCEPTION 'Company ID and Quotation ID are required.';
  END IF;

  -- Strictly owner or company_admin (holds BOTH projects:manage and 0012 quotation conversion authority)
  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin']
  ) THEN
    RAISE EXCEPTION 'Only company owners and company admins can convert accepted quotations into projects.'
      USING ERRCODE = '42501';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':convert_to_project:' || p_submission_token::text,
        0
      )
    );
  END IF;

  -- Strict parent lock order: quotations -> projects -> project_stages
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    SELECT qai.quotation_id, qai.resource_id, qai.response_message
    INTO v_idemp
    FROM public.quotation_action_idempotency qai
    WHERE qai.company_id = p_company_id
      AND qai.action_name = 'convert_to_project'
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.quotation_id IS DISTINCT FROM p_quotation_id THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation.'
          USING ERRCODE = '23505';
      END IF;

      SELECT *
      INTO v_existing_project
      FROM public.projects p
      WHERE p.company_id = p_company_id
        AND p.id = v_idemp.resource_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Previously converted project record could not be located.';
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_existing_project.id,
        'project_number', v_existing_project.project_number,
        'quotation_id', v_quote.id,
        'quotation_number', v_quote.quotation_number,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Quotation was already converted to project ' || v_existing_project.project_number || '.')
      );
    END IF;
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RAISE EXCEPTION 'Only the latest revision of an accepted quotation can be converted to a project.';
  END IF;

  SELECT *
  INTO v_existing_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.source_quotation_id = p_quotation_id
  LIMIT 1;

  IF FOUND OR v_quote.converted_project_id IS NOT NULL OR v_quote.status = 'converted' THEN
    RAISE EXCEPTION 'This quotation has already been converted into a project.'
      USING ERRCODE = '23505';
  END IF;

  IF v_quote.status <> 'accepted' THEN
    RAISE EXCEPTION 'Only accepted quotations can be converted into solar projects.';
  END IF;

  IF p_expected_completion_date IS NOT NULL
     AND p_target_start_date IS NOT NULL
     AND p_expected_completion_date < p_target_start_date THEN
    RAISE EXCEPTION 'Expected completion date cannot precede target start date.';
  END IF;

  IF p_assigned_pm_user_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = p_company_id
        AND cm.user_id = p_assigned_pm_user_id
        AND cm.status = 'active'
        AND cm.role IN ('owner', 'company_admin', 'project_manager')
    ) THEN
      RAISE EXCEPTION 'Assigned project manager must be an active Owner, Company Admin, or Project Manager in this workspace.';
    END IF;
  END IF;

  v_clean_name := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_project_name, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(v_quote.title, '')), ''),
    v_quote.customer_name || ' Solar Installation'
  );
  v_clean_name := pg_catalog.left(v_clean_name, 160);
  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');

  v_site_address := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(v_quote.site_survey_snapshot->>'site_address', '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(v_quote.customer_address, '')), '')
  );
  v_roof_type := NULLIF(pg_catalog.btrim(COALESCE(v_quote.site_survey_snapshot->>'roof_type', '')), '');
  v_discom_name := NULLIF(pg_catalog.btrim(COALESCE(v_quote.site_survey_snapshot->>'discom_name', '')), '');
  v_sanctioned_load := CASE
    WHEN (v_quote.site_survey_snapshot->>'sanctioned_load_kw') ~ '^[0-9]+(?:\.[0-9]+)?$'
      THEN (v_quote.site_survey_snapshot->>'sanctioned_load_kw')::numeric(10, 2)
    ELSE NULL
  END;

  v_project_number := private.allocate_project_number(p_company_id);
  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;

  INSERT INTO public.projects (
    company_id,
    project_number,
    project_name,
    source_quotation_id,
    lead_id,
    site_survey_id,
    segment,
    system_capacity_kw,
    panel_summary,
    inverter_summary,
    customer_name,
    customer_phone,
    customer_email,
    site_address,
    city,
    state,
    roof_type,
    discom_name,
    sanctioned_load_kw,
    status,
    current_stage_key,
    current_stage_label,
    completed_stages_count,
    total_stages_count,
    progress_pct,
    assigned_pm_user_id,
    target_start_date,
    expected_completion_date,
    actual_start_date,
    notes,
    created_by,
    updated_by
  )
  VALUES (
    p_company_id,
    v_project_number,
    v_clean_name,
    v_quote.id,
    v_quote.lead_id,
    v_quote.site_survey_id,
    v_quote.segment,
    v_quote.system_capacity_kw,
    v_quote.panel_summary,
    v_quote.inverter_summary,
    v_quote.customer_name,
    v_quote.customer_phone,
    v_quote.customer_email,
    v_site_address,
    v_quote.customer_city,
    v_quote.customer_state,
    v_roof_type,
    v_discom_name,
    v_sanctioned_load,
    'active',
    'handover',
    'Handover',
    0,
    6,
    0,
    p_assigned_pm_user_id,
    p_target_start_date,
    p_expected_completion_date,
    v_ist_today,
    v_clean_notes,
    v_actor_id,
    v_actor_id
  )
  RETURNING * INTO v_project;

  -- Check if company configured custom stage templates for segment/all
  SELECT COUNT(*)
  INTO v_template_count
  FROM public.company_project_stage_templates tpl
  WHERE tpl.company_id = p_company_id
    AND tpl.is_active = true
    AND tpl.segment IN (v_quote.segment, 'all');

  IF v_template_count > 0 THEN
    -- Prefer segment-specific template set if present; otherwise 'all'
    INSERT INTO public.project_stages (
      company_id,
      project_id,
      stage_order,
      stage_key,
      stage_label,
      description,
      status,
      is_terminal,
      responsible_user_id,
      started_at
    )
    SELECT
      p_company_id,
      v_project.id,
      tpl.stage_order,
      tpl.stage_key,
      tpl.stage_label,
      tpl.description,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN 'in_progress' ELSE 'pending' END,
      tpl.is_terminal,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN p_assigned_pm_user_id ELSE NULL END,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN pg_catalog.now() ELSE NULL END
    FROM public.company_project_stage_templates tpl
    WHERE tpl.company_id = p_company_id
      AND tpl.is_active = true
      AND tpl.segment = CASE
        WHEN EXISTS (
          SELECT 1
          FROM public.company_project_stage_templates s2
          WHERE s2.company_id = p_company_id
            AND s2.is_active = true
            AND s2.segment = v_quote.segment
        ) THEN v_quote.segment
        ELSE 'all'
      END
    ORDER BY tpl.stage_order ASC;
  ELSE
    INSERT INTO public.project_stages (
      company_id,
      project_id,
      stage_order,
      stage_key,
      stage_label,
      description,
      status,
      is_terminal,
      responsible_user_id,
      started_at
    )
    VALUES
      (p_company_id, v_project.id, 1, 'handover', 'Handover', 'Contract handover, customer dossier review, and site kickoff.', 'in_progress', false, p_assigned_pm_user_id, pg_catalog.now()),
      (p_company_id, v_project.id, 2, 'engineering_procurement', 'Engineering & Procurement', 'SLD/BOS freeze, equipment allocation, and dispatch.', 'pending', false, NULL, NULL),
      (p_company_id, v_project.id, 3, 'installation', 'Installation', 'Structure mounting, module installation, inverter, and AC/DC wiring.', 'pending', false, NULL, NULL),
      (p_company_id, v_project.id, 4, 'discom_net_metering', 'DISCOM Net Metering', 'DISCOM approval, inspection, and bi-directional net-meter installation.', 'pending', false, NULL, NULL),
      (p_company_id, v_project.id, 5, 'commissioning', 'Commissioning', 'Grid synchronization, safety testing, and generation validation.', 'pending', false, NULL, NULL),
      (p_company_id, v_project.id, 6, 'completed', 'Completed', 'Customer handover documentation and final completion sign-off.', 'pending', true, NULL, NULL);
  END IF;

  SELECT *
  INTO v_first_stage
  FROM public.project_stages ps
  WHERE ps.company_id = p_company_id
    AND ps.project_id = v_project.id
  ORDER BY ps.stage_order ASC
  LIMIT 1;

  IF FOUND THEN
    INSERT INTO public.project_stage_history (
      company_id,
      project_id,
      project_stage_id,
      stage_key,
      stage_label,
      from_status,
      to_status,
      to_responsible_user_id,
      notes,
      changed_by
    )
    VALUES (
      p_company_id,
      v_project.id,
      v_first_stage.id,
      v_first_stage.stage_key,
      v_first_stage.stage_label,
      NULL,
      v_first_stage.status,
      p_assigned_pm_user_id,
      'Project created from accepted quotation ' || v_quote.quotation_number || '.',
      v_actor_id
    );
  END IF;

  IF p_assigned_pm_user_id IS NOT NULL THEN
    INSERT INTO public.project_team_members (
      company_id,
      project_id,
      user_id,
      assignment_role,
      assigned_by
    )
    VALUES (
      p_company_id,
      v_project.id,
      p_assigned_pm_user_id,
      'project_manager',
      v_actor_id
    )
    ON CONFLICT (company_id, project_id, user_id) DO NOTHING;
  END IF;

  v_project := private.sync_locked_project_progress(p_company_id, v_project.id, v_actor_id);

  UPDATE public.quotations q
  SET
    status = 'converted',
    converted_project_id = v_project.id
  WHERE q.company_id = p_company_id
    AND q.id = v_quote.id;

  v_message := 'Project ' || v_project.project_number || ' created from quotation ' || v_quote.quotation_number || '.';

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      quotation_id,
      quotation_number,
      resource_id,
      response_message
    )
    VALUES (
      p_company_id,
      v_actor_id,
      'convert_to_project',
      p_submission_token,
      v_quote.id,
      v_quote.quotation_number,
      v_project.id,
      v_message
    );
  END IF;

  IF v_quote.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id,
      lead_id,
      actor_user_id,
      activity_type,
      summary,
      details,
      metadata
    )
    VALUES (
      p_company_id,
      v_quote.lead_id,
      v_actor_id,
      'quotation_converted',
      v_message,
      'Execution started at stage: ' || v_project.current_stage_label,
      pg_catalog.jsonb_build_object(
        'quotation_id', v_quote.id,
        'quotation_number', v_quote.quotation_number,
        'project_id', v_project.id,
        'project_number', v_project.project_number
      )
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'project_id', v_project.id,
    'project_number', v_project.project_number,
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'response_message', v_message
  );
END;
$$;

ALTER FUNCTION public.convert_quotation_to_project_atomic(uuid, uuid, text, uuid, date, date, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.convert_quotation_to_project_atomic(uuid, uuid, text, uuid, date, date, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.convert_quotation_to_project_atomic(uuid, uuid, text, uuid, date, date, text, uuid) TO authenticated;

-- B. Atomic EPC Stage Transition + History + Progress Sync + Activity
CREATE OR REPLACE FUNCTION public.transition_project_stage_atomic(
  p_company_id uuid,
  p_project_id uuid,
  p_stage_id uuid,
  p_target_status text,
  p_responsible_user_id uuid DEFAULT NULL,
  p_update_responsible boolean DEFAULT false,
  p_target_due_date date DEFAULT NULL,
  p_update_due_date boolean DEFAULT false,
  p_blocker_reason text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_idemp record;
  v_project public.projects%ROWTYPE;
  v_stage public.project_stages%ROWTYPE;
  v_updated_stage public.project_stages%ROWTYPE;
  v_incomplete_prior integer := 0;
  v_clean_blocker text;
  v_clean_notes text;
  v_next_responsible uuid;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_project_id IS NULL OR p_stage_id IS NULL THEN
    RAISE EXCEPTION 'Project ID and stage ID are required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to update execution stages on this project.'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_status NOT IN ('pending', 'in_progress', 'blocked', 'delayed', 'completed', 'skipped') THEN
    RAISE EXCEPTION 'Unsupported project stage status (%).', p_target_status;
  END IF;

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':transition_project_stage:' || p_submission_token::text,
        0
      )
    );
  END IF;

  -- Lock parent project BEFORE reading/locking stages
  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.project_id, pai.resource_id, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'transition_project_stage'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.project_id IS DISTINCT FROM p_project_id THEN
        RAISE EXCEPTION 'This submission token was already used for another project.'
          USING ERRCODE = '23505';
      END IF;
      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'stage_id', v_idemp.resource_id,
        'progress_pct', v_project.progress_pct,
        'project_status', v_project.status,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Stage update already recorded.')
      );
    END IF;
  END IF;

  IF v_project.status IN ('cancelled', 'completed') THEN
    RAISE EXCEPTION 'Stages cannot be modified while project status is %.', v_project.status;
  END IF;

  IF v_project.status = 'on_hold' AND p_target_status IN ('in_progress', 'completed') THEN
    RAISE EXCEPTION 'Resume the project from On Hold before advancing or completing stages.';
  END IF;

  SELECT *
  INTO v_stage
  FROM public.project_stages ps
  WHERE ps.company_id = p_company_id
    AND ps.project_id = p_project_id
    AND ps.id = p_stage_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project execution stage was not found.';
  END IF;

  IF v_stage.status IN ('completed', 'skipped') THEN
    RAISE EXCEPTION 'Stages in terminal % state cannot be transitioned.', v_stage.status;
  END IF;

  IF v_stage.status = 'blocked' AND p_target_status = 'completed' THEN
    RAISE EXCEPTION 'Blocked stages must resume to In Progress before marking Completed.';
  END IF;

  IF v_stage.is_terminal AND p_target_status = 'skipped' THEN
    RAISE EXCEPTION 'The final Completed stage cannot be skipped.';
  END IF;

  -- Enforce sequential prerequisite: earlier stages must be completed or skipped
  -- before advancing to in_progress, completed, or skipped.
  IF p_target_status IN ('in_progress', 'completed', 'skipped') THEN
    SELECT COUNT(*)::integer
    INTO v_incomplete_prior
    FROM public.project_stages ps
    WHERE ps.company_id = p_company_id
      AND ps.project_id = p_project_id
      AND ps.stage_order < v_stage.stage_order
      AND ps.status NOT IN ('completed', 'skipped');

    IF v_incomplete_prior > 0 THEN
      RAISE EXCEPTION 'Complete or skip all prior EPC stages before moving % to %.', v_stage.stage_label, p_target_status;
    END IF;
  END IF;

  v_clean_blocker := NULLIF(pg_catalog.btrim(COALESCE(p_blocker_reason, '')), '');
  IF p_target_status IN ('blocked', 'delayed') AND (v_clean_blocker IS NULL OR pg_catalog.char_length(v_clean_blocker) < 5) THEN
    RAISE EXCEPTION 'Please provide a clear reason (at least 5 characters) when marking a stage %.', p_target_status;
  END IF;

  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  v_next_responsible := CASE
    WHEN COALESCE(p_update_responsible, false) THEN p_responsible_user_id
    ELSE v_stage.responsible_user_id
  END;

  IF v_next_responsible IS NOT NULL
     AND NOT private.is_active_member_of_company(p_company_id, v_next_responsible) THEN
    RAISE EXCEPTION 'Responsible employee must be an active member of this company.';
  END IF;

  UPDATE public.project_stages ps
  SET
    status = p_target_status,
    responsible_user_id = v_next_responsible,
    target_due_date = CASE
      WHEN COALESCE(p_update_due_date, false) THEN p_target_due_date
      ELSE ps.target_due_date
    END,
    started_at = CASE
      WHEN p_target_status = 'pending' THEN NULL
      ELSE COALESCE(ps.started_at, pg_catalog.now())
    END,
    completed_at = CASE
      WHEN p_target_status = 'completed' THEN pg_catalog.now()
      ELSE NULL
    END,
    completed_by = CASE
      WHEN p_target_status = 'completed' THEN v_actor_id
      ELSE NULL
    END,
    blocker_reason = CASE
      WHEN p_target_status IN ('blocked', 'delayed') THEN v_clean_blocker
      ELSE NULL
    END,
    notes = COALESCE(v_clean_notes, ps.notes)
  WHERE ps.company_id = p_company_id
    AND ps.project_id = p_project_id
    AND ps.id = p_stage_id
  RETURNING * INTO v_updated_stage;

  INSERT INTO public.project_stage_history (
    company_id,
    project_id,
    project_stage_id,
    stage_key,
    stage_label,
    from_status,
    to_status,
    from_responsible_user_id,
    to_responsible_user_id,
    reason,
    notes,
    changed_by
  )
  VALUES (
    p_company_id,
    p_project_id,
    v_updated_stage.id,
    v_updated_stage.stage_key,
    v_updated_stage.stage_label,
    v_stage.status,
    v_updated_stage.status,
    v_stage.responsible_user_id,
    v_updated_stage.responsible_user_id,
    v_clean_blocker,
    v_clean_notes,
    v_actor_id
  );

  v_project := private.sync_locked_project_progress(p_company_id, p_project_id, v_actor_id);

  v_message := 'Stage "' || v_updated_stage.stage_label || '" updated to ' || v_updated_stage.status || '.';

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.project_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      project_id,
      project_number,
      resource_id,
      response_message
    )
    VALUES (
      p_company_id,
      v_actor_id,
      'transition_project_stage',
      p_submission_token,
      p_project_id,
      v_project.project_number,
      v_updated_stage.id,
      v_message
    );
  END IF;

  IF v_project.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id,
      lead_id,
      actor_user_id,
      activity_type,
      summary,
      details,
      metadata
    )
    VALUES (
      p_company_id,
      v_project.lead_id,
      v_actor_id,
      CASE WHEN v_project.status = 'completed' THEN 'project_completed' ELSE 'project_stage_updated' END,
      v_project.project_number || ': ' || v_message,
      'Progress: ' || v_project.progress_pct::text || '%',
      pg_catalog.jsonb_build_object(
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'stage_key', v_updated_stage.stage_key,
        'to_status', v_updated_stage.status,
        'progress_pct', v_project.progress_pct
      )
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'project_id', v_project.id,
    'project_number', v_project.project_number,
    'stage_id', v_updated_stage.id,
    'progress_pct', v_project.progress_pct,
    'project_status', v_project.status,
    'response_message', v_message
  );
END;
$$;

ALTER FUNCTION public.transition_project_stage_atomic(uuid, uuid, uuid, text, uuid, boolean, date, boolean, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.transition_project_stage_atomic(uuid, uuid, uuid, text, uuid, boolean, date, boolean, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_project_stage_atomic(uuid, uuid, uuid, text, uuid, boolean, date, boolean, text, text, uuid) TO authenticated;

-- C. Atomic Project Metadata, Status (active/on_hold/cancelled) & PM Assignment Update
CREATE OR REPLACE FUNCTION public.update_project_details_atomic(
  p_company_id uuid,
  p_project_id uuid,
  p_project_name text,
  p_status text,
  p_assigned_pm_user_id uuid DEFAULT NULL,
  p_target_start_date date DEFAULT NULL,
  p_expected_completion_date date DEFAULT NULL,
  p_site_address text DEFAULT NULL,
  p_notes text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_idemp record;
  v_project public.projects%ROWTYPE;
  v_clean_name text;
  v_clean_notes text;
  v_clean_address text;
  v_is_admin boolean := false;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to update this project.'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin := private.has_active_company_role(p_company_id, ARRAY['owner', 'company_admin']);

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':update_project_details:' || p_submission_token::text,
        0
      )
    );
  END IF;

  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.project_id, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'update_project_details'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Project details already saved.')
      );
    END IF;
  END IF;

  IF v_project.assigned_pm_user_id IS DISTINCT FROM p_assigned_pm_user_id AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Only company owners and admins can reassign the primary project manager.'
      USING ERRCODE = '42501';
  END IF;

  IF v_project.status = 'completed' AND p_status IS DISTINCT FROM 'completed' THEN
    RAISE EXCEPTION 'Completed projects cannot change status directly.';
  END IF;

  IF p_status = 'completed' AND v_project.status <> 'completed' THEN
    RAISE EXCEPTION 'Projects become Completed automatically once the final Commissioning and Completed stages finish.';
  END IF;

  IF p_status NOT IN ('active', 'on_hold', 'completed', 'cancelled') THEN
    RAISE EXCEPTION 'Unsupported project status.';
  END IF;

  IF p_assigned_pm_user_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = p_company_id
        AND cm.user_id = p_assigned_pm_user_id
        AND cm.status = 'active'
        AND cm.role IN ('owner', 'company_admin', 'project_manager')
    ) THEN
      RAISE EXCEPTION 'Assigned project manager must be an active Owner, Company Admin, or Project Manager in this workspace.';
    END IF;
  END IF;

  v_clean_name := pg_catalog.btrim(COALESCE(p_project_name, ''));
  IF pg_catalog.char_length(v_clean_name) < 2 OR pg_catalog.char_length(v_clean_name) > 160 THEN
    RAISE EXCEPTION 'Project name must be between 2 and 160 characters.';
  END IF;

  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  v_clean_address := NULLIF(pg_catalog.btrim(COALESCE(p_site_address, '')), '');

  UPDATE public.projects p
  SET
    project_name = v_clean_name,
    status = p_status,
    assigned_pm_user_id = p_assigned_pm_user_id,
    target_start_date = p_target_start_date,
    expected_completion_date = p_expected_completion_date,
    site_address = v_clean_address,
    notes = v_clean_notes,
    updated_by = v_actor_id
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  RETURNING * INTO v_project;

  IF p_assigned_pm_user_id IS NOT NULL THEN
    INSERT INTO public.project_team_members (
      company_id,
      project_id,
      user_id,
      assignment_role,
      assigned_by
    )
    VALUES (
      p_company_id,
      p_project_id,
      p_assigned_pm_user_id,
      'project_manager',
      v_actor_id
    )
    ON CONFLICT (company_id, project_id, user_id) DO UPDATE
    SET assignment_role = 'project_manager';
  END IF;

  v_message := 'Project ' || v_project.project_number || ' details updated.';

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.project_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      project_id,
      project_number,
      resource_id,
      response_message
    )
    VALUES (
      p_company_id,
      v_actor_id,
      'update_project_details',
      p_submission_token,
      p_project_id,
      v_project.project_number,
      p_project_id,
      v_message
    );
  END IF;

  IF v_project.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id,
      lead_id,
      actor_user_id,
      activity_type,
      summary,
      details,
      metadata
    )
    VALUES (
      p_company_id,
      v_project.lead_id,
      v_actor_id,
      'project_updated',
      v_message,
      'Status: ' || v_project.status,
      pg_catalog.jsonb_build_object(
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'status', v_project.status
      )
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'project_id', v_project.id,
    'project_number', v_project.project_number,
    'response_message', v_message
  );
END;
$$;

ALTER FUNCTION public.update_project_details_atomic(uuid, uuid, text, text, uuid, date, date, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.update_project_details_atomic(uuid, uuid, text, text, uuid, date, date, text, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_project_details_atomic(uuid, uuid, text, text, uuid, date, date, text, text, uuid) TO authenticated;

-- D. Atomic Team Member Assignment / Removal
CREATE OR REPLACE FUNCTION public.assign_project_member_atomic(
  p_company_id uuid,
  p_project_id uuid,
  p_user_id uuid,
  p_assignment_role text,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_project public.projects%ROWTYPE;
  v_member public.project_team_members%ROWTYPE;
  v_idemp record;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to assign team members on this project.'
      USING ERRCODE = '42501';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':assign_project_member:' || p_submission_token::text,
        0
      )
    );
  END IF;

  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.resource_id, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'assign_project_member'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_project.id,
        'member_id', v_idemp.resource_id,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Team member already assigned.')
      );
    END IF;
  END IF;

  IF NOT private.is_active_member_of_company(p_company_id, p_user_id) THEN
    RAISE EXCEPTION 'Assigned employee must be an active member of this company.';
  END IF;

  INSERT INTO public.project_team_members (
    company_id,
    project_id,
    user_id,
    assignment_role,
    assigned_by
  )
  VALUES (
    p_company_id,
    p_project_id,
    p_user_id,
    p_assignment_role,
    v_actor_id
  )
  ON CONFLICT (company_id, project_id, user_id) DO UPDATE
  SET assignment_role = EXCLUDED.assignment_role,
      assigned_by = EXCLUDED.assigned_by
  RETURNING * INTO v_member;

  v_message := 'Team member assigned to ' || v_project.project_number || '.';

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.project_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      project_id,
      project_number,
      resource_id,
      response_message
    )
    VALUES (
      p_company_id,
      v_actor_id,
      'assign_project_member',
      p_submission_token,
      p_project_id,
      v_project.project_number,
      v_member.id,
      v_message
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'project_id', v_project.id,
    'member_id', v_member.id,
    'response_message', v_message
  );
END;
$$;

ALTER FUNCTION public.assign_project_member_atomic(uuid, uuid, uuid, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.assign_project_member_atomic(uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.assign_project_member_atomic(uuid, uuid, uuid, text, uuid) TO authenticated;

CREATE OR REPLACE FUNCTION public.remove_project_member_atomic(
  p_company_id uuid,
  p_project_id uuid,
  p_user_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_project public.projects%ROWTYPE;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to update team assignments on this project.'
      USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  IF v_project.assigned_pm_user_id = p_user_id THEN
    RAISE EXCEPTION 'Reassign the primary project manager before removing them from the project team.';
  END IF;

  DELETE FROM public.project_team_members ptm
  WHERE ptm.company_id = p_company_id
    AND ptm.project_id = p_project_id
    AND ptm.user_id = p_user_id;

  RETURN pg_catalog.jsonb_build_object(
    'removed', true,
    'project_id', v_project.id
  );
END;
$$;

ALTER FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) TO authenticated;
