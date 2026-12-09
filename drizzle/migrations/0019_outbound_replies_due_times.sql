-- Review #11: durable outbound reply state (stable key, staged content, delivery status).
-- Review #12/#13: a single due time per job, assigned at enqueue and indexed.
-- Idempotent; apply as the table owner (supabase_admin on the self-hosted stack).

ALTER TABLE "instagram_dm_pending" ADD COLUMN IF NOT EXISTS "process_after_at" timestamp with time zone;
UPDATE "instagram_dm_pending" SET "process_after_at" = "created_at" WHERE "process_after_at" IS NULL;
ALTER TABLE "instagram_dm_pending" ALTER COLUMN "process_after_at" SET DEFAULT now();
ALTER TABLE "instagram_dm_pending" ALTER COLUMN "process_after_at" SET NOT NULL;
CREATE INDEX IF NOT EXISTS "instagram_dm_pending_due_idx" ON "instagram_dm_pending" ("status", "process_after_at");

ALTER TABLE "telegram_dm_pending" ADD COLUMN IF NOT EXISTS "process_after_at" timestamp with time zone;
UPDATE "telegram_dm_pending" SET "process_after_at" = "created_at" WHERE "process_after_at" IS NULL;
ALTER TABLE "telegram_dm_pending" ALTER COLUMN "process_after_at" SET DEFAULT now();
ALTER TABLE "telegram_dm_pending" ALTER COLUMN "process_after_at" SET NOT NULL;
CREATE INDEX IF NOT EXISTS "telegram_dm_pending_due_idx" ON "telegram_dm_pending" ("status", "process_after_at");

CREATE TABLE IF NOT EXISTS "outbound_replies" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "platform" text NOT NULL,                 -- instagram | telegram
  "source_message_id" text NOT NULL,        -- inbound platform message id (stable operation key)
  "user_id" text NOT NULL,
  "account_id" text NOT NULL,               -- ig_account_id, or 'telegram'
  "thread_key" text NOT NULL,
  "recipient_id" text NOT NULL,             -- IG sender id / Telegram chat id
  "reply_to_provider_id" text,              -- Telegram inbound message id
  "reply_text" text NOT NULL,
  "debit_key" text NOT NULL,                -- billing_ledger.platform_message_id of the usage debit
  "usage" jsonb NOT NULL,                   -- model/tokens/cost, so a retry can debit without regenerating
  "promo" jsonb,
  "status" text DEFAULT 'staged' NOT NULL,  -- staged | sending | sent | failed | uncertain | cancelled
  "send_attempts" integer DEFAULT 0 NOT NULL,
  "provider_message_id" text,
  "error_message" text,
  "refunded_at" timestamp with time zone,
  "sent_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "outbound_replies_source_uidx" ON "outbound_replies" ("platform", "source_message_id");
CREATE INDEX IF NOT EXISTS "outbound_replies_status_idx" ON "outbound_replies" ("status", "updated_at");

-- Server-only table: no client access through PostgREST.
ALTER TABLE "outbound_replies" ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.outbound_replies FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.outbound_replies FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON TABLE public.outbound_replies TO service_role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    EXECUTE 'GRANT ALL ON TABLE public.outbound_replies TO postgres';
  END IF;
END $$;
