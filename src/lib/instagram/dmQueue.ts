import { and, asc, eq, gt, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import { dueTimeFromDelay } from '@/lib/queue/pendingJobs';
import { instagramDmPending, instagramMessages } from '@/drizzle/schema/instagram';
import { getDelayBoundsForIgAccount, loadThreadState, type StoredMessageInput, type ThreadState } from './dmPipeline';

/** Orphan reconciler only looks at recent messages, and leaves a grace period for the webhook's own enqueue. */
const ORPHAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const ORPHAN_GRACE_MS = 2 * 60 * 1000;

/**
 * Idempotent enqueue keyed by the inbound platform message ID (review #9).
 * The due time is drawn once from the persona's delay window and persisted (review #13).
 * Returns true if a new job was created, false if one already existed.
 */
export async function enqueueInstagramDm(
  event: StoredMessageInput,
  threadState: ThreadState,
  processAfterAt?: Date
): Promise<boolean> {
  const inserted = await db
    .insert(instagramDmPending)
    .values({
      igAccountId: event.igAccountId,
      threadKey: event.threadKey,
      platformMessageId: event.platformMessageId,
      inboundPayload: event as unknown as Record<string, unknown>,
      threadState: threadState as unknown as Record<string, unknown>,
      status: 'pending',
      processAfterAt: processAfterAt ?? dueTimeFromDelay(await getDelayBoundsForIgAccount(event.igAccountId)),
    })
    .onConflictDoNothing({ target: instagramDmPending.platformMessageId })
    .returning({ id: instagramDmPending.id });
  return inserted.length > 0;
}

/** Due pending jobs plus `processing` jobs whose lease expired (crashed worker), earliest due first. */
export async function selectInstagramPendingCandidates(limit: number) {
  const now = new Date();
  return db
    .select()
    .from(instagramDmPending)
    .where(
      or(
        and(eq(instagramDmPending.status, 'pending'), lte(instagramDmPending.processAfterAt, now)),
        and(
          eq(instagramDmPending.status, 'processing'),
          or(isNull(instagramDmPending.lockedUntil), lt(instagramDmPending.lockedUntil, now))
        )
      )
    )
    .orderBy(asc(instagramDmPending.processAfterAt))
    .limit(limit);
}

/** True if an outgoing reply to this inbound message was already recorded. */
export async function instagramReplyRecorded(inboundPlatformMessageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: instagramMessages.id })
    .from(instagramMessages)
    .where(
      and(
        eq(instagramMessages.direction, 'outgoing'),
        sql`${instagramMessages.rawPayload}->>'sourceMessageId' = ${inboundPlatformMessageId}`
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * Re-enqueues recent incoming DMs that were persisted but never got a job
 * (e.g. enqueue failed after the message insert). Safe to run repeatedly.
 */
export async function enqueueOrphanedInstagramDms(limit = 20): Promise<number> {
  const now = Date.now();
  const orphans = await db
    .select()
    .from(instagramMessages)
    .where(
      and(
        eq(instagramMessages.direction, 'incoming'),
        eq(instagramMessages.messageKind, 'dm'),
        isNotNull(instagramMessages.messageText),
        gt(instagramMessages.createdAt, new Date(now - ORPHAN_LOOKBACK_MS)),
        lt(instagramMessages.createdAt, new Date(now - ORPHAN_GRACE_MS)),
        notExists(
          db
            .select({ one: sql`1` })
            .from(instagramDmPending)
            .where(eq(instagramDmPending.platformMessageId, instagramMessages.platformMessageId))
        )
      )
    )
    .orderBy(asc(instagramMessages.createdAt))
    .limit(limit);

  let enqueued = 0;
  for (const m of orphans) {
    const event: StoredMessageInput = {
      igAccountId: m.igAccountId,
      threadKey: m.threadKey,
      platformMessageId: m.platformMessageId,
      messageKind: 'dm',
      direction: 'incoming',
      senderIgId: m.senderIgId,
      recipientIgId: m.recipientIgId,
      messageText: m.messageText,
      sentAt: m.sentAt.toISOString(),
      rawPayload: m.rawPayload,
      participantIgId: m.senderIgId,
    };
    // Due time measured from arrival, not from recovery.
    const due = dueTimeFromDelay(await getDelayBoundsForIgAccount(m.igAccountId), m.createdAt.getTime());
    if (await enqueueInstagramDm(event, await loadThreadState(m.igAccountId, m.threadKey), due)) {
      enqueued += 1;
      console.warn('[dmQueue] re-enqueued orphaned Instagram DM', { platformMessageId: m.platformMessageId });
    }
  }
  return enqueued;
}
