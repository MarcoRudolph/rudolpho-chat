-- Make Stripe webhook audit events server-only (review finding #6).
--
-- 0007_enable_rls_security.sql granted every `authenticated` user SELECT on all
-- `webhook_events` rows (policy predicate: auth.role() = 'authenticated', no ownership
-- check), exposing other tenants' billing event IDs, object IDs and error text via
-- the Supabase REST API. The table has no user_id column, so a tenant-scoped policy is
-- not possible; no client code reads it.
--
-- Since finding #4 the Stripe webhook reads/writes this table through the server-only
-- Postgres connection (POSTGRES_URL), so `anon` access is no longer needed either.
-- RLS stays enabled with no client policies: deny-by-default for anon/authenticated.
--
-- Idempotent: safe whether or not 0007 was applied; skips roles that don't exist
-- (non-Supabase Postgres).

DROP POLICY IF EXISTS "Authenticated users can view webhook events" ON public.webhook_events;

ALTER TABLE public.webhook_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.webhook_events FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.webhook_events FROM anon;
  END IF;
END
$$;
