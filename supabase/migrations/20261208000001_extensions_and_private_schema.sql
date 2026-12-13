-- ============================================================================
-- Migration 0001: Extensions, Private Schema, and Shared Trigger Utilities
-- ============================================================================

-- Ensure pgcrypto is available for gen_random_uuid()
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Dedicated private schema for internal RLS predicates and auth triggers.
-- Keeping security helpers outside `public` prevents PostgREST from exposing
-- them as public HTTP /rpc/* endpoints.
CREATE SCHEMA IF NOT EXISTS private;

REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated;

-- Shared trigger function to automatically keep updated_at timestamps current.
CREATE OR REPLACE FUNCTION private.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.set_updated_at() FROM PUBLIC;
