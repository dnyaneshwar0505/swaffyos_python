-- ============================================================================
-- Migration 0014: Stage 4.2.6.2 — Quotation PDF Documents, Private Storage &
--                 Customer Sharing Foundation (Local / Undeployed)
--
-- Security & Tenant Isolation Model:
--   - Extends `public.lead_activities` and `public.quotation_action_idempotency`
--     without altering migrations 0001–0013.
--   - `public.quotation_pdf_documents`: immutable record of server-generated PDF
--     artifacts tied via composite FK `(company_id, quotation_id)` to
--     `public.quotations`, keyed by canonical `snapshot_hash`. Storage paths are
--     strictly constrained to `{company_id}/{pdf_document_id}.pdf` (opaque UUIDs,
--     never customer names or quotation numbers). Official PDFs are prohibited
--     for `draft` / `in_review` quotations and immutable once `sent` or later.
--   - `public.quotation_share_links`: stores ONLY `sha256(raw_token)` in
--     `token_hash` (never raw capability tokens), enforces at most one non-revoked
--     link per quotation revision, automatically retires expired links when a
--     replacement link is inserted, and auto-revokes open links when a new
--     revision supersedes the quotation (`is_latest_revision` true -> false) or
--     when the quotation becomes `expired` / `converted`.
--   - `public.quotation_customer_responses`: append-only immutable audit log of
--     customer `accepted`, `rejected`, and `change_requested` actions with
--     `UNIQUE (share_link_id, submission_token)` idempotency and zero direct
--     `anon` / `authenticated` write privileges.
--   - `public.quotation_share_events`: append-only view & PDF download log.
--   - `private.public_rate_limits`: internal rate-limit bucket table + atomic
--     `private.check_public_rate_limit` helper (`REVOKE ALL FROM PUBLIC, anon,
--     authenticated`) + narrow `service_role`-only `public.check_public_rate_limit`
--     PostgREST wrapper.
--   - `public.quotation_share_links`: `SELECT`-only for `authenticated`;
--     creation, rotation, and revocation run strictly server-side (`service_role`
--     or dedicated server RPCs) so CSPRNG token generation cannot be bypassed.
--   - Private Storage bucket `quotation-pdfs` (`public = false`, 10 MB limit,
--     `application/pdf` only) with tenant-scoped `SELECT` RLS via
--     `private.can_access_quotation` and zero client-side write/delete policies.
--
-- Remaining Stage 4.2.6.3 / 4.2.6.4 Dependencies (intentionally deferred):
--   - Canonical `snapshot_hash` computation + server PDF upload pipeline (4.2.6.3).
--   - `create_quotation_share_link_atomic`, `revoke_quotation_share_link_atomic`,
--     allowlisted `get_public_proposal_by_token`, and transactional
--     `record_public_quotation_response` RPCs (4.2.6.4, once public DTO and
--     snapshot verification contracts are finalized).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Extend Lead Activity Types & Quotation Idempotency Action Names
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
        'quotation_change_requested'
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
        'revoke_share_link'
      )
    );

-- ----------------------------------------------------------------------------
-- 2. Private Public-Endpoint Rate Limiting Table & Atomic Check Helper
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS private.public_rate_limits (
  scope_key text NOT NULL,
  window_bucket bigint NOT NULL,
  request_count integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  PRIMARY KEY (scope_key, window_bucket),
  CONSTRAINT public_rate_limits_scope_key_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(scope_key)) BETWEEN 3 AND 160),
  CONSTRAINT public_rate_limits_count_pos_chk
    CHECK (request_count >= 1)
);

CREATE INDEX IF NOT EXISTS public_rate_limits_expires_idx
  ON private.public_rate_limits (expires_at);

REVOKE ALL ON TABLE private.public_rate_limits FROM PUBLIC, anon, authenticated;

-- Atomic fixed-window counter invoked strictly by trusted server-side routes
-- (`service_role`). Never exposed to `PUBLIC`, `anon`, or `authenticated`.
CREATE OR REPLACE FUNCTION private.check_public_rate_limit(
  _scope_key text,
  _window_seconds integer,
  _max_requests integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_epoch bigint;
  v_bucket bigint;
  v_expires_at timestamptz;
  v_count integer;
BEGIN
  IF _scope_key IS NULL OR pg_catalog.char_length(pg_catalog.btrim(_scope_key)) < 3 THEN
    RAISE EXCEPTION 'Rate limit scope_key is required.';
  END IF;
  IF _window_seconds IS NULL OR _window_seconds < 1 OR _window_seconds > 86400 THEN
    RAISE EXCEPTION 'Rate limit window_seconds must be between 1 and 86400.';
  END IF;
  IF _max_requests IS NULL OR _max_requests < 1 OR _max_requests > 10000 THEN
    RAISE EXCEPTION 'Rate limit max_requests must be between 1 and 10000.';
  END IF;

  v_epoch := pg_catalog.floor(pg_catalog.extract(epoch FROM v_now))::bigint;
  v_bucket := v_epoch / _window_seconds;
  v_expires_at := pg_catalog.to_timestamp((v_bucket + 1) * _window_seconds);

  -- Opportunistic bounded cleanup of stale windows without lock contention
  DELETE FROM private.public_rate_limits prl
  WHERE prl.ctid IN (
    SELECT old.ctid
    FROM private.public_rate_limits old
    WHERE old.expires_at < v_now - interval '1 hour'
    ORDER BY old.expires_at ASC
    LIMIT 50
    FOR UPDATE SKIP LOCKED
  );

  INSERT INTO private.public_rate_limits (
    scope_key,
    window_bucket,
    request_count,
    expires_at,
    updated_at
  )
  VALUES (
    pg_catalog.btrim(_scope_key),
    v_bucket,
    1,
    v_expires_at,
    v_now
  )
  ON CONFLICT (scope_key, window_bucket) DO UPDATE
  SET
    request_count = private.public_rate_limits.request_count + 1,
    updated_at = v_now
  RETURNING request_count INTO v_count;

  RETURN pg_catalog.jsonb_build_object(
    'allowed', v_count <= _max_requests,
    'count', v_count,
    'remaining', GREATEST(_max_requests - v_count, 0),
    'reset_at', v_expires_at
  );
END;
$$;

ALTER FUNCTION private.check_public_rate_limit(text, integer, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.check_public_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;

-- Narrow PostgREST-reachable wrapper restricted strictly to `service_role`.
-- Keeps `private.public_rate_limits` and all other `private.*` helpers unexposed.
CREATE OR REPLACE FUNCTION public.check_public_rate_limit(
  _scope_key text,
  _window_seconds integer,
  _max_requests integer
)
RETURNS jsonb
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT private.check_public_rate_limit(
    _scope_key,
    _window_seconds,
    _max_requests
  );
$$;

ALTER FUNCTION public.check_public_rate_limit(text, integer, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.check_public_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_public_rate_limit(text, integer, integer) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Quotation PDF Documents Table (public.quotation_pdf_documents)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_pdf_documents (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  revision_number integer NOT NULL,
  snapshot_hash text NOT NULL,
  pdf_sha256 text NOT NULL,
  template_version text NOT NULL DEFAULT 'v1',
  includes_payment_instructions boolean NOT NULL DEFAULT false,
  storage_bucket text NOT NULL DEFAULT 'quotation-pdfs',
  storage_path text NOT NULL,
  file_size_bytes integer NOT NULL,
  is_current boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_pdf_documents_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT quotation_pdf_documents_company_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_pdf_documents_quote_snapshot_unique
    UNIQUE (company_id, quotation_id, snapshot_hash),

  CONSTRAINT quotation_pdf_documents_rev_pos_chk CHECK (revision_number >= 1),
  CONSTRAINT quotation_pdf_documents_snapshot_hash_chk
    CHECK (snapshot_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_pdf_documents_pdf_sha256_chk
    CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_pdf_documents_template_ver_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(template_version)) BETWEEN 1 AND 32),
  CONSTRAINT quotation_pdf_documents_bucket_chk
    CHECK (storage_bucket = 'quotation-pdfs'),
  CONSTRAINT quotation_pdf_documents_opaque_path_chk
    CHECK (storage_path = company_id::text || '/' || id::text || '.pdf'),
  CONSTRAINT quotation_pdf_documents_size_limit_chk
    CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760)
);

CREATE UNIQUE INDEX IF NOT EXISTS quotation_pdf_documents_current_unique_idx
  ON public.quotation_pdf_documents (company_id, quotation_id)
  WHERE is_current;

CREATE INDEX IF NOT EXISTS quotation_pdf_documents_company_quote_created_idx
  ON public.quotation_pdf_documents (company_id, quotation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS quotation_pdf_documents_storage_path_idx
  ON public.quotation_pdf_documents (storage_bucket, storage_path);

CREATE OR REPLACE FUNCTION private.guard_quotation_pdf_document_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote_status text;
  v_quote_rev integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Historical quotation PDF records are immutable and cannot be deleted.';
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.company_id IS DISTINCT FROM OLD.company_id
       OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id
       OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
       OR NEW.snapshot_hash IS DISTINCT FROM OLD.snapshot_hash
       OR NEW.pdf_sha256 IS DISTINCT FROM OLD.pdf_sha256
       OR NEW.template_version IS DISTINCT FROM OLD.template_version
       OR NEW.includes_payment_instructions IS DISTINCT FROM OLD.includes_payment_instructions
       OR NEW.storage_bucket IS DISTINCT FROM OLD.storage_bucket
       OR NEW.storage_path IS DISTINCT FROM OLD.storage_path
       OR NEW.file_size_bytes IS DISTINCT FROM OLD.file_size_bytes
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Historical quotation PDF metadata is immutable.';
    END IF;

    IF NOT OLD.is_current AND NEW.is_current THEN
      RAISE EXCEPTION 'Superseded quotation PDF records cannot be reactivated directly.';
    END IF;

    IF OLD.is_current AND NOT NEW.is_current
       AND pg_catalog.pg_trigger_depth() = 0
       AND auth.uid() IS NOT NULL THEN
      RAISE EXCEPTION 'Quotation PDF currency flag can only be rotated by the server PDF generator.';
    END IF;

    RETURN NEW;
  END IF;

  -- TG_OP = 'INSERT': Parent -> Child lock ordering on public.quotations
  NEW.created_at := pg_catalog.now();
  IF auth.uid() IS NOT NULL THEN
    NEW.created_by := auth.uid();
  END IF;

  SELECT q.status, q.revision_number
  INTO v_quote_status, v_quote_rev
  FROM public.quotations q
  WHERE q.company_id = NEW.company_id
    AND q.id = NEW.quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation does not belong to this company.';
  END IF;

  IF v_quote_status IN ('draft', 'in_review') THEN
    RAISE EXCEPTION 'Official quotation PDFs can only be recorded after approval.';
  END IF;

  IF NEW.revision_number IS DISTINCT FROM v_quote_rev THEN
    RAISE EXCEPTION 'PDF revision number (%) must match quotation revision number (%).', NEW.revision_number, v_quote_rev;
  END IF;

  IF NEW.is_current THEN
    UPDATE public.quotation_pdf_documents qpd
    SET is_current = false
    WHERE qpd.company_id = NEW.company_id
      AND qpd.quotation_id = NEW.quotation_id
      AND qpd.is_current;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_pdf_document_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_pdf_document_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_pdf_documents_guard_write ON public.quotation_pdf_documents;
CREATE TRIGGER trg_quotation_pdf_documents_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_pdf_documents
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_pdf_document_write();

-- Atomically persists official PDF metadata, `quotation_pdf_generated` lead
-- activity, and `generate_pdf` idempotency in a single PostgreSQL transaction
-- after trusted server-side rendering and private Storage upload.
-- Restricted strictly to `service_role` so authenticated callers can never
-- forge storage paths or SHA-256 digests directly through PostgREST.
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

  -- Re-verify active workspace membership and `quotations:send` permission inside PostgreSQL.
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

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':generate_pdf:' || p_submission_token::text,
        0
      )
    );
  END IF;

  -- Parent -> Child lock ordering on public.quotations
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = p_company_id
    AND q.id = p_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation was not found in your active workspace or you do not have access.';
  END IF;

  -- Verify idempotency token inside the locked transaction so stale snapshot replays fail safely.
  IF p_submission_token IS NOT NULL THEN
    SELECT qai.quotation_id, qai.resource_id, qai.response_message
    INTO v_idemp
    FROM public.quotation_action_idempotency qai
    WHERE qai.company_id = p_company_id
      AND qai.action_name = 'generate_pdf'
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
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
        p_actor_user_id,
        'generate_pdf',
        p_submission_token,
        p_quotation_id,
        v_quote.quotation_number,
        v_existing_doc.id,
        'Official PDF was already generated concurrently.'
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
    id,
    company_id,
    quotation_id,
    revision_number,
    snapshot_hash,
    pdf_sha256,
    template_version,
    includes_payment_instructions,
    storage_bucket,
    storage_path,
    file_size_bytes,
    is_current,
    created_by
  )
  VALUES (
    p_document_id,
    p_company_id,
    p_quotation_id,
    p_revision_number,
    p_snapshot_hash,
    p_pdf_sha256,
    p_template_version,
    false,
    'quotation-pdfs',
    v_storage_path,
    p_file_size_bytes,
    true,
    p_actor_user_id
  )
  RETURNING * INTO v_inserted_doc;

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
      p_actor_user_id,
      'quotation_pdf_generated',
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
      p_actor_user_id,
      'generate_pdf',
      p_submission_token,
      p_quotation_id,
      v_quote.quotation_number,
      v_inserted_doc.id,
      v_success_message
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

-- ----------------------------------------------------------------------------
-- 4. Quotation Share Links Table (public.quotation_share_links)
--    - Stores ONLY SHA-256 hex digest (`token_hash`); raw tokens are NEVER stored.
--    - At most ONE non-revoked link per `(company_id, quotation_id)`.
--    - Expired links are retired automatically on replacement insert.
--    - Superseded/expired/converted quotations auto-revoke active share links.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_share_links (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  token_hash text NOT NULL,
  token_hint text NOT NULL,
  label text,
  allow_pdf_download boolean NOT NULL DEFAULT true,
  allow_customer_response boolean NOT NULL DEFAULT true,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  revocation_reason text,
  view_count integer NOT NULL DEFAULT 0,
  download_count integer NOT NULL DEFAULT 0,
  last_viewed_at timestamptz,
  last_downloaded_at timestamptz,
  last_response_type text,
  last_responded_at timestamptz,
  created_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_share_links_company_id_id_unique UNIQUE (company_id, id),
  CONSTRAINT quotation_share_links_company_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_share_links_token_hash_unique UNIQUE (token_hash),

  CONSTRAINT quotation_share_links_token_hash_chk
    CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_share_links_token_hint_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(token_hint)) BETWEEN 2 AND 16),
  CONSTRAINT quotation_share_links_label_chk
    CHECK (label IS NULL OR pg_catalog.char_length(pg_catalog.btrim(label)) BETWEEN 1 AND 120),
  CONSTRAINT quotation_share_links_expires_after_created_chk
    CHECK (expires_at > created_at),
  CONSTRAINT quotation_share_links_revocation_reason_chk
    CHECK (revocation_reason IS NULL OR pg_catalog.char_length(pg_catalog.btrim(revocation_reason)) BETWEEN 1 AND 500),
  CONSTRAINT quotation_share_links_view_count_chk CHECK (view_count >= 0),
  CONSTRAINT quotation_share_links_download_count_chk CHECK (download_count >= 0),
  CONSTRAINT quotation_share_links_last_response_type_chk
    CHECK (
      last_response_type IS NULL
      OR last_response_type IN ('accepted', 'rejected', 'change_requested')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS quotation_share_links_one_active_per_quote_idx
  ON public.quotation_share_links (company_id, quotation_id)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS quotation_share_links_company_quote_created_idx
  ON public.quotation_share_links (company_id, quotation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS quotation_share_links_active_expiry_idx
  ON public.quotation_share_links (expires_at)
  WHERE revoked_at IS NULL;

DROP TRIGGER IF EXISTS trg_quotation_share_links_updated_at ON public.quotation_share_links;
CREATE TRIGGER trg_quotation_share_links_updated_at
  BEFORE UPDATE ON public.quotation_share_links
  FOR EACH ROW
  EXECUTE FUNCTION private.set_updated_at();

CREATE OR REPLACE FUNCTION private.guard_quotation_share_link_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_ist_today date;
  v_max_valid_ts timestamptz;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Quotation share links are audit-retained and cannot be deleted; revoke them instead.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.created_at := pg_catalog.now();
    NEW.updated_at := pg_catalog.now();
    IF auth.uid() IS NOT NULL THEN
      NEW.created_by := auth.uid();
    END IF;

    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'New share links cannot start in a revoked state.';
    END IF;
    IF NEW.view_count <> 0 OR NEW.download_count <> 0
       OR NEW.last_viewed_at IS NOT NULL
       OR NEW.last_downloaded_at IS NOT NULL
       OR NEW.last_response_type IS NOT NULL
       OR NEW.last_responded_at IS NOT NULL THEN
      RAISE EXCEPTION 'Telemetry and response counters cannot be forged on share link creation.';
    END IF;

    -- Parent -> Child lock ordering
    SELECT *
    INTO v_quote
    FROM public.quotations q
    WHERE q.company_id = NEW.company_id
      AND q.id = NEW.quotation_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Quotation does not belong to this company.';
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

    IF NEW.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION 'Share link expiry must be in the future.';
    END IF;

    IF v_quote.valid_until IS NOT NULL THEN
      v_max_valid_ts := ((v_quote.valid_until + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
      IF NEW.expires_at > v_max_valid_ts THEN
        NEW.expires_at := v_max_valid_ts;
      END IF;
    END IF;

    -- Ensure previously expired unrevoked links never block a replacement link
    UPDATE public.quotation_share_links qsl
    SET
      revoked_at = pg_catalog.now(),
      revocation_reason = COALESCE(qsl.revocation_reason, 'Expired link automatically closed on replacement.')
    WHERE qsl.company_id = NEW.company_id
      AND qsl.quotation_id = NEW.quotation_id
      AND qsl.revoked_at IS NULL
      AND qsl.expires_at <= pg_catalog.now();

    RETURN NEW;
  END IF;

  -- TG_OP = 'UPDATE'
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.company_id IS DISTINCT FROM OLD.company_id
     OR NEW.quotation_id IS DISTINCT FROM OLD.quotation_id
     OR NEW.token_hash IS DISTINCT FROM OLD.token_hash
     OR NEW.token_hint IS DISTINCT FROM OLD.token_hint
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Share link identity, token hash, and creation metadata cannot be modified.';
  END IF;

  IF OLD.revoked_at IS NOT NULL THEN
    IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at
       OR NEW.revoked_by IS DISTINCT FROM OLD.revoked_by
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.allow_pdf_download IS DISTINCT FROM OLD.allow_pdf_download
       OR NEW.allow_customer_response IS DISTINCT FROM OLD.allow_customer_response
       OR NEW.label IS DISTINCT FROM OLD.label
       OR NEW.revocation_reason IS DISTINCT FROM OLD.revocation_reason THEN
      RAISE EXCEPTION 'Revoked share links are immutable and cannot be reactivated or modified.';
    END IF;
  END IF;

  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    IF OLD.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION 'Expired share links cannot be extended; issue a new share link instead.';
    END IF;
    IF NEW.expires_at <= pg_catalog.now() THEN
      RAISE EXCEPTION 'Updated share link expiry must be in the future.';
    END IF;

    BEGIN
      SELECT *
      INTO v_quote
      FROM public.quotations q
      WHERE q.company_id = OLD.company_id
        AND q.id = OLD.quotation_id
      FOR SHARE NOWAIT;
    EXCEPTION
      WHEN lock_not_available THEN
        RAISE EXCEPTION 'This quotation is currently being updated by another operation. Please retry once it completes.'
          USING ERRCODE = 'lock_not_available';
    END;

    IF NOT FOUND OR NOT v_quote.is_latest_revision OR v_quote.status <> 'sent' THEN
      RAISE EXCEPTION 'Share link expiry can only be adjusted while the latest quotation revision is in sent status.';
    END IF;

    v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
    IF v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today THEN
      RAISE EXCEPTION 'This quotation has passed its validity date and its share link expiry cannot be extended.';
    END IF;

    IF v_quote.valid_until IS NOT NULL THEN
      v_max_valid_ts := ((v_quote.valid_until + 1)::timestamp AT TIME ZONE 'Asia/Kolkata');
      IF NEW.expires_at > v_max_valid_ts THEN
        RAISE EXCEPTION 'Share link expiry cannot exceed the quotation validity date.';
      END IF;
    END IF;
  END IF;

  IF auth.uid() IS NOT NULL THEN
    -- Authenticated callers cannot forge telemetry or customer response fields
    IF NEW.view_count IS DISTINCT FROM OLD.view_count
       OR NEW.download_count IS DISTINCT FROM OLD.download_count
       OR NEW.last_viewed_at IS DISTINCT FROM OLD.last_viewed_at
       OR NEW.last_downloaded_at IS DISTINCT FROM OLD.last_downloaded_at
       OR NEW.last_response_type IS DISTINCT FROM OLD.last_response_type
       OR NEW.last_responded_at IS DISTINCT FROM OLD.last_responded_at THEN
      RAISE EXCEPTION 'Share link telemetry and customer response fields are server-controlled.';
    END IF;

    IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
      NEW.revoked_at := pg_catalog.now();
      NEW.revoked_by := auth.uid();
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_share_link_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_share_link_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_share_links_guard_write ON public.quotation_share_links;
CREATE TRIGGER trg_quotation_share_links_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_share_links
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_share_link_write();

-- Automatically invalidate active customer share links whenever a quotation
-- revision is superseded (`is_latest_revision` flips true -> false) or moves
-- to `expired` / `converted`. Preserves Parent -> Child lock hierarchy.
CREATE OR REPLACE FUNCTION private.invalidate_share_links_on_quotation_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF OLD.is_latest_revision IS TRUE AND NEW.is_latest_revision IS FALSE THEN
    UPDATE public.quotation_share_links qsl
    SET
      revoked_at = pg_catalog.now(),
      revocation_reason = COALESCE(qsl.revocation_reason, 'Superseded by a newer quotation revision.')
    WHERE qsl.company_id = NEW.company_id
      AND qsl.quotation_id = NEW.id
      AND qsl.revoked_at IS NULL;
  ELSIF OLD.status IS DISTINCT FROM NEW.status
        AND NEW.status IN ('expired', 'converted') THEN
    UPDATE public.quotation_share_links qsl
    SET
      revoked_at = pg_catalog.now(),
      revocation_reason = COALESCE(qsl.revocation_reason, 'Quotation status changed to ' || NEW.status || '.')
    WHERE qsl.company_id = NEW.company_id
      AND qsl.quotation_id = NEW.id
      AND qsl.revoked_at IS NULL;
  END IF;

  RETURN NULL;
END;
$$;

ALTER FUNCTION private.invalidate_share_links_on_quotation_change() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.invalidate_share_links_on_quotation_change() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotations_invalidate_share_links ON public.quotations;
CREATE TRIGGER trg_quotations_invalidate_share_links
  AFTER UPDATE OF is_latest_revision, status ON public.quotations
  FOR EACH ROW
  EXECUTE FUNCTION private.invalidate_share_links_on_quotation_change();

-- ----------------------------------------------------------------------------
-- 5. Immutable Customer Response Audit Table (public.quotation_customer_responses)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_customer_responses (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  share_link_id uuid NOT NULL,
  submission_token uuid NOT NULL,
  response_type text NOT NULL,
  responder_name text NOT NULL,
  responder_email text,
  responder_phone text,
  confirmation_text text,
  comment text,
  snapshot_hash_at_response text NOT NULL,
  ip_hash text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_customer_responses_company_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_customer_responses_company_link_fkey
    FOREIGN KEY (company_id, share_link_id)
    REFERENCES public.quotation_share_links(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_customer_responses_idempotency_unique
    UNIQUE (share_link_id, submission_token),

  CONSTRAINT quotation_customer_responses_type_chk
    CHECK (response_type IN ('accepted', 'rejected', 'change_requested')),
  CONSTRAINT quotation_customer_responses_name_chk
    CHECK (pg_catalog.char_length(pg_catalog.btrim(responder_name)) BETWEEN 2 AND 160),
  CONSTRAINT quotation_customer_responses_email_chk
    CHECK (
      responder_email IS NULL
      OR (pg_catalog.char_length(responder_email) <= 320 AND pg_catalog.strpos(responder_email, '@') > 1)
    ),
  CONSTRAINT quotation_customer_responses_phone_chk
    CHECK (
      responder_phone IS NULL
      OR pg_catalog.char_length(pg_catalog.btrim(responder_phone)) BETWEEN 7 AND 20
    ),
  CONSTRAINT quotation_customer_responses_confirm_chk
    CHECK (
      (response_type = 'accepted' AND confirmation_text IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(confirmation_text)) BETWEEN 10 AND 500)
      OR (response_type <> 'accepted' AND (confirmation_text IS NULL OR pg_catalog.char_length(confirmation_text) <= 500))
    ),
  CONSTRAINT quotation_customer_responses_comment_chk
    CHECK (
      (response_type IN ('rejected', 'change_requested') AND comment IS NOT NULL AND pg_catalog.char_length(pg_catalog.btrim(comment)) BETWEEN 5 AND 1000)
      OR (response_type = 'accepted' AND (comment IS NULL OR pg_catalog.char_length(comment) <= 1000))
    ),
  CONSTRAINT quotation_customer_responses_snapshot_hash_chk
    CHECK (snapshot_hash_at_response ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_customer_responses_ip_hash_chk
    CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_customer_responses_ua_chk
    CHECK (user_agent IS NULL OR pg_catalog.char_length(user_agent) <= 512)
);

CREATE INDEX IF NOT EXISTS quotation_customer_responses_company_quote_idx
  ON public.quotation_customer_responses (company_id, quotation_id, created_at DESC);

CREATE OR REPLACE FUNCTION private.guard_quotation_customer_response_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote public.quotations%ROWTYPE;
  v_link public.quotation_share_links%ROWTYPE;
  v_ist_today date;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Customer response audit records are immutable and cannot be modified or deleted.';
  END IF;

  NEW.created_at := pg_catalog.now();

  -- Consistent lock order: quotations -> quotation_share_links
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = NEW.company_id
    AND q.id = NEW.quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation does not belong to this company.';
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.company_id = NEW.company_id
    AND qsl.id = NEW.share_link_id
    AND qsl.quotation_id = NEW.quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Share link does not belong to this quotation.';
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RAISE EXCEPTION 'Customer responses are not permitted on superseded quotation revisions.';
  END IF;

  IF v_quote.status <> 'sent' THEN
    RAISE EXCEPTION 'Customer responses are only permitted while quotation status is sent.';
  END IF;

  IF v_link.revoked_at IS NOT NULL OR v_link.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'This share link has expired or been revoked.';
  END IF;

  IF NOT v_link.allow_customer_response THEN
    RAISE EXCEPTION 'Customer responses are disabled for this share link.';
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today THEN
    RAISE EXCEPTION 'This quotation validity date has expired.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_customer_response_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_customer_response_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_customer_responses_guard_write ON public.quotation_customer_responses;
CREATE TRIGGER trg_quotation_customer_responses_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_customer_responses
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_customer_response_write();

-- ----------------------------------------------------------------------------
-- 6. Append-Only Share Telemetry Table (public.quotation_share_events)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotation_share_events (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES public.companies(id) ON DELETE RESTRICT,
  quotation_id uuid NOT NULL,
  share_link_id uuid NOT NULL,
  event_type text NOT NULL,
  ip_hash text NOT NULL,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),

  CONSTRAINT quotation_share_events_company_quote_fkey
    FOREIGN KEY (company_id, quotation_id)
    REFERENCES public.quotations(company_id, id)
    ON DELETE RESTRICT,
  CONSTRAINT quotation_share_events_company_link_fkey
    FOREIGN KEY (company_id, share_link_id)
    REFERENCES public.quotation_share_links(company_id, id)
    ON DELETE RESTRICT,

  CONSTRAINT quotation_share_events_type_chk
    CHECK (event_type IN ('viewed', 'pdf_downloaded')),
  CONSTRAINT quotation_share_events_ip_hash_chk
    CHECK (ip_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT quotation_share_events_ua_chk
    CHECK (user_agent IS NULL OR pg_catalog.char_length(user_agent) <= 512)
);

CREATE INDEX IF NOT EXISTS quotation_share_events_company_quote_created_idx
  ON public.quotation_share_events (company_id, quotation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS quotation_share_events_link_created_idx
  ON public.quotation_share_events (share_link_id, created_at DESC);

CREATE OR REPLACE FUNCTION private.guard_quotation_share_event_write()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_quote_status text;
  v_link public.quotation_share_links%ROWTYPE;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    RAISE EXCEPTION 'Quotation share telemetry events are append-only and immutable.';
  END IF;

  NEW.created_at := pg_catalog.now();

  SELECT q.status
  INTO v_quote_status
  FROM public.quotations q
  WHERE q.company_id = NEW.company_id
    AND q.id = NEW.quotation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quotation does not belong to this company.';
  END IF;

  IF v_quote_status IN ('draft', 'in_review') THEN
    RAISE EXCEPTION 'Share events cannot be recorded for draft or in-review quotations.';
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.company_id = NEW.company_id
    AND qsl.id = NEW.share_link_id
    AND qsl.quotation_id = NEW.quotation_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Share link does not belong to this quotation.';
  END IF;

  IF v_link.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Share events cannot be recorded for revoked share links.';
  END IF;

  IF NEW.event_type IN ('viewed', 'pdf_downloaded')
     AND v_link.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'Share events cannot be recorded for expired share links.';
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION private.guard_quotation_share_event_write() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.guard_quotation_share_event_write() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_quotation_share_events_guard_write ON public.quotation_share_events;
CREATE TRIGGER trg_quotation_share_events_guard_write
  BEFORE INSERT OR UPDATE OR DELETE ON public.quotation_share_events
  FOR EACH ROW
  EXECUTE FUNCTION private.guard_quotation_share_event_write();

-- ----------------------------------------------------------------------------
-- 7. Enable RLS & Least-Privilege Table Grants + Policies
-- ----------------------------------------------------------------------------
ALTER TABLE public.quotation_pdf_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_share_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_customer_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quotation_share_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.quotation_pdf_documents FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_share_links FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_customer_responses FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.quotation_share_events FROM PUBLIC, anon, authenticated;

-- All four tables are strictly read-only (`SELECT`) to authenticated workspace
-- viewers and written exclusively by trusted server services after validation.
-- Direct PostgREST INSERT/UPDATE on `quotation_share_links` is prohibited so
-- authenticated callers can never plant client-chosen `token_hash` values or
-- bypass server CSPRNG token generation and audit logging.
GRANT SELECT ON public.quotation_pdf_documents TO authenticated;
GRANT SELECT (
  id,
  company_id,
  quotation_id,
  token_hint,
  label,
  allow_pdf_download,
  allow_customer_response,
  expires_at,
  revoked_at,
  revoked_by,
  revocation_reason,
  view_count,
  download_count,
  last_viewed_at,
  last_downloaded_at,
  last_response_type,
  last_responded_at,
  created_by,
  created_at,
  updated_at
) ON public.quotation_share_links TO authenticated;
GRANT SELECT (
  id,
  company_id,
  quotation_id,
  share_link_id,
  response_type,
  responder_name,
  responder_email,
  responder_phone,
  confirmation_text,
  comment,
  snapshot_hash_at_response,
  created_at
) ON public.quotation_customer_responses TO authenticated;
GRANT SELECT (
  id,
  company_id,
  quotation_id,
  share_link_id,
  event_type,
  created_at
) ON public.quotation_share_events TO authenticated;

-- A. QUOTATION PDF DOCUMENTS
CREATE POLICY quotation_pdf_documents_select_scoped
  ON public.quotation_pdf_documents
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- B. QUOTATION SHARE LINKS (SELECT only; server-side mutation via service_role / RPCs)
DROP POLICY IF EXISTS quotation_share_links_insert_senders ON public.quotation_share_links;
DROP POLICY IF EXISTS quotation_share_links_update_senders ON public.quotation_share_links;

CREATE POLICY quotation_share_links_select_scoped
  ON public.quotation_share_links
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- C. QUOTATION CUSTOMER RESPONSES
CREATE POLICY quotation_customer_responses_select_scoped
  ON public.quotation_customer_responses
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- D. QUOTATION SHARE EVENTS
CREATE POLICY quotation_share_events_select_scoped
  ON public.quotation_share_events
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() IS NOT NULL
    AND private.can_access_quotation(company_id, quotation_id)
  );

-- ----------------------------------------------------------------------------
-- 8. Private Supabase Storage Bucket (`quotation-pdfs`) & Tenant-Scoped RLS
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (
  id,
  name,
  public,
  file_size_limit,
  allowed_mime_types
)
VALUES (
  'quotation-pdfs',
  'quotation-pdfs',
  false,
  10485760,
  ARRAY['application/pdf']::text[]
)
ON CONFLICT (id) DO UPDATE
SET
  public = EXCLUDED.public,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Only authenticated active workspace members authorized to access the linked
-- quotation may SELECT objects from `quotation-pdfs`. No direct client INSERT,
-- UPDATE, or DELETE policies are granted; PDF uploads run strictly server-side.
DROP POLICY IF EXISTS quotation_pdfs_storage_select_scoped ON storage.objects;
CREATE POLICY quotation_pdfs_storage_select_scoped
  ON storage.objects
  FOR SELECT
  TO authenticated
  USING (
    bucket_id = 'quotation-pdfs'
    AND auth.uid() IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.quotation_pdf_documents qpd
      WHERE qpd.storage_bucket = storage.objects.bucket_id
        AND qpd.storage_path = storage.objects.name
        AND private.can_access_quotation(qpd.company_id, qpd.quotation_id)
    )
  );

-- ----------------------------------------------------------------------------
-- 9. Stage 4.2.6.4 Atomic Share-Link, Public Proposal & Response RPCs
--    Strictly `SECURITY DEFINER`, `SET search_path = ''`, and executable ONLY
--    by `service_role` after server-side RBAC / rate-limit validation.
-- ----------------------------------------------------------------------------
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
  v_idemp record;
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

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':create_share_link:' || p_submission_token::text,
        0
      )
    );
  END IF;

  -- Parent -> Child lock order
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
      AND qai.action_name = 'create_share_link'
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.quotation_id IS DISTINCT FROM p_quotation_id THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation.'
          USING ERRCODE = '23505';
      END IF;

      SELECT *
      INTO v_existing_link
      FROM public.quotation_share_links qsl
      WHERE qsl.company_id = p_company_id
        AND qsl.quotation_id = p_quotation_id
        AND qsl.id = v_idemp.resource_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'Previously created share link could not be located.';
      END IF;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'share_link', pg_catalog.to_jsonb(v_existing_link) - 'token_hash',
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Share link was already created.')
      );
    END IF;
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
    company_id,
    quotation_id,
    token_hash,
    token_hint,
    label,
    allow_pdf_download,
    allow_customer_response,
    expires_at,
    created_by
  )
  VALUES (
    p_company_id,
    p_quotation_id,
    p_token_hash,
    p_token_hint,
    NULLIF(pg_catalog.btrim(COALESCE(p_label, '')), ''),
    COALESCE(p_allow_pdf_download, true),
    COALESCE(p_allow_customer_response, true),
    p_expires_at,
    p_actor_user_id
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
      p_actor_user_id,
      'quotation_share_created',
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
      p_actor_user_id,
      'create_share_link',
      p_submission_token,
      p_quotation_id,
      v_quote.quotation_number,
      v_inserted_link.id,
      v_success_message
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
  v_idemp record;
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

  IF p_submission_token IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        p_company_id::text || ':revoke_share_link:' || p_submission_token::text,
        0
      )
    );
  END IF;

  -- Parent -> Child lock order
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
      AND qai.action_name = 'revoke_share_link'
      AND qai.submission_token = p_submission_token
    LIMIT 1;

    IF FOUND THEN
      IF v_idemp.quotation_id IS DISTINCT FROM p_quotation_id THEN
        RAISE EXCEPTION 'This submission token was already used for another quotation.'
          USING ERRCODE = '23505';
      END IF;

      SELECT *
      INTO v_link
      FROM public.quotation_share_links qsl
      WHERE qsl.company_id = p_company_id
        AND qsl.quotation_id = p_quotation_id
        AND qsl.id = v_idemp.resource_id;

      RETURN pg_catalog.jsonb_build_object(
        'already_applied', true,
        'share_link', pg_catalog.to_jsonb(v_link) - 'token_hash',
        'response_message', COALESCE(NULLIF(v_idemp.response_message, ''), 'Share link was already revoked.')
      );
    END IF;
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
      p_actor_user_id,
      'quotation_share_revoked',
      v_success_message,
      v_reason,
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
      p_actor_user_id,
      'revoke_share_link',
      p_submission_token,
      p_quotation_id,
      v_quote.quotation_number,
      v_updated_link.id,
      v_success_message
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

-- Returns ONLY strictly allowlisted customer-facing proposal fields when the
-- token hash resolves to a valid, unrevoked, unexpired, latest-revision link.
-- Invalid states return ONLY `{ "access_state": ... }` with zero customer,
-- company, pricing, or internal details.
CREATE OR REPLACE FUNCTION public.get_public_proposal_by_token(
  p_token_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link public.quotation_share_links%ROWTYPE;
  v_quote public.quotations%ROWTYPE;
  v_pdf public.quotation_pdf_documents%ROWTYPE;
  v_resp public.quotation_customer_responses%ROWTYPE;
  v_items jsonb;
  v_charges jsonb;
  v_milestones jsonb;
  v_ist_today date;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.token_hash = p_token_hash
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = v_link.company_id
    AND q.id = v_link.quotation_id;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  IF v_link.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'revoked');
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'superseded');
  END IF;

  IF v_link.expires_at <= pg_catalog.now() THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'expired');
  END IF;

  IF v_quote.status IN ('draft', 'in_review', 'approved') THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'unavailable');
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_quote.status = 'expired'
     OR (v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today) THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'expired');
  END IF;

  IF v_quote.status NOT IN ('sent', 'accepted', 'rejected') THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'unavailable');
  END IF;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'display_order', li.display_order,
        'item_source', li.item_source,
        'product_name', li.product_name,
        'sku', li.sku,
        'category', li.category,
        'brand', li.brand,
        'model_number', li.model_number,
        'description', li.description,
        'unit_of_measure', li.unit_of_measure,
        'specifications', li.specifications,
        'quantity', li.quantity,
        'unit_selling_price_inr', li.unit_selling_price_inr,
        'discount_pct', li.discount_pct,
        'discount_amount_inr', li.discount_amount_inr,
        'line_subtotal_inr', li.line_subtotal_inr,
        'tax_rate_pct', li.tax_rate_pct,
        'tax_amount_inr', li.tax_amount_inr,
        'line_total_inr', li.line_total_inr
      )
      ORDER BY li.display_order ASC, li.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_items
  FROM public.quotation_line_items li
  WHERE li.company_id = v_quote.company_id
    AND li.quotation_id = v_quote.id;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'display_order', cc.display_order,
        'charge_category', cc.charge_category,
        'name', cc.name,
        'description', cc.description,
        'unit', cc.unit,
        'quantity', cc.quantity,
        'unit_price_inr', cc.unit_price_inr,
        'discount_pct', cc.discount_pct,
        'discount_amount_inr', cc.discount_amount_inr,
        'subtotal_inr', cc.subtotal_inr,
        'tax_rate_pct', cc.tax_rate_pct,
        'tax_amount_inr', cc.tax_amount_inr,
        'total_inr', cc.total_inr
      )
      ORDER BY cc.display_order ASC, cc.id ASC
    ),
    '[]'::jsonb
  )
  INTO v_charges
  FROM public.quotation_custom_charges cc
  WHERE cc.company_id = v_quote.company_id
    AND cc.quotation_id = v_quote.id;

  SELECT *
  INTO v_pdf
  FROM public.quotation_pdf_documents qpd
  WHERE qpd.company_id = v_quote.company_id
    AND qpd.quotation_id = v_quote.id
    AND qpd.is_current = true
  LIMIT 1;

  SELECT *
  INTO v_resp
  FROM public.quotation_customer_responses qcr
  WHERE qcr.company_id = v_quote.company_id
    AND qcr.quotation_id = v_quote.id
    AND qcr.share_link_id = v_link.id
  ORDER BY qcr.created_at DESC
  LIMIT 1;

  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'label', ms->'label',
          'percentage', ms->'percentage',
          'amount_inr', ms->'amount_inr',
          'amountInr', ms->'amountInr'
        )
      )
    ),
    '[]'::jsonb
  )
  INTO v_milestones
  FROM pg_catalog.jsonb_array_elements(
    CASE
      WHEN pg_catalog.jsonb_typeof(v_quote.payment_milestones_snapshot) = 'array'
        THEN v_quote.payment_milestones_snapshot
      ELSE '[]'::jsonb
    END
  ) ms;

  RETURN pg_catalog.jsonb_build_object(
    'access_state', 'active',
    'can_respond', (v_quote.status = 'sent' AND v_link.allow_customer_response),
    'allow_pdf_download', (v_link.allow_pdf_download AND v_quote.status IN ('sent', 'accepted')),
    'link', pg_catalog.jsonb_build_object(
      'allow_pdf_download', v_link.allow_pdf_download,
      'allow_customer_response', v_link.allow_customer_response,
      'expires_at', v_link.expires_at,
      'last_response_type', v_link.last_response_type,
      'last_responded_at', v_link.last_responded_at
    ),
    'quotation', pg_catalog.jsonb_build_object(
      'quotation_number', v_quote.quotation_number,
      'base_quotation_number', v_quote.base_quotation_number,
      'revision_number', v_quote.revision_number,
      'segment', v_quote.segment,
      'title', v_quote.title,
      'status', v_quote.status,
      'issue_date', v_quote.issue_date,
      'valid_until', v_quote.valid_until,
      'customer_name', v_quote.customer_name,
      'customer_contact_person', v_quote.customer_contact_person,
      'customer_email', v_quote.customer_email,
      'customer_phone', v_quote.customer_phone,
      'customer_address', v_quote.customer_address,
      'customer_city', v_quote.customer_city,
      'customer_state', v_quote.customer_state,
      'customer_gstin', v_quote.customer_gstin,
      'customer_snapshot', pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'commercial_business_name', v_quote.customer_snapshot->'commercial_business_name'
        )
      ),
      'company_legal_name', v_quote.company_legal_name,
      'company_gstin', v_quote.company_gstin,
      'company_registered_address', v_quote.company_registered_address,
      'company_contact_email', v_quote.company_contact_email,
      'company_contact_phone', v_quote.company_contact_phone,
      'company_logo_url', v_quote.company_logo_url,
      'company_primary_color', v_quote.company_primary_color,
      'company_signatory_name', v_quote.company_signatory_name,
      'company_signatory_designation', v_quote.company_signatory_designation,
      'company_snapshot', pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'city', v_quote.company_snapshot->'city',
          'state', v_quote.company_snapshot->'state',
          'pin_code', v_quote.company_snapshot->'pin_code'
        )
      ),
      'system_capacity_kw', v_quote.system_capacity_kw,
      'panel_summary', v_quote.panel_summary,
      'inverter_summary', v_quote.inverter_summary,
      'estimated_monthly_generation_kwh', v_quote.estimated_monthly_generation_kwh,
      'estimated_annual_generation_kwh', v_quote.estimated_annual_generation_kwh,
      'site_survey_snapshot', pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'site_address', v_quote.site_survey_snapshot->'site_address',
          'roof_type', v_quote.site_survey_snapshot->'roof_type',
          'available_roof_area_sqft', v_quote.site_survey_snapshot->'available_roof_area_sqft',
          'discom_name', v_quote.site_survey_snapshot->'discom_name',
          'sanctioned_load_kw', v_quote.site_survey_snapshot->'sanctioned_load_kw'
        )
      ),
      'calculator_snapshot', pg_catalog.jsonb_build_object(
        'outputs', pg_catalog.jsonb_strip_nulls(
          pg_catalog.jsonb_build_object(
            'paybackYears', v_quote.calculator_snapshot->'outputs'->'paybackYears',
            'estimatedAnnualSavingsInr', v_quote.calculator_snapshot->'outputs'->'estimatedAnnualSavingsInr'
          )
        )
      ),
      'currency_code', v_quote.currency_code,
      'tax_mode', v_quote.tax_mode,
      'subtotal_inr', v_quote.subtotal_inr,
      'discount_inr', v_quote.discount_inr,
      'taxable_amount_inr', v_quote.taxable_amount_inr,
      'cgst_inr', v_quote.cgst_inr,
      'sgst_inr', v_quote.sgst_inr,
      'igst_inr', v_quote.igst_inr,
      'total_tax_inr', v_quote.total_tax_inr,
      'grand_total_inr', v_quote.grand_total_inr,
      'advance_amount_inr', v_quote.advance_amount_inr,
      'balance_amount_inr', v_quote.balance_amount_inr,
      'indicative_subsidy_inr', CASE WHEN v_quote.segment = 'commercial' THEN 0 ELSE v_quote.indicative_subsidy_inr END,
      'subsidy_snapshot', pg_catalog.jsonb_strip_nulls(
        pg_catalog.jsonb_build_object(
          'scheme_name', v_quote.subsidy_snapshot->'scheme_name',
          'disclaimer', v_quote.subsidy_snapshot->'disclaimer',
          'eligibility_confirmed', v_quote.subsidy_snapshot->'eligibility_confirmed',
          'eligibilityConfirmed', v_quote.subsidy_snapshot->'eligibilityConfirmed'
        )
      ),
      'payment_milestones_snapshot', v_milestones,
      'customer_notes', v_quote.customer_notes,
      'terms_and_conditions', v_quote.terms_and_conditions,
      'footer_text', v_quote.footer_text
    ),
    'line_items', v_items,
    'custom_charges', v_charges,
    'pdf_document', CASE
      WHEN v_pdf.id IS NOT NULL THEN
        pg_catalog.jsonb_build_object(
          'revision_number', v_pdf.revision_number,
          'snapshot_hash', v_pdf.snapshot_hash,
          'file_size_bytes', v_pdf.file_size_bytes
        )
      ELSE NULL
    END,
    'latest_response', CASE
      WHEN v_resp.id IS NOT NULL THEN
        pg_catalog.jsonb_build_object(
          'response_type', v_resp.response_type,
          'responder_name', v_resp.responder_name,
          'comment', v_resp.comment,
          'created_at', v_resp.created_at
        )
      ELSE NULL
    END
  );
END;
$$;

ALTER FUNCTION public.get_public_proposal_by_token(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_public_proposal_by_token(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_proposal_by_token(text) TO service_role;

-- Resolves active public PDF storage metadata cleanly WITHOUT writing download
-- telemetry so download counters are incremented only after bytes pass SHA-256 verification.
CREATE OR REPLACE FUNCTION public.get_public_proposal_pdf_source(
  p_token_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link public.quotation_share_links%ROWTYPE;
  v_quote public.quotations%ROWTYPE;
  v_pdf public.quotation_pdf_documents%ROWTYPE;
  v_ist_today date;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.token_hash = p_token_hash
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = v_link.company_id
    AND q.id = v_link.quotation_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  IF v_link.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'revoked');
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'superseded');
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_link.expires_at <= pg_catalog.now()
     OR v_quote.status = 'expired'
     OR (v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today) THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'expired');
  END IF;

  IF NOT v_link.allow_pdf_download OR v_quote.status NOT IN ('sent', 'accepted') THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'forbidden');
  END IF;

  SELECT *
  INTO v_pdf
  FROM public.quotation_pdf_documents qpd
  WHERE qpd.company_id = v_quote.company_id
    AND qpd.quotation_id = v_quote.id
    AND qpd.is_current = true
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'pdf_not_found');
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'access_state', 'active',
    'pdf', pg_catalog.jsonb_build_object(
      'quotation_number', v_quote.quotation_number,
      'quotation_status', v_quote.status,
      'revision_number', v_pdf.revision_number,
      'snapshot_hash', v_pdf.snapshot_hash,
      'pdf_sha256', v_pdf.pdf_sha256,
      'storage_bucket', v_pdf.storage_bucket,
      'storage_path', v_pdf.storage_path
    )
  );
END;
$$;

ALTER FUNCTION public.get_public_proposal_pdf_source(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_public_proposal_pdf_source(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_public_proposal_pdf_source(text) TO service_role;

CREATE OR REPLACE FUNCTION public.record_public_proposal_event_atomic(
  p_token_hash text,
  p_event_type text,
  p_ip_hash text,
  p_user_agent text DEFAULT NULL,
  p_log_view_activity boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link_id uuid;
  v_company_id uuid;
  v_quotation_id uuid;
  v_quote public.quotations%ROWTYPE;
  v_link public.quotation_share_links%ROWTYPE;
  v_pdf public.quotation_pdf_documents%ROWTYPE;
  v_ist_today date;
  v_should_log_view boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  IF p_event_type NOT IN ('viewed', 'pdf_downloaded') THEN
    RAISE EXCEPTION 'Unsupported public share event type.';
  END IF;

  SELECT qsl.id, qsl.company_id, qsl.quotation_id
  INTO v_link_id, v_company_id, v_quotation_id
  FROM public.quotation_share_links qsl
  WHERE qsl.token_hash = p_token_hash
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  -- Lock parent quotations -> child quotation_share_links consistently
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = v_company_id
    AND q.id = v_quotation_id
  FOR SHARE;

  IF NOT FOUND THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'not_found');
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.id = v_link_id
    AND qsl.company_id = v_company_id
    AND qsl.quotation_id = v_quotation_id
  FOR UPDATE;

  IF v_link.revoked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'revoked');
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'superseded');
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_link.expires_at <= pg_catalog.now()
     OR v_quote.status = 'expired'
     OR (v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today) THEN
    RETURN pg_catalog.jsonb_build_object('access_state', 'expired');
  END IF;

  IF p_event_type = 'pdf_downloaded' THEN
    IF NOT v_link.allow_pdf_download OR v_quote.status NOT IN ('sent', 'accepted') THEN
      RETURN pg_catalog.jsonb_build_object('access_state', 'forbidden');
    END IF;

    SELECT *
    INTO v_pdf
    FROM public.quotation_pdf_documents qpd
    WHERE qpd.company_id = v_quote.company_id
      AND qpd.quotation_id = v_quote.id
      AND qpd.is_current = true
    LIMIT 1;

    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('access_state', 'pdf_not_found');
    END IF;
  ELSE
    IF v_quote.status NOT IN ('sent', 'accepted', 'rejected') THEN
      RETURN pg_catalog.jsonb_build_object('access_state', 'unavailable');
    END IF;
  END IF;

  INSERT INTO public.quotation_share_events (
    company_id,
    quotation_id,
    share_link_id,
    event_type,
    ip_hash,
    user_agent
  )
  VALUES (
    v_company_id,
    v_quotation_id,
    v_link.id,
    p_event_type,
    p_ip_hash,
    NULLIF(pg_catalog.left(COALESCE(p_user_agent, ''), 500), '')
  );

  IF p_event_type = 'viewed' THEN
    v_should_log_view := COALESCE(p_log_view_activity, false)
      OR v_link.view_count = 0
      OR v_link.last_viewed_at IS NULL
      OR v_link.last_viewed_at < pg_catalog.now() - interval '6 hours';

    UPDATE public.quotation_share_links qsl
    SET
      view_count = qsl.view_count + 1,
      last_viewed_at = pg_catalog.now()
    WHERE qsl.id = v_link.id;

    IF v_should_log_view AND v_quote.lead_id IS NOT NULL THEN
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
        v_company_id,
        v_quote.lead_id,
        NULL,
        'quotation_viewed_by_customer',
        'Customer opened proposal ' || v_quote.quotation_number || '.',
        'Share link ·' || v_link.token_hint,
        pg_catalog.jsonb_build_object(
          'quotation_id', v_quote.id,
          'quotation_number', v_quote.quotation_number,
          'share_link_id', v_link.id
        )
      );
    END IF;

    RETURN pg_catalog.jsonb_build_object('access_state', 'active');
  END IF;

  UPDATE public.quotation_share_links qsl
  SET
    download_count = qsl.download_count + 1,
    last_downloaded_at = pg_catalog.now()
  WHERE qsl.id = v_link.id;

  -- Storage path is returned strictly to the server-side `service_role` route
  -- handler for SHA-256 verified byte streaming; never serialized to clients.
  RETURN pg_catalog.jsonb_build_object(
    'access_state', 'active',
    'pdf', pg_catalog.jsonb_build_object(
      'id', v_pdf.id,
      'quotation_number', v_quote.quotation_number,
      'quotation_status', v_quote.status,
      'revision_number', v_pdf.revision_number,
      'snapshot_hash', v_pdf.snapshot_hash,
      'pdf_sha256', v_pdf.pdf_sha256,
      'storage_bucket', v_pdf.storage_bucket,
      'storage_path', v_pdf.storage_path
    )
  );
END;
$$;

ALTER FUNCTION public.record_public_proposal_event_atomic(text, text, text, text, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_public_proposal_event_atomic(text, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_public_proposal_event_atomic(text, text, text, text, boolean) TO service_role;

CREATE OR REPLACE FUNCTION public.record_public_quotation_response(
  p_token_hash text,
  p_submission_token uuid,
  p_response_type text,
  p_responder_name text,
  p_responder_email text,
  p_responder_phone text,
  p_confirmation_text text,
  p_comment text,
  p_client_snapshot_hash text,
  p_verified_snapshot_hash text,
  p_ip_hash text,
  p_user_agent text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link_id uuid;
  v_company_id uuid;
  v_quotation_id uuid;
  v_quote public.quotations%ROWTYPE;
  v_link public.quotation_share_links%ROWTYPE;
  v_existing_resp public.quotation_customer_responses%ROWTYPE;
  v_inserted_resp public.quotation_customer_responses%ROWTYPE;
  v_ist_today date;
  v_target_status text;
  v_activity_type text;
  v_summary text;
  v_clean_name text;
  v_clean_email text;
  v_clean_phone text;
  v_clean_confirm text;
  v_clean_comment text;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid or unavailable proposal link.';
  END IF;

  IF p_submission_token IS NULL THEN
    RAISE EXCEPTION 'Submission token is required.';
  END IF;

  IF p_response_type NOT IN ('accepted', 'rejected', 'change_requested') THEN
    RAISE EXCEPTION 'Unsupported customer response type.';
  END IF;

  v_clean_name := pg_catalog.btrim(COALESCE(p_responder_name, ''));
  v_clean_email := NULLIF(pg_catalog.btrim(COALESCE(p_responder_email, '')), '');
  v_clean_phone := NULLIF(pg_catalog.btrim(COALESCE(p_responder_phone, '')), '');
  v_clean_confirm := NULLIF(pg_catalog.btrim(COALESCE(p_confirmation_text, '')), '');
  v_clean_comment := NULLIF(pg_catalog.btrim(COALESCE(p_comment, '')), '');

  SELECT qsl.id, qsl.company_id, qsl.quotation_id
  INTO v_link_id, v_company_id, v_quotation_id
  FROM public.quotation_share_links qsl
  WHERE qsl.token_hash = p_token_hash
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This proposal link is invalid or no longer available.';
  END IF;

  -- Consistent lock order matching guard_quotation_customer_response_write:
  -- quotations -> quotation_share_links
  SELECT *
  INTO v_quote
  FROM public.quotations q
  WHERE q.company_id = v_company_id
    AND q.id = v_quotation_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'This proposal link is invalid or no longer available.';
  END IF;

  SELECT *
  INTO v_link
  FROM public.quotation_share_links qsl
  WHERE qsl.id = v_link_id
    AND qsl.company_id = v_company_id
    AND qsl.quotation_id = v_quotation_id
  FOR UPDATE;

  -- Enforce active capability gates before both new submissions and retries so
  -- idempotency can never make a revoked/expired/superseded/disabled link usable.
  IF v_link.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'This share link has been revoked and can no longer accept responses.';
  END IF;

  IF NOT v_quote.is_latest_revision THEN
    RAISE EXCEPTION 'A newer revision of this proposal exists; responses are closed for this link.';
  END IF;

  v_ist_today := (pg_catalog.timezone('Asia/Kolkata', pg_catalog.now()))::date;
  IF v_link.expires_at <= pg_catalog.now()
     OR v_quote.status = 'expired'
     OR (v_quote.valid_until IS NOT NULL AND v_quote.valid_until < v_ist_today) THEN
    RAISE EXCEPTION 'This share link or proposal validity period has expired.';
  END IF;

  IF NOT v_link.allow_customer_response THEN
    RAISE EXCEPTION 'Customer responses are disabled for this proposal link.';
  END IF;

  -- Check `(share_link_id, submission_token)` idempotency BEFORE checking
  -- `v_quote.status <> 'sent'` or snapshot drift after acceptance/rejection so
  -- genuine retries with original `sent`-era snapshot hash and identical content replay safely.
  SELECT *
  INTO v_existing_resp
  FROM public.quotation_customer_responses qcr
  WHERE qcr.share_link_id = v_link.id
    AND qcr.submission_token = p_submission_token
  LIMIT 1;

  IF FOUND THEN
    IF v_existing_resp.response_type IS DISTINCT FROM p_response_type
       OR v_existing_resp.snapshot_hash_at_response IS DISTINCT FROM p_client_snapshot_hash
       OR v_existing_resp.responder_name IS DISTINCT FROM v_clean_name
       OR v_existing_resp.responder_email IS DISTINCT FROM v_clean_email
       OR v_existing_resp.responder_phone IS DISTINCT FROM v_clean_phone
       OR v_existing_resp.confirmation_text IS DISTINCT FROM v_clean_confirm
       OR v_existing_resp.comment IS DISTINCT FROM v_clean_comment THEN
      RAISE EXCEPTION 'This response token was already used for a different customer action.'
        USING ERRCODE = '23505';
    END IF;

    RETURN pg_catalog.jsonb_build_object(
      'already_applied', true,
      'response_type', v_existing_resp.response_type,
      'quotation_status', v_quote.status,
      'recorded_at', v_existing_resp.created_at
    );
  END IF;

  IF v_quote.status <> 'sent' THEN
    RAISE EXCEPTION 'A final response has already been recorded for this proposal (status: %).', v_quote.status
      USING ERRCODE = '40001';
  END IF;

  IF p_client_snapshot_hash IS DISTINCT FROM p_verified_snapshot_hash THEN
    RAISE EXCEPTION 'Proposal details changed since your page loaded. Please refresh and review before responding.'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO public.quotation_customer_responses (
    company_id,
    quotation_id,
    share_link_id,
    submission_token,
    response_type,
    responder_name,
    responder_email,
    responder_phone,
    confirmation_text,
    comment,
    snapshot_hash_at_response,
    ip_hash,
    user_agent
  )
  VALUES (
    v_company_id,
    v_quotation_id,
    v_link.id,
    p_submission_token,
    p_response_type,
    v_clean_name,
    v_clean_email,
    v_clean_phone,
    v_clean_confirm,
    v_clean_comment,
    p_verified_snapshot_hash,
    p_ip_hash,
    NULLIF(pg_catalog.left(COALESCE(p_user_agent, ''), 500), '')
  )
  RETURNING * INTO v_inserted_resp;

  UPDATE public.quotation_share_links qsl
  SET
    last_response_type = p_response_type,
    last_responded_at = pg_catalog.now()
  WHERE qsl.id = v_link.id;

  IF p_response_type = 'accepted' THEN
    v_target_status := 'accepted';
    v_activity_type := 'quotation_accepted';
    v_summary := 'Customer accepted proposal ' || v_quote.quotation_number || ' online.';
    UPDATE public.quotations q
    SET status = 'accepted'
    WHERE q.company_id = v_company_id
      AND q.id = v_quotation_id;
  ELSIF p_response_type = 'rejected' THEN
    v_target_status := 'rejected';
    v_activity_type := 'quotation_rejected';
    v_summary := 'Customer declined proposal ' || v_quote.quotation_number || ' online.';
    UPDATE public.quotations q
    SET
      status = 'rejected',
      rejection_reason = v_clean_comment
    WHERE q.company_id = v_company_id
      AND q.id = v_quotation_id;
  ELSE
    v_target_status := v_quote.status;
    v_activity_type := 'quotation_change_requested';
    v_summary := 'Customer requested changes on proposal ' || v_quote.quotation_number || '.';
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
      v_company_id,
      v_quote.lead_id,
      NULL,
      v_activity_type,
      v_summary,
      COALESCE(v_clean_comment, pg_catalog.btrim(p_responder_name)),
      pg_catalog.jsonb_build_object(
        'quotation_id', v_quotation_id,
        'quotation_number', v_quote.quotation_number,
        'share_link_id', v_link.id,
        'response_id', v_inserted_resp.id,
        'response_type', p_response_type,
        'responder_name', pg_catalog.btrim(p_responder_name)
      )
    );
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'already_applied', false,
    'response_type', v_inserted_resp.response_type,
    'quotation_status', v_target_status,
    'recorded_at', v_inserted_resp.created_at
  );
END;
$$;

ALTER FUNCTION public.record_public_quotation_response(text, uuid, text, text, text, text, text, text, text, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.record_public_quotation_response(text, uuid, text, text, text, text, text, text, text, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_public_quotation_response(text, uuid, text, text, text, text, text, text, text, text, text, text) TO service_role;
