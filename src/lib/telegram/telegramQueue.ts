import { and, asc, eq, gt, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { db } from '@/drizzle';
import { dueTimeFromDelay } from '@/lib/queue/pendingJobs';
import { telegramDmPending, telegramMessages } from '@/drizzle/schema/telegram';
import {
  getDelayBoundsForTelegramUser,
  loadTelegramThreadState,
  type TelegramOrchestrationInput,
  type TelegramStoredMessageInput,
  type TelegramThreadState,
} from './telegramPipeline';

const ORPHAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
const ORPHAN_GRACE_MS = 2 * 60 * 1000;

/**
 * Idempotent enqueue keyed by the inbound platform message ID (review #9), with the due time
 * drawn once from the persona's delay window and persisted (review #12/#13).
 */
export async function enqueueTelegramDm(
  payload: TelegramStoredMessageInput,
  threadState: TelegramThreadState,
  updateKind: TelegramOrchestrationInput['updateKind'] = 'dm_private',
  processAfterAt?: Date
): Promise<boolean> {
  const inserted = await db
    .insert(telegramDmPending)
    .values({
      userId: payload.userId,
      threadKey: payload.threadKey,
      updateKind,
      platformMessageId: payload.platformMessageId,
      inboundPayload: payload as unknown as Record<string, unknown>,
      threadState: threadState as unknown as Record<string, unknown>,
      status: 'pending',
      processAfterAt: processAfterAt ?? dueTimeFromDelay(await getDelayBoundsForTelegramUser(payload.userId)),
    })
    .onConflictDoNothing({ target: telegramDmPending.platformMessageId })
    .returning({ id: telegramDmPending.id });
  return inserted.length > 0;
}

/** Due pending jobs plus expired-lease `processing` jobs, earliest due first. */
export async function selectTelegramPendingCandidates(limit: number) {
  const now = new Date();
  return db
    .select()
    .from(telegramDmPending)
    .where(
      or(
        and(eq(telegramDmPending.status, 'pending'), lte(telegramDmPending.processAfterAt, now)),
        and(
          eq(telegramDmPending.status, 'processing'),
          or(isNull(telegramDmPending.lockedUntil), lt(telegramDmPending.lockedUntil, now))
        )
      )
    )
    .orderBy(asc(telegramDmPending.processAfterAt))
    .limit(limit);
}

export async function telegramReplyRecorded(inboundPlatformMessageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: telegramMessages.id })
    .from(telegramMessages)
    .where(
      and(
        eq(telegramMessages.direction, 'outgoing'),
        sql`${telegramMessages.rawPayload}->>'sourceMessageId' = ${inboundPlatformMessageId}`
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * MTProto has no redelivery, so a message persisted by the worker whose enqueue failed
 * would otherwise be lost. This re-enqueues recent incoming DMs without a job.
 */
export async function enqueueOrphanedTelegramDms(limit = 20): Promise<number> {
  const now = Date.now();
  const orphans = await db
    .select()
    .from(telegramMessages)
    .where(
      and(
        eq(telegramMessages.direction, 'incoming'),
        eq(telegramMessages.messageKind, 'dm'),
        isNotNull(telegramMessages.messageText),
        gt(telegramMessages.createdAt, new Date(now - ORPHAN_LOOKBACK_MS)),
        lt(telegramMessages.createdAt, new Date(now - ORPHAN_GRACE_MS)),
        notExists(
          db
            .select({ one: sql`1` })
            .from(telegramDmPending)
            .where(eq(telegramDmPending.platformMessageId, telegramMessages.platformMessageId))
        )
      )
    )
    .orderBy(asc(telegramMessages.createdAt))
    .limit(limit);

  let enqueued = 0;
  for (const m of orphans) {
    const raw = m.rawPayload as { gramjs?: { id?: number } } | null;
    const payload: TelegramStoredMessageInput = {
      userId: m.userId,
      threadKey: m.threadKey,
      platformMessageId: m.platformMessageId,
      messageKind: 'dm',
      direction: 'incoming',
      senderTelegramUserId: m.senderTelegramUserId,
      recipientTelegramUserId: m.recipientTelegramUserId,
      chatId: m.chatId,
      messageText: m.messageText,
      sentAt: m.sentAt.toISOString(),
      rawPayload: m.rawPayload,
      participantTelegramUserId: m.senderTelegramUserId,
      telegramMessageId: typeof raw?.gramjs?.id === 'number' ? raw.gramjs.id : undefined,
    };
    // Due time measured from arrival, not from recovery.
    const due = dueTimeFromDelay(await getDelayBoundsForTelegramUser(m.userId), m.createdAt.getTime());
    if (await enqueueTelegramDm(payload, await loadTelegramThreadState(m.userId, m.threadKey), 'dm_private', due)) {
      enqueued += 1;
      console.warn('[telegramQueue] re-enqueued orphaned Telegram DM', { platformMessageId: m.platformMessageId });
    }
  }
  return enqueued;
}
