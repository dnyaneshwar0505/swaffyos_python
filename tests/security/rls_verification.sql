-- ============================================================================
-- SWAFFY SOLAR OS — Expanded Multi-Tenant RLS & Security Verification Script
--
-- Purpose:
--   Execute inside a Supabase / PostgreSQL database AFTER applying migrations
--   0001 through 0007. Runs inside a single transaction that ROLLBACKs cleanly
--   at the end so no test fixtures persist.
--
-- Usage (once Supabase local/staging DB is available):
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f tests/security/rls_verification.sql
--
-- IMPORTANT:
--   This script has NOT been executed yet because no local Supabase CLI or
--   PostgreSQL instance is provisioned in this workspace.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  -- Realistic test identities across Company A, Company B, and Unaffiliated User C
  v_owner_a   uuid := '11111111-1111-4111-8111-111111111111'; -- Owner of Company A, active sales_exec in Company B
  v_admin_a1  uuid := '11111111-1111-4111-8111-111111111112'; -- company_admin in Company A
  v_admin_a2  uuid := '11111111-1111-4111-8111-111111111113'; -- second company_admin in Company A
  v_staff_a   uuid := '11111111-1111-4111-8111-111111111114'; -- sales_executive in Company A (later suspended)
  v_invited_a uuid := '11111111-1111-4111-8111-111111111115'; -- invited member in Company A
  v_owner_b   uuid := '22222222-2222-4222-8222-222222222222'; -- Owner of Company B
  v_user_c    uuid := '33333333-3333-4333-8333-333333333333'; -- Unaffiliated authenticated user

  v_company_a uuid;
  v_company_b uuid;
  v_company_a_dup_slug uuid;
  v_count integer;
  v_failed_as_expected boolean;
  v_inserted_orphan boolean;
  v_avatar text;
BEGIN
  -- --------------------------------------------------------------------------
  -- Fixture Setup (as postgres / privileged role)
  -- --------------------------------------------------------------------------
  INSERT INTO auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
  VALUES
    (v_owner_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'arjun.mehta@alphasolar.example', '{"full_name":"Arjun Mehta","role":"owner","is_admin":true,"avatar_url":"javascript:alert(1)"}', now(), now()),
    (v_admin_a1,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'priya.nair@alphasolar.example',  '{"full_name":"Priya Nair","avatar_url":"https://cdn.example.com/priya.png"}', now(), now()),
    (v_admin_a2,  '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'rohan.desai@alphasolar.example', '{"full_name":"Rohan Desai"}', now(), now()),
    (v_staff_a,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'karan.shah@alphasolar.example',  '{"full_name":"Karan Shah"}', now(), now()),
    (v_invited_a, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'neha.joshi@alphasolar.example',  '{"full_name":"Neha Joshi"}', now(), now()),
    (v_owner_b,   '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'vikram.rao@betasolar.example',   '{"full_name":"Vikram Rao"}', now(), now()),
    (v_user_c,    '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outsider@external.example',      '{}', now(), now());

  -- Verify trigger provisioned all 7 profiles and sanitized malicious avatar_url to NULL
  SELECT count(*) INTO v_count
  FROM public.profiles
  WHERE id IN (v_owner_a, v_admin_a1, v_admin_a2, v_staff_a, v_invited_a, v_owner_b, v_user_c);
  IF v_count <> 7 THEN
    RAISE EXCEPTION 'FAIL: Expected 7 profiles provisioned, got %', v_count;
  END IF;

  SELECT avatar_url INTO v_avatar FROM public.profiles WHERE id = v_owner_a;
  IF v_avatar IS NOT NULL THEN
    RAISE EXCEPTION 'FAIL: Unsafe javascript: avatar_url should have been sanitized to NULL';
  END IF;

  -- Test 0: Unauthenticated call to create_company_workspace MUST fail
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', '{}', true);
  v_failed_as_expected := false;
  BEGIN
    PERFORM public.create_company_workspace('Unauth Solar', 'residential');
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Authentication required to create a company workspace.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error on unauthenticated create_company_workspace: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Unauthenticated create_company_workspace should have failed';
  END IF;

  -- Create Company A as v_owner_a and verify deferred constraints pass, then restore DEFERRED mode
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_company_a := public.create_company_workspace('Alpha Solar EPC', 'both', NULL, '#F59E0B');
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;

  -- Verify exactly one active owner membership matching v_owner_a and one settings record exist
  SELECT count(*) INTO v_count
  FROM public.company_memberships
  WHERE company_id = v_company_a AND user_id = v_owner_a AND role = 'owner' AND status = 'active';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Expected 1 active owner membership for Company A, got %', v_count;
  END IF;

  SELECT count(*) INTO v_count
  FROM public.company_settings
  WHERE company_id = v_company_a;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Expected 1 settings record for Company A, got %', v_count;
  END IF;

  -- Auto-slug collision should succeed with bounded random suffix while deferred mode is active
  v_company_a_dup_slug := public.create_company_workspace('Alpha Solar EPC', 'residential', NULL, NULL);
  IF v_company_a_dup_slug IS NULL OR v_company_a_dup_slug = v_company_a THEN
    RAISE EXCEPTION 'FAIL: Auto-slug collision should have generated a distinct second company';
  END IF;
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;

  -- Explicit duplicate slug MUST fail cleanly with unique_violation
  v_failed_as_expected := false;
  BEGIN
    PERFORM public.create_company_workspace('Alpha Duplicate', 'residential', 'alpha-solar-epc', NULL);
  EXCEPTION
    WHEN unique_violation THEN
      IF SQLERRM LIKE 'Company slug % is already in use%' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected unique_violation message: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Explicit duplicate slug should have failed with unique_violation';
  END IF;
  SET CONSTRAINTS ALL DEFERRED;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_b::text, 'role', 'authenticated')::text, true);
  v_company_b := public.create_company_workspace('Beta Commercial Solar', 'commercial', 'beta-commercial-solar', NULL);
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;

  -- Seed team memberships via privileged postgres role (simulating server-side provisioning)
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{}', true);
  INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
  VALUES
    (v_company_a, v_admin_a1,  'company_admin',   'active',  now()),
    (v_company_a, v_admin_a2,  'company_admin',   'active',  now()),
    (v_company_a, v_staff_a,   'sales_executive', 'active',  now()),
    (v_company_a, v_invited_a, 'sales_executive', 'invited', NULL),
    (v_company_b, v_owner_a,   'sales_executive', 'active',  now());

  -- --------------------------------------------------------------------------
  -- Security Assertions
  -- --------------------------------------------------------------------------

  -- [A] Anonymous access denied
  SET LOCAL ROLE anon;
  PERFORM set_config('request.jwt.claims', '{}', true);
  v_failed_as_expected := false;
  BEGIN
    PERFORM count(*) FROM public.companies;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: anon should have zero privileges on public.companies';
  END IF;

  -- [B] Cross-tenant isolation (Company A staff vs Company B)
  RESET ROLE;
  SET LOCAL ROLE authenticated;
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_staff_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.companies WHERE id = v_company_b;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company A staff could read Company B';
  END IF;
  SELECT count(*) INTO v_count FROM public.company_settings WHERE company_id = v_company_b;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company A staff could read Company B settings';
  END IF;

  -- [C] Multi-company user (v_owner_a) sees both authorized workspaces, cannot mutate Company B
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.companies WHERE id IN (v_company_a, v_company_b);
  IF v_count <> 2 THEN
    RAISE EXCEPTION 'FAIL: Multi-company user should see both authorized companies';
  END IF;
  UPDATE public.companies SET name = 'Tampered Beta' WHERE id = v_company_b;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Non-admin multi-company user modified Company B';
  END IF;

  -- [D] HIGH-1 Regression: Forced membership insertion blocked for BOTH owner and company_admin
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_failed_as_expected := false;
  BEGIN
    INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
    VALUES (v_company_a, v_owner_b, 'sales_executive', 'active', now());
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Company owner was able to insert membership directly (forced membership)';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a1::text, 'role', 'authenticated')::text, true);
  v_failed_as_expected := false;
  BEGIN
    INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
    VALUES (v_company_a, v_owner_b, 'sales_executive', 'active', now());
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Company admin was able to insert membership directly (forced membership)';
  END IF;

  -- [D2] Internal owner assertion function MUST NOT be directly executable by authenticated users
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_owner_a::text, 'role', 'authenticated')::text, true);
  v_failed_as_expected := false;
  BEGIN
    PERFORM private.assert_company_active_owner(v_company_a);
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Authenticated user was able to execute private.assert_company_active_owner directly';
  END IF;

  -- [E] Invited member (v_invited_a) does NOT receive colleague profile visibility or company access
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_invited_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.companies WHERE id = v_company_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Invited member accessed Company A before becoming active';
  END IF;
  SELECT count(*) INTO v_count FROM public.profiles WHERE id <> v_invited_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Invited member read colleague profiles';
  END IF;

  -- Active members MUST NOT see invited member's profile either (HIGH-1)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_staff_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.profiles WHERE id = v_invited_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Active member read invited user profile before invite acceptance';
  END IF;

  -- [F] Company admin negative cases (self-promote, modify another admin, modify/delete owner)
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_admin_a1::text, 'role', 'authenticated')::text, true);

  -- 1. Company admin cannot promote self to owner (USING blocks self row -> 0 rows)
  --    and cannot promote a staff member to owner (WITH CHECK / trigger rejects)
  UPDATE public.company_memberships SET role = 'owner'
  WHERE company_id = v_company_a AND user_id = v_admin_a1;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company admin promoted self to owner';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    UPDATE public.company_memberships SET role = 'owner'
    WHERE company_id = v_company_a AND user_id = v_staff_a;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
    WHEN raise_exception THEN
      IF SQLERRM LIKE 'Privileged membership roles%' OR SQLERRM LIKE 'Owner membership%' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected exception promoting staff to owner: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Company admin promoted staff member to owner';
  END IF;

  -- 2. Company admin cannot modify another company admin
  UPDATE public.company_memberships SET status = 'suspended'
  WHERE company_id = v_company_a AND user_id = v_admin_a2;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company admin modified another company_admin';
  END IF;

  -- 3. Company admin cannot modify or delete the owner
  UPDATE public.company_memberships SET role = 'sales_executive'
  WHERE company_id = v_company_a AND user_id = v_owner_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company admin modified owner membership';
  END IF;

  DELETE FROM public.company_memberships WHERE company_id = v_company_a AND user_id = v_owner_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Company admin deleted owner membership';
  END IF;

  -- 4. Membership updates attempting to change company_id or user_id MUST fail (column grant revoked -> 42501)
  v_failed_as_expected := false;
  BEGIN
    UPDATE public.company_memberships SET company_id = v_company_b
    WHERE company_id = v_company_a AND user_id = v_staff_a;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Membership update changed company_id';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    UPDATE public.company_memberships SET user_id = v_user_c
    WHERE company_id = v_company_a AND user_id = v_staff_a;
  EXCEPTION
    WHEN insufficient_privilege THEN
      v_failed_as_expected := true;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Membership update changed user_id';
  END IF;

  -- [G] Permitted company_admin operations succeed: update company branding & suspend permitted staff
  UPDATE public.companies
  SET primary_color = '#10B981'
  WHERE id = v_company_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Company admin could not update permitted company fields';
  END IF;

  UPDATE public.company_memberships
  SET role = 'surveyor'
  WHERE company_id = v_company_a AND user_id = v_staff_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Company admin could not update permitted staff role';
  END IF;

  UPDATE public.company_memberships
  SET status = 'suspended'
  WHERE company_id = v_company_a AND user_id = v_staff_a;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'FAIL: Company admin could not suspend permitted staff member';
  END IF;

  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_staff_a::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.companies WHERE id = v_company_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Suspended member accessed company records';
  END IF;
  SELECT count(*) INTO v_count FROM public.company_settings WHERE company_id = v_company_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Suspended member accessed company settings';
  END IF;
  SELECT count(*) INTO v_count FROM public.profiles WHERE id <> v_staff_a;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Suspended member read colleague profiles';
  END IF;

  -- [H] Unaffiliated User C cannot read another user's profile or company settings
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_user_c::text, 'role', 'authenticated')::text, true);
  SELECT count(*) INTO v_count FROM public.profiles WHERE id <> v_user_c;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Unaffiliated User C read another user profile';
  END IF;
  SELECT count(*) INTO v_count FROM public.company_settings;
  IF v_count <> 0 THEN
    RAISE EXCEPTION 'FAIL: Unaffiliated User C read company settings';
  END IF;

  -- [I] HIGH-2 Ownership Invariants even under privileged postgres role (auth.uid() IS NULL)
  RESET ROLE;
  PERFORM set_config('request.jwt.claims', '{}', true);

  v_failed_as_expected := false;
  BEGIN
    DELETE FROM public.company_memberships WHERE company_id = v_company_a AND user_id = v_owner_a;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Active company owner membership cannot be deleted.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error deleting owner membership: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Privileged role deleted active owner membership';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    UPDATE public.company_memberships SET role = 'company_admin'
    WHERE company_id = v_company_a AND user_id = v_owner_a;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Active company owner membership cannot be demoted.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error demoting owner membership: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Privileged role demoted active owner membership';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    UPDATE public.company_memberships SET status = 'suspended'
    WHERE company_id = v_company_a AND user_id = v_owner_a;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Active company owner membership cannot be suspended or deactivated.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error suspending owner membership: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Privileged role suspended active owner membership';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    UPDATE public.companies SET owner_user_id = v_admin_a1 WHERE id = v_company_a;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Direct modification of company owner_user_id is not permitted.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error modifying owner_user_id: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Privileged role changed companies.owner_user_id directly';
  END IF;

  v_failed_as_expected := false;
  BEGIN
    INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
    VALUES (v_company_a, v_admin_a1, 'owner', 'active', now());
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM = 'Owner membership user_id must match companies.owner_user_id.' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected error inserting mismatched owner membership: %', SQLERRM;
      END IF;
  END;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Second active owner membership inserted';
  END IF;

  -- [J] Deferred Owner Invariant: orphan INSERT succeeds while deferred, fails specifically at SET CONSTRAINTS ALL IMMEDIATE
  SET CONSTRAINTS ALL DEFERRED;
  v_inserted_orphan := false;
  v_failed_as_expected := false;
  BEGIN
    INSERT INTO public.companies (name, slug, business_type, owner_user_id)
    VALUES ('Orphan Solar Co', 'orphan-solar-co', 'residential', v_owner_a);
    v_inserted_orphan := true;
    SET CONSTRAINTS ALL IMMEDIATE;
  EXCEPTION
    WHEN raise_exception THEN
      IF SQLERRM LIKE 'Ownership invariant violation for company%' THEN
        v_failed_as_expected := true;
      ELSE
        RAISE EXCEPTION 'FAIL: Unexpected raise_exception during orphan company check: %', SQLERRM;
      END IF;
  END;
  SET CONSTRAINTS ALL DEFERRED;
  IF NOT v_inserted_orphan THEN
    RAISE EXCEPTION 'FAIL: Orphan company INSERT failed prematurely before deferred constraint validation';
  END IF;
  IF NOT v_failed_as_expected THEN
    RAISE EXCEPTION 'FAIL: Direct company insert without owner membership should fail at deferred constraint check';
  END IF;

  -- Company-first, membership-second inside one transaction MUST succeed when matching owner is added
  INSERT INTO public.companies (id, name, slug, business_type, owner_user_id)
  VALUES ('55555555-5555-4555-8555-555555555555', 'Atomic Tx Solar', 'atomic-tx-solar', 'commercial', v_owner_b);
  INSERT INTO public.company_memberships (company_id, user_id, role, status, joined_at)
  VALUES ('55555555-5555-4555-8555-555555555555', v_owner_b, 'owner', 'active', now());
  SET CONSTRAINTS ALL IMMEDIATE;
  SET CONSTRAINTS ALL DEFERRED;

  RAISE NOTICE 'ALL EXPANDED RLS & OWNERSHIP INVARIANT CHECKS PASSED.';
END;
$$;

ROLLBACK;
