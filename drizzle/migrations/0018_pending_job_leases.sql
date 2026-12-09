-- Durable, idempotent pending-job queues (review findings #8 and #9).
--
-- #8: jobs are claimed with a conditional UPDATE that takes a lease (locked_until) and
--     counts attempts. A crashed worker's 'processing' row becomes claimable again once
--     its lease expires, up to a max-attempts cap.
-- #9: each job is keyed by the inbound platform message ID (unique), so enqueue is
--     idempotent: webhook redeliveries and the orphan reconciler can re-enqueue safely.
--
-- Idempotent. Existing rows are backfilled from inbound_payload->>'platformMessageId'
-- (only the oldest row per message ID gets the key if duplicates exist).

ALTER TABLE public.instagram_dm_pending
  ADD COLUMN IF NOT EXISTS platform_message_id text,
  ADD COLUMN IF NOT EXISTS locked_until timestamptz,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

ALTER TABLE public.telegram_dm_pending
  ADD COLUMN IF NOT EXISTS platform_message_id text,
  ADD COLUMN IF NOT EXISTS locked_until timestamptz,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

UPDATE public.instagram_dm_pending p
   SET platform_message_id = p.inbound_payload->>'platformMessageId'
  FROM (
    SELECT DISTINCT ON (inbound_payload->>'platformMessageId') id
      FROM public.instagram_dm_pending
     WHERE inbound_payload->>'platformMessageId' IS NOT NULL
     ORDER BY inbound_payload->>'platformMessageId', created_at, id
  ) first_job
 WHERE p.id = first_job.id
   AND p.platform_message_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM public.instagram_dm_pending x
      WHERE x.platform_message_id = p.inbound_payload->>'platformMessageId'
   );

UPDATE public.telegram_dm_pending p
   SET platform_message_id = p.inbound_payload->>'platformMessageId'
  FROM (
    SELECT DISTINCT ON (inbound_payload->>'platformMessageId') id
      FROM public.telegram_dm_pending
     WHERE inbound_payload->>'platformMessageId' IS NOT NULL
     ORDER BY inbound_payload->>'platformMessageId', created_at, id
  ) first_job
 WHERE p.id = first_job.id
   AND p.platform_message_id IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM public.telegram_dm_pending x
      WHERE x.platform_message_id = p.inbound_payload->>'platformMessageId'
   );

CREATE UNIQUE INDEX IF NOT EXISTS instagram_dm_pending_platform_message_uidx
  ON public.instagram_dm_pending (platform_message_id);
CREATE UNIQUE INDEX IF NOT EXISTS telegram_dm_pending_platform_message_uidx
  ON public.telegram_dm_pending (platform_message_id);

CREATE INDEX IF NOT EXISTS instagram_dm_pending_claim_idx
  ON public.instagram_dm_pending (status, created_at);
CREATE INDEX IF NOT EXISTS telegram_dm_pending_claim_idx
  ON public.telegram_dm_pending (status, created_at);

-- Orphan reconciler lookups: recent incoming DMs per platform.
CREATE INDEX IF NOT EXISTS instagram_messages_incoming_dm_created_idx
  ON public.instagram_messages (created_at)
  WHERE direction = 'incoming' AND message_kind = 'dm';
CREATE INDEX IF NOT EXISTS telegram_messages_incoming_dm_created_idx
  ON public.telegram_messages (created_at)
  WHERE direction = 'incoming' AND message_kind = 'dm';
