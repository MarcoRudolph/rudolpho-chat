import { eq, ne } from 'drizzle-orm';
import { db as defaultDb, getDb } from '@/drizzle';
import { webhookEvents } from '@/drizzle/schema/subscriptions';

/**
 * Durable idempotency for Stripe webhook events.
 *
 * Writes go through the server-only Postgres connection (`POSTGRES_URL`), not the
 * Supabase anon REST client, so RLS on `webhook_events` / `subscriptions` / `users`
 * cannot silently swallow them.
 *
 * Contract:
 * - An event counts as done only when its row has `status = 'processed'`.
 * - `failed` (or missing) events are re-run on Stripe's retry.
 * - The entitlement writes and the `processed` marker commit in ONE transaction, so
 *   Stripe never gets a 2xx for an event whose DB changes were not persisted.
 * - Concurrent deliveries of the same event serialize on the row lock; the loser
 *   observes `processed` and skips.
 */

type Database = ReturnType<typeof getDb>;
export type WebhookTx = Parameters<Parameters<Database['transaction']>[0]>[0];
export type WebhookDbWrite = (tx: WebhookTx) => Promise<void>;

export type StripeEventRef = {
  id: string;
  type: string;
  objectId: string | null;
};

export async function isStripeEventProcessed(eventId: string, database: Database = defaultDb): Promise<boolean> {
  const rows = await database
    .select({ status: webhookEvents.status })
    .from(webhookEvents)
    .where(eq(webhookEvents.eventId, eventId))
    .limit(1);
  return rows[0]?.status === 'processed';
}

/**
 * Applies `apply` and marks the event processed atomically.
 * Returns 'duplicate' when another delivery already completed the event.
 */
export async function runStripeEventOnce(
  event: StripeEventRef,
  apply: WebhookDbWrite | null,
  database: Database = defaultDb
): Promise<'processed' | 'duplicate'> {
  return database.transaction(async (tx) => {
    // Claim the event row. If a concurrent transaction inserted it first, this waits
    // for that transaction to finish and then does nothing.
    await tx
      .insert(webhookEvents)
      .values({
        eventId: event.id,
        type: event.type,
        objectId: event.objectId,
        status: 'processing',
        processedAt: new Date(),
      })
      .onConflictDoNothing({ target: webhookEvents.eventId });

    const [row] = await tx
      .select({ status: webhookEvents.status })
      .from(webhookEvents)
      .where(eq(webhookEvents.eventId, event.id))
      .for('update');

    if (row?.status === 'processed') {
      return 'duplicate';
    }

    if (apply) {
      await apply(tx);
    }

    await tx
      .update(webhookEvents)
      .set({
        type: event.type,
        objectId: event.objectId,
        status: 'processed',
        error: null,
        processedAt: new Date(),
      })
      .where(eq(webhookEvents.eventId, event.id));

    return 'processed';
  });
}

/**
 * Best-effort failure marker for diagnostics. Never downgrades a processed event.
 * The handler still returns 5xx so Stripe retries; a `failed` row does not block that retry.
 */
export async function recordStripeEventFailure(
  event: StripeEventRef,
  errorMessage: string,
  database: Database = defaultDb
): Promise<void> {
  const error = errorMessage.slice(0, 500);
  await database
    .insert(webhookEvents)
    .values({
      eventId: event.id,
      type: event.type,
      objectId: event.objectId,
      status: 'failed',
      error,
      processedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: webhookEvents.eventId,
      set: { status: 'failed', error, processedAt: new Date() },
      setWhere: ne(webhookEvents.status, 'processed'),
    });
}
