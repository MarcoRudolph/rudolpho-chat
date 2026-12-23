/**
 * Concurrency/integration tests for review findings #7–#15.
 *
 * Requires a DISPOSABLE Postgres with the current schema pushed:
 *   DISPOSABLE_DB_NAME=<database> POSTGRES_URL=postgres://... npx drizzle-kit push --force
 *   QUEUE_BILLING_TEST=1 DISPOSABLE_DB_NAME=<database> POSTGRES_URL=postgres://... npm run test:queue-billing
 * (The code under test uses the global `@/drizzle` db, which reads POSTGRES_URL.)
 * Guarded by QUEUE_BILLING_TEST=1 so it never runs against a real database by accident.
 * The suite refuses to run unless POSTGRES_URL opens exactly that database, and never runs against `postgres`.
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { and, eq, notExists, sql } from 'drizzle-orm';
import { db } from '../src/drizzle';
import { users } from '../src/drizzle/schema/users';
import { billingLedger, userBillingCycles } from '../src/drizzle/schema/billing';
import {
  instagramConnections,
  instagramDmPending,
  instagramMessages,
  instagramThreads,
} from '../src/drizzle/schema/instagram';
import { subscriptions } from '../src/drizzle/schema/subscriptions';
import { outboundReplies } from '../src/drizzle/schema/outbound';
import { personas } from '../src/drizzle/schema/personas';
import { telegramUserSessions } from '../src/drizzle/schema/telegram';
import { ensureBillingCycle, recordUsageDebit } from '../src/lib/billing/service';
import { sendCreditNoticeIfNeeded } from '../src/lib/billing/creditNotice';
import { setDmAutorespond } from '../src/lib/autorespond/settings';
import { reservePersonaGeneration, PERSONA_GENERATIONS_PER_DAY } from '../src/lib/billing/personaGenerationQuota';
import { claimPendingJob, finishPendingJob, RetryLater, runPendingBatch } from '../src/lib/queue/pendingJobs';
import { deliverOutboundReply, type SendResult, type ReconcileResult, type OutboundRow } from '../src/lib/outbound/outboundReplies';
import {
  enqueueInstagramDm,
  enqueueOrphanedInstagramDms,
  selectInstagramPendingCandidates,
} from '../src/lib/instagram/dmQueue';
import { processIncomingDm, recordInstagramMessage, type StoredMessageInput } from '../src/lib/instagram/dmPipeline';
import { processIncomingTelegram } from '../src/lib/telegram/telegramPipeline';
import { encryptSessionString } from '../src/lib/telegram/sessionCrypto';
import { assertDisposableDatabase } from '../src/lib/testing/disposableDb';

const skip =
  process.env.QUEUE_BILLING_TEST === '1'
    ? false
    : 'set QUEUE_BILLING_TEST=1, DISPOSABLE_DB_NAME=<database> and a POSTGRES_URL that opens exactly that database';

async function newUser(): Promise<string> {
  const id = randomUUID();
  await db.insert(users).values({ id, email: `${id}@test.local`, passwordHash: 'x' });
  return id;
}

const debit = (userId: string, platformMessageId: string, credits: number) =>
  recordUsageDebit({
    userId,
    platformMessageId,
    model: 'test',
    promptTokens: 1,
    completionTokens: 1,
    totalTokens: 2,
    apiCostMicros: credits * 1_000,
  });

test('review #7-#15 concurrency', { skip }, async (t) => {
  await assertDisposableDatabase();

  // The live database has this foreign key; `drizzle-kit push` does not create it (spec 2.3).
  // A no-op where the constraint already exists.
  await db.execute(sql`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'instagram_messages_thread_fkey') THEN
        ALTER TABLE instagram_messages ADD CONSTRAINT instagram_messages_thread_fkey
          FOREIGN KEY (ig_account_id, thread_key)
          REFERENCES instagram_threads (ig_account_id, thread_key) ON DELETE CASCADE;
      END IF;
    END $$;
  `);

  await t.test('#10 concurrent first use creates one cycle and one grant', async () => {
    const userId = await newUser();
    await Promise.all(Array.from({ length: 8 }, () => ensureBillingCycle(userId)));
    const cycles = await db.select().from(userBillingCycles).where(eq(userBillingCycles.userId, userId));
    const grants = await db
      .select()
      .from(billingLedger)
      .where(and(eq(billingLedger.userId, userId), eq(billingLedger.eventType, 'grant')));
    assert.equal(cycles.length, 1);
    assert.equal(grants.length, 1);
  });

  await t.test('#10 concurrent debits never overspend', async () => {
    const userId = await newUser(); // free plan: 300 credits
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => debit(userId, `msg-${userId}-${i}`, 50))
    );
    assert.equal(results.filter((r) => r.ok).length, 6);
    const [cycle] = await db.select().from(userBillingCycles).where(eq(userBillingCycles.userId, userId));
    assert.equal(cycle?.creditsUsed, 300);
    const usage = await db
      .select()
      .from(billingLedger)
      .where(and(eq(billingLedger.userId, userId), eq(billingLedger.eventType, 'usage')));
    assert.equal(usage.length, 6, 'no ledger row for rejected debits');
  });

  await t.test('#10 duplicate debits for one message charge once', async () => {
    const userId = await newUser();
    const results = await Promise.all(Array.from({ length: 5 }, () => debit(userId, `dup-${userId}`, 40)));
    assert.ok(results.every((r) => r.ok && r.creditsDebited === 40));
    const [cycle] = await db.select().from(userBillingCycles).where(eq(userBillingCycles.userId, userId));
    assert.equal(cycle?.creditsUsed, 40);
  });

  await t.test('a debit with a recorded cost of 0 still charges one credit', async () => {
    const userId = await newUser();
    const result = await debit(userId, `zero-${userId}`, 0);
    assert.equal(result.creditsDebited, 1);
    const [cycle] = await db.select().from(userBillingCycles).where(eq(userBillingCycles.userId, userId));
    assert.equal(cycle?.creditsUsed, 1);
  });

  await t.test('#7 persona quota holds under concurrency', async () => {
    const userId = await newUser();
    const limit = PERSONA_GENERATIONS_PER_DAY.free;
    const results = await Promise.all(Array.from({ length: limit + 3 }, () => reservePersonaGeneration(userId)));
    assert.equal(results.filter((r) => r.ok).length, limit);
    assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === 'rate_limited'));
  });

  const event = (mid: string): StoredMessageInput => ({
    igAccountId: 'ig_test',
    threadKey: `dm:${mid}`,
    platformMessageId: mid,
    messageKind: 'dm',
    direction: 'incoming',
    senderIgId: 'sender',
    recipientIgId: 'ig_test',
    messageText: 'hi',
    sentAt: new Date().toISOString(),
    rawPayload: {},
    participantIgId: 'sender',
  });
  const state = { incomingMessageCount: 1, outgoingMessageCount: 0, lastPromoAt: null };

  await t.test('#9 enqueue is idempotent per message', async () => {
    const mid = `m_${randomUUID()}`;
    const results = await Promise.all(Array.from({ length: 4 }, () => enqueueInstagramDm(event(mid), state)));
    assert.equal(results.filter(Boolean).length, 1);
  });

  await t.test('#8 claims are exclusive, leases expire, finishes are fenced', async () => {
    const mid = `m_${randomUUID()}`;
    // Due in the past: the claim compares with the database's clock, which may be behind this one.
    await enqueueInstagramDm(event(mid), state, new Date(Date.now() - 1000));
    const [job] = await db.select().from(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));
    assert.ok(job);

    const claims = await Promise.all(
      Array.from({ length: 5 }, () => claimPendingJob('instagram_dm_pending', job.id))
    );
    const winners = claims.filter((c) => c !== null);
    assert.equal(winners.length, 1);
    const first = winners[0]!;

    // Not reclaimable while the lease is live.
    assert.equal(await claimPendingJob('instagram_dm_pending', job.id), null);

    // Simulate a crash: lease expires, another processor re-claims.
    await db
      .update(instagramDmPending)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(instagramDmPending.id, job.id));
    const second = await claimPendingJob('instagram_dm_pending', job.id);
    assert.equal(second?.attempts, 2);

    // The stale worker cannot overwrite the newer claim.
    assert.equal(await finishPendingJob('instagram_dm_pending', first, { status: 'done' }), false);
    assert.equal(await finishPendingJob('instagram_dm_pending', second!, { status: 'done' }), true);
  });

  await t.test('#8 re-claimed job with a recorded reply is reconciled, not re-sent', async () => {
    const mid = `m_${randomUUID()}`;
    await enqueueInstagramDm(event(mid), state);
    await db
      .update(instagramDmPending)
      .set({ status: 'processing', attempts: 1, lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(instagramDmPending.platformMessageId, mid));
    const rows = await db.select().from(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));

    let sends = 0;
    const counts = await runPendingBatch({
      table: 'instagram_dm_pending',
      rows,
      label: 'test',
      alreadyReplied: async () => true,
      process: async () => {
        sends += 1;
      },
    });
    assert.equal(sends, 0);
    assert.equal(counts.reconciled, 1);
  });

  await t.test('#9 orphan reconciler enqueues persisted DMs without a job, once', async (t) => {
    // The reconciler scans globally, not by account. On this disposable DB,
    // remove unqueued DMs from earlier serial subtests/runs before seeding one
    // orphan. Include recent DMs so they cannot age into the scan mid-test.
    await db.delete(instagramMessages).where(and(
      eq(instagramMessages.direction, 'incoming'),
      eq(instagramMessages.messageKind, 'dm'),
      notExists(db.select({ one: sql`1` }).from(instagramDmPending).where(
        eq(instagramDmPending.platformMessageId, instagramMessages.platformMessageId)
      ))
    ));
    const mid = `m_${randomUUID()}`;
    t.after(async () => {
      await db.delete(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));
      await db.delete(instagramMessages).where(eq(instagramMessages.platformMessageId, mid));
    });
    await db
      .insert(instagramThreads)
      .values({ igAccountId: 'ig_test', threadKey: `dm:${mid}` })
      .onConflictDoNothing();
    await db.insert(instagramMessages).values({
      igAccountId: 'ig_test',
      threadKey: `dm:${mid}`,
      platformMessageId: mid,
      messageKind: 'dm',
      direction: 'incoming',
      senderIgId: 'sender',
      recipientIgId: 'ig_test',
      messageText: 'lost',
      sentAt: new Date(),
      rawPayload: {},
      createdAt: new Date(Date.now() - 5 * 60 * 1000),
    });
    assert.equal(await enqueueOrphanedInstagramDms(), 1, 'recovers the only orphan on the first scan');
    const jobs = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(instagramDmPending)
      .where(eq(instagramDmPending.platformMessageId, mid));
    assert.equal(jobs[0]?.n, 1);
    assert.equal(await enqueueOrphanedInstagramDms(), 0, 'does not enqueue the recovered DM again');
  });

  await t.test('#13 only due jobs are selected or claimable, earliest due first', async () => {
    const late = `m_${randomUUID()}`;
    const early = `m_${randomUUID()}`;
    const future = `m_${randomUUID()}`;
    await enqueueInstagramDm(event(late), state, new Date(Date.now() - 1_000));
    await enqueueInstagramDm(event(early), state, new Date(Date.now() - 3_600_000));
    await enqueueInstagramDm(event(future), state, new Date(Date.now() + 3_600_000));

    const ids = (await selectInstagramPendingCandidates(1000)).map((r) => r.platformMessageId);
    assert.ok(!ids.includes(future), 'not-yet-due job is not selected');
    assert.ok(ids.indexOf(early) < ids.indexOf(late), 'earliest due first');

    const [fut] = await db.select().from(instagramDmPending).where(eq(instagramDmPending.platformMessageId, future));
    assert.equal(await claimPendingJob('instagram_dm_pending', fut!.id), null, 'not claimable before due');
  });

  await t.test('#8 RetryLater re-queues with a backoff instead of failing', async () => {
    const mid = `m_${randomUUID()}`;
    await enqueueInstagramDm(event(mid), state, new Date(Date.now() - 1000));
    const rows = await db.select().from(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));
    const counts = await runPendingBatch({
      table: 'instagram_dm_pending',
      rows,
      label: 'test',
      alreadyReplied: async () => false,
      process: async () => {
        throw new RetryLater('rate limited', 120);
      },
    });
    assert.equal(counts.retried, 1);
    const [job] = await db.select().from(instagramDmPending).where(eq(instagramDmPending.platformMessageId, mid));
    assert.equal(job?.status, 'pending');
    assert.ok(job!.processAfterAt.getTime() > Date.now() + 60_000);
  });

  await t.test('#15 concurrent arrivals never lose counter increments; duplicates change nothing', async () => {
    const thread = `dm:t_${randomUUID()}`;
    const msg = (mid: string): StoredMessageInput => ({ ...event(mid), threadKey: thread });
    const mids = Array.from({ length: 10 }, () => `m_${randomUUID()}`);
    await Promise.all(mids.map((m) => recordInstagramMessage(msg(m))));
    const dup = await Promise.all(Array.from({ length: 5 }, () => recordInstagramMessage(msg(mids[0]!))));
    assert.ok(dup.every((r) => r.reason === 'duplicate'));

    const promoAt = new Date('2026-01-01T00:00:00Z');
    await db
      .update(instagramThreads)
      .set({ lastPromoAt: promoAt })
      .where(and(eq(instagramThreads.igAccountId, 'ig_test'), eq(instagramThreads.threadKey, thread)));
    const after = await recordInstagramMessage(msg(`m_${randomUUID()}`));

    const [row] = await db
      .select()
      .from(instagramThreads)
      .where(and(eq(instagramThreads.igAccountId, 'ig_test'), eq(instagramThreads.threadKey, thread)));
    assert.equal(row?.incomingMessageCount, 11);
    assert.equal(row?.lastPromoAt?.toISOString(), promoAt.toISOString(), 'promo state not overwritten');
    assert.equal(after.threadState.incomingMessageCount, 11);
  });

  // ---- #11 outbound operations ----
  const harness = (
    userId: string, sends: SendResult[], reconciles: ReconcileResult[] = [],
    options: {
      canSend?: (row: OutboundRow) => Promise<boolean>;
      afterStage?: () => void;
    } = {}
  ) => {
    const { canSend = async () => true, afterStage = () => {} } = options;
    const calls = { stage: 0, send: 0, onSent: 0, reconcile: 0, canSend: 0 };
    const source = `src_${randomUUID()}`;
    const run = () =>
      deliverOutboundReply({
        platform: 'instagram',
        sourceMessageId: source,
        stage: async () => {
          calls.stage += 1;
          const staged = {
            userId,
            accountId: 'ig_test',
            threadKey: 'dm:x',
            recipientId: 'r',
            replyText: `reply ${calls.stage}`,
            debitKey: source,
            usage: { model: 'test', promptTokens: 1, completionTokens: 1, totalTokens: 2, apiCostMicros: 30_000 },
          };
          afterStage();
          return staged;
        },
        canSend: async (row) => { calls.canSend += 1; return canSend(row); },
        send: async () => sends[calls.send++] ?? { kind: 'rejected', error: 'no more', retryable: false },
        reconcile: async () => reconciles[calls.reconcile++] ?? { kind: 'unknown' },
        onSent: async () => {
          calls.onSent += 1;
        },
      });
    const row = async () =>
      (await db.select().from(outboundReplies).where(eq(outboundReplies.sourceMessageId, source)))[0]!;
    const used = async () =>
      (await db.select().from(userBillingCycles).where(eq(userBillingCycles.userId, userId)))[0]!.creditsUsed;
    return { calls, run, row, used, source };
  };

  await t.test('#11 happy path stages once, debits once, records once', async () => {
    const h = harness(await newUser(), [{ kind: 'sent', providerMessageId: 'p1' }]);
    assert.equal(await h.run(), 'sent');
    assert.equal(h.calls.canSend, 1);
    assert.equal(await h.run(), 'sent'); // replay: no regenerate, no resend
    assert.equal(h.calls.canSend, 1);
    assert.deepEqual([h.calls.stage, h.calls.send], [1, 1]);
    assert.equal(await h.used(), 30);
    assert.equal((await h.row()).providerMessageId, 'p1');
  });

  await t.test('disabled persisted staged reply is cancelled before debit; replay stays cancelled', async () => {
    const userId = await newUser();
    const h = harness(userId, [{ kind: 'sent', providerMessageId: 'unexpected' }], [], { canSend: async () => false });
    await db.insert(outboundReplies).values({
      platform: 'instagram', sourceMessageId: h.source, userId,
      accountId: 'ig_test', threadKey: 'dm:x', recipientId: 'r',
      replyText: 'persisted reply', debitKey: h.source,
      usage: { model: 'test', promptTokens: 1, completionTokens: 1, totalTokens: 2, apiCostMicros: 30_000 },
    });
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal((await h.row()).status, 'cancelled');
    assert.equal((await h.row()).errorMessage, 'autorespond_disabled');
    assert.deepEqual([h.calls.stage, h.calls.send, h.calls.onSent, h.calls.canSend], [0, 0, 0, 1]);
    const debits = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(debits.length, 0);
  });

  await t.test('setting switched off while stage runs cancels newly generated reply', async () => {
    const userId = await newUser();
    let enabled = true;
    const h = harness(
      userId, [{ kind: 'sent', providerMessageId: 'unexpected' }], [],
      { canSend: async () => enabled, afterStage: () => { enabled = false; } }
    );
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal(h.calls.stage, 1);
    assert.equal(h.calls.send, 0);
    assert.equal((await h.row()).status, 'cancelled');
    const debits = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(debits.length, 0);
  });

  await t.test('switching off after retryable rejection refunds existing debit once', async () => {
    const userId = await newUser();
    let enabled = true;
    const h = harness(userId, [{ kind: 'rejected', error: '429', retryable: true }], [], { canSend: async () => enabled });
    await assert.rejects(h.run(), RetryLater);
    assert.equal((await h.row()).status, 'staged');
    assert.equal(await h.used(), 30);
    enabled = false;
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal((await h.row()).errorMessage, 'autorespond_disabled');
    assert.ok((await h.row()).refundedAt);
    assert.equal(await h.used(), 0);
    assert.deepEqual([h.calls.stage, h.calls.send], [1, 1]);
    const refunds = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'refund'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(refunds.length, 1);
  });
  await t.test('confirmed not_sent re-enters staged and cancels with refund', async () => {
    const userId = await newUser();
    let enabled = true;
    const h = harness(userId, [{ kind: 'unknown', error: 'timeout' }],
      [{ kind: 'not_sent' }], { canSend: async () => enabled });
    await assert.rejects(h.run(), RetryLater);
    assert.equal((await h.row()).status, 'sending');
    enabled = false;
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal((await h.row()).status, 'cancelled');
    assert.equal((await h.row()).errorMessage, 'autorespond_disabled');
    assert.equal(h.calls.reconcile, 1);
    assert.equal(h.calls.send, 1);
    assert.equal(await h.used(), 0);
    const refunds = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'refund'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(refunds.length, 1);
  });

  await t.test('settings lookup error leaves staged row uncharged and unsent', async () => {
    const h = harness(await newUser(), [], [], { canSend: async () => { throw new Error('settings unavailable'); } });
    await assert.rejects(h.run(), /settings unavailable/);
    assert.equal((await h.row()).status, 'staged');
    assert.equal(h.calls.send, 0);
    const debits = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(debits.length, 0);
  });

  await t.test('settings failure after retryable debit requests queue retry instead of terminal failure', async () => {
    const userId = await newUser();
    let settingsAvailable = true;
    const h = harness(userId, [{ kind: 'rejected', error: '429', retryable: true }], [], { canSend: async () => {
      if (!settingsAvailable) throw new Error('settings unavailable');
      return true;
    } });
    await assert.rejects(h.run(), RetryLater);
    settingsAvailable = false;
    await assert.rejects(h.run(), (error: unknown) =>
      error instanceof RetryLater && /settings unavailable/.test(error.message));
    assert.equal((await h.row()).status, 'staged');
    assert.equal(await h.used(), 30);
    assert.equal(h.calls.send, 1);
  });

  await t.test('cancellation refund failure rolls back and requests queue retry', async () => {
    const userId = await newUser();
    let enabled = true;
    const h = harness(userId, [{ kind: 'rejected', error: '429', retryable: true }], [], { canSend: async () => enabled });
    await assert.rejects(h.run(), RetryLater);
    enabled = false;
    await db.execute(sql`CREATE OR REPLACE FUNCTION test_reject_cancel_refund() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.event_type = 'refund' THEN RAISE EXCEPTION 'test cancellation refund failure'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER test_reject_cancel_refund BEFORE INSERT ON billing_ledger
      FOR EACH ROW EXECUTE FUNCTION test_reject_cancel_refund()`);
    try {
      await assert.rejects(h.run(), RetryLater);
      assert.equal((await h.row()).status, 'staged', 'cancellation and refund roll back together');
      assert.equal(await h.used(), 30);
    } finally {
      await db.execute(sql`DROP TRIGGER test_reject_cancel_refund ON billing_ledger`);
      await db.execute(sql`DROP FUNCTION test_reject_cancel_refund()`);
    }
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
    assert.equal(await h.used(), 0);
    assert.equal(h.calls.send, 1);
  });

  await t.test('debit racing with cancellation is refunded after lost claim', async () => {
    const userId = await newUser();
    let source = '';
    const h = harness(userId, [], [], { canSend: async () => {
      await db.update(outboundReplies)
        .set({ status: 'cancelled', errorMessage: 'autorespond_disabled' })
        .where(and(eq(outboundReplies.platform, 'instagram'), eq(outboundReplies.sourceMessageId, source)));
      return true; // worker A read enabled; worker B cancelled before worker A's debit
    } });
    source = h.source;
    assert.equal(await h.run(), 'contended');
    assert.equal((await h.row()).status, 'cancelled');
    assert.ok((await h.row()).refundedAt);
    assert.equal(await h.used(), 0);
    assert.equal(h.calls.send, 0);
    const usage = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, source)));
    const refunds = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'refund'), eq(billingLedger.platformMessageId, source)));
    assert.deepEqual([usage.length, refunds.length], [1, 1]);
    assert.equal(await h.run(), 'cancelled_autorespond_disabled');
  });

  await t.test('#11 definitive rejection fails and refunds once', async () => {
    const h = harness(await newUser(), [{ kind: 'rejected', error: 'blocked', retryable: false }]);
    assert.equal(await h.run(), 'failed');
    assert.equal(await h.run(), 'failed');
    assert.equal(await h.used(), 0, 'credits refunded');
    assert.ok((await h.row()).refundedAt);
  });

  await t.test('#11 refund error rolls back failed status so replay can refund', async () => {
    const h = harness(await newUser(), [{ kind: 'rejected', error: 'blocked', retryable: false }], [{ kind: 'not_sent' }]);
    await db.execute(sql`CREATE OR REPLACE FUNCTION test_reject_refund() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.event_type = 'refund' THEN RAISE EXCEPTION 'test refund failure'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER test_reject_refund BEFORE INSERT ON billing_ledger
      FOR EACH ROW EXECUTE FUNCTION test_reject_refund()`);
    try {
      await assert.rejects(h.run(), (error: unknown) =>
        error instanceof Error && (error.cause as Error | undefined)?.message === 'test refund failure'
      );
      assert.equal((await h.row()).status, 'sending', 'failed status must roll back with refund');
      assert.equal(await h.used(), 30);
    } finally {
      await db.execute(sql`DROP TRIGGER test_reject_refund ON billing_ledger`);
      await db.execute(sql`DROP FUNCTION test_reject_refund()`);
    }
    assert.equal(await h.run(), 'failed');
    assert.equal((await h.row()).status, 'failed');
    assert.ok((await h.row()).refundedAt);
    assert.equal(await h.used(), 0);
  });

  await t.test('#11 retryable rejection retries the SAME text, then refunds after max attempts', async () => {
    const h = harness(await newUser(), [
      { kind: 'rejected', error: '429', retryable: true },
      { kind: 'rejected', error: '429', retryable: true },
    ]);
    await assert.rejects(h.run(), RetryLater);
    assert.equal((await h.row()).status, 'staged');
    assert.equal(await h.run(), 'failed');
    assert.equal(h.calls.stage, 1, 'never regenerated');
    assert.equal(await h.used(), 0);
  });

  await t.test('provider random id is persisted before the first send and reused on retry', async () => {
    const userId = await newUser();
    const source = `src_${randomUUID()}`;
    const seenIds: Array<string | null> = [];
    let generated = 0;
    const run = () =>
      deliverOutboundReply({
        platform: 'telegram',
        sourceMessageId: source,
        newProviderRandomId: () => `rid-${++generated}`,
        canSend: async () => true,
        stage: async () => ({
          userId, accountId: 'telegram', threadKey: 'tg:x', recipientId: 'r', replyText: 'hi', debitKey: source,
          usage: { model: 'test', promptTokens: 1, completionTokens: 1, totalTokens: 2, apiCostMicros: 30_000 },
        }),
        send: async (row) => {
          seenIds.push(row.providerRandomId);
          return seenIds.length === 1
            ? { kind: 'rejected', error: 'FLOOD_WAIT', retryable: true }
            : { kind: 'sent', providerMessageId: 'm1' };
        },
        reconcile: async () => ({ kind: 'unknown' }),
        onSent: async () => {},
      });
    await assert.rejects(run(), RetryLater);
    assert.equal(await run(), 'sent');
    assert.deepEqual(seenIds, ['rid-1', 'rid-1'], 'same id on every attempt');
    const [stored] = await db.select().from(outboundReplies).where(eq(outboundReplies.sourceMessageId, source));
    assert.equal(stored!.providerRandomId, 'rid-1');
  });

  await t.test('#11 ambiguous send is reconciled before any re-send', async () => {
    const h = harness(
      await newUser(),
      [{ kind: 'unknown', error: 'timeout' }, { kind: 'sent', providerMessageId: 'p2' }],
      [{ kind: 'not_sent' }]
    );
    await assert.rejects(h.run(), RetryLater);
    assert.equal((await h.row()).status, 'sending');
    assert.equal(await h.run(), 'sent');
    assert.deepEqual([h.calls.reconcile, h.calls.send, h.calls.stage], [1, 2, 1]);
    assert.equal(await h.used(), 30, 'charged once');

    const found = harness(await newUser(), [{ kind: 'unknown', error: 'timeout' }], [
      { kind: 'sent', providerMessageId: 'p3' },
    ]);
    await assert.rejects(found.run(), RetryLater);
    assert.equal(await found.run(), 'sent');
    assert.equal(found.calls.send, 1, 'delivered message is not re-sent');
  });

  await t.test('#11 unresolvable ambiguity becomes uncertain: not re-sent, not refunded', async () => {
    const h = harness(await newUser(), [{ kind: 'unknown', error: 'socket hang up' }], [{ kind: 'unknown' }]);
    await assert.rejects(h.run(), RetryLater);
    assert.equal(await h.run(), 'uncertain');
    assert.equal(await h.run(), 'uncertain');
    assert.equal(h.calls.send, 1);
    assert.equal(await h.used(), 30);
  });

  // ---- credit notice e-mail ----
  type NoticeRequest = { from: string; to: string; subject: string; key: string | null };
  type NoticeResponse = { status?: number; body?: unknown; error?: unknown };
  const SITE_SENDER = 'rudolpho-chat <noreply@rudolpho-chat.de>';

  /**
   * Replaces fetch: collects the requests to Resend and answers them with `responses` in order,
   * then with 200. Every other request fails.
   */
  const mockResend = (st: TestContext, responses: NoticeResponse[] = []) => {
    const env = { RESEND_API_KEY: 're_test', SENDER_EMAIL: 'noreply@rudolpho-chat.de' };
    const previous = Object.keys(env).map((name) => [name, process.env[name]] as const);
    Object.assign(process.env, env);
    st.after(() => {
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    const requests: NoticeRequest[] = [];
    const otherUrls: string[] = [];
    st.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== 'https://api.resend.com/emails') {
        otherUrls.push(url);
        throw new TypeError('no network in this test');
      }
      const body = JSON.parse(String(init?.body)) as { from: string; to: string; subject: string };
      requests.push({
        from: body.from,
        to: body.to,
        subject: body.subject,
        key: new Headers(init?.headers).get('Idempotency-Key'),
      });
      const response = responses.shift() ?? {};
      if (response.error) throw response.error;
      return new Response(JSON.stringify(response.body ?? {}), { status: response.status ?? 200 });
    });
    return { requests, otherUrls };
  };

  /** A user with a billing cycle and shortcuts to change and read the state of the notice. */
  const noticeUser = async (used: number) => {
    const userId = await newUser();
    const cycleId = (await ensureBillingCycle(userId)).id;
    const setUsed = async (creditsUsed: number) => {
      await db.update(userBillingCycles).set({ creditsUsed }).where(eq(userBillingCycles.id, cycleId));
    };
    await setUsed(used);
    const ofUser = and(eq(billingLedger.userId, userId), eq(billingLedger.eventType, 'credit_notice'));
    const ledger = () => db.select().from(billingLedger).where(ofUser).orderBy(billingLedger.createdAt);
    const patch = async (metadata: Record<string, unknown>) => {
      await db
        .update(billingLedger)
        .set({ metadata: sql`${billingLedger.metadata} || ${JSON.stringify(metadata)}::jsonb` })
        .where(ofUser);
    };
    const expireLease = () => patch({ leaseUntil: new Date(Date.now() - 1000).toISOString() });
    const call = (options: Partial<Parameters<typeof sendCreditNoticeIfNeeded>[0]> = {}) =>
      sendCreditNoticeIfNeeded({
        userId,
        personaName: 'Sophia',
        outcome: 'skipped',
        platform: 'instagram',
        sourceMessageId: `m_${randomUUID()}`,
        ...options,
      });
    return { userId, cycleId, setUsed, ledger, patch, expireLease, call };
  };
  const noticeStatus = (row: { metadata: unknown } | undefined) =>
    (row?.metadata as { status?: string } | undefined)?.status;

  /** A reply that was written but not paid: `credits` is its price. */
  const stageReply = async (
    userId: string, platform: 'instagram' | 'telegram', sourceMessageId: string, credits: number
  ) => {
    await db.insert(outboundReplies).values({
      platform, sourceMessageId, userId, accountId: platform, threadKey: 'dm:x', recipientId: 'r',
      replyText: 'staged reply', debitKey: sourceMessageId,
      usage: { model: 'test', promptTokens: 1, completionTokens: 1, totalTokens: 2, apiCostMicros: credits * 1_000 },
    });
  };

  await t.test('credit notice: empty is sent once per cycle', async (st) => {
    const { requests } = mockResend(st);
    const u = await noticeUser(295);
    await db.update(users).set({ locale: 'de' }).where(eq(users.id, u.userId));
    await u.call();
    await u.call();
    await u.call();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.to, `${u.userId}@test.local`);
    assert.match(requests[0]!.subject, /Sophia hat nicht mehr genug Credits/);
    const rows = await u.ledger();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.platformMessageId, `credit_notice:empty:${u.cycleId}`);
    assert.equal(requests[0]!.key, `credit_notice:${rows[0]!.id}`);
    assert.equal(noticeStatus(rows[0]), 'sent');
    assert.equal(rows[0]!.creditsDelta, 0);
    assert.equal((await ensureBillingCycle(u.userId)).creditsUsed, 295);
  });

  await t.test('credit notice: low, then empty, never low again', async (st) => {
    const { requests } = mockResend(st);
    const u = await noticeUser(270);
    await u.call();
    await u.setUsed(295);
    await u.call();
    await u.setUsed(280);
    await u.call();
    assert.deepEqual(requests.map((r) => r.subject), [
      'Sophia is running low on credits',
      'Sophia does not have enough credits to reply',
    ]);
    assert.equal((await u.ledger()).length, 2);
  });

  await t.test('credit notice: low is not sent after empty', async (st) => {
    const { requests } = mockResend(st);
    const u = await noticeUser(295);
    await u.call();
    await u.setUsed(280);
    await u.call();
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.subject, /does not have enough credits/);
  });

  await t.test('credit notice: parallel runs send once', async (st) => {
    const { requests } = mockResend(st);
    const u = await noticeUser(295);
    await Promise.all(Array.from({ length: 5 }, () => u.call()));
    assert.equal(requests.length, 1);
    assert.equal((await u.ledger()).length, 1);
  });

  await t.test('credit notice: empty waits for a low in progress', async (st) => {
    mockResend(st);
    const u = await noticeUser(270);
    const subjects: string[] = [];
    let arrived = () => {};
    let answer = () => {};
    const firstArrived = new Promise<void>((resolve) => { arrived = resolve; });
    const firstAnswer = new Promise<void>((resolve) => { answer = resolve; });
    st.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      subjects.push((JSON.parse(String(init.body)) as { subject: string }).subject);
      if (subjects.length === 1) {
        arrived();
        await firstAnswer;
      }
      return new Response('{}', { status: 200 });
    });
    const a = u.call();
    await Promise.race([firstArrived, a]);
    assert.equal(subjects.length, 1, 'the first run is sending');
    await u.setUsed(291);
    await u.call();
    assert.equal(subjects.length, 1, 'the second run gives way');
    answer();
    await a;
    assert.equal(subjects.length, 2);
    assert.match(subjects[0]!, /running low/);
    assert.match(subjects[1]!, /not have enough/);
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sent', 'sent']);
    await u.setUsed(280);
    await u.call();
    assert.equal(subjects.length, 2);
  });

  await t.test('credit notice: a paused low is not sent after empty', async (st) => {
    const { requests } = mockResend(st);
    const u = await noticeUser(270);
    let paused: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      await tx.select().from(userBillingCycles).where(eq(userBillingCycles.id, u.cycleId)).for('no key update');
      paused = u.call();
      const deadline = Date.now() + 5_000;
      for (;;) {
        const waiting = await db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        if (waiting.rows[0]!.n > 0) break;
        assert.ok(Date.now() < deadline, 'the run waits for the cycle row');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await tx.update(userBillingCycles).set({ creditsUsed: 291 }).where(eq(userBillingCycles.id, u.cycleId));
      await tx.insert(billingLedger).values({
        userId: u.userId, billingCycleId: u.cycleId, eventType: 'credit_notice', creditsDelta: 0,
        platformMessageId: `credit_notice:empty:${u.cycleId}`, metadata: { status: 'sent' },
      });
    });
    await paused;
    assert.equal(requests.length, 0);
    assert.deepEqual((await u.ledger()).map((r) => r.platformMessageId), [`credit_notice:empty:${u.cycleId}`]);
  });

  await t.test('credit notice: a refused reply counts above 10 %', async (st) => {
    const { requests } = mockResend(st);
    const refused = async (used: number, credits: number | null) => {
      const u = await noticeUser(used);
      const sourceMessageId = `m_${randomUUID()}`;
      if (credits !== null) await stageReply(u.userId, 'instagram', sourceMessageId, credits);
      await u.call({ outcome: 'cancelled_insufficient_credits', sourceMessageId });
    };
    await refused(269, 32);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.subject, /not have enough/);
    await refused(0, 32); // credits renewed
    await refused(268, 32); // affordable after a refund
    await refused(269, null); // reply not found: the balance decides
    assert.equal(requests.length, 1);
  });

  await t.test('credit notice: a rejected send is repeated by the next DM', async (st) => {
    st.mock.method(console, 'error', () => {});
    const { requests } = mockResend(st, [{ status: 429, body: { name: 'daily_quota_exceeded' } }]);
    const u = await noticeUser(295);
    await u.call();
    assert.equal((await u.ledger()).length, 0);
    await u.call();
    const rows = await u.ledger();
    assert.deepEqual(rows.map(noticeStatus), ['sent']);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0]!.key, requests[1]!.key);
  });

  await t.test('credit notice: an open result is retried with the same key', async (st) => {
    st.mock.method(console, 'error', () => {});
    const { requests } = mockResend(st, [{ status: 500 }]);
    const u = await noticeUser(295);
    await u.call();
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sending']);
    await u.call();
    assert.equal(requests.length, 1, 'the lease is still running');
    await u.expireLease();
    await u.call();
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.key, requests[0]!.key);
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sent']);
  });

  await t.test('credit notice: accepted but not recorded', async (st) => {
    const warn = st.mock.method(console, 'warn', () => {});
    const { requests } = mockResend(st);
    const u = await noticeUser(295);
    const forgetResult = async () => {
      await u.patch({ status: 'sending' });
      await u.expireLease();
    };
    await u.call();
    await forgetResult();
    await u.call();
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.key, requests[0]!.key);
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sent']);

    await forgetResult();
    await db
      .update(billingLedger)
      .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(billingLedger.platformMessageId, `credit_notice:empty:${u.cycleId}`));
    await u.call();
    await u.call();
    assert.equal(requests.length, 2, 'the key may have expired: never sent again');
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['uncertain']);
    assert.equal(warn.mock.callCount(), 1);
  });

  await t.test('credit notice: the retry keeps the fallback sender', async (st) => {
    st.mock.method(console, 'warn', () => {});
    const { requests } = mockResend(st, [{ status: 403, body: { name: 'validation_error' } }]);
    const u = await noticeUser(295);
    await u.call();
    const [row] = await u.ledger();
    assert.equal((row!.metadata as { sender?: string }).sender, 'fallback');
    assert.equal(requests.length, 2);
    await u.patch({ status: 'sending' });
    await u.expireLease();
    await u.call();
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.from, SITE_SENDER);
    assert.equal(requests[2]!.key, `credit_notice:${row!.id}:fallback`);
  });

  await t.test('credit notice: a rejected retry keeps the claim', async (st) => {
    st.mock.method(console, 'error', () => {});
    const { requests } = mockResend(st, [{ status: 500 }, { status: 429 }]);
    const u = await noticeUser(295);
    await u.call();
    await u.expireLease();
    await u.call();
    assert.equal(requests.length, 2);
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sending']);
  });

  await t.test('credit notice: no request without reason or recipient', async (st) => {
    const { requests } = mockResend(st);
    const full = await noticeUser(0);
    const switchedOff = await noticeUser(295);
    await setDmAutorespond(switchedOff.userId, false);
    const noAddress = await noticeUser(295);
    await db
      .update(users)
      .set({ email: `x_${noAddress.userId}@placeholder.local` })
      .where(eq(users.id, noAddress.userId));
    for (const u of [full, switchedOff, noAddress]) {
      await u.call();
      assert.equal((await u.ledger()).length, 0);
    }
    assert.equal(requests.length, 0);
  });

  await t.test('credit notice: logs contain no personal data', async (st) => {
    const warn = st.mock.method(console, 'warn', () => {});
    const error = st.mock.method(console, 'error', () => {});
    const { requests } = mockResend(st, [
      { status: 422, body: { name: 'validation_error', message: 'bad owner@example.com' } },
    ]);
    const u = await noticeUser(295);
    await u.call();
    assert.equal(requests.length, 1);
    const failed = error.mock.calls.filter((c) => c.arguments[0] === '[credit-notice] failed');
    assert.equal(failed.length, 1);
    assert.deepEqual(failed[0]!.arguments[1], {
      userId: u.userId, stage: 'empty', kind: 'rejected', reason: 'http 422 validation_error',
    });
    const output = inspect([...warn.mock.calls, ...error.mock.calls].map((c) => c.arguments), { depth: null });
    for (const secret of [`${u.userId}@test.local`, 'owner@example.com', 'Sophia', 're_test']) {
      assert.ok(!output.includes(secret), `leaks ${secret}`);
    }
  });

  await t.test('credit notice: a run that lost its claim does not settle it', async (st) => {
    mockResend(st);
    const u = await noticeUser(295);
    st.mock.method(globalThis, 'fetch', async () => {
      await u.patch({ claim: 'another run' });
      return new Response('{}', { status: 200 });
    });
    await u.call();
    assert.deepEqual((await u.ledger()).map(noticeStatus), ['sending']);
  });

  await t.test('credit notice: a database error does not reach the DM job', async (st) => {
    const error = st.mock.method(console, 'error', () => {});
    const { requests } = mockResend(st);
    const u = await noticeUser(295);
    await db.execute(sql`CREATE OR REPLACE FUNCTION test_reject_notice() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.event_type = 'credit_notice' THEN RAISE EXCEPTION 'secret detail'; END IF;
        RETURN NEW;
      END $$`);
    await db.execute(sql`CREATE TRIGGER test_reject_notice BEFORE INSERT ON billing_ledger
      FOR EACH ROW EXECUTE FUNCTION test_reject_notice()`);
    try {
      await u.call();
    } finally {
      await db.execute(sql`DROP TRIGGER test_reject_notice ON billing_ledger`);
      await db.execute(sql`DROP FUNCTION test_reject_notice()`);
    }
    assert.equal(requests.length, 0);
    const failed = error.mock.calls.filter((c) => c.arguments[0] === '[credit-notice] failed');
    assert.equal(failed.length, 1);
    assert.ok(!inspect(failed[0]!.arguments, { depth: null }).includes('secret detail'));
  });

  /** A user with a persona and one incoming DM per call, ready for the real pipelines. */
  const pipelineUser = async (st: TestContext, used: number) => {
    const u = await noticeUser(used);
    await db.insert(personas).values({
      userId: u.userId,
      data: { active: true, personality: { name: 'Sophia' } },
    });
    const connectInstagram = async () => {
      const igAccountId = `ig_${randomUUID()}`;
      await db.insert(instagramConnections).values({
        userId: u.userId, igAccountId, status: 'connected', accessToken: 'token',
        tokenExpiresAt: new Date(Date.now() + 86_400_000),
      });
      return (mid: string): StoredMessageInput => ({ ...event(mid), igAccountId, recipientIgId: igAccountId });
    };
    const connectTelegram = async () => {
      const previous = process.env.TELEGRAM_SESSION_SECRET;
      process.env.TELEGRAM_SESSION_SECRET = 'test-secret-with-more-than-16-characters';
      st.after(() => {
        if (previous === undefined) delete process.env.TELEGRAM_SESSION_SECRET;
        else process.env.TELEGRAM_SESSION_SECRET = previous;
      });
      await db.insert(telegramUserSessions).values({
        userId: u.userId, status: 'connected', encryptedSession: encryptSessionString('test'),
      });
      return (mid: string) => processIncomingTelegram({
        inboundMessage: {
          userId: u.userId, threadKey: 'tg:1', platformMessageId: mid, messageKind: 'dm', direction: 'incoming',
          senderTelegramUserId: '1', recipientTelegramUserId: null, chatId: '1', messageText: 'hi',
          sentAt: new Date().toISOString(), rawPayload: {}, participantTelegramUserId: '1',
        },
        threadState: state,
        updateKind: 'dm_private',
      });
    };
    return { ...u, connectInstagram, connectTelegram };
  };

  await t.test('credit notice: Instagram DM with empty credits', async (st) => {
    const { requests, otherUrls } = mockResend(st);
    const u = await pipelineUser(st, 295);
    const message = await u.connectInstagram();
    await processIncomingDm({ inboundMessage: message(`m_${randomUUID()}`), threadState: state });
    await processIncomingDm({ inboundMessage: message(`m_${randomUUID()}`), threadState: state });
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.subject, /Sophia/);
    assert.ok(otherUrls.every((url) => !url.includes('openai')));
  });

  await t.test('credit notice: Telegram DM with empty credits', async (st) => {
    const { requests, otherUrls } = mockResend(st);
    const u = await pipelineUser(st, 295);
    const receive = await u.connectTelegram();
    await receive(`tg_${randomUUID()}`);
    await receive(`tg_${randomUUID()}`);
    assert.equal(requests.length, 1);
    assert.match(requests[0]!.subject, /Sophia/);
    assert.ok(otherUrls.every((url) => !url.includes('openai')));
  });

  await t.test('credit notice: refused reply above 10 %, Instagram and Telegram', async (st) => {
    const { requests } = mockResend(st);
    const ig = await pipelineUser(st, 269);
    const message = await ig.connectInstagram();
    const tg = await pipelineUser(st, 269);
    const receive = await tg.connectTelegram();
    const igSource = `m_${randomUUID()}`;
    const tgSource = `tg_${randomUUID()}`;
    await stageReply(ig.userId, 'instagram', igSource, 32);
    await stageReply(tg.userId, 'telegram', tgSource, 32);
    const runBoth = async () => {
      await processIncomingDm({ inboundMessage: message(igSource), threadState: state });
      await receive(tgSource);
    };

    await runBoth();
    for (const source of [igSource, tgSource]) {
      const [reply] = await db.select().from(outboundReplies).where(eq(outboundReplies.sourceMessageId, source));
      assert.equal(reply?.status, 'cancelled');
    }
    assert.deepEqual(
      requests.map((r) => r.to),
      [`${ig.userId}@test.local`, `${tg.userId}@test.local`]
    );
    assert.ok(requests.every((r) => /Sophia does not have enough/.test(r.subject)));

    for (const u of [ig, tg]) {
      const [notice] = await u.ledger();
      await db.delete(billingLedger).where(eq(billingLedger.id, notice!.id));
      await u.setUsed(0);
    }
    await runBoth();
    assert.equal(requests.length, 2, 'the old refusal no longer counts');
  });

  await t.test('credit notice: a failing mail service does not change the DM job', async (st) => {
    st.mock.method(console, 'error', () => {});
    for (const failure of [{ status: 500 }, { error: new DOMException('timed out', 'TimeoutError') }]) {
      const { requests } = mockResend(st, [failure]);
      const u = await pipelineUser(st, 295);
      const message = (await u.connectInstagram())(`m_${randomUUID()}`);
      const recorded = await recordInstagramMessage(message);
      assert.equal(recorded.reason, 'inserted');
      await enqueueInstagramDm(message, recorded.threadState, new Date(Date.now() - 1000));
      const job = eq(instagramDmPending.platformMessageId, message.platformMessageId);
      const counts = await runPendingBatch({
        table: 'instagram_dm_pending',
        rows: await db.select().from(instagramDmPending).where(job),
        label: 'test',
        alreadyReplied: async () => false,
        process: () => processIncomingDm({ inboundMessage: message, threadState: recorded.threadState }),
      });
      assert.deepEqual([counts.processed, counts.failed, counts.retried], [1, 0, 0]);
      const [finished] = await db.select().from(instagramDmPending).where(job);
      assert.equal(finished?.status, 'done');
      assert.equal(finished?.errorMessage, null);
      assert.equal(requests.length, 1);
      assert.deepEqual((await u.ledger()).map(noticeStatus), ['sending']);
    }
  });

  await t.test('#14 a newer canceled subscription does not hide an active one', async () => {
    const userId = await newUser();
    const now = Date.now();
    await db.insert(subscriptions).values({
      subscriptionId: `sub_${randomUUID()}`,
      customerId: 'cus_1',
      userId,
      status: 'active',
      plan: 'pro',
      currentPeriodStart: new Date(now - 86_400_000),
      currentPeriodEnd: new Date(now + 20 * 86_400_000),
      createdAt: new Date(now - 10_000),
    });
    await db.insert(subscriptions).values({
      subscriptionId: `sub_${randomUUID()}`,
      customerId: 'cus_1',
      userId,
      status: 'canceled',
      plan: 'max',
      currentPeriodStart: new Date(now - 86_400_000),
      currentPeriodEnd: new Date(now + 25 * 86_400_000),
      createdAt: new Date(now),
    });
    assert.equal((await ensureBillingCycle(userId)).plan, 'pro');
  });

  await t.test('#4 subscription webhook after an email change', async (st) => {
    // PRICE_MAP is read when @/lib/stripe loads, so set the price before the dynamic import.
    process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO ??= 'price_test_pro';
    const proPrice = process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO;
    const { prepareStripeEvent, getObjectId } = await import('../src/lib/billing/stripeWebhookEvents');
    const { runStripeEventOnce, isStripeEventProcessed } = await import('../src/lib/billing/stripeWebhookStore');
    type WebhookClient = import('../src/lib/billing/stripeWebhookEvents').StripeWebhookClient;
    type StripeSub = Awaited<ReturnType<WebhookClient['subscriptions']['retrieve']>>;
    type StripeSession = Awaited<ReturnType<WebhookClient['checkout']['sessions']['retrieve']>>;
    type StripeEvent = Parameters<typeof prepareStripeEvent>[1];

    const now = Math.floor(Date.now() / 1000);
    const fakeSub = (o: {
      id: string;
      customerId: string;
      customerEmail?: string | null;
      status?: string;
      subMetadata?: Record<string, string>;
      customerMetadata?: Record<string, string>;
    }) =>
      ({
        id: o.id,
        object: 'subscription',
        customer: {
          id: o.customerId,
          object: 'customer',
          email: o.customerEmail ?? null,
          metadata: o.customerMetadata ?? {},
        },
        status: o.status ?? 'active',
        metadata: o.subMetadata ?? {},
        cancel_at_period_end: false,
        current_period_start: now - 86_400,
        current_period_end: now + 29 * 86_400,
        trial_end: null,
        latest_invoice: null,
        items: { data: [{ quantity: 1, price: { id: proPrice, product: 'prod_test' } }] },
      }) as unknown as StripeSub;

    /** Stripe returns whatever `subs` holds now: the webhook always re-fetches the canonical object. */
    const subs = new Map<string, StripeSub>();
    const sessions = new Map<string, StripeSession>();
    const fakeStripe: WebhookClient = {
      subscriptions: {
        retrieve: async (id) => {
          const sub = subs.get(id);
          if (!sub) throw new Error(`fake stripe: no subscription ${id}`);
          return sub;
        },
      },
      checkout: {
        sessions: {
          retrieve: async (id) => {
            const session = sessions.get(id);
            if (!session) throw new Error(`fake stripe: no session ${id}`);
            return session;
          },
        },
      },
    };

    const deliver = async (type: string, object: { id: string }) => {
      const event = { id: `evt_${randomUUID()}`, type, data: { object } } as unknown as StripeEvent;
      const apply = await prepareStripeEvent(fakeStripe, event);
      await runStripeEventOnce({ id: event.id, type, objectId: getObjectId(event) }, apply);
      return event.id;
    };
    const userRow = async (id: string) => {
      const [row] = await db.select().from(users).where(eq(users.id, id));
      assert.ok(row, `user ${id} exists`);
      return row;
    };
    const findSubRow = async (id: string) =>
      (await db.select().from(subscriptions).where(eq(subscriptions.subscriptionId, id)))[0];
    const subRow = async (id: string) => {
      const row = await findSubRow(id);
      assert.ok(row, `subscription ${id} exists`);
      return row;
    };

    const ownerId = await newUser();
    const customerId = `cus_${randomUUID()}`;
    await db.update(users).set({ stripeCustomerId: customerId }).where(eq(users.id, ownerId));
    // Another account already uses the email the Stripe customer was changed to.
    const otherId = await newUser();
    const otherEmail = (await userRow(otherId)).email;
    const subId = `sub_${randomUUID()}`;

    await st.test('update resolves by customer id, not by the new email', async () => {
      subs.set(subId, fakeSub({ id: subId, customerId, customerEmail: otherEmail }));
      await deliver('customer.subscription.updated', { id: subId });

      const owner = await userRow(ownerId);
      assert.equal(owner.isPro, true);
      assert.equal(owner.subscriptionPlan, 'pro');
      assert.equal((await subRow(subId)).userId, ownerId);

      const other = await userRow(otherId);
      assert.equal(other.isPro, false, 'account with the matching email is untouched');
      assert.equal(other.stripeCustomerId, null);
    });

    await st.test('cancellation after the email change reaches the owner', async () => {
      subs.set(subId, fakeSub({ id: subId, customerId, customerEmail: otherEmail, status: 'canceled' }));
      await deliver('customer.subscription.deleted', { id: subId });

      assert.equal((await userRow(ownerId)).isPro, false);
      assert.equal((await subRow(subId)).status, 'canceled');
      assert.equal((await userRow(otherId)).isPro, false);
    });

    await st.test('falls back to the existing subscriptions row', async () => {
      await db.update(users).set({ stripeCustomerId: null }).where(eq(users.id, ownerId));
      subs.set(subId, fakeSub({ id: subId, customerId, customerEmail: otherEmail }));
      await deliver('customer.subscription.updated', { id: subId });

      const owner = await userRow(ownerId);
      assert.equal(owner.isPro, true);
      assert.equal(owner.stripeCustomerId, customerId, 'entitlement sync re-links the customer');
      assert.equal((await subRow(subId)).userId, ownerId);
    });

    await st.test('unknown customer without metadata throws and writes nothing', async () => {
      const strangerEmailUser = await newUser();
      const lostSubId = `sub_${randomUUID()}`;
      subs.set(
        lostSubId,
        fakeSub({ id: lostSubId, customerId: `cus_${randomUUID()}`, customerEmail: (await userRow(strangerEmailUser)).email })
      );
      const event = {
        id: `evt_${randomUUID()}`,
        type: 'customer.subscription.updated',
        data: { object: { id: lostSubId } },
      } as unknown as StripeEvent;
      const apply = await prepareStripeEvent(fakeStripe, event);
      await assert.rejects(
        runStripeEventOnce({ id: event.id, type: event.type, objectId: lostSubId }, apply),
        /No user resolvable/
      );
      assert.equal(await findSubRow(lostSubId), undefined);
      assert.equal((await userRow(strangerEmailUser)).isPro, false);
      assert.equal(await isStripeEventProcessed(event.id), false, 'Stripe retries');
    });

    await st.test('checkout completes for a customer without an email', async () => {
      const buyerId = await newUser();
      const buyerCustomer = `cus_${randomUUID()}`;
      const buyerSubId = `sub_${randomUUID()}`;
      const sessionId = `cs_${randomUUID()}`;
      subs.set(buyerSubId, fakeSub({ id: buyerSubId, customerId: buyerCustomer, customerEmail: null }));
      sessions.set(sessionId, { id: sessionId, subscription: subs.get(buyerSubId) } as unknown as StripeSession);
      await deliver('checkout.session.completed', {
        id: sessionId,
        customer: buyerCustomer,
        customer_email: null,
        customer_details: { email: null },
        metadata: { appUserId: buyerId },
      } as { id: string });

      const buyer = await userRow(buyerId);
      assert.equal(buyer.stripeCustomerId, buyerCustomer);
      assert.equal(buyer.isPro, true);
      assert.equal((await subRow(buyerSubId)).userId, buyerId);
    });

    await st.test('0021: one Stripe customer cannot map to two users', async () => {
      const sharedCustomer = `cus_${randomUUID()}`;
      const first = await newUser();
      const second = await newUser();
      await db.update(users).set({ stripeCustomerId: sharedCustomer }).where(eq(users.id, first));
      await assert.rejects(
        db.update(users).set({ stripeCustomerId: sharedCustomer }).where(eq(users.id, second)),
        (error: unknown) => {
          const e = error as { code?: string; cause?: { code?: string } };
          return (e.code ?? e.cause?.code) === '23505';
        }
      );
    });
  });

  await (await import('../src/drizzle')).getDb().$client.end();
});
