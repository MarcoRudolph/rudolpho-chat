-- Lock down client-writable entitlement / billing data (review finding #3).
--
-- 0007_enable_rls_security.sql let any `authenticated` Supabase JWT update its whole
-- `users` row (including subscription_status / subscription_plan / is_pro /
-- stripe_customer_id) and insert/update its own `subscriptions` rows. Entitlements must
-- only change server-side after verified Stripe events.
--
-- NOTE: `anon` is deliberately untouched. Server routes (incl. the Stripe webhook)
-- currently write through an anon-key client; revoking anon would break them. Moving
-- those writes to a server-only privileged client is review finding #4.
--
-- Idempotent: safe whether or not 0007 was applied, and a no-op outside Supabase
-- (where the `authenticated` role does not exist).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE NOTICE 'role "authenticated" not found; skipping entitlement lockdown';
    RETURN;
  END IF;

  -- subscriptions: read-only for end users.
  DROP POLICY IF EXISTS "Users can insert own subscriptions" ON public.subscriptions;
  DROP POLICY IF EXISTS "Users can update own subscriptions" ON public.subscriptions;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.subscriptions FROM authenticated;

  -- users: no client-side row creation (rows are created server-side), and updates
  -- limited to profile preference columns. Billing columns become server-only.
  DROP POLICY IF EXISTS "Users can insert own profile" ON public.users;
  REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.users FROM authenticated;
  GRANT UPDATE (locale, "updatedAt") ON public.users TO authenticated;

  -- Make sure the remaining UPDATE policy also pins the row to its owner after update.
  DROP POLICY IF EXISTS "Users can update own profile" ON public.users;
  CREATE POLICY "Users can update own profile" ON public.users
    FOR UPDATE
    USING (auth.uid()::text = id)
    WITH CHECK (auth.uid()::text = id);
END
$$;
