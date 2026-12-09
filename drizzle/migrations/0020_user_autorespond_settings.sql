-- Review #17: persisted autorespond switch, enforced server-side before a reply is generated.
-- Default true preserves current behavior (DMs were always auto-answered regardless of the UI switch).
-- Idempotent; apply as the table owner (supabase_admin on the self-hosted stack).

CREATE TABLE IF NOT EXISTS "user_autorespond_settings" (
  "user_id" text PRIMARY KEY NOT NULL,
  "dm_autorespond" boolean DEFAULT true NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

-- Server-only: written through /api/autorespond-settings (authenticated route, server DB role).
ALTER TABLE "user_autorespond_settings" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.user_autorespond_settings FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.user_autorespond_settings FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON TABLE public.user_autorespond_settings TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'GRANT ALL ON TABLE public.user_autorespond_settings TO postgres';
  END IF;
END $$;
