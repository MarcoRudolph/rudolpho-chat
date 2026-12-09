-- Hermes defect #4: the Stripe webhook resolves users by stripe_customer_id (never by email),
-- so one Stripe customer must map to at most one user. Idempotent; apply as the table owner
-- (supabase_admin on the self-hosted stack).

DO $$
DECLARE dup_count integer;
BEGIN
  SELECT count(*) INTO dup_count FROM (
    SELECT stripe_customer_id FROM public.users
    WHERE stripe_customer_id IS NOT NULL
    GROUP BY stripe_customer_id HAVING count(*) > 1
  ) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'users.stripe_customer_id has % duplicated value(s); resolve them before applying 0021', dup_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "users_stripe_customer_id_uidx"
  ON "users" ("stripe_customer_id")
  WHERE "stripe_customer_id" IS NOT NULL;
