-- Hermes defect #2 (second step): a fixed provider-side idempotency id per outbound reply.
-- Telegram: the messages.SendMessage random_id (signed int64, stored as text to avoid JS bigint
-- precision issues). Assigned at the staged→sending claim, before the first send, and reused on
-- every attempt so Telegram rejects a duplicate with RANDOM_ID_DUPLICATE. Nullable; idempotent.

ALTER TABLE "outbound_replies" ADD COLUMN IF NOT EXISTS "provider_random_id" text;
