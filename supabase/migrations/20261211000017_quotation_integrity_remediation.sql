-- ============================================================================
-- Migration 0017: Milestone 2.2 — Quotation Integrity & Idempotency Remediation
--
-- Purpose:
--   Remediates Milestone 2 Final Security Audit findings NEW-01 (HIGH) and
--   NEW-02 (MEDIUM) additively while preserving migrations 0001–0016 untouched:
--
--   NEW-01 (HIGH): Protect `accepted -> converted` quotation transitions
--     1. Enforces at the schema & constraint level that:
--          - `(status = 'converted')` iff `(converted_project_id IS NOT NULL)`
--          - any non-null `(company_id, converted_project_id, id)` references
--            an actual row in `public.projects(company_id, id, source_quotation_id)`.
--     2. Introduces private transaction-scoped `private.conversion_tx_locks`
--        (`REVOKE ALL FROM PUBLIC, anon, authenticated`), written and cleared
--        exclusively inside `public.convert_quotation_to_project_atomic`.
--     3. Hardens `private.guard_quotation_write()` so `NEW.status = 'converted'`
--        and any change to `converted_project_id` / `converted_at` / `converted_by`
--        require `owner`/`company_admin`, a matching `private.conversion_tx_locks`
--        row for the current transaction + actor + quotation + project, and a
--        matching `public.projects` record (`source_quotation_id = quotations.id`).
--     4. Updates `public.transition_quotation_status_atomic()` to explicitly
--        reject `p_target_status = 'converted'`.
--
--   NEW-02 (MEDIUM): Harden Quotation Idempotency Security
--     1. Revokes direct authenticated `INSERT` on `public.quotation_action_idempotency`
--        (dropping `quotation_action_idempotency_insert_scoped`) so only trusted
--        server/RPC helpers persist idempotency tokens (`SELECT` stays RLS-scoped).
--     2. Adds `target_fingerprint text NOT NULL DEFAULT ''` and enforces unique
--        `(company_id, submission_token)` across all quotation actions.
--     3. Replaces `private.acquire_quotation_idempotency_lock`,
--        `private.lookup_quotation_idempotency`, and
--        `private.record_quotation_idempotency_and_activity` to validate
--        `actor_user_id`, `action_name`, `quotation_id`, `resource_id`, and
--        deterministic `target_fingerprint`, rejecting mismatches with `23505`.
--     4. Replaces all quotation/PDF/share/conversion atomic RPCs (`0013`, `0014`,
--        `0016`) to pass deterministic fingerprints, preserving exact retry
--        idempotency and function ownership/grants.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. NEW-01: Structural Conversion Constraints & Private Conversion Lock Table
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.projects'::regclass
      AND conname = 'projects_company_id_source_quotation_unique'
  ) THEN
    ALTER TABLE public.projects
      ADD CONSTRAINT projects_company_id_source_quotation_unique
      UNIQUE (company_id, id, source_quotation_id);
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.quotations'::regclass
      AND conname = 'quotations_converted_requires_project_chk'
  ) THEN
    ALTER TABLE public.quotations
      ADD CONSTRAINT quotations_converted_requires_project_chk
      CHECK (
        (status = 'converted' AND converted_project_id IS NOT NULL)
        OR (status <> 'converted' AND converted_project_id IS NULL)
      )
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.quotations q
    WHERE (q.status = 'converted') IS DISTINCT FROM (q.converted_project_id IS NOT NULL)
  ) THEN
    ALTER TABLE public.quotations
      VALIDATE CONSTRAINT quotations_converted_requires_project_chk;
  END IF;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conrelid = 'public.quotations'::regclass
      AND conname = 'quotations_company_converted_project_source_fkey'
  ) THEN
    ALTER TABLE public.quotations
      ADD CONSTRAINT quotations_company_converted_project_source_fkey
      FOREIGN KEY (company_id, converted_project_id, id)
      REFERENCES public.projects(company_id, id, source_quotation_id)
      ON DELETE RESTRICT
      NOT VALID;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.quotations q
    WHERE q.converted_project_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1
        FROM public.projects p
        WHERE p.company_id = q.company_id
          AND p.id = q.converted_project_id
          AND p.source_quotation_id = q.id
      )
  ) THEN
    ALTER TABLE public.quotations
      VALIDATE CONSTRAINT quotations_company_converted_project_source_fkey;
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS private.conversion_tx_locks (
  tx_id bigint NOT NULL,
  actor_user_id uuid NOT NULL,
  company_id uuid NOT NULL,
  quotation_id uuid NOT NULL,
  project_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  PRIMARY KEY (tx_id, quotation_id)
);

REVOKE ALL ON TABLE private.conversion_tx_locks FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 2. NEW-01: Harden `private.guard_quotation_write()`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION private.guard_quotation_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_business_type text;
  v_survey_lead_id uuid;
  v_calc_lead_id uuid;
  v_calc_survey_id uuid;
  v_parent_group_id uuid;
  v_parent_base_no text;
  v_parent_rev integer;
  v_allocated_no text;
  v_has_rev_lock boolean := false;
  v_has_conv_lock boolean := false;
  v_valid_target_project boolean := false;
  v_is_manager boolean := false;
  v_is_admin boolean := false;
  v_item_count integer := 0;
  v_charge_count integer := 0;
  v_item_gross numeric(14, 2) := 0;
  v_item_discount numeric(14, 2) := 0;
  v_item_taxable numeric(14, 2) := 0;
  v_item_tax numeric(14, 2) := 0;
  v_charge_gross numeric(14, 2) := 0;
  v_charge_discount numeric(14, 2) := 0;
  v_charge_taxable numeric(14, 2) := 0;
  v_charge_tax numeric(14, 2) := 0;
  v_expected_subtotal numeric(14, 2) := 0;
  v_expected_discount numeric(14, 2) := 0;
  v_expected_taxable numeric(14, 2) := 0;
  v_expected_tax numeric(14, 2) := 0;
  v_expected_grand numeric(14, 2) := 0;
  v_li_prod record;
  v_cp record;
  v_line_effective_price numeric(14, 2);
BEGIN
  IF private.jsonb_has_forbidden_key(NEW.customer_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.company_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.technical_assumptions_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.calculator_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.site_survey_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.subsidy_snapshot)
     OR private.jsonb_has_forbidden_key(NEW.payment_milestones_snapshot) THEN
    RAISE EXCEPTION 'Confidential product cost or internal financial fields cannot be stored in customer-facing quotation snapshots.';
  END IF;

  SELECT c.business_type
  INTO v_business_type
  FROM public.companies c
  WHERE c.id = NEW.company_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Company workspace does not exist.';
  END IF;

  IF v_business_type <> 'both' AND v_business_type IS DISTINCT FROM NEW.segment THEN
    RAISE EXCEPTION 'Quotation segment % is not enabled for this company business type (%).', NEW.segment, v_business_type;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    v_is_manager := private.has_active_company_role(
      NEW.company_id,
      ARRAY['owner', 'company_admin', 'sales_manager']
    );
    v_is_admin := private.has_active_company_role(
      NEW.company_id,
      ARRAY['owner', 'company_admin']
    );
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;

    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'New quotations must start in draft status.';
    END IF;

    IF NEW.submitted_for_review_at IS NOT NULL
       OR NEW.submitted_for_review_by IS NOT NULL
       OR NEW.approved_at IS NOT NULL
       OR NEW.approved_by IS NOT NULL
       OR NEW.sent_at IS NOT NULL
       OR NEW.sent_by IS NOT NULL
       OR NEW.customer_responded_at IS NOT NULL
       OR NEW.accepted_at IS NOT NULL
       OR NEW.accepted_by IS NOT NULL
       OR NEW.rejected_at IS NOT NULL
       OR NEW.rejected_by IS NOT NULL
       OR NEW.rejection_reason IS NOT NULL
       OR NEW.expired_at IS NOT NULL
       OR NEW.converted_at IS NOT NULL
       OR NEW.converted_by IS NOT NULL
       OR NEW.converted_project_id IS NOT NULL THEN
      RAISE EXCEPTION 'Lifecycle audit, rejection, and conversion fields cannot be supplied on quotation creation.';
    END IF;

    IF auth.uid() IS NOT NULL
       AND NOT v_is_manager
       AND NEW.assigned_to IS NOT NULL
       AND NEW.assigned_to IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Only owners, company admins, or sales managers can assign quotations to another team member.';
    END IF;

    NEW.is_latest_revision := true;

    IF NEW.parent_quotation_id IS NULL THEN
      NEW.revision_number := 1;
      v_allocated_no := private.allocate_quotation_number(NEW.company_id);
      NEW.base_quotation_number := v_allocated_no;
      NEW.quotation_number := v_allocated_no;
    ELSE
      SELECT EXISTS (
        SELECT 1
        FROM private.revision_tx_locks rtl
        WHERE rtl.tx_id = pg_catalog.txid_current()
          AND rtl.company_id = NEW.company_id
          AND rtl.quotation_id = NEW.parent_quotation_id
      )
      INTO v_has_rev_lock;

      IF NOT v_has_rev_lock THEN
        RAISE EXCEPTION 'Child revisions can only be created through the quotation revision workflow.';
      END IF;

      SELECT q.quotation_group_id, q.base_quotation_number, q.revision_number
      INTO v_parent_group_id, v_parent_base_no, v_parent_rev
      FROM public.quotations q
      WHERE q.company_id = NEW.company_id
        AND q.id = NEW.parent_quotation_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Parent quotation does not belong to this company.';
      END IF;

      NEW.quotation_group_id := v_parent_group_id;
      NEW.base_quotation_number := v_parent_base_no;
      IF NEW.revision_number <= v_parent_rev THEN
        RAISE EXCEPTION 'New revision number must exceed parent revision number (%).', v_parent_rev;
      END IF;
      NEW.quotation_number := v_parent_base_no || '-R' || NEW.revision_number::text;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Quotation id cannot be changed.';
    END IF;
    IF NEW.company_id IS DISTINCT FROM OLD.company_id THEN
      RAISE EXCEPTION 'Quotation company_id cannot be changed.';
    END IF;
    IF NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Quotation created_by cannot be changed.';
    END IF;
    IF NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Quotation created_at cannot be changed.';
    END IF;
    IF NEW.quotation_group_id IS DISTINCT FROM OLD.quotation_group_id
       OR NEW.parent_quotation_id IS DISTINCT FROM OLD.parent_quotation_id
       OR NEW.base_quotation_number IS DISTINCT FROM OLD.base_quotation_number
       OR NEW.quotation_number IS DISTINCT FROM OLD.quotation_number
       OR NEW.revision_number IS DISTINCT FROM OLD.revision_number THEN
      RAISE EXCEPTION 'Quotation numbering and revision lineage cannot be modified directly.';
    END IF;

    IF NEW.is_latest_revision IS DISTINCT FROM OLD.is_latest_revision THEN
      SELECT EXISTS (
        SELECT 1
        FROM private.revision_tx_locks rtl
        WHERE rtl.tx_id = pg_catalog.txid_current()
          AND rtl.company_id = OLD.company_id
          AND rtl.quotation_id = OLD.id
      )
      INTO v_has_rev_lock;

      IF NOT v_has_rev_lock THEN
        RAISE EXCEPTION 'Quotation latest-revision marker cannot be modified directly.';
      END IF;

      IF NEW.status IS DISTINCT FROM OLD.status
         OR NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
         OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
         OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
         OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
         OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
         OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
         OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
         OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
         OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
         OR NEW.expired_at IS DISTINCT FROM OLD.expired_at
         OR NEW.converted_at IS DISTINCT FROM OLD.converted_at
         OR NEW.converted_by IS DISTINCT FROM OLD.converted_by
         OR NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id THEN
        RAISE EXCEPTION 'Lifecycle and conversion metadata cannot be altered while archiving a revision.';
      END IF;

      NEW.updated_at := pg_catalog.now();
      IF auth.uid() IS NOT NULL THEN
        NEW.updated_by := auth.uid();
      END IF;
      RETURN NEW;
    END IF;

    NEW.updated_at := pg_catalog.now();
    IF auth.uid() IS NOT NULL THEN
      NEW.updated_by := auth.uid();
    END IF;

    IF OLD.status = 'converted' AND (
      NEW.status IS DISTINCT FROM 'converted'
      OR NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id
      OR NEW.converted_at IS DISTINCT FROM OLD.converted_at
      OR NEW.converted_by IS DISTINCT FROM OLD.converted_by
    ) THEN
      RAISE EXCEPTION 'Quotations in terminal status (converted) cannot be modified.';
    END IF;

    IF NEW.status = OLD.status THEN
      IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
         OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
         OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
         OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
         OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
         OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
         OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
         OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
         OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
         OR NEW.rejected_at IS DISTINCT FROM OLD.rejected_at
         OR NEW.rejected_by IS DISTINCT FROM OLD.rejected_by
         OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
         OR NEW.expired_at IS DISTINCT FROM OLD.expired_at
         OR NEW.converted_at IS DISTINCT FROM OLD.converted_at
         OR NEW.converted_by IS DISTINCT FROM OLD.converted_by
         OR NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id THEN
        RAISE EXCEPTION 'Lifecycle audit fields cannot be modified without an authorized status transition.';
      END IF;
    ELSE
      IF OLD.status = 'draft' AND NEW.status NOT IN ('in_review', 'approved') THEN
        RAISE EXCEPTION 'Draft quotations can only move to in_review or approved.';
      ELSIF OLD.status = 'in_review' AND NEW.status NOT IN ('draft', 'approved') THEN
        RAISE EXCEPTION 'In-review quotations can only return to draft or move to approved.';
      ELSIF OLD.status = 'approved' AND NEW.status NOT IN ('sent', 'expired') THEN
        RAISE EXCEPTION 'Approved quotations can only move to sent or expired.';
      ELSIF OLD.status = 'sent' AND NEW.status NOT IN ('accepted', 'rejected', 'expired') THEN
        RAISE EXCEPTION 'Sent quotations can only move to accepted, rejected, or expired.';
      ELSIF OLD.status = 'accepted' AND NEW.status <> 'converted' THEN
        RAISE EXCEPTION 'Accepted quotations can only move to converted.';
      ELSIF OLD.status IN ('rejected', 'expired', 'converted') THEN
        RAISE EXCEPTION 'Quotations in terminal status (%) cannot transition directly; create a new revision instead.', OLD.status;
      END IF;

      IF auth.uid() IS NOT NULL THEN
        IF NEW.status = 'approved' AND NOT v_is_manager THEN
          RAISE EXCEPTION 'Only owners, company admins, or sales managers can approve quotations.';
        END IF;

        IF NEW.status IN ('sent', 'accepted', 'rejected', 'expired')
           AND NOT v_is_manager THEN
          RAISE EXCEPTION 'Only owners, company admins, or sales managers can send or record quotation outcomes.';
        END IF;

        IF NEW.status = 'converted' AND NOT v_is_admin THEN
          RAISE EXCEPTION 'Only company owners and company admins can convert accepted quotations into projects.'
            USING ERRCODE = '42501';
        END IF;

        IF OLD.status = 'in_review' AND NEW.status = 'draft'
           AND NOT v_is_manager
           AND OLD.created_by IS DISTINCT FROM auth.uid() THEN
          RAISE EXCEPTION 'Only reviewers or the draft creator can return an in-review quotation to draft.';
        END IF;
      END IF;

      IF NEW.status <> 'rejected' AND NEW.status <> 'draft'
         AND NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason THEN
        RAISE EXCEPTION 'Rejection reason can only be recorded when rejecting a sent quotation.';
      END IF;

      IF NEW.status <> 'converted' AND NEW.converted_project_id IS NOT NULL THEN
        RAISE EXCEPTION 'Converted project reference can only be recorded when converting an accepted quotation.';
      END IF;

      IF NEW.status <> 'converted' AND NEW.status <> 'draft'
         AND NEW.converted_project_id IS DISTINCT FROM OLD.converted_project_id THEN
        RAISE EXCEPTION 'Converted project reference can only be recorded when converting an accepted quotation.';
      END IF;

      IF NEW.status = 'draft' THEN
        NEW.submitted_for_review_at := NULL;
        NEW.submitted_for_review_by := NULL;
        NEW.approved_at := NULL;
        NEW.approved_by := NULL;
        NEW.sent_at := NULL;
        NEW.sent_by := NULL;
        NEW.customer_responded_at := NULL;
        NEW.accepted_at := NULL;
        NEW.accepted_by := NULL;
        NEW.rejected_at := NULL;
        NEW.rejected_by := NULL;
        NEW.rejection_reason := NULL;
        NEW.expired_at := NULL;
        NEW.converted_at := NULL;
        NEW.converted_by := NULL;
        NEW.converted_project_id := NULL;
      ELSIF NEW.status = 'in_review' THEN
        IF NEW.approved_at IS NOT NULL OR NEW.approved_by IS NOT NULL
           OR NEW.sent_at IS NOT NULL OR NEW.sent_by IS NOT NULL
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Downstream approval or outcome audit fields cannot be populated when submitting for review.';
        END IF;
        NEW.submitted_for_review_at := pg_catalog.now();
        NEW.submitted_for_review_by := COALESCE(auth.uid(), OLD.submitted_for_review_by);
      ELSIF NEW.status = 'approved' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.sent_at IS NOT NULL OR NEW.sent_by IS NOT NULL
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when approving a quotation.';
        END IF;
        NEW.approved_at := pg_catalog.now();
        NEW.approved_by := COALESCE(auth.uid(), OLD.approved_by);
      ELSIF NEW.status = 'sent' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.customer_responded_at IS NOT NULL
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when sending a quotation.';
        END IF;
        NEW.sent_at := pg_catalog.now();
        NEW.sent_by := COALESCE(auth.uid(), OLD.sent_by);
        NEW.issue_date := COALESCE(
          OLD.issue_date,
          (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date
        );
      ELSIF NEW.status = 'accepted' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when accepting a quotation.';
        END IF;
        NEW.accepted_at := pg_catalog.now();
        NEW.accepted_by := COALESCE(auth.uid(), OLD.accepted_by);
        NEW.customer_responded_at := pg_catalog.now();
      ELSIF NEW.status = 'rejected' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when rejecting a quotation.';
        END IF;
        NEW.rejected_at := pg_catalog.now();
        NEW.rejected_by := COALESCE(auth.uid(), OLD.rejected_by);
        NEW.customer_responded_at := pg_catalog.now();
      ELSIF NEW.status = 'expired' THEN
        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
           OR NEW.accepted_at IS NOT NULL OR NEW.accepted_by IS NOT NULL
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.converted_at IS NOT NULL OR NEW.converted_by IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when expiring a quotation.';
        END IF;
        NEW.expired_at := pg_catalog.now();
      ELSIF NEW.status = 'converted' THEN
        IF NOT OLD.is_latest_revision THEN
          RAISE EXCEPTION 'Only the latest revision of an accepted quotation can be converted to a project.';
        END IF;

        IF NEW.converted_project_id IS NULL THEN
          RAISE EXCEPTION 'Converted quotation must reference a valid same-company project.';
        END IF;

        -- Enforce private transaction-scoped authorization created exclusively by
        -- `public.convert_quotation_to_project_atomic`. Never trusts GUCs.
        SELECT EXISTS (
          SELECT 1
          FROM private.conversion_tx_locks ctl
          WHERE ctl.tx_id = pg_catalog.txid_current()
            AND ctl.company_id = NEW.company_id
            AND ctl.quotation_id = NEW.id
            AND ctl.project_id = NEW.converted_project_id
            AND (auth.uid() IS NULL OR ctl.actor_user_id = auth.uid())
        )
        INTO v_has_conv_lock;

        IF NOT v_has_conv_lock THEN
          RAISE EXCEPTION 'Accepted quotations can only be converted through the atomic project conversion workflow.'
            USING ERRCODE = '42501';
        END IF;

        SELECT EXISTS (
          SELECT 1
          FROM public.projects p
          WHERE p.company_id = NEW.company_id
            AND p.id = NEW.converted_project_id
            AND p.source_quotation_id = NEW.id
        )
        INTO v_valid_target_project;

        IF NOT v_valid_target_project THEN
          RAISE EXCEPTION 'Converted quotation must reference a same-company project created from this exact quotation.';
        END IF;

        IF NEW.submitted_for_review_at IS DISTINCT FROM OLD.submitted_for_review_at
           OR NEW.submitted_for_review_by IS DISTINCT FROM OLD.submitted_for_review_by
           OR NEW.approved_at IS DISTINCT FROM OLD.approved_at
           OR NEW.approved_by IS DISTINCT FROM OLD.approved_by
           OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
           OR NEW.sent_by IS DISTINCT FROM OLD.sent_by
           OR NEW.customer_responded_at IS DISTINCT FROM OLD.customer_responded_at
           OR NEW.accepted_at IS DISTINCT FROM OLD.accepted_at
           OR NEW.accepted_by IS DISTINCT FROM OLD.accepted_by
           OR NEW.rejected_at IS NOT NULL OR NEW.rejected_by IS NOT NULL
           OR NEW.expired_at IS NOT NULL THEN
          RAISE EXCEPTION 'Unrelated lifecycle audit fields cannot be modified when converting a quotation.';
        END IF;

        NEW.converted_at := pg_catalog.now();
        NEW.converted_by := COALESCE(auth.uid(), OLD.converted_by);
      END IF;
    END IF;

    IF OLD.status <> 'draft' THEN
      IF NEW.lead_id IS DISTINCT FROM OLD.lead_id
         OR NEW.site_survey_id IS DISTINCT FROM OLD.site_survey_id
         OR NEW.solar_calculation_id IS DISTINCT FROM OLD.solar_calculation_id
         OR NEW.segment IS DISTINCT FROM OLD.segment
         OR NEW.title IS DISTINCT FROM OLD.title
         OR NEW.assigned_to IS DISTINCT FROM OLD.assigned_to
         OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
         OR (NOT (OLD.status = 'approved' AND NEW.status = 'sent')
             AND NEW.issue_date IS DISTINCT FROM OLD.issue_date)
         OR NEW.customer_name IS DISTINCT FROM OLD.customer_name
         OR NEW.customer_contact_person IS DISTINCT FROM OLD.customer_contact_person
         OR NEW.customer_email IS DISTINCT FROM OLD.customer_email
         OR NEW.customer_phone IS DISTINCT FROM OLD.customer_phone
         OR NEW.customer_address IS DISTINCT FROM OLD.customer_address
         OR NEW.customer_city IS DISTINCT FROM OLD.customer_city
         OR NEW.customer_state IS DISTINCT FROM OLD.customer_state
         OR NEW.customer_gstin IS DISTINCT FROM OLD.customer_gstin
         OR NEW.customer_snapshot IS DISTINCT FROM OLD.customer_snapshot
         OR NEW.company_legal_name IS DISTINCT FROM OLD.company_legal_name
         OR NEW.company_gstin IS DISTINCT FROM OLD.company_gstin
         OR NEW.company_registered_address IS DISTINCT FROM OLD.company_registered_address
         OR NEW.company_contact_email IS DISTINCT FROM OLD.company_contact_email
         OR NEW.company_contact_phone IS DISTINCT FROM OLD.company_contact_phone
         OR NEW.company_logo_url IS DISTINCT FROM OLD.company_logo_url
         OR NEW.company_primary_color IS DISTINCT FROM OLD.company_primary_color
         OR NEW.company_signatory_name IS DISTINCT FROM OLD.company_signatory_name
         OR NEW.company_signatory_designation IS DISTINCT FROM OLD.company_signatory_designation
         OR NEW.company_snapshot IS DISTINCT FROM OLD.company_snapshot
         OR NEW.system_capacity_kw IS DISTINCT FROM OLD.system_capacity_kw
         OR NEW.panel_summary IS DISTINCT FROM OLD.panel_summary
         OR NEW.inverter_summary IS DISTINCT FROM OLD.inverter_summary
         OR NEW.estimated_monthly_generation_kwh IS DISTINCT FROM OLD.estimated_monthly_generation_kwh
         OR NEW.estimated_annual_generation_kwh IS DISTINCT FROM OLD.estimated_annual_generation_kwh
         OR NEW.technical_assumptions_snapshot IS DISTINCT FROM OLD.technical_assumptions_snapshot
         OR NEW.calculator_snapshot IS DISTINCT FROM OLD.calculator_snapshot
         OR NEW.site_survey_snapshot IS DISTINCT FROM OLD.site_survey_snapshot
         OR NEW.currency_code IS DISTINCT FROM OLD.currency_code
         OR NEW.tax_mode IS DISTINCT FROM OLD.tax_mode
         OR NEW.subtotal_inr IS DISTINCT FROM OLD.subtotal_inr
         OR NEW.discount_inr IS DISTINCT FROM OLD.discount_inr
         OR NEW.taxable_amount_inr IS DISTINCT FROM OLD.taxable_amount_inr
         OR NEW.cgst_inr IS DISTINCT FROM OLD.cgst_inr
         OR NEW.sgst_inr IS DISTINCT FROM OLD.sgst_inr
         OR NEW.igst_inr IS DISTINCT FROM OLD.igst_inr
         OR NEW.total_tax_inr IS DISTINCT FROM OLD.total_tax_inr
         OR NEW.grand_total_inr IS DISTINCT FROM OLD.grand_total_inr
         OR NEW.advance_amount_inr IS DISTINCT FROM OLD.advance_amount_inr
         OR NEW.balance_amount_inr IS DISTINCT FROM OLD.balance_amount_inr
         OR NEW.indicative_subsidy_inr IS DISTINCT FROM OLD.indicative_subsidy_inr
         OR NEW.subsidy_snapshot IS DISTINCT FROM OLD.subsidy_snapshot
         OR NEW.payment_milestones_snapshot IS DISTINCT FROM OLD.payment_milestones_snapshot
         OR NEW.customer_notes IS DISTINCT FROM OLD.customer_notes
         OR NEW.terms_and_conditions IS DISTINCT FROM OLD.terms_and_conditions
         OR NEW.footer_text IS DISTINCT FROM OLD.footer_text THEN
        RAISE EXCEPTION 'Locked quotation fields cannot be modified once status leaves draft.';
      END IF;

      IF NEW.internal_review_notes IS DISTINCT FROM OLD.internal_review_notes
         AND auth.uid() IS NOT NULL
         AND NOT v_is_manager THEN
        RAISE EXCEPTION 'Only managers or admins can update internal review notes on locked quotations.';
      END IF;
    END IF;

    IF NEW.status <> 'draft' THEN
      PERFORM 1
      FROM public.quotations q
      WHERE q.company_id = NEW.company_id
        AND q.id = NEW.id
      FOR UPDATE;

      SELECT
        COUNT(*)::integer,
        COALESCE(SUM(pg_catalog.round(li.quantity * li.unit_selling_price_inr, 2)), 0),
        COALESCE(SUM(li.discount_amount_inr), 0),
        COALESCE(SUM(li.line_subtotal_inr), 0),
        COALESCE(SUM(li.tax_amount_inr), 0)
      INTO v_item_count, v_item_gross, v_item_discount, v_item_taxable, v_item_tax
      FROM public.quotation_line_items li
      WHERE li.company_id = NEW.company_id
        AND li.quotation_id = NEW.id;

      SELECT
        COUNT(*)::integer,
        COALESCE(SUM(pg_catalog.round(cc.quantity * cc.unit_price_inr, 2)), 0),
        COALESCE(SUM(cc.discount_amount_inr), 0),
        COALESCE(SUM(cc.subtotal_inr), 0),
        COALESCE(SUM(cc.tax_amount_inr), 0)
      INTO v_charge_count, v_charge_gross, v_charge_discount, v_charge_taxable, v_charge_tax
      FROM public.quotation_custom_charges cc
      WHERE cc.company_id = NEW.company_id
        AND cc.quotation_id = NEW.id;

      IF (v_item_count + v_charge_count) = 0 THEN
        RAISE EXCEPTION 'Empty quotations with no line items or custom charges cannot be submitted, approved, or sent.';
      END IF;

      v_expected_subtotal := pg_catalog.round(v_item_gross + v_charge_gross, 2);
      v_expected_discount := pg_catalog.round(v_item_discount + v_charge_discount, 2);
      v_expected_taxable := pg_catalog.round(v_item_taxable + v_charge_taxable, 2);
      v_expected_tax := pg_catalog.round(v_item_tax + v_charge_tax, 2);
      v_expected_grand := pg_catalog.round(v_expected_taxable + v_expected_tax, 2);

      IF NEW.subtotal_inr IS DISTINCT FROM v_expected_subtotal
         OR NEW.discount_inr IS DISTINCT FROM v_expected_discount
         OR NEW.taxable_amount_inr IS DISTINCT FROM v_expected_taxable
         OR NEW.total_tax_inr IS DISTINCT FROM v_expected_tax
         OR NEW.grand_total_inr IS DISTINCT FROM v_expected_grand THEN
        RAISE EXCEPTION 'Quotation header totals do not reconcile with line items and custom charges.';
      END IF;

      IF OLD.status IN ('draft', 'in_review')
         AND NEW.status IN ('in_review', 'approved') THEN
        FOR v_li_prod IN
          SELECT
            li.id,
            li.company_product_id,
            li.product_name,
            li.unit_selling_price_inr,
            li.discount_pct
          FROM public.quotation_line_items li
          WHERE li.company_id = NEW.company_id
            AND li.quotation_id = NEW.id
            AND li.company_product_id IS NOT NULL
          ORDER BY li.company_product_id, li.id
        LOOP
          SELECT
            cp.company_id,
            cp.is_archived,
            cp.is_available,
            cp.segment_compatibility,
            cp.min_selling_price_inr
          INTO v_cp
          FROM public.company_products cp
          WHERE cp.company_id = NEW.company_id
            AND cp.id = v_li_prod.company_product_id
          FOR SHARE;

          IF NOT FOUND OR v_cp.company_id IS DISTINCT FROM NEW.company_id THEN
            RAISE EXCEPTION 'Linked product does not belong to this company.'
              USING ERRCODE = 'foreign_key_violation';
          END IF;

          IF v_cp.is_archived THEN
            RAISE EXCEPTION 'Archived company products cannot be included when submitting or approving quotations (%).', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;

          IF NOT v_cp.is_available THEN
            RAISE EXCEPTION 'Unavailable company products cannot be included when submitting or approving quotations (%).', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;

          IF v_cp.segment_compatibility <> 'both'
             AND v_cp.segment_compatibility IS DISTINCT FROM NEW.segment THEN
            RAISE EXCEPTION 'Selected company product (%) is not compatible with quotation segment (%).', v_li_prod.product_name, NEW.segment
              USING ERRCODE = 'check_violation';
          END IF;

          v_line_effective_price := pg_catalog.round(
            v_li_prod.unit_selling_price_inr * (1.0 - (v_li_prod.discount_pct / 100.0)),
            2
          );

          IF v_cp.min_selling_price_inr IS NOT NULL AND (
            v_li_prod.unit_selling_price_inr < v_cp.min_selling_price_inr
            OR v_line_effective_price < v_cp.min_selling_price_inr
          ) THEN
            RAISE EXCEPTION 'Product selling price for (%) is below the configured minimum selling price.', v_li_prod.product_name
              USING ERRCODE = 'check_violation';
          END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;

  IF NEW.assigned_to IS NOT NULL
     AND NOT private.is_active_member_of_company(NEW.company_id, NEW.assigned_to) THEN
    RAISE EXCEPTION 'Assigned team member must be an active member of this company.';
  END IF;

  IF NEW.lead_id IS NOT NULL THEN
    PERFORM 1
    FROM public.leads l
    WHERE l.company_id = NEW.company_id
      AND l.id = NEW.lead_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked lead does not belong to this company.';
    END IF;
  END IF;

  IF NEW.site_survey_id IS NOT NULL THEN
    SELECT s.lead_id
    INTO v_survey_lead_id
    FROM public.site_surveys s
    WHERE s.company_id = NEW.company_id
      AND s.id = NEW.site_survey_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked site survey does not belong to this company.';
    END IF;

    IF NEW.lead_id IS NULL THEN
      NEW.lead_id := v_survey_lead_id;
    ELSIF v_survey_lead_id IS DISTINCT FROM NEW.lead_id THEN
      RAISE EXCEPTION 'Linked site survey does not belong to the selected lead.';
    END IF;
  END IF;

  IF NEW.solar_calculation_id IS NOT NULL THEN
    SELECT sc.lead_id, sc.survey_id
    INTO v_calc_lead_id, v_calc_survey_id
    FROM public.solar_calculations sc
    WHERE sc.company_id = NEW.company_id
      AND sc.id = NEW.solar_calculation_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked solar calculation does not belong to this company.';
    END IF;

    IF v_calc_lead_id IS NOT NULL AND NEW.lead_id IS NOT NULL AND v_calc_lead_id IS DISTINCT FROM NEW.lead_id THEN
      RAISE EXCEPTION 'Linked solar calculation belongs to a different lead.';
    END IF;

    IF v_calc_survey_id IS NOT NULL AND NEW.site_survey_id IS NOT NULL AND v_calc_survey_id IS DISTINCT FROM NEW.site_survey_id THEN
      RAISE EXCEPTION 'Linked solar calculation belongs to a different site survey.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_write() FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 3. NEW-02: Harden `public.quotation_action_idempotency` Schema & Helpers
-- ----------------------------------------------------------------------------
DROP POLICY IF EXISTS quotation_action_idempotency_insert_scoped ON public.quotation_action_idempotency;

REVOKE ALL ON public.quotation_action_idempotency FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.quotation_action_idempotency TO authenticated;

ALTER TABLE public.quotation_action_idempotency
  ADD COLUMN IF NOT EXISTS target_fingerprint text NOT NULL DEFAULT '';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.quotation_action_idempotency qai
    GROUP BY qai.company_id, qai.submission_token
    HAVING COUNT(*) > 1
  ) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS quotation_action_idempotency_company_token_uidx
      ON public.quotation_action_idempotency (company_id, submission_token);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.acquire_quotation_idempotency_lock(
  _company_id uuid,
  _action_name text,
  _submission_token uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  IF _submission_token IS NOT NULL THEN
    -- Lock on (company_id, submission_token) across all actions so concurrent
    -- cross-action token collisions serialize cleanly before lookup/insert.
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        _company_id::text || ':quotation_idempotency:' || _submission_token::text,
        0
      )
    );
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION private.acquire_quotation_idempotency_lock(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.acquire_quotation_idempotency_lock(uuid, text, uuid) TO authenticated, service_role;

DROP FUNCTION IF EXISTS private.lookup_quotation_idempotency(uuid, text, uuid);

CREATE OR REPLACE FUNCTION private.lookup_quotation_idempotency(
  _company_id uuid,
  _action_name text,
  _submission_token uuid,
  _expected_actor_id uuid,
  _expected_quotation_id uuid DEFAULT NULL,
  _expected_resource_id uuid DEFAULT NULL,
  _expected_fingerprint text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.quotation_action_idempotency%ROWTYPE;
BEGIN
  IF _submission_token IS NULL THEN
    RETURN NULL::jsonb;
  END IF;

  IF _expected_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  SELECT *
  INTO v_row
  FROM public.quotation_action_idempotency qai
  WHERE qai.company_id = _company_id
    AND qai.submission_token = _submission_token
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL::jsonb;
  END IF;

  IF v_row.actor_user_id IS DISTINCT FROM _expected_actor_id THEN
    RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
      USING ERRCODE = '23505';
  END IF;

  IF v_row.action_name IS DISTINCT FROM _action_name THEN
    RAISE EXCEPTION 'This submission token was already used for another quotation operation (%).', v_row.action_name
      USING ERRCODE = '23505';
  END IF;

  IF _expected_quotation_id IS NOT NULL
     AND v_row.quotation_id IS DISTINCT FROM _expected_quotation_id THEN
    RAISE EXCEPTION 'This submission token was already used for another quotation.'
      USING ERRCODE = '23505';
  END IF;

  IF _expected_resource_id IS NOT NULL
     AND v_row.resource_id IS DISTINCT FROM _expected_resource_id THEN
    RAISE EXCEPTION 'This submission token was already used for another quotation record.'
      USING ERRCODE = '23505';
  END IF;

  IF NULLIF(v_row.target_fingerprint, '') IS NOT NULL
     AND NULLIF(_expected_fingerprint, '') IS NOT NULL
     AND v_row.target_fingerprint IS DISTINCT FROM _expected_fingerprint THEN
    RAISE EXCEPTION 'This submission token was already used with different request parameters.'
      USING ERRCODE = '23505';
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_row.quotation_id,
    'quotation_number', v_row.quotation_number,
    'resource_id', v_row.resource_id,
    'already_applied', true,
    'response_message', v_row.response_message
  );
END;
$$;

ALTER FUNCTION private.lookup_quotation_idempotency(uuid, text, uuid, uuid, uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.lookup_quotation_idempotency(uuid, text, uuid, uuid, uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.lookup_quotation_idempotency(uuid, text, uuid, uuid, uuid, uuid, text) TO authenticated, service_role;

DROP FUNCTION IF EXISTS private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb
);

CREATE OR REPLACE FUNCTION private.record_quotation_idempotency_and_activity(
  _company_id uuid,
  _quotation_id uuid,
  _quotation_number text,
  _resource_id uuid,
  _action_name text,
  _submission_token uuid,
  _response_message text,
  _lead_id uuid,
  _activity_type text,
  _activity_summary text,
  _activity_details text DEFAULT NULL,
  _extra_metadata jsonb DEFAULT '{}'::jsonb,
  _target_fingerprint text DEFAULT '',
  _actor_user_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_actor uuid;
  v_metadata jsonb;
BEGIN
  v_actor := COALESCE(auth.uid(), _actor_user_id);
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Authentication required.' USING ERRCODE = '42501';
  END IF;

  IF auth.uid() IS NOT NULL THEN
    IF _actor_user_id IS NOT NULL AND _actor_user_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Actor mismatch while recording quotation activity.' USING ERRCODE = '42501';
    END IF;

    IF NOT private.has_active_company_role(
      _company_id,
      ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
    ) OR NOT private.can_access_quotation(_company_id, _quotation_id) THEN
      RAISE EXCEPTION 'You do not have permission to record quotation idempotency or activity.'
        USING ERRCODE = '42501';
    END IF;

    IF _lead_id IS NOT NULL AND NOT private.can_access_lead(_company_id, _lead_id) THEN
      RAISE EXCEPTION 'You do not have access to the linked lead.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.quotations q
    WHERE q.company_id = _company_id
      AND q.id = _quotation_id
  ) THEN
    RAISE EXCEPTION 'Quotation does not belong to this company.';
  END IF;

  IF _lead_id IS NOT NULL THEN
    v_metadata := pg_catalog.jsonb_build_object(
      'quotation_id', _quotation_id,
      'quotation_number', _quotation_number,
      'resource_id', _resource_id,
      'submission_token', _submission_token
    ) || COALESCE(_extra_metadata, '{}'::jsonb);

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
      _company_id,
      _lead_id,
      v_actor,
      _activity_type,
      pg_catalog.left(pg_catalog.btrim(_activity_summary), 240),
      CASE
        WHEN _activity_details IS NULL OR pg_catalog.btrim(_activity_details) = '' THEN NULL
        ELSE pg_catalog.left(_activity_details, 2000)
      END,
      v_metadata
    );
  END IF;

  IF _submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id,
      actor_user_id,
      action_name,
      submission_token,
      quotation_id,
      quotation_number,
      resource_id,
      target_fingerprint,
      response_message
    )
    VALUES (
      _company_id,
      v_actor,
      _action_name,
      _submission_token,
      _quotation_id,
      _quotation_number,
      _resource_id,
      COALESCE(_target_fingerprint, ''),
      COALESCE(_response_message, '')
    );
  END IF;
END;
$$;

ALTER FUNCTION private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb, text, uuid
) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb, text, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION private.record_quotation_idempotency_and_activity(
  uuid, uuid, text, uuid, text, uuid, text, uuid, text, text, text, jsonb, text, uuid
) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. NEW-01 & NEW-02: Update All 0013 Quotation Atomic RPCs (SECURITY INVOKER)
-- ----------------------------------------------------------------------------

-- A. Atomic Draft Quotation Creation
CREATE OR REPLACE FUNCTION public.create_draft_quotation_atomic(
  p_company_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_segment text;
  v_lead_id uuid;
  v_has_explicit_advance boolean;
  v_explicit_advance numeric;
  v_subsidy_confirmed boolean;
  v_item jsonb;
  v_charge jsonb;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_message text;
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    'create_draft_quotation|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'create_draft_quotation',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'create_draft_quotation',
    p_submission_token,
    v_actor_id,
    NULL,
    NULL,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  v_segment := p_payload->>'segment';
  v_lead_id := NULLIF(p_payload->>'lead_id', '')::uuid;
  v_has_explicit_advance := (p_payload ? 'advance_amount_inr')
    AND pg_catalog.jsonb_typeof(p_payload->'advance_amount_inr') = 'number';
  v_explicit_advance := CASE
    WHEN v_has_explicit_advance THEN (p_payload->>'advance_amount_inr')::numeric
    ELSE NULL
  END;
  v_subsidy_confirmed := COALESCE((p_payload->>'subsidy_eligibility_confirmed')::boolean, false);

  INSERT INTO public.quotations (
    company_id,
    lead_id,
    site_survey_id,
    solar_calculation_id,
    segment,
    title,
    status,
    assigned_to,
    customer_name,
    customer_contact_person,
    customer_email,
    customer_phone,
    customer_address,
    customer_city,
    customer_state,
    customer_gstin,
    customer_snapshot,
    company_legal_name,
    company_gstin,
    company_registered_address,
    company_contact_email,
    company_contact_phone,
    company_logo_url,
    company_primary_color,
    company_signatory_name,
    company_signatory_designation,
    company_snapshot,
    system_capacity_kw,
    panel_summary,
    inverter_summary,
    estimated_monthly_generation_kwh,
    estimated_annual_generation_kwh,
    technical_assumptions_snapshot,
    calculator_snapshot,
    site_survey_snapshot,
    currency_code,
    tax_mode,
    subtotal_inr,
    discount_inr,
    taxable_amount_inr,
    cgst_inr,
    sgst_inr,
    igst_inr,
    total_tax_inr,
    grand_total_inr,
    advance_amount_inr,
    balance_amount_inr,
    indicative_subsidy_inr,
    subsidy_snapshot,
    payment_milestones_snapshot,
    customer_notes,
    terms_and_conditions,
    footer_text,
    internal_review_notes,
    valid_until,
    created_by
  )
  VALUES (
    p_company_id,
    v_lead_id,
    NULLIF(p_payload->>'site_survey_id', '')::uuid,
    NULLIF(p_payload->>'solar_calculation_id', '')::uuid,
    v_segment,
    p_payload->>'title',
    'draft',
    NULLIF(p_payload->>'assigned_to', '')::uuid,
    p_payload->>'customer_name',
    NULLIF(p_payload->>'customer_contact_person', ''),
    NULLIF(p_payload->>'customer_email', ''),
    NULLIF(p_payload->>'customer_phone', ''),
    NULLIF(p_payload->>'customer_address', ''),
    NULLIF(p_payload->>'customer_city', ''),
    NULLIF(p_payload->>'customer_state', ''),
    NULLIF(p_payload->>'customer_gstin', ''),
    COALESCE(p_payload->'customer_snapshot', '{}'::jsonb),
    p_payload->>'company_legal_name',
    NULLIF(p_payload->>'company_gstin', ''),
    NULLIF(p_payload->>'company_registered_address', ''),
    NULLIF(p_payload->>'company_contact_email', ''),
    NULLIF(p_payload->>'company_contact_phone', ''),
    NULLIF(p_payload->>'company_logo_url', ''),
    NULLIF(p_payload->>'company_primary_color', ''),
    NULLIF(p_payload->>'company_signatory_name', ''),
    NULLIF(p_payload->>'company_signatory_designation', ''),
    COALESCE(p_payload->'company_snapshot', '{}'::jsonb),
    NULLIF(p_payload->>'system_capacity_kw', '')::numeric(10, 2),
    NULLIF(p_payload->>'panel_summary', ''),
    NULLIF(p_payload->>'inverter_summary', ''),
    NULLIF(p_payload->>'estimated_monthly_generation_kwh', '')::numeric(12, 2),
    NULLIF(p_payload->>'estimated_annual_generation_kwh', '')::numeric(12, 2),
    pg_catalog.jsonb_build_object(
      'segment', v_segment,
      'has_custom_advance', v_has_explicit_advance
    ),
    COALESCE(p_payload->'calculator_snapshot', '{}'::jsonb),
    COALESCE(p_payload->'site_survey_snapshot', '{}'::jsonb),
    'INR',
    COALESCE(NULLIF(p_payload->>'tax_mode', ''), 'intra_state_cgst_sgst'),
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
    private.build_quotation_subsidy_snapshot(
      v_segment,
      0,
      COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
      v_subsidy_confirmed
    ),
    COALESCE(p_payload->'payment_milestones_snapshot', '[]'::jsonb),
    p_payload->>'customer_notes',
    p_payload->>'terms_and_conditions',
    p_payload->>'footer_text',
    p_payload->>'internal_review_notes',
    NULLIF(p_payload->>'valid_until', '')::date,
    v_actor_id
  )
  RETURNING * INTO v_quote;

  IF pg_catalog.jsonb_typeof(p_payload->'line_items') = 'array' THEN
    FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_payload->'line_items') LOOP
      v_qty := pg_catalog.round((v_item->>'quantity')::numeric, 3);
      v_unit_price := pg_catalog.round((v_item->>'unit_selling_price_inr')::numeric, 2);
      v_disc_pct := pg_catalog.round(COALESCE((v_item->>'discount_pct')::numeric, 0), 2);
      v_tax_pct := pg_catalog.round((v_item->>'tax_rate_pct')::numeric, 2);

      v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
      v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
      v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
      v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
      v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

      IF v_gross > c_max_currency OR v_total > c_max_currency THEN
        RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
      END IF;

      INSERT INTO public.quotation_line_items (
        company_id, quotation_id, company_product_id, item_source,
        product_name, sku, category, brand, model_number, description,
        unit_of_measure, specifications, quantity, unit_selling_price_inr,
        discount_pct, discount_amount_inr, line_subtotal_inr,
        tax_rate_pct, tax_amount_inr, line_total_inr, display_order
      )
      VALUES (
        p_company_id, v_quote.id, NULLIF(v_item->>'company_product_id', '')::uuid,
        COALESCE(NULLIF(v_item->>'item_source', ''), 'product'),
        v_item->>'product_name', NULLIF(v_item->>'sku', ''), NULLIF(v_item->>'category', ''),
        NULLIF(v_item->>'brand', ''), NULLIF(v_item->>'model_number', ''),
        v_item->>'description', COALESCE(NULLIF(v_item->>'unit_of_measure', ''), 'piece'),
        COALESCE(v_item->'specifications', '{}'::jsonb), v_qty, v_unit_price,
        v_disc_pct, v_disc_amt, v_sub, v_tax_pct, v_tax_amt, v_total,
        COALESCE((v_item->>'display_order')::integer, 0)
      );
    END LOOP;
  END IF;

  IF pg_catalog.jsonb_typeof(p_payload->'custom_charges') = 'array' THEN
    FOR v_charge IN SELECT value FROM pg_catalog.jsonb_array_elements(p_payload->'custom_charges') LOOP
      v_qty := pg_catalog.round((v_charge->>'quantity')::numeric, 3);
      v_unit_price := pg_catalog.round((v_charge->>'unit_price_inr')::numeric, 2);
      v_disc_pct := pg_catalog.round(COALESCE((v_charge->>'discount_pct')::numeric, 0), 2);
      v_tax_pct := pg_catalog.round((v_charge->>'tax_rate_pct')::numeric, 2);

      v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
      v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
      v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
      v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
      v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

      IF v_gross > c_max_currency OR v_total > c_max_currency THEN
        RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
      END IF;

      INSERT INTO public.quotation_custom_charges (
        company_id, quotation_id, charge_category, name, description, unit,
        quantity, unit_price_inr, discount_pct, discount_amount_inr,
        subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr, display_order
      )
      VALUES (
        p_company_id, v_quote.id, COALESCE(NULLIF(v_charge->>'charge_category', ''), 'installation'),
        v_charge->>'name', v_charge->>'description', COALESCE(NULLIF(v_charge->>'unit', ''), 'lot'),
        v_qty, v_unit_price, v_disc_pct, v_disc_amt, v_sub, v_tax_pct, v_tax_amt, v_total,
        COALESCE((v_charge->>'display_order')::integer, 0)
      );
    END LOOP;
  END IF;

  v_quote := private.sync_locked_quotation_totals(
    p_company_id,
    v_quote.id,
    CASE WHEN v_has_explicit_advance THEN 'explicit' ELSE 'milestone' END,
    v_explicit_advance,
    v_subsidy_confirmed
  );

  v_message := 'Draft quotation ' || v_quote.quotation_number || ' created.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_quote.id,
    'create_draft_quotation',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_created',
    'Draft quotation ' || v_quote.quotation_number || ' created (' || v_quote.segment || ').',
    v_quote.title || ' · Grand total: ₹' || pg_catalog.to_char(v_quote.grand_total_inr, 'FM999,999,999,990.00'),
    pg_catalog.jsonb_build_object(
      'segment', v_quote.segment,
      'grand_total_inr', v_quote.grand_total_inr
    ),
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_draft_quotation_atomic(uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_draft_quotation_atomic(uuid, jsonb, uuid) TO authenticated;

-- B. Atomic Draft Quotation Header Update
CREATE OR REPLACE FUNCTION public.update_draft_quotation_header_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_new_segment text;
  v_incompatible_name text;
  v_advance_mode text;
  v_explicit_advance numeric;
  v_subsidy_confirmed boolean;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit editing draft quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_draft_header',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_draft_header',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_quotation_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation % is in % status and cannot be edited.', v_quote.quotation_number, v_quote.status;
  END IF;

  v_new_segment := p_payload->>'segment';

  IF v_new_segment IS DISTINCT FROM v_quote.segment THEN
    SELECT cp.name
    INTO v_incompatible_name
    FROM public.quotation_line_items li
    JOIN public.company_products cp
      ON cp.company_id = li.company_id
     AND cp.id = li.company_product_id
    WHERE li.company_id = p_company_id
      AND li.quotation_id = p_quotation_id
      AND li.company_product_id IS NOT NULL
      AND cp.segment_compatibility <> 'both'
      AND cp.segment_compatibility IS DISTINCT FROM v_new_segment
    LIMIT 1;

    IF FOUND THEN
      RAISE EXCEPTION 'Selected company product (%) is not compatible with quotation segment (%).', v_incompatible_name, v_new_segment;
    END IF;
  END IF;

  v_advance_mode := COALESCE(NULLIF(p_payload->>'advance_mode', ''), 'preserve');
  v_explicit_advance := CASE
    WHEN v_advance_mode = 'explicit' THEN (p_payload->>'advance_amount_inr')::numeric
    ELSE NULL
  END;
  v_subsidy_confirmed := COALESCE((p_payload->>'subsidy_eligibility_confirmed')::boolean, false);

  UPDATE public.quotations
  SET
    site_survey_id = NULLIF(p_payload->>'site_survey_id', '')::uuid,
    solar_calculation_id = NULLIF(p_payload->>'solar_calculation_id', '')::uuid,
    segment = v_new_segment,
    title = p_payload->>'title',
    tax_mode = p_payload->>'tax_mode',
    assigned_to = NULLIF(p_payload->>'assigned_to', '')::uuid,
    valid_until = NULLIF(p_payload->>'valid_until', '')::date,
    system_capacity_kw = NULLIF(p_payload->>'system_capacity_kw', '')::numeric(10, 2),
    panel_summary = NULLIF(p_payload->>'panel_summary', ''),
    inverter_summary = NULLIF(p_payload->>'inverter_summary', ''),
    estimated_monthly_generation_kwh = NULLIF(p_payload->>'estimated_monthly_generation_kwh', '')::numeric(12, 2),
    estimated_annual_generation_kwh = NULLIF(p_payload->>'estimated_annual_generation_kwh', '')::numeric(12, 2),
    site_survey_snapshot = COALESCE(p_payload->'site_survey_snapshot', v_quote.site_survey_snapshot),
    calculator_snapshot = COALESCE(p_payload->'calculator_snapshot', v_quote.calculator_snapshot),
    indicative_subsidy_inr = COALESCE(NULLIF(p_payload->>'indicative_subsidy_inr', '')::numeric(14, 2), 0),
    payment_milestones_snapshot = CASE
      WHEN p_payload ? 'payment_milestones_snapshot'
           AND pg_catalog.jsonb_typeof(p_payload->'payment_milestones_snapshot') = 'array'
        THEN p_payload->'payment_milestones_snapshot'
      ELSE v_quote.payment_milestones_snapshot
    END,
    customer_notes = p_payload->>'customer_notes',
    terms_and_conditions = p_payload->>'terms_and_conditions',
    footer_text = p_payload->>'footer_text',
    internal_review_notes = p_payload->>'internal_review_notes'
  WHERE company_id = p_company_id
    AND id = p_quotation_id
    AND status = 'draft';

  v_quote := private.sync_locked_quotation_totals(
    p_company_id,
    p_quotation_id,
    v_advance_mode,
    v_explicit_advance,
    v_subsidy_confirmed
  );

  v_message := 'Draft quotation updated.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_quote.id,
    'update_draft_header',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Draft quotation ' || v_quote.quotation_number || ' updated.',
    'Grand total: ₹' || pg_catalog.to_char(v_quote.grand_total_inr, 'FM999,999,999,990.00'),
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_draft_quotation_header_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_draft_quotation_header_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- C. Atomic Add Line Item
CREATE OR REPLACE FUNCTION public.add_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_item_source text;
  v_action_name text;
  v_fingerprint text;
  v_cached jsonb;
  v_quote public.quotations%ROWTYPE;
  v_prod public.company_products%ROWTYPE;
  v_company_product_id uuid;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_inserted_id uuid;
  v_prod_name text;
  v_message text;
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_item_source := COALESCE(NULLIF(p_payload->>'item_source', ''), 'product');
  v_action_name := CASE
    WHEN v_item_source = 'custom' THEN 'add_custom_line_item'
    ELSE 'add_product_line_item'
  END;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|' || v_action_name || '|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    v_action_name,
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    v_action_name,
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    NULL,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);

  IF v_item_source = 'product' THEN
    v_company_product_id := NULLIF(p_payload->>'company_product_id', '')::uuid;
    SELECT *
    INTO v_prod
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id
      AND cp.id = v_company_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked product does not belong to this company.';
    END IF;

    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_prod.selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_prod.default_discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_prod.gst_rate_pct),
      2
    );
    v_prod_name := v_prod.name;
  ELSE
    v_company_product_id := NULL;
    v_unit_price := pg_catalog.round((p_payload->>'unit_selling_price_inr')::numeric, 2);
    v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
    v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);
    v_prod_name := p_payload->>'product_name';
  END IF;

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  INSERT INTO public.quotation_line_items (
    company_id, quotation_id, company_product_id, item_source,
    product_name, sku, category, brand, model_number, description,
    unit_of_measure, specifications, quantity, unit_selling_price_inr,
    discount_pct, discount_amount_inr, line_subtotal_inr,
    tax_rate_pct, tax_amount_inr, line_total_inr, display_order
  )
  VALUES (
    p_company_id, p_quotation_id, v_company_product_id, v_item_source,
    v_prod_name,
    CASE WHEN v_item_source = 'product' THEN v_prod.sku ELSE NULLIF(p_payload->>'sku', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.category ELSE NULLIF(p_payload->>'category', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.brand ELSE NULLIF(p_payload->>'brand', '') END,
    CASE WHEN v_item_source = 'product' THEN v_prod.model_number ELSE NULLIF(p_payload->>'model_number', '') END,
    CASE
      WHEN v_item_source = 'product' THEN COALESCE(NULLIF(p_payload->>'description', ''), v_prod.description)
      ELSE NULLIF(p_payload->>'description', '')
    END,
    CASE WHEN v_item_source = 'product' THEN v_prod.unit_of_measure ELSE COALESCE(NULLIF(p_payload->>'unit_of_measure', ''), 'piece') END,
    CASE
      WHEN v_item_source = 'product' THEN COALESCE(p_payload->'specifications', v_prod.specifications, '{}'::jsonb)
      ELSE COALESCE(p_payload->'specifications', '{}'::jsonb)
    END,
    v_qty, v_unit_price, v_disc_pct, v_disc_amt, v_sub,
    v_tax_pct, v_tax_amt, v_total,
    COALESCE((p_payload->>'display_order')::integer, 0)
  )
  RETURNING id INTO v_inserted_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  v_message := CASE
    WHEN v_item_source = 'custom' THEN 'Custom line item added.'
    ELSE 'Product line item added.'
  END;

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_inserted_id,
    v_action_name,
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    CASE
      WHEN v_item_source = 'custom' THEN 'Added custom line item "' || v_prod_name || '" to ' || v_quote.quotation_number || '.'
      ELSE 'Added product "' || v_prod_name || '" to ' || v_quote.quotation_number || '.'
    END,
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_inserted_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_quotation_line_item_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_quotation_line_item_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- D. Atomic Update Draft Line Item
CREATE OR REPLACE FUNCTION public.update_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_line_item_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_existing public.quotation_line_items%ROWTYPE;
  v_prod public.company_products%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_message text := 'Line item updated.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|' || p_line_item_id::text || '|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_line_item',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_line_item',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_line_item_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  SELECT *
  INTO v_existing
  FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = p_quotation_id
    AND li.id = p_line_item_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Line item not found on this quotation.';
  END IF;

  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);

  IF v_existing.item_source = 'product' THEN
    IF v_existing.company_product_id IS NULL THEN
      RAISE EXCEPTION 'The linked catalogue product is no longer eligible. Remove this item and add an active replacement product.';
    END IF;

    SELECT *
    INTO v_prod
    FROM public.company_products cp
    WHERE cp.company_id = p_company_id
      AND cp.id = v_existing.company_product_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Linked product does not belong to this company.';
    END IF;

    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_prod.selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_prod.default_discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_prod.gst_rate_pct),
      2
    );
  ELSE
    v_unit_price := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'unit_selling_price_inr', '')::numeric, v_existing.unit_selling_price_inr),
      2
    );
    v_disc_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, v_existing.discount_pct),
      2
    );
    v_tax_pct := pg_catalog.round(
      COALESCE(NULLIF(p_payload->>'tax_rate_pct', '')::numeric, v_existing.tax_rate_pct),
      2
    );
  END IF;

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  UPDATE public.quotation_line_items
  SET
    product_name = CASE
      WHEN v_existing.item_source = 'custom' THEN COALESCE(NULLIF(p_payload->>'product_name', ''), v_existing.product_name)
      ELSE v_existing.product_name
    END,
    unit_of_measure = CASE
      WHEN v_existing.item_source = 'custom' THEN COALESCE(NULLIF(p_payload->>'unit_of_measure', ''), v_existing.unit_of_measure)
      ELSE v_existing.unit_of_measure
    END,
    description = CASE
      WHEN p_payload ? 'description' THEN p_payload->>'description'
      ELSE v_existing.description
    END,
    quantity = v_qty,
    unit_selling_price_inr = v_unit_price,
    discount_pct = v_disc_pct,
    discount_amount_inr = v_disc_amt,
    line_subtotal_inr = v_sub,
    tax_rate_pct = v_tax_pct,
    tax_amount_inr = v_tax_amt,
    line_total_inr = v_total,
    display_order = COALESCE((p_payload->>'display_order')::integer, v_existing.display_order)
  WHERE company_id = p_company_id
    AND quotation_id = p_quotation_id
    AND id = p_line_item_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_existing.id,
    'update_line_item',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Updated line item "' || v_existing.product_name || '" on ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_existing.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_quotation_line_item_atomic(uuid, uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_quotation_line_item_atomic(uuid, uuid, uuid, jsonb, uuid) TO authenticated;

-- E. Atomic Remove Draft Line Item
CREATE OR REPLACE FUNCTION public.remove_quotation_line_item_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_line_item_id uuid,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_deleted_name text;
  v_message text := 'Line item removed.';
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|remove_line_item|' || p_line_item_id::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'remove_line_item',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'remove_line_item',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_line_item_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  DELETE FROM public.quotation_line_items li
  WHERE li.company_id = p_company_id
    AND li.quotation_id = p_quotation_id
    AND li.id = p_line_item_id
  RETURNING li.product_name INTO v_deleted_name;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Line item not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_line_item_id,
    'remove_line_item',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Removed line item "' || v_deleted_name || '" from ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_line_item_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.remove_quotation_line_item_atomic(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_quotation_line_item_atomic(uuid, uuid, uuid, uuid) TO authenticated;

-- F. Atomic Add Custom Charge
CREATE OR REPLACE FUNCTION public.add_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_inserted_id uuid;
  v_name text;
  v_message text := 'Custom charge added.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|add_custom_charge|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'add_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'add_custom_charge',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    NULL,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_name := p_payload->>'name';
  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);
  v_unit_price := pg_catalog.round((p_payload->>'unit_price_inr')::numeric, 2);
  v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
  v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  INSERT INTO public.quotation_custom_charges (
    company_id, quotation_id, charge_category, name, description, unit,
    quantity, unit_price_inr, discount_pct, discount_amount_inr,
    subtotal_inr, tax_rate_pct, tax_amount_inr, total_inr, display_order
  )
  VALUES (
    p_company_id, p_quotation_id, COALESCE(NULLIF(p_payload->>'charge_category', ''), 'installation'),
    v_name, NULLIF(p_payload->>'description', ''), COALESCE(NULLIF(p_payload->>'unit', ''), 'lot'),
    v_qty, v_unit_price, v_disc_pct, v_disc_amt, v_sub, v_tax_pct, v_tax_amt, v_total,
    COALESCE((p_payload->>'display_order')::integer, 0)
  )
  RETURNING id INTO v_inserted_id;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    v_inserted_id,
    'add_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Added custom charge "' || v_name || '" to ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', v_inserted_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.add_quotation_custom_charge_atomic(uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.add_quotation_custom_charge_atomic(uuid, uuid, jsonb, uuid) TO authenticated;

-- G. Atomic Update Custom Charge
CREATE OR REPLACE FUNCTION public.update_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_charge_id uuid,
  p_payload jsonb,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_qty numeric(12, 3);
  v_unit_price numeric(14, 2);
  v_disc_pct numeric(5, 2);
  v_tax_pct numeric(5, 2);
  v_gross numeric(16, 2);
  v_disc_amt numeric(16, 2);
  v_sub numeric(16, 2);
  v_tax_amt numeric(16, 2);
  v_total numeric(16, 2);
  v_name text;
  v_message text := 'Custom charge updated.';
  c_max_currency CONSTANT numeric := 10000000000.00;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|' || p_charge_id::text || '|' || COALESCE(p_payload, '{}'::jsonb)::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'update_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'update_custom_charge',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_charge_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  v_name := p_payload->>'name';
  v_qty := pg_catalog.round((p_payload->>'quantity')::numeric, 3);
  v_unit_price := pg_catalog.round((p_payload->>'unit_price_inr')::numeric, 2);
  v_disc_pct := pg_catalog.round(COALESCE(NULLIF(p_payload->>'discount_pct', '')::numeric, 0), 2);
  v_tax_pct := pg_catalog.round((p_payload->>'tax_rate_pct')::numeric, 2);

  v_gross := pg_catalog.round(v_qty * v_unit_price, 2);
  v_disc_amt := pg_catalog.round(v_gross * (v_disc_pct / 100.0), 2);
  v_sub := pg_catalog.round(v_gross - v_disc_amt, 2);
  v_tax_amt := pg_catalog.round(v_sub * (v_tax_pct / 100.0), 2);
  v_total := pg_catalog.round(v_sub + v_tax_amt, 2);

  IF v_gross > c_max_currency OR v_total > c_max_currency THEN
    RAISE EXCEPTION 'Currency amount exceeds maximum quotation limit.';
  END IF;

  UPDATE public.quotation_custom_charges
  SET
    charge_category = COALESCE(NULLIF(p_payload->>'charge_category', ''), 'installation'),
    name = v_name,
    description = NULLIF(p_payload->>'description', ''),
    unit = COALESCE(NULLIF(p_payload->>'unit', ''), 'lot'),
    quantity = v_qty,
    unit_price_inr = v_unit_price,
    discount_pct = v_disc_pct,
    discount_amount_inr = v_disc_amt,
    subtotal_inr = v_sub,
    tax_rate_pct = v_tax_pct,
    tax_amount_inr = v_tax_amt,
    total_inr = v_total,
    display_order = COALESCE((p_payload->>'display_order')::integer, 0)
  WHERE company_id = p_company_id
    AND quotation_id = p_quotation_id
    AND id = p_charge_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Custom charge not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_charge_id,
    'update_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Updated custom charge "' || v_name || '" on ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_charge_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_quotation_custom_charge_atomic(uuid, uuid, uuid, jsonb, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_quotation_custom_charge_atomic(uuid, uuid, uuid, jsonb, uuid) TO authenticated;

-- H. Atomic Remove Custom Charge
CREATE OR REPLACE FUNCTION public.remove_quotation_custom_charge_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_charge_id uuid,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_deleted_name text;
  v_message text := 'Custom charge removed.';
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit drafting quotations.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|remove_custom_charge|' || p_charge_id::text
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'remove_custom_charge',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'remove_custom_charge',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_charge_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status <> 'draft' THEN
    RAISE EXCEPTION 'Quotation items and charges cannot be modified after quotation status leaves draft.';
  END IF;

  DELETE FROM public.quotation_custom_charges cc
  WHERE cc.company_id = p_company_id
    AND cc.quotation_id = p_quotation_id
    AND cc.id = p_charge_id
  RETURNING cc.name INTO v_deleted_name;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Custom charge not found on this quotation.';
  END IF;

  v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_quote.id,
    v_quote.quotation_number,
    p_charge_id,
    'remove_custom_charge',
    p_submission_token,
    v_message,
    v_quote.lead_id,
    'quotation_updated',
    'Removed custom charge "' || v_deleted_name || '" from ' || v_quote.quotation_number || '.',
    NULL,
    '{}'::jsonb,
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_quote.id,
    'quotation_number', v_quote.quotation_number,
    'resource_id', p_charge_id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.remove_quotation_custom_charge_atomic(uuid, uuid, uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.remove_quotation_custom_charge_atomic(uuid, uuid, uuid, uuid) TO authenticated;

-- I. Atomic Status Transition (explicitly rejects `converted` per NEW-01)
CREATE OR REPLACE FUNCTION public.transition_quotation_status_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_expected_from_status text,
  p_target_status text,
  p_internal_review_notes text DEFAULT NULL,
  p_update_review_notes boolean DEFAULT false,
  p_rejection_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_quote public.quotations%ROWTYPE;
  v_updated public.quotations%ROWTYPE;
  v_activity_type text;
  v_details text;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit transitioning quotation status.';
  END IF;

  IF p_target_status = 'converted' THEN
    RAISE EXCEPTION 'Quotations can only be converted through the atomic project conversion workflow.'
      USING ERRCODE = '42501';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text
    || '|' || COALESCE(p_target_status, '')
    || '|' || COALESCE(p_update_review_notes, false)::text
    || '|' || COALESCE(p_internal_review_notes, '')
    || '|' || COALESCE(p_rejection_reason, '')
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'transition_status',
    p_submission_token
  );

  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'transition_status',
    p_submission_token,
    v_actor_id,
    p_quotation_id,
    p_quotation_id,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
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

  IF v_quote.status IS DISTINCT FROM p_expected_from_status THEN
    RAISE EXCEPTION 'Quotation status changed concurrently before this update completed.';
  END IF;

  IF p_target_status = 'sent'
     AND v_quote.valid_until IS NOT NULL
     AND v_quote.valid_until < (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date THEN
    RAISE EXCEPTION 'This quotation validity date has already expired. Create a new revision before sending.';
  END IF;

  IF v_quote.status = 'draft' AND p_target_status IN ('in_review', 'approved') THEN
    v_quote := private.sync_locked_quotation_totals(p_company_id, p_quotation_id, 'preserve');
  END IF;

  UPDATE public.quotations
  SET
    status = p_target_status,
    internal_review_notes = CASE
      WHEN COALESCE(p_update_review_notes, false) THEN p_internal_review_notes
      ELSE v_quote.internal_review_notes
    END,
    rejection_reason = CASE
      WHEN p_target_status = 'rejected' THEN p_rejection_reason
      ELSE v_quote.rejection_reason
    END
  WHERE company_id = p_company_id
    AND id = p_quotation_id
    AND status = p_expected_from_status
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation status changed concurrently before this update completed.';
  END IF;

  v_activity_type := CASE p_target_status
    WHEN 'in_review' THEN 'quotation_submitted'
    WHEN 'draft' THEN 'quotation_updated'
    WHEN 'approved' THEN 'quotation_approved'
    WHEN 'sent' THEN 'quotation_sent'
    WHEN 'accepted' THEN 'quotation_accepted'
    WHEN 'rejected' THEN 'quotation_rejected'
    WHEN 'expired' THEN 'quotation_expired'
    ELSE 'quotation_updated'
  END;

  v_details := CASE
    WHEN p_target_status = 'rejected' AND p_rejection_reason IS NOT NULL THEN
      'Reason: ' || p_rejection_reason || ' · Grand total: ₹' || pg_catalog.to_char(v_updated.grand_total_inr, 'FM999,999,999,990.00')
    ELSE
      'Grand total: ₹' || pg_catalog.to_char(v_updated.grand_total_inr, 'FM999,999,999,990.00')
  END;

  v_message := 'Quotation moved to ' || p_target_status || '.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_updated.id,
    v_updated.quotation_number,
    v_updated.id,
    'transition_status',
    p_submission_token,
    v_message,
    v_updated.lead_id,
    v_activity_type,
    'Quotation ' || v_updated.quotation_number || ' moved from ' || v_quote.status || ' to ' || p_target_status || '.',
    v_details,
    pg_catalog.jsonb_build_object(
      'from_status', v_quote.status,
      'to_status', p_target_status
    ),
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_updated.id,
    'quotation_number', v_updated.quotation_number,
    'resource_id', v_updated.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.transition_quotation_status_atomic(
  uuid, uuid, text, text, text, boolean, text, uuid
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transition_quotation_status_atomic(
  uuid, uuid, text, text, text, boolean, text, uuid
) TO authenticated;

-- J. Atomic Revision Creation Wrapper
CREATE OR REPLACE FUNCTION public.create_quotation_revision_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_revision_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_actor_id uuid;
  v_cached jsonb;
  v_fingerprint text;
  v_new_quotation_id uuid;
  v_src_number text;
  v_new_quote public.quotations%ROWTYPE;
  v_message text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Authentication required.';
  END IF;

  IF NOT private.has_active_company_role(
    p_company_id,
    ARRAY['owner', 'company_admin', 'sales_manager', 'sales_executive']
  ) THEN
    RAISE EXCEPTION 'Your role does not permit creating quotation revisions.';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text || '|create_revision|' || COALESCE(pg_catalog.btrim(p_revision_reason), '')
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'create_revision',
    p_submission_token
  );

  -- Parent quotation id is encoded in v_fingerprint because recorded row stores v_new_quote.id
  v_cached := private.lookup_quotation_idempotency(
    p_company_id,
    'create_revision',
    p_submission_token,
    v_actor_id,
    NULL,
    NULL,
    v_fingerprint
  );
  IF v_cached IS NOT NULL THEN
    RETURN v_cached;
  END IF;

  v_new_quotation_id := public.create_quotation_revision(
    p_company_id,
    p_quotation_id,
    p_revision_reason
  );

  SELECT q.quotation_number
  INTO v_src_number
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id;

  SELECT *
  INTO v_new_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = v_new_quotation_id;

  v_message := 'Revision ' || v_new_quote.quotation_number || ' created as a draft.';

  PERFORM private.record_quotation_idempotency_and_activity(
    p_company_id,
    v_new_quote.id,
    v_new_quote.quotation_number,
    v_new_quote.id,
    'create_revision',
    p_submission_token,
    v_message,
    v_new_quote.lead_id,
    'quotation_revised',
    'Created revision ' || v_new_quote.quotation_number || ' from ' || COALESCE(v_src_number, p_quotation_id::text) || '.',
    CASE
      WHEN p_revision_reason IS NOT NULL AND pg_catalog.btrim(p_revision_reason) <> '' THEN 'Reason: ' || p_revision_reason
      ELSE NULL
    END,
    pg_catalog.jsonb_build_object(
      'source_quotation_id', p_quotation_id,
      'source_quotation_number', COALESCE(v_src_number, '')
    ),
    v_fingerprint,
    v_actor_id
  );

  RETURN pg_catalog.jsonb_build_object(
    'quotation_id', v_new_quote.id,
    'quotation_number', v_new_quote.quotation_number,
    'resource_id', v_new_quote.id,
    'already_applied', false,
    'response_message', v_message
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_quotation_revision_atomic(uuid, uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_quotation_revision_atomic(uuid, uuid, text, uuid) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. NEW-02: Update 0014 Service-Role Quotation RPCs for Scoped Idempotency
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_quotation_pdf_document_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_actor_user_id uuid,
  p_document_id uuid,
  p_revision_number integer,
  p_expected_status text,
  p_expected_updated_at timestamptz,
  p_snapshot_hash text,
  p_pdf_sha256 text,
  p_template_version text,
  p_file_size_bytes integer,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_idemp record;
  v_existing_doc public.quotation_pdf_documents%ROWTYPE;
  v_inserted_doc public.quotation_pdf_documents%ROWTYPE;
  v_storage_path text;
  v_success_message text;
BEGIN
  IF p_company_id IS NULL
     OR p_quotation_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_document_id IS NULL
     OR p_expected_updated_at IS NULL THEN
    RAISE EXCEPTION 'Missing required quotation PDF persistence parameters.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.company_memberships cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = p_actor_user_id
      AND cm.status = 'active'
      AND cm.role IN ('owner', 'company_admin', 'sales_manager')
  ) THEN
    RAISE EXCEPTION 'You do not have permission to generate official quotation PDFs in this workspace.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'generate_pdf',
    p_submission_token
  );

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
    SELECT qai.actor_user_id, qai.action_name, qai.quotation_id, qai.resource_id, qai.response_message
    INTO v_idemp
    FROM public.quotation_action_idempotency qai
    WHERE qai.company_id = p_company_id
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM p_actor_user_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.action_name IS DISTINCT FROM 'generate_pdf' THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation operation.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.quotation_id IS DISTINCT FROM p_quotation_id THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation.'
          USING ERRCODE = '23505';
      END IF;

      SELECT *
      INTO v_existing_doc
      FROM public.quotation_pdf_documents qpd
      WHERE qpd.company_id = p_company_id
        AND qpd.quotation_id = p_quotation_id
        AND qpd.id = v_idemp.resource_id;

      IF NOT FOUND OR v_existing_doc.snapshot_hash IS DISTINCT FROM p_snapshot_hash THEN
        RAISE EXCEPTION 'This PDF generation request token was already used for an earlier quotation snapshot. Please refresh and retry.'
          USING ERRCODE = '40001';
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'document', pg_catalog.to_jsonb(v_existing_doc),
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Official PDF was already generated for this request.')
      );
    END IF;
  END IF;

  IF v_quote.status IN ('draft', 'in_review') THEN
    RAISE EXCEPTION 'Official quotation PDFs can only be recorded after approval.';
  END IF;

  IF v_quote.status IS DISTINCT FROM p_expected_status
     OR v_quote.revision_number IS DISTINCT FROM p_revision_number
     OR v_quote.updated_at IS DISTINCT FROM p_expected_updated_at THEN
    RAISE EXCEPTION 'Quotation status or snapshot changed concurrently while generating the PDF. Please refresh and retry.'
      USING ERRCODE = '40001';
  END IF;

  SELECT *
  INTO v_existing_doc
  FROM public.quotation_pdf_documents qpd
  WHERE qpd.company_id = p_company_id
    AND qpd.quotation_id = p_quotation_id
    AND qpd.snapshot_hash = p_snapshot_hash
  LIMIT 1;

  IF FOUND THEN
    IF p_submission_token IS NOT NULL THEN
      INSERT INTO public.quotation_action_idempotency (
        company_id, actor_user_id, action_name, submission_token,
        quotation_id, quotation_number, resource_id, target_fingerprint, response_message
      )
      VALUES (
        p_company_id, p_actor_user_id, 'generate_pdf', p_submission_token,
        p_quotation_id, v_quote.quotation_number, v_existing_doc.id,
        p_snapshot_hash, 'Official PDF was already generated concurrently.'
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'already_applied', true,
      'document', pg_catalog.to_jsonb(v_existing_doc),
      'response_message', 'Official PDF was already generated concurrently.'
    );
  END IF;

  v_storage_path := p_company_id::text || '/' || p_document_id::text || '.pdf';
  v_success_message := 'Official PDF generated for ' || v_quote.quotation_number || ' (Rev ' || v_quote.revision_number::text || ').';

  INSERT INTO public.quotation_pdf_documents (
    id, company_id, quotation_id, revision_number, snapshot_hash, pdf_sha256,
    template_version, includes_payment_instructions, storage_bucket, storage_path,
    file_size_bytes, is_current, created_by
  )
  VALUES (
    p_document_id, p_company_id, p_quotation_id, p_revision_number, p_snapshot_hash, p_pdf_sha256,
    p_template_version, false, 'quotation-pdfs', v_storage_path,
    p_file_size_bytes, true, p_actor_user_id
  )
  RETURNING * INTO v_inserted_doc;

  IF v_quote.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id, lead_id, actor_user_id, activity_type, summary, details, metadata
    )
    VALUES (
      p_company_id, v_quote.lead_id, p_actor_user_id, 'quotation_pdf_generated',
      v_success_message,
      'SHA-256 ' || pg_catalog.left(p_pdf_sha256, 12) || '… · ' || pg_catalog.round((p_file_size_bytes::numeric / 1024.0), 1)::text || ' KB',
      pg_catalog.jsonb_build_object(
        'quotation_id', p_quotation_id,
        'quotation_number', v_quote.quotation_number,
        'pdf_document_id', v_inserted_doc.id,
        'snapshot_hash', p_snapshot_hash,
        'pdf_sha256', p_pdf_sha256,
        'revision_number', v_quote.revision_number
      )
    );
  END IF;

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id, actor_user_id, action_name, submission_token,
      quotation_id, quotation_number, resource_id, target_fingerprint, response_message
    )
    VALUES (
      p_company_id, p_actor_user_id, 'generate_pdf', p_submission_token,
      p_quotation_id, v_quote.quotation_number, v_inserted_doc.id,
      p_snapshot_hash, v_success_message
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'document', pg_catalog.to_jsonb(v_inserted_doc),
    'response_message', v_success_message
  );
END;
$$;

ALTER FUNCTION public.record_quotation_pdf_document_atomic(uuid, uuid, uuid, uuid, integer, text, timestamptz, text, text, text, integer, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_quotation_pdf_document_atomic(uuid, uuid, uuid, uuid, integer, text, timestamptz, text, text, text, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_quotation_pdf_document_atomic(uuid, uuid, uuid, uuid, integer, text, timestamptz, text, text, text, integer, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.create_quotation_share_link_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_actor_user_id uuid,
  p_token_hash text,
  p_token_hint text,
  p_label text,
  p_allow_pdf_download boolean,
  p_allow_customer_response boolean,
  p_expires_at timestamptz,
  p_replace_existing boolean DEFAULT false,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_idemp jsonb;
  v_fingerprint text;
  v_existing_link public.quotation_share_links%ROWTYPE;
  v_active_link public.quotation_share_links%ROWTYPE;
  v_inserted_link public.quotation_share_links%ROWTYPE;
  v_ist_today date;
  v_success_message text;
BEGIN
  IF p_company_id IS NULL
     OR p_quotation_id IS NULL
     OR p_actor_user_id IS NULL
     OR p_token_hash IS NULL
     OR p_token_hint IS NULL
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'Missing required share link creation parameters.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.company_memberships cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = p_actor_user_id
      AND cm.status = 'active'
      AND cm.role IN ('owner', 'company_admin', 'sales_manager')
  ) THEN
    RAISE EXCEPTION 'You do not have permission to share quotations in this workspace.'
      USING ERRCODE = '42501';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text
    || '|' || COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_label, '')), ''), '')
    || '|' || COALESCE(p_allow_pdf_download, true)::text
    || '|' || COALESCE(p_allow_customer_response, true)::text
    || '|' || COALESCE(p_replace_existing, false)::text
    || '|' || pg_catalog.to_char(p_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'create_share_link',
    p_submission_token
  );

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  v_idemp := private.lookup_quotation_idempotency(
    p_company_id,
    'create_share_link',
    p_submission_token,
    p_actor_user_id,
    p_quotation_id,
    NULL,
    v_fingerprint
  );
  IF v_idemp IS NOT NULL THEN
    SELECT *
    INTO v_existing_link
    FROM public.quotation_share_links qsl
    WHERE qsl.company_id = p_company_id
      AND qsl.quotation_id = p_quotation_id
      AND qsl.id = (v_idemp->>'resource_id')::uuid;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Previously created share link could not be located.';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'already_applied', true,
      'share_link', pg_catalog.to_jsonb(v_existing_link) - 'token_hash',
      'response_message', COALESCE(NULLIF(v_idemp->>'response_message', ''), 'Share link was already created.')
    );
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RAISE EXCEPTION 'Superseded quotation revisions cannot be shared with customers.';
  END IF;

  IF v_quote.status <> 'sent' THEN
    RAISE EXCEPTION 'Customer share links can only be created when quotation status is sent.';
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today THEN
    RAISE EXCEPTION 'This quotation has passed its validity date and cannot be shared.';
  END IF;

  SELECT *
  INTO v_active_link
  FROM public.quotation_share_links qsl
  WHERE qsl.company_id = p_company_id
    AND qsl.quotation_id = p_quotation_id
    AND qsl.revoked_at IS NULL
    AND qsl.expires_at > pg_catalog.now()
  FOR UPDATE;

  IF FOUND THEN
    IF NOT COALESCE(p_replace_existing, false) THEN
      RAISE EXCEPTION 'An active customer share link already exists for this quotation. Rotate or revoke the active link first.'
        USING ERRCODE = '23505';
    END IF;

    UPDATE public.quotation_share_links qsl
    SET
      revoked_at = pg_catalog.now(),
      revoked_by = p_actor_user_id,
      revocation_reason = 'Rotated to a newly generated customer share link.'
    WHERE qsl.id = v_active_link.id;
  END IF;

  INSERT INTO public.quotation_share_links (
    company_id, quotation_id, token_hash, token_hint, label,
    allow_pdf_download, allow_customer_response, expires_at, created_by
  )
  VALUES (
    p_company_id, p_quotation_id, p_token_hash, p_token_hint,
    NULLIF(pg_catalog.btrim(COALESCE(p_label, '')), ''),
    COALESCE(p_allow_pdf_download, true), COALESCE(p_allow_customer_response, true),
    p_expires_at, p_actor_user_id
  )
  RETURNING * INTO v_inserted_link;

  v_success_message := CASE
    WHEN v_active_link.id IS NOT NULL THEN
      'Customer proposal link rotated for ' || v_quote.quotation_number || '.'
    ELSE
      'Customer proposal share link created for ' || v_quote.quotation_number || '.'
  END;

  IF v_quote.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id, lead_id, actor_user_id, activity_type, summary, details, metadata
    )
    VALUES (
      p_company_id, v_quote.lead_id, p_actor_user_id, 'quotation_share_created',
      v_success_message,
      'Expires ' || pg_catalog.to_char(v_inserted_link.expires_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY HH24:MI') || ' IST',
      pg_catalog.jsonb_build_object(
        'quotation_id', p_quotation_id,
        'quotation_number', v_quote.quotation_number,
        'share_link_id', v_inserted_link.id,
        'token_hint', v_inserted_link.token_hint,
        'rotated_previous', (v_active_link.id IS NOT NULL)
      )
    );
  END IF;

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id, actor_user_id, action_name, submission_token,
      quotation_id, quotation_number, resource_id, target_fingerprint, response_message
    )
    VALUES (
      p_company_id, p_actor_user_id, 'create_share_link', p_submission_token,
      p_quotation_id, v_quote.quotation_number, v_inserted_link.id,
      v_fingerprint, v_success_message
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'share_link', pg_catalog.to_jsonb(v_inserted_link) - 'token_hash',
    'response_message', v_success_message
  );
END;
$$;

ALTER FUNCTION public.create_quotation_share_link_atomic(uuid, uuid, uuid, text, text, text, boolean, boolean, timestamptz, boolean, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_quotation_share_link_atomic(uuid, uuid, uuid, text, text, text, boolean, boolean, timestamptz, boolean, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_quotation_share_link_atomic(uuid, uuid, uuid, text, text, text, boolean, boolean, timestamptz, boolean, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.revoke_quotation_share_link_atomic(
  p_company_id uuid,
  p_quotation_id uuid,
  p_share_link_id uuid,
  p_actor_user_id uuid,
  p_revocation_reason text DEFAULT NULL,
  p_submission_token uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_idemp jsonb;
  v_fingerprint text;
  v_link public.quotation_share_links%ROWTYPE;
  v_updated_link public.quotation_share_links%ROWTYPE;
  v_reason text;
  v_success_message text;
BEGIN
  IF p_company_id IS NULL
     OR p_quotation_id IS NULL
     OR p_share_link_id IS NULL
     OR p_actor_user_id IS NULL THEN
    RAISE EXCEPTION 'Missing required share link revocation parameters.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.company_memberships cm
    WHERE cm.company_id = p_company_id
      AND cm.user_id = p_actor_user_id
      AND cm.status = 'active'
      AND cm.role IN ('owner', 'company_admin', 'sales_manager')
  ) THEN
    RAISE EXCEPTION 'You do not have permission to revoke quotation share links in this workspace.'
      USING ERRCODE = '42501';
  END IF;

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text
    || '|' || p_share_link_id::text
    || '|' || COALESCE(NULLIF(pg_catalog.btrim(COALESCE(p_revocation_reason, '')), ''), '')
  );

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'revoke_share_link',
    p_submission_token
  );

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  v_idemp := private.lookup_quotation_idempotency(
    p_company_id,
    'revoke_share_link',
    p_submission_token,
    p_actor_user_id,
    p_quotation_id,
    p_share_link_id,
    v_fingerprint
  );
  IF v_idemp IS NOT NULL THEN
    SELECT *
    INTO v_link
    FROM public.quotation_share_links qsl
    WHERE qsl.company_id = p_company_id
      AND qsl.quotation_id = p_quotation_id
      AND qsl.id = (v_idemp->>'resource_id')::uuid;

    RETURN pg_catalog.jsonb_build_object(
      'already_applied', true,
      'share_link', pg_catalog.to_jsonb(v_link) - 'token_hash',
      'response_message', COALESCE(NULLIF(v_idemp->>'response_message', ''), 'Share link was already revoked.')
    );
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.company_id = p_company_id
    AND qsl.quotation_id = p_quotation_id
    AND qsl.id = p_share_link_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Share link was not found for this quotation.';
  END IF;

  IF v_link.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object(
      'already_applied', true,
      'share_link', pg_catalog.to_jsonb(v_link) - 'token_hash',
      'response_message', 'This share link is already revoked.'
    );
  END IF;

  v_reason := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_revocation_reason, '')), ''),
    'Revoked manually by workspace team.'
  );

  UPDATE public.quotation_share_links qsl
  SET
    revoked_at = pg_catalog.now(),
    revoked_by = p_actor_user_id,
    revocation_reason = v_reason
  WHERE qsl.id = v_link.id
  RETURNING * INTO v_updated_link;

  v_success_message := 'Customer share link revoked for ' || v_quote.quotation_number || '.';

  IF v_quote.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id, lead_id, actor_user_id, activity_type, summary, details, metadata
    )
    VALUES (
      p_company_id, v_quote.lead_id, p_actor_user_id, 'quotation_share_revoked',
      v_success_message, v_reason,
      pg_catalog.jsonb_build_object(
        'quotation_id', p_quotation_id,
        'quotation_number', v_quote.quotation_number,
        'share_link_id', v_updated_link.id,
        'token_hint', v_updated_link.token_hint
      )
    );
  END IF;

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id, actor_user_id, action_name, submission_token,
      quotation_id, quotation_number, resource_id, target_fingerprint, response_message
    )
    VALUES (
      p_company_id, p_actor_user_id, 'revoke_share_link', p_submission_token,
      p_quotation_id, v_quote.quotation_number, v_updated_link.id,
      v_fingerprint, v_success_message
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'share_link', pg_catalog.to_jsonb(v_updated_link) - 'token_hash',
    'response_message', v_success_message
  );
END;
$$;

ALTER FUNCTION public.revoke_quotation_share_link_atomic(uuid, uuid, uuid, uuid, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.revoke_quotation_share_link_atomic(uuid, uuid, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_quotation_share_link_atomic(uuid, uuid, uuid, uuid, text, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. NEW-01 & NEW-02: Update `public.convert_quotation_to_project_atomic`
--    (Acquires/clears `private.conversion_tx_locks` + enforces scoped idempotency)
-- ----------------------------------------------------------------------------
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
  v_fingerprint text;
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

  PERFORM private.acquire_quotation_idempotency_lock(
    p_company_id,
    'convert_to_project',
    p_submission_token
  );

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  v_clean_name := COALESCE(
    NULLIF(pg_catalog.btrim(COALESCE(p_project_name, '')), ''),
    NULLIF(pg_catalog.btrim(COALESCE(v_quote.title, '')), ''),
    v_quote.customer_name || ' Solar Installation'
  );
  v_clean_name := pg_catalog.left(v_clean_name, 160);
  v_clean_notes := NULLIF(pg_catalog.btrim(COALESCE(p_notes, '')), '');

  v_fingerprint := pg_catalog.md5(
    p_quotation_id::text
    || '|' || v_clean_name
    || '|' || COALESCE(p_assigned_pm_user_id::text, '')
    || '|' || COALESCE(p_target_start_date::text, '')
    || '|' || COALESCE(p_expected_completion_date::text, '')
    || '|' || COALESCE(v_clean_notes, '')
  );

  IF p_submission_token IS NOT NULL THEN
    SELECT qai.actor_user_id, qai.action_name, qai.quotation_id, qai.resource_id, qai.target_fingerprint, qai.response_message
    INTO v_idemp
    FROM public.quotation_action_idempotency qai
    WHERE qai.company_id = p_company_id
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.actor_user_id IS DISTINCT FROM v_actor_id THEN
        RAISE EXCEPTION 'This submission token belongs to another user and cannot be replayed.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.action_name IS DISTINCT FROM 'convert_to_project' THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation operation.'
          USING ERRCODE = '23505';
      END IF;
      IF v_idemp.quotation_id IS DISTINCT FROM p_quotation_id THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation.'
          USING ERRCODE = '23505';
      END IF;
      IF NULLIF(v_idemp.target_fingerprint, '') IS NOT NULL
         AND v_idemp.target_fingerprint IS DISTINCT FROM v_fingerprint THEN
        RAISE EXCEPTION 'This submission token was already used with different request parameters.'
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
    company_id, project_number, project_name, source_quotation_id, lead_id,
    site_survey_id, segment, system_capacity_kw, panel_summary, inverter_summary,
    customer_name, customer_phone, customer_email, site_address, city, state,
    roof_type, discom_name, sanctioned_load_kw, status, current_stage_key,
    current_stage_label, completed_stages_count, total_stages_count, progress_pct,
    assigned_pm_user_id, target_start_date, expected_completion_date, actual_start_date,
    notes, created_by, updated_by
  )
  VALUES (
    p_company_id, v_project_number, v_clean_name, v_quote.id, v_quote.lead_id,
    v_quote.site_survey_id, v_quote.segment, v_quote.system_capacity_kw, v_quote.panel_summary, v_quote.inverter_summary,
    v_quote.customer_name, v_quote.customer_phone, v_quote.customer_email, v_site_address, v_quote.customer_city, v_quote.customer_state,
    v_roof_type, v_discom_name, v_sanctioned_load, 'active', 'handover',
    'Handover', 0, 6, 0,
    p_assigned_pm_user_id, p_target_start_date, p_expected_completion_date, v_ist_today,
    v_clean_notes, v_actor_id, v_actor_id
  )
  RETURNING * INTO v_project;

  IF v_template_count > 0 THEN
    INSERT INTO public.project_stages (
      company_id, project_id, stage_order, stage_key, stage_label, description,
      status, is_terminal, is_mandatory, responsible_user_id, started_at
    )
    SELECT
      p_company_id, v_project.id, tpl.stage_order, tpl.stage_key, tpl.stage_label, tpl.description,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN 'in_progress' ELSE 'pending' END,
      tpl.is_terminal, tpl.is_mandatory OR tpl.is_terminal,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN p_assigned_pm_user_id ELSE NULL END,
      CASE WHEN ROW_NUMBER() OVER (ORDER BY tpl.stage_order ASC) = 1 THEN pg_catalog.now() ELSE NULL END
    FROM public.company_project_stage_templates tpl
    WHERE tpl.company_id = p_company_id
      AND tpl.is_active = true
      AND tpl.segment = v_resolved_segment
    ORDER BY tpl.stage_order ASC;
  ELSE
    INSERT INTO public.project_stages (
      company_id, project_id, stage_order, stage_key, stage_label, description,
      status, is_terminal, is_mandatory, responsible_user_id, started_at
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
      company_id, project_id, project_stage_id, stage_key, stage_label,
      from_status, to_status, to_responsible_user_id, notes, changed_by
    )
    VALUES (
      p_company_id, v_project.id, v_first_stage.id, v_first_stage.stage_key, v_first_stage.stage_label,
      NULL, v_first_stage.status, p_assigned_pm_user_id,
      'Project created from accepted quotation ' || v_quote.quotation_number || '.',
      v_actor_id
    );
  END IF;

  IF p_assigned_pm_user_id IS NOT NULL THEN
    INSERT INTO public.project_team_members (
      company_id, project_id, user_id, assignment_role, assigned_by
    )
    VALUES (
      p_company_id, v_project.id, p_assigned_pm_user_id, 'project_manager', v_actor_id
    )
    ON CONFLICT (company_id, project_id, user_id) DO NOTHING;
  END IF;

  v_project := private.sync_locked_project_progress(p_company_id, v_project.id, v_actor_id);

  -- Authorize this exact quotation -> project transition in private tx lock
  -- strictly for the current transaction and clean it up immediately afterwards.
  INSERT INTO private.conversion_tx_locks (
    tx_id, actor_user_id, company_id, quotation_id, project_id
  )
  VALUES (
    pg_catalog.txid_current(), v_actor_id, p_company_id, v_quote.id, v_project.id
  )
  ON CONFLICT (tx_id, quotation_id) DO UPDATE
  SET
    actor_user_id = EXCLUDED.actor_user_id,
    company_id = EXCLUDED.company_id,
    project_id = EXCLUDED.project_id;

  UPDATE public.quotations q
  SET
    status = 'converted',
    converted_project_id = v_project.id
  WHERE q.company_id = p_company_id
    AND q.id = v_quote.id;

  DELETE FROM private.conversion_tx_locks
  WHERE tx_id = pg_catalog.txid_current()
    AND quotation_id = v_quote.id;

  v_message := 'Project ' || v_project.project_number || ' created from quotation ' || v_quote.quotation_number || '.';

  IF p_submission_token IS NOT NULL THEN
    INSERT INTO public.quotation_action_idempotency (
      company_id, actor_user_id, action_name, submission_token,
      quotation_id, quotation_number, resource_id, target_fingerprint, response_message
    )
    VALUES (
      p_company_id, v_actor_id, 'convert_to_project', p_submission_token,
      v_quote.id, v_quote.quotation_number, v_project.id, v_fingerprint, v_message
    );
  END IF;

  IF v_quote.lead_id IS NOT NULL THEN
    INSERT INTO public.lead_activities (
      company_id, lead_id, actor_user_id, activity_type, summary, details, metadata
    )
    VALUES (
      p_company_id, v_quote.lead_id, v_actor_id, 'quotation_converted',
      v_message, 'Execution started at stage: ' || v_project.current_stage_label,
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
