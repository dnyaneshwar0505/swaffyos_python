-- ============================================================================
-- Migration 0016: Milestone 2.1 — Security, Authorization, Stage State Machine,
--                 Lifecycle Bounds & Idempotency Remediation (Local / Undeployed)
--
-- Remediates audit findings M2-01 through M2-05 cleanly as an additive
-- forward-only migration without modifying migrations 0001–0015:
--   - M2-01: Enforces owner/company_admin authority over `project_manager`
--            assignments/removals, blocks overwriting/demoting primary PM,
--            removes prior PM's team access on PM reassignment, and blocks
--            team mutations on completed/cancelled projects.
--   - M2-02: Enforces the complete `ALLOWED_PROJECT_STAGE_TRANSITIONS` matrix
--            in PostgreSQL, forbids no-op transitions, adds `is_mandatory` on
--            stage templates & project stages, prevents skipping mandatory
--            stages, and blocks project completion with incomplete mandatory
--            stages.
--   - M2-03: Locks completed/cancelled projects against metadata edits and
--            reopening, validates NULL RPC arguments and `site_address` bounds,
--            and enforces exactly one final terminal stage per active custom
--            template set.
--   - M2-04: Scopes `project_action_idempotency` and `convert_to_project`
--            idempotency checks strictly by actor (`auth.uid()`), `project_id`,
--            and target `resource_id` / `target_fingerprint` with SQLSTATE
--            `23505` on mismatched token reuse.
--   - M2-05: Checks company `business_type` vs segment on project INSERT only,
--            preserving updates on legacy projects when company `business_type`
--            changes later.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Schema Hardening: Mandatory Stages, Custom Template Invariants,
--    Site Address Bounds & Scoped Idempotency Fingerprints (M2-02, M2-03, M2-04)
-- ----------------------------------------------------------------------------
ALTER TABLE public.company_project_stage_templates
  ADD COLUMN IF NOT EXISTS is_mandatory boolean NOT NULL DEFAULT true;

CREATE UNIQUE INDEX IF NOT EXISTS company_project_stage_templates_one_terminal_idx
  ON public.company_project_stage_templates (company_id, segment)
  WHERE is_active AND is_terminal;

ALTER TABLE public.project_stages
  ADD COLUMN IF NOT EXISTS is_mandatory boolean NOT NULL DEFAULT true;

-- Defensive backfill if any pre-remediation staging row existed with skipped=true
UPDATE public.project_stages
SET is_mandatory = false
WHERE status = 'skipped'
  AND is_mandatory = true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'project_stages_mandatory_not_skipped_chk'
      AND conrelid = 'public.project_stages'::regclass
  ) THEN
    ALTER TABLE public.project_stages
      ADD CONSTRAINT project_stages_mandatory_not_skipped_chk
      CHECK (NOT (is_mandatory AND status = 'skipped'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'projects_site_address_length_chk'
      AND conrelid = 'public.projects'::regclass
  ) THEN
    ALTER TABLE public.projects
      ADD CONSTRAINT projects_site_address_length_chk
      CHECK (
        site_address IS NULL
        OR pg_catalog.char_length(pg_catalog.btrim(site_address)) BETWEEN 2 AND 500
      );
  END IF;
END
$$;

ALTER TABLE public.project_action_idempotency
  ADD COLUMN IF NOT EXISTS target_fingerprint text NOT NULL DEFAULT '';

-- Deferred invariant ensuring every active custom stage template set for a
-- `(company_id, segment)` has exactly one terminal stage positioned last.
CREATE OR REPLACE FUNCTION private.enforce_stage_template_set_valid()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_company_id uuid;
  v_segment text;
  v_active_count integer := 0;
  v_terminal_count integer := 0;
  v_max_order integer := 0;
  v_terminal_order integer := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_company_id := OLD.company_id;
    v_segment := OLD.segment;
  ELSE
    v_company_id := NEW.company_id;
    v_segment := NEW.segment;
  END IF;

  SELECT
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE t.is_terminal)::integer,
    COALESCE(MAX(t.stage_order), 0),
    COALESCE(MAX(t.stage_order) FILTER (WHERE t.is_terminal), 0)
  INTO v_active_count, v_terminal_count, v_max_order, v_terminal_order
  FROM public.company_project_stage_templates t
  WHERE t.company_id = v_company_id
    AND t.segment = v_segment
    AND t.is_active = true;

  IF v_active_count > 0 THEN
    IF v_terminal_count <> 1 THEN
      RAISE EXCEPTION 'Each active project stage template set must define exactly one terminal stage.';
    END IF;

    IF v_terminal_order <> v_max_order THEN
      RAISE EXCEPTION 'The terminal project stage must have the highest stage_order in its template set.';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.enforce_stage_template_set_valid() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.enforce_stage_template_set_valid() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_company_project_stage_templates_valid_set ON public.company_project_stage_templates;
CREATE CONSTRAINT TRIGGER trg_company_project_stage_templates_valid_set
  AFTER INSERT OR UPDATE OR DELETE ON public.company_project_stage_templates
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION private.enforce_stage_template_set_valid();

-- ----------------------------------------------------------------------------
-- 2. Harden Write-Guard Triggers (M2-02, M2-05)
-- ----------------------------------------------------------------------------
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

  -- Enforce company business_type compatibility at creation (`INSERT`) only so
  -- existing historical projects remain updatable if company business_type narrows later.
  IF TG_OP = 'INSERT' THEN
    IF v_business_type <> 'both' AND v_business_type IS DISTINCT FROM NEW.segment THEN
      RAISE EXCEPTION 'Project segment % is not enabled for this company business type (%).', NEW.segment, v_business_type;
    END IF;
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
     OR NEW.is_mandatory IS DISTINCT FROM OLD.is_mandatory
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Project stage identity, ordering, and mandatory/terminal flags cannot be changed.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_project_stage_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_project_stage_write() FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. Harden Progress Synchronization (Mandatory Stages Prerequisite — M2-02)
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
  v_incomplete_mandatory integer := 0;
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
    COUNT(*) FILTER (WHERE ps.is_mandatory AND NOT ps.is_terminal AND ps.status <> 'completed')::integer,
    BOOL_OR(ps.is_terminal AND ps.status = 'completed'),
    BOOL_OR(ps.status <> 'pending')
  INTO v_completed, v_effective_total, v_incomplete_mandatory, v_terminal_completed, v_any_started
  FROM public.project_stages ps
  WHERE ps.company_id = _company_id
    AND ps.project_id = _project_id;

  IF COALESCE(v_terminal_completed, false) AND COALESCE(v_incomplete_mandatory, 0) > 0 THEN
    RAISE EXCEPTION 'Cannot mark project completed while mandatory EPC stages remain incomplete.';
  END IF;

  v_effective_total := GREATEST(COALESCE(v_effective_total, 0), 1);
  v_completed := COALESCE(v_completed, 0);
  v_progress := pg_catalog.round((v_completed::numeric * 100.0) / v_effective_total::numeric, 2);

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
-- 4. Remediate Security-Definer RPCs (M2-01, M2-02, M2-03, M2-04)
-- ----------------------------------------------------------------------------

-- A. Accepted Quotation -> Project Conversion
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
  v_resolved_segment text;
  v_tpl_total integer := 0;
  v_tpl_terminal integer := 0;
  v_tpl_max_order integer := 0;
  v_tpl_terminal_order integer := 0;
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
    SELECT qai.actor_user_id, qai.quotation_id, qai.resource_id, qai.response_message
    INTO v_idemp
    FROM public.quotation_action_idempotency qai
    WHERE qai.company_id = p_company_id
      AND qai.action_name = 'convert_to_project'
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;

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
  IF v_site_address IS NOT NULL THEN
    v_site_address := pg_catalog.left(v_site_address, 500);
    IF pg_catalog.char_length(v_site_address) < 2 THEN
      v_site_address := NULL;
    END IF;
  END IF;

  v_roof_type := NULLIF(pg_catalog.btrim(COALESCE(v_quote.site_survey_snapshot->>'roof_type', '')), '');
  v_discom_name := NULLIF(pg_catalog.btrim(COALESCE(v_quote.site_survey_snapshot->>'discom_name', '')), '');
  v_sanctioned_load := CASE
    WHEN (v_quote.site_survey_snapshot->>'sanctioned_load_kw') ~ '^[0-9]+(?:\.[0-9]+)?$'
      THEN (v_quote.site_survey_snapshot->>'sanctioned_load_kw')::numeric(10, 2)
    ELSE NULL
  END;

  -- Check custom stage template configuration BEFORE mutating counters or projects
  SELECT COUNT(*)
  INTO v_template_count
  FROM public.company_project_stage_templates tpl
  WHERE tpl.company_id = p_company_id
    AND tpl.is_active = true
    AND tpl.segment IN (v_quote.segment, 'all');

  IF v_template_count > 0 THEN
    v_resolved_segment := CASE
      WHEN EXISTS (
        SELECT 1
        FROM public.company_project_stage_templates s2
        WHERE s2.company_id = p_company_id
          AND s2.is_active = true
          AND s2.segment = v_quote.segment
      ) THEN v_quote.segment
      ELSE 'all'
    END;

    SELECT
      COUNT(*)::integer,
      COUNT(*) FILTER (WHERE tpl.is_terminal)::integer,
      COALESCE(MAX(tpl.stage_order), 0),
      COALESCE(MAX(tpl.stage_order) FILTER (WHERE tpl.is_terminal), 0)
    INTO v_tpl_total, v_tpl_terminal, v_tpl_max_order, v_tpl_terminal_order
    FROM public.company_project_stage_templates tpl
    WHERE tpl.company_id = p_company_id
      AND tpl.is_active = true
      AND tpl.segment = v_resolved_segment;

    IF v_tpl_total = 0 OR v_tpl_terminal <> 1 OR v_tpl_terminal_order <> v_tpl_max_order THEN
      RAISE EXCEPTION 'Custom project stage template configuration is invalid: each active template set must define exactly one terminal stage positioned last.';
    END IF;
  END IF;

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

  IF v_template_count > 0 THEN
    INSERT INTO public.project_stages (
      company_id,
      project_id,
      stage_order,
      stage_key,
      stage_label,
      description,
      status,
      is_terminal,
      is_mandatory,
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
      tpl.is_mandatory OR tpl.is_terminal,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN p_assigned_pm_user_id ELSE NULL END,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN pg_catalog.now() ELSE NULL END
    FROM public.company_project_stage_templates tpl
    WHERE tpl.company_id = p_company_id
      AND tpl.is_active = true
      AND tpl.segment = v_resolved_segment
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
      is_mandatory,
      responsible_user_id,
      started_at
    )
    VALUES
      (p_company_id, v_project.id, 1, 'handover', 'Handover', 'Contract handover, customer dossier review, and site kickoff.', 'in_progress', false, true, p_assigned_pm_user_id, pg_catalog.now()),
      (p_company_id, v_project.id, 2, 'engineering_procurement', 'Engineering & Procurement', 'SLD/BOS freeze, equipment allocation, and dispatch.', 'pending', false, true, NULL, NULL),
      (p_company_id, v_project.id, 3, 'installation', 'Installation', 'Structure mounting, module installation, inverter, and AC/DC wiring.', 'pending', false, true, NULL, NULL),
      (p_company_id, v_project.id, 4, 'discom_net_metering', 'DISCOM Net Metering', 'DISCOM approval, inspection, and bi-directional net-meter installation.', 'pending', false, true, NULL, NULL),
      (p_company_id, v_project.id, 5, 'commissioning', 'Commissioning', 'Grid synchronization, safety testing, and generation validation.', 'pending', false, true, NULL, NULL),
      (p_company_id, v_project.id, 6, 'completed', 'Completed', 'Customer handover documentation and final completion sign-off.', 'pending', true, true, NULL, NULL);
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

-- B. EPC Stage Transition + Full State Machine + Mandatory Stage Enforcement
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
  v_incomplete_mandatory integer := 0;
  v_clean_blocker text;
  v_clean_notes text;
  v_next_responsible uuid;
  v_fingerprint text;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_project_id IS NULL OR p_stage_id IS NULL OR p_target_status IS NULL THEN
    RAISE EXCEPTION 'Company ID, project ID, stage ID, and target status are required.';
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

  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  v_clean_blocker := NULLIF(pg_catalog.btrim(COALESCE(p_blocker_reason, '')), '');
  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  v_fingerprint := pg_catalog.md5(
    p_stage_id::text
    || '|' || p_target_status
    || '|' || COALESCE(p_update_responsible, false)::text || ':' || COALESCE(p_responsible_user_id::text, '')
    || '|' || COALESCE(p_update_due_date, false)::text || ':' || COALESCE(p_target_due_date::text, '')
    || '|' || COALESCE(v_clean_blocker, '')
    || '|' || COALESCE(v_clean_notes, '')
  );

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.actor_user_id, pai.project_id, pai.resource_id, pai.target_fingerprint, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'transition_project_stage'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.project_id IS DISTINCT FROM p_project_id THEN
        RAISE EXCEPTION 'This submission token was already used for another project.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.resource_id IS DISTINCT FROM p_stage_id THEN
        RAISE EXCEPTION 'This submission token was already used for another project stage.'
          USING ERRCODE = '23505';
      END IF;
      IF NULLIF(v_idemp.target_fingerprint, '') IS NOT NULL
         AND v_idemp.target_fingerprint IS DISTINCT FROM v_fingerprint THEN
        RAISE EXCEPTION 'This submission token was already used for different stage transition parameters.'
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

  IF p_target_status = v_stage.status THEN
    RAISE EXCEPTION 'Stage "%" is already in % status.', v_stage.stage_label, v_stage.status;
  END IF;

  IF v_stage.status IN ('completed', 'skipped') THEN
    RAISE EXCEPTION 'Stages in terminal % state cannot be transitioned.', v_stage.status;
  END IF;

  -- Enforce complete TypeScript ALLOWED_PROJECT_STAGE_TRANSITIONS matrix in PostgreSQL
  IF v_stage.status = 'pending'
     AND p_target_status NOT IN ('in_progress', 'blocked', 'delayed', 'completed', 'skipped') THEN
    RAISE EXCEPTION 'Cannot transition stage "%" from pending to %.', v_stage.stage_label, p_target_status;
  ELSIF v_stage.status = 'in_progress'
     AND p_target_status NOT IN ('pending', 'blocked', 'delayed', 'completed') THEN
    RAISE EXCEPTION 'Cannot transition stage "%" from in_progress to %.', v_stage.stage_label, p_target_status;
  ELSIF v_stage.status = 'blocked'
     AND p_target_status NOT IN ('pending', 'in_progress', 'delayed') THEN
    IF p_target_status = 'completed' THEN
      RAISE EXCEPTION 'Blocked stages must resume to In Progress before marking Completed.';
    END IF;
    RAISE EXCEPTION 'Cannot transition stage "%" from blocked to %.', v_stage.stage_label, p_target_status;
  ELSIF v_stage.status = 'delayed'
     AND p_target_status NOT IN ('in_progress', 'blocked', 'completed') THEN
    RAISE EXCEPTION 'Cannot transition stage "%" from delayed to %.', v_stage.stage_label, p_target_status;
  END IF;

  IF v_stage.is_terminal AND p_target_status = 'skipped' THEN
    RAISE EXCEPTION 'The final Completed stage cannot be skipped.';
  END IF;

  IF v_stage.is_mandatory AND p_target_status = 'skipped' THEN
    RAISE EXCEPTION 'Mandatory EPC stage "%" cannot be skipped.', v_stage.stage_label;
  END IF;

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

  IF v_stage.is_terminal AND p_target_status = 'completed' THEN
    SELECT COUNT(*)::integer
    INTO v_incomplete_mandatory
    FROM public.project_stages ps
    WHERE ps.company_id = p_company_id
      AND ps.project_id = p_project_id
      AND ps.is_mandatory = true
      AND ps.is_terminal = false
      AND ps.status <> 'completed';

    IF v_incomplete_mandatory > 0 THEN
      RAISE EXCEPTION 'Cannot mark project completed while mandatory EPC stages remain incomplete.';
    END IF;
  END IF;

  IF p_target_status IN ('blocked', 'delayed')
     AND (v_clean_blocker IS NULL OR pg_catalog.char_length(v_clean_blocker) < 5) THEN
    RAISE EXCEPTION 'Please provide a clear reason (at least 5 characters) when marking a stage %.', p_target_status;
  END IF;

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
      target_fingerprint,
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
      v_fingerprint,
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

-- C. Project Details, Status & PM Assignment (M2-01, M2-03, M2-04)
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
  v_pm_changed boolean := false;
  v_previous_pm_id uuid;
  v_fingerprint text;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_project_id IS NULL THEN
    RAISE EXCEPTION 'Company ID and Project ID are required.';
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

  v_clean_name := pg_catalog.btrim(COALESCE(p_project_name, ''));
  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');
  v_clean_address := NULLIF(pg_catalog.btrim(COALESCE(p_site_address, '')), '');
  v_fingerprint := pg_catalog.md5(
    p_project_id::text
    || '|' || v_clean_name
    || '|' || COALESCE(p_status, '')
    || '|' || COALESCE(p_assigned_pm_user_id::text, '')
    || '|' || COALESCE(p_target_start_date::text, '')
    || '|' || COALESCE(p_expected_completion_date::text, '')
    || '|' || COALESCE(v_clean_address, '')
    || '|' || COALESCE(v_clean_notes, '')
  );

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.actor_user_id, pai.project_id, pai.resource_id, pai.target_fingerprint, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'update_project_details'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.project_id IS DISTINCT FROM p_project_id OR v_idemp.resource_id IS DISTINCT FROM p_project_id THEN
        RAISE EXCEPTION 'This submission token was already used for another project.'
          USING ERRCODE = '23505';
      END IF;
      IF NULLIF(v_idemp.target_fingerprint, '') IS NOT NULL
         AND v_idemp.target_fingerprint IS DISTINCT FROM v_fingerprint THEN
        RAISE EXCEPTION 'This submission token was already used with different project details.'
          USING ERRCODE = '23505';
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Project details already saved.')
      );
    END IF;
  END IF;

  IF v_project.status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Completed or cancelled projects cannot be modified or reopened.';
  END IF;

  IF p_status = 'completed' THEN
    RAISE EXCEPTION 'Projects become Completed automatically once the final Commissioning and Completed stages finish.';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('active', 'on_hold', 'cancelled') THEN
    RAISE EXCEPTION 'Unsupported project status.';
  END IF;

  v_pm_changed := v_project.assigned_pm_user_id IS DISTINCT FROM p_assigned_pm_user_id;
  IF v_pm_changed AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Only company owners and admins can assign or reassign the primary project manager.'
      USING ERRCODE = '42501';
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

  IF pg_catalog.char_length(v_clean_name) < 2 OR pg_catalog.char_length(v_clean_name) > 160 THEN
    RAISE EXCEPTION 'Project name must be between 2 and 160 characters.';
  END IF;

  IF v_clean_address IS NOT NULL AND (pg_catalog.char_length(v_clean_address) < 2 OR pg_catalog.char_length(v_clean_address) > 500) THEN
    RAISE EXCEPTION 'Site address must be between 2 and 500 characters.';
  END IF;

  v_previous_pm_id := v_project.assigned_pm_user_id;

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

  -- Revoke previous primary PM's stale team membership on reassignment/removal
  IF v_pm_changed AND v_previous_pm_id IS NOT NULL THEN
    DELETE FROM public.project_team_members ptm
    WHERE ptm.company_id = p_company_id
      AND ptm.project_id = p_project_id
      AND ptm.user_id = v_previous_pm_id
      AND ptm.assignment_role = 'project_manager';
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
      p_project_id,
      p_assigned_pm_user_id,
      'project_manager',
      v_actor_id
    )
    ON CONFLICT (company_id, project_id, user_id) DO UPDATE
    SET assignment_role = 'project_manager',
        assigned_by = EXCLUDED.assigned_by;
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
      target_fingerprint,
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
      v_fingerprint,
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
      CASE WHEN v_pm_changed THEN 'project_assigned' ELSE 'project_updated' END,
      v_message,
      'Status: ' || v_project.status,
      pg_catalog.jsonb_build_object(
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'status', v_project.status,
        'pm_changed', v_pm_changed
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

-- D. Team Member Assignment & Removal (M2-01, M2-04)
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
  v_is_admin boolean := false;
  v_project public.projects%ROWTYPE;
  v_existing_member public.project_team_members%ROWTYPE;
  v_member public.project_team_members%ROWTYPE;
  v_idemp record;
  v_fingerprint text;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_project_id IS NULL OR p_user_id IS NULL OR p_assignment_role IS NULL THEN
    RAISE EXCEPTION 'Company ID, project ID, user ID, and assignment role are required.';
  END IF;

  IF p_assignment_role NOT IN ('project_manager', 'site_engineer', 'coordinator', 'technician', 'observer') THEN
    RAISE EXCEPTION 'Unsupported project team assignment role (%).', p_assignment_role;
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to assign team members on this project.'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin := private.has_active_company_role(p_company_id, ARRAY['owner', 'company_admin']);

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

  v_fingerprint := p_user_id::text || ':' || p_assignment_role;

  IF p_submission_token IS NOT NULL THEN
    SELECT pai.actor_user_id, pai.project_id, pai.resource_id, pai.target_fingerprint, pai.response_message
    INTO v_idemp
    FROM public.project_action_idempotency pai
    WHERE pai.company_id = p_company_id
      AND pai.action_name = 'assign_project_member'
      AND pai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.project_id IS DISTINCT FROM p_project_id THEN
        RAISE EXCEPTION 'This submission token was already used for another project.'
          USING ERRCODE = '23505';
      END IF;
      IF NULLIF(v_idemp.target_fingerprint, '') IS NOT NULL
         AND v_idemp.target_fingerprint IS DISTINCT FROM v_fingerprint THEN
        RAISE EXCEPTION 'This submission token was already used for another user or assignment role.'
          USING ERRCODE = '23505';
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'project_id', v_project.id,
        'member_id', v_idemp.resource_id,
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Team member already assigned.')
      );
    END IF;
  END IF;

  IF v_project.status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Team assignments cannot be modified while project status is %.', v_project.status;
  END IF;

  IF NOT private.is_active_member_of_company(p_company_id, p_user_id) THEN
    RAISE EXCEPTION 'Assigned employee must be an active member of this company.';
  END IF;

  -- Restrict project_manager role assignments & protect primary PM
  IF p_assignment_role = 'project_manager' THEN
    IF NOT v_is_admin THEN
      RAISE EXCEPTION 'Only company owners and company admins can assign the project manager team role.'
        USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.company_memberships cm
      WHERE cm.company_id = p_company_id
        AND cm.user_id = p_user_id
        AND cm.status = 'active'
        AND cm.role IN ('owner', 'company_admin', 'project_manager')
    ) THEN
      RAISE EXCEPTION 'Only an active Owner, Company Admin, or Project Manager can hold the project manager assignment role.';
    END IF;
  END IF;

  IF v_project.assigned_pm_user_id = p_user_id AND p_assignment_role <> 'project_manager' THEN
    RAISE EXCEPTION 'Cannot overwrite or demote the primary assigned project manager team role.';
  END IF;

  SELECT *
  INTO v_existing_member
  FROM public.project_team_members ptm
  WHERE ptm.company_id = p_company_id
    AND ptm.project_id = p_project_id
    AND ptm.user_id = p_user_id
  FOR UPDATE;

  IF FOUND AND v_existing_member.assignment_role = 'project_manager' AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Only company owners and company admins can modify a project manager assignment.'
      USING ERRCODE = '42501';
  END IF;

  -- Non-admins also cannot delegate project access to another PM workspace member
  IF NOT v_is_admin AND EXISTS (
    SELECT 1
    FROM public.company_memberships cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = p_user_id
      AND cm.status = 'active'
      AND cm.role = 'project_manager'
  ) THEN
    RAISE EXCEPTION 'Only company owners and company admins can assign project managers to projects.'
      USING ERRCODE = '42501';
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
      target_fingerprint,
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
      v_fingerprint,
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
      'project_assigned',
      v_project.project_number || ': team member assigned (' || p_assignment_role || ').',
      NULL,
      pg_catalog.jsonb_build_object(
        'project_id', v_project.id,
        'project_number', v_project.project_number,
        'member_user_id', p_user_id,
        'assignment_role', p_assignment_role
      )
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
  v_is_admin boolean := false;
  v_project public.projects%ROWTYPE;
  v_existing_member public.project_team_members%ROWTYPE;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF p_company_id IS NULL OR p_project_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'Company ID, project ID, and user ID are required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'project_manager']
  ) OR NOT private.can_access_project(p_company_id, p_project_id) THEN
    RAISE EXCEPTION 'You do not have permission to update team assignments on this project.'
      USING ERRCODE = '42501';
  END IF;

  v_is_admin := private.has_active_company_role(p_company_id, ARRAY['owner', 'company_admin']);

  SELECT *
  INTO v_project
  FROM public.projects p
  WHERE p.company_id = p_company_id
    AND p.id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Project was not found in your active workspace or you do not have access.';
  END IF;

  IF v_project.status IN ('completed', 'cancelled') THEN
    RAISE EXCEPTION 'Team assignments cannot be modified while project status is %.', v_project.status;
  END IF;

  IF v_project.assigned_pm_user_id = p_user_id THEN
    RAISE EXCEPTION 'Reassign the primary project manager before removing them from the project team.';
  END IF;

  SELECT *
  INTO v_existing_member
  FROM public.project_team_members ptm
  WHERE ptm.company_id = p_company_id
    AND ptm.project_id = p_project_id
    AND ptm.user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object(
      'removed', false,
      'project_id', v_project.id
    );
  END IF;

  IF v_existing_member.assignment_role = 'project_manager' AND NOT v_is_admin THEN
    RAISE EXCEPTION 'Only company owners and company admins can remove a project manager from the project team.'
      USING ERRCODE = '42501';
  END IF;

  DELETE FROM public.project_team_members ptm
  WHERE ptm.company_id = p_company_id
    AND ptm.project_id = p_project_id
    AND ptm.id = v_existing_member.id;

  RETURN pg_catalog.jsonb_build_object(
    'removed', true,
    'project_id', v_project.id
  );
END;
$$;

ALTER FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_project_member_atomic(uuid, uuid, uuid) TO authenticated;
