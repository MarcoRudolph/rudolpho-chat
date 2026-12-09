import { and, eq, sql, type SQL } from 'drizzle-orm';
import { db } from '@/drizzle';
import { outboundReplies } from '@/drizzle/schema/outbound';
import { recordUsageDebit, refundUsageDebit } from '@/lib/billing/service';
import { RetryLater } from '@/lib/queue/pendingJobs';

/**
 * Recoverable outbound state for AI replies (review #11).
 *
 *   staged ──debit──▶ sending ──provider ok──▶ sent
 *     │                  │ provider rejected (definitive) ─▶ failed  (+ refund)
 *     │                  │ provider rejected, retryable   ─▶ staged  (RetryLater; failed + refund after MAX)
 *     │                  │ no definitive answer           ─▶ stays sending (RetryLater) → reconcile
 *     ├─ debit refused ─▶ cancelled
 *     └─ auto-reply disabled ─▶ cancelled (refund only if already debited)
 *
 * - The reply text is persisted BEFORE debit/send, keyed by (platform, source message id),
 *   so a retry never regenerates (no second OpenAI cost) and never sends different text.
 * - The debit is idempotent per `debit_key` (recordUsageDebit), so staged→retry charges once.
 * - A row found in `sending` means a previous attempt may or may not have reached the provider.
 *   It is never blindly re-sent: the platform's `reconcile` decides sent / not_sent / unknown.
 *   `unknown` becomes the terminal `uncertain` status (at-most-once delivery; no refund, flagged
 *   for manual review via error_message).
 * - Refund policy: credits are refunded when the provider definitively did not deliver,
 *   including a staged retry cancelled after auto-reply was disabled.
 */

export type OutboundPlatform = 'instagram' | 'telegram';
export type OutboundRow = typeof outboundReplies.$inferSelect;

export type ReplyUsage = {
  model: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  apiCostMicros: number;
};

export type StagedReply = {
  userId: string;
  accountId: string;
  threadKey: string;
  recipientId: string;
  replyToProviderId?: string | null;
  replyText: string;
  debitKey: string;
  usage: ReplyUsage;
  promo?: Record<string, unknown> | null;
  debitMetadata?: Record<string, unknown>;
};

export type SendResult =
  | { kind: 'sent'; providerMessageId: string }
  /** Provider answered with an error: the message was not delivered. */
  | { kind: 'rejected'; error: string; retryable: boolean }
  /** No definitive answer (timeout, connection dropped after the request was written). */
  | { kind: 'unknown'; error: string };

export type ReconcileResult = { kind: 'sent'; providerMessageId: string } | { kind: 'not_sent' } | { kind: 'unknown' };

export type OutboundOutcome =
  | 'sent'
  | 'skipped'
  | 'cancelled_insufficient_credits'
  | 'cancelled_autorespond_disabled'
  | 'failed'
  | 'uncertain'
  | 'contended';

/** Send attempts per reply. Must stay below JOB_MAX_ATTEMPTS so the refund path runs before the job gives up. */
export const OUTBOUND_MAX_SEND_ATTEMPTS = 2;
const RETRY_DELAY_SECONDS = 60;

async function loadRow(platform: OutboundPlatform, sourceMessageId: string): Promise<OutboundRow | null> {
  const [row] = await db
    .select()
    .from(outboundReplies)
    .where(and(eq(outboundReplies.platform, platform), eq(outboundReplies.sourceMessageId, sourceMessageId)))
    .limit(1);
  return row ?? null;
}

async function transition(
  row: OutboundRow,
  from: string,
  set: { [K in keyof typeof outboundReplies.$inferInsert]?: (typeof outboundReplies.$inferInsert)[K] | SQL }
): Promise<OutboundRow | null> {
  const [updated] = await db
    .update(outboundReplies)
    .set({ ...set, updatedAt: new Date() })
    .where(and(eq(outboundReplies.id, row.id), eq(outboundReplies.status, from)))
    .returning();
  return updated ?? null;
}

type OutboundTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Refunds the row's usage debit (idempotent; 0 when nothing was debited or it was already
 * refunded) and stamps `refunded_at` when credits actually came back. Run inside the same
 * transaction as the status change that justifies the refund.
 */
export async function refundRowInTx(tx: OutboundTx, row: OutboundRow, reason: string): Promise<number> {
  const refunded = await refundUsageDebit(row.debitKey, reason, tx);
  if (refunded > 0) {
    await tx
      .update(outboundReplies)
      .set({ refundedAt: new Date(), updatedAt: new Date() })
      .where(eq(outboundReplies.id, row.id));
  }
  return refunded;
}

async function failAndRefund(row: OutboundRow, error: string): Promise<'failed'> {
  return db.transaction(async (tx) => {
    const [failed] = await tx
      .update(outboundReplies)
      .set({ status: 'failed', errorMessage: error, updatedAt: new Date() })
      .where(and(eq(outboundReplies.id, row.id), eq(outboundReplies.status, 'sending')))
      .returning();
    if (failed) await refundRowInTx(tx, row, `${row.platform}_send_failed`);
    return 'failed' as const;
  });
}

export async function deliverOutboundReply(opts: {
  platform: OutboundPlatform;
  sourceMessageId: string;
  /** Generates the reply. Only called when no operation exists yet. null → nothing to send. */
  stage: () => Promise<StagedReply | null>;
  /** Recheck a persisted staged reply immediately before charging and sending. */
  canSend: (row: OutboundRow) => Promise<boolean>;
  send: (row: OutboundRow) => Promise<SendResult>;
  reconcile: (row: OutboundRow) => Promise<ReconcileResult>;
  /** Records the delivered reply (outgoing message, promo state, audit). Must be idempotent. */
  onSent: (row: OutboundRow) => Promise<void>;
  /**
   * Optional provider idempotency id (e.g. Telegram random_id). Assigned once at the
   * staged→sending claim, i.e. persisted BEFORE the first send, and kept on every later attempt.
   */
  newProviderRandomId?: () => string;
}): Promise<OutboundOutcome> {
  let row = await loadRow(opts.platform, opts.sourceMessageId);

  if (!row) {
    const staged = await opts.stage();
    if (!staged) return 'skipped';
    const [inserted] = await db
      .insert(outboundReplies)
      .values({
        platform: opts.platform,
        sourceMessageId: opts.sourceMessageId,
        userId: staged.userId,
        accountId: staged.accountId,
        threadKey: staged.threadKey,
        recipientId: staged.recipientId,
        replyToProviderId: staged.replyToProviderId ?? null,
        replyText: staged.replyText,
        debitKey: staged.debitKey,
        usage: { ...staged.usage, debitMetadata: staged.debitMetadata ?? null },
        promo: staged.promo ?? null,
      })
      .onConflictDoNothing({ target: [outboundReplies.platform, outboundReplies.sourceMessageId] })
      .returning();
    row = inserted ?? (await loadRow(opts.platform, opts.sourceMessageId));
    if (!row) throw new Error('outbound reply vanished after staging');
  }

  if (row.status === 'sending') {
    const result = await opts.reconcile(row);
    if (result.kind === 'sent') {
      const sent = await transition(row, 'sending', {
        status: 'sent',
        providerMessageId: result.providerMessageId,
        sentAt: new Date(),
        errorMessage: 'reconciled after ambiguous send',
      });
      if (sent) await opts.onSent(sent);
      return 'sent';
    }
    if (result.kind === 'unknown') {
      await transition(row, 'sending', {
        status: 'uncertain',
        errorMessage: `delivery unknown after: ${row.errorMessage ?? 'interrupted send'}; not re-sent (manual review)`,
      });
      return 'uncertain';
    }
    if (row.sendAttempts >= OUTBOUND_MAX_SEND_ATTEMPTS) {
      return failAndRefund(row, `not delivered after ${row.sendAttempts} attempts`);
    }
    const back = await transition(row, 'sending', { status: 'staged' });
    if (!back) return 'contended';
    row = back;
  }

  if (row.status === 'sent') {
    await opts.onSent(row); // a crash may have happened between `sent` and recording it
    return 'sent';
  }
  if (row.status === 'failed') return 'failed';
  if (row.status === 'uncertain') return 'uncertain';
  if (row.status === 'cancelled') {
    return row.errorMessage === 'autorespond_disabled' ? 'cancelled_autorespond_disabled' : 'cancelled_insufficient_credits';
  }

  // status === 'staged'
  let canSend: boolean;
  try {
    canSend = await opts.canSend(row);
  } catch (error) {
    // Fail closed; keep a previously debited retry eligible for another queue attempt.
    throw new RetryLater(`outbound settings check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!canSend) {
    let cancelled: boolean;
    try {
      cancelled = await db.transaction(async (tx) => {
        const [updated] = await tx
          .update(outboundReplies)
          .set({ status: 'cancelled', errorMessage: 'autorespond_disabled', updatedAt: new Date() })
          .where(and(eq(outboundReplies.id, row.id), eq(outboundReplies.status, 'staged')))
          .returning();
        if (!updated) return false;
        await refundRowInTx(tx, row, 'autorespond_disabled');
        return true;
      });
    } catch {
      // A failed refund rolls back cancellation; let the queue retry instead of failing the job.
      throw new RetryLater('outbound cancellation failed; retrying');
    }
    if (cancelled) {
      // The cancelled outbound row (error_message) is the durable audit record.
      console.info(`[outbound] ${row.platform} reply ${row.id} cancelled: autorespond disabled`);
    }
    return cancelled ? 'cancelled_autorespond_disabled' : 'contended';
  }

  const usage = row.usage as ReplyUsage & { debitMetadata?: Record<string, unknown> | null };
  const debit = await recordUsageDebit({
    userId: row.userId,
    igAccountId: row.accountId,
    threadKey: row.threadKey,
    platformMessageId: row.debitKey,
    model: usage.model,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    apiCostMicros: usage.apiCostMicros,
    metadata: usage.debitMetadata ?? undefined,
  });
  if (!debit.ok) {
    await transition(row, 'staged', {
      status: 'cancelled',
      errorMessage: `insufficient credits (needed ${debit.creditsDebited}, remaining ${debit.remainingCredits})`,
    });
    return 'cancelled_insufficient_credits';
  }

  const claimed = await transition(row, 'staged', {
    status: 'sending',
    sendAttempts: sql`${outboundReplies.sendAttempts} + 1`,
    ...(opts.newProviderRandomId
      ? { providerRandomId: sql`coalesce(${outboundReplies.providerRandomId}, ${opts.newProviderRandomId()})` }
      : {}),
  });
  if (!claimed) {
    await db.transaction(async (tx) => {
      const [current] = await tx.select().from(outboundReplies)
        .where(eq(outboundReplies.id, row.id)).for('update');
      if (current?.status !== 'cancelled' || current.errorMessage !== 'autorespond_disabled') return;
      await refundRowInTx(tx, current, 'autorespond_disabled');
    });
    return 'contended';
  }

  let result: SendResult;
  try {
    result = await opts.send(claimed);
  } catch (error) {
    result = { kind: 'unknown', error: error instanceof Error ? error.message : String(error) };
  }

  if (result.kind === 'sent') {
    const sent = await transition(claimed, 'sending', {
      status: 'sent',
      providerMessageId: result.providerMessageId,
      sentAt: new Date(),
      errorMessage: null,
    });
    if (sent) await opts.onSent(sent);
    return 'sent';
  }

  if (result.kind === 'rejected') {
    if (result.retryable && claimed.sendAttempts < OUTBOUND_MAX_SEND_ATTEMPTS) {
      await transition(claimed, 'sending', { status: 'staged', errorMessage: result.error });
      throw new RetryLater(result.error, RETRY_DELAY_SECONDS);
    }
    return failAndRefund(claimed, result.error);
  }

  // unknown: leave in `sending`; the next attempt reconciles before anything is re-sent.
  await db
    .update(outboundReplies)
    .set({ errorMessage: result.error, updatedAt: new Date() })
    .where(eq(outboundReplies.id, claimed.id));
  throw new RetryLater(`ambiguous send: ${result.error}`, RETRY_DELAY_SECONDS);
}
