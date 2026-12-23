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
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, notExists, sql } from 'drizzle-orm';
import { db } from '../src/drizzle';
import { users } from '../src/drizzle/schema/users';
import { billingLedger, userBillingCycles } from '../src/drizzle/schema/billing';
import { instagramDmPending, instagramMessages, instagramThreads } from '../src/drizzle/schema/instagram';
import { subscriptions } from '../src/drizzle/schema/subscriptions';
import { outboundReplies } from '../src/drizzle/schema/outbound';
import { ensureBillingCycle, recordUsageDebit } from '../src/lib/billing/service';
import { reservePersonaGeneration, PERSONA_GENERATIONS_PER_DAY } from '../src/lib/billing/personaGenerationQuota';
import { claimPendingJob, finishPendingJob, RetryLater, runPendingBatch } from '../src/lib/queue/pendingJobs';
import { deliverOutboundReply, type SendResult, type ReconcileResult, type OutboundRow } from '../src/lib/outbound/outboundReplies';
import {
  enqueueInstagramDm,
  enqueueOrphanedInstagramDms,
  selectInstagramPendingCandidates,
} from '../src/lib/instagram/dmQueue';
import { recordInstagramMessage, type StoredMessageInput } from '../src/lib/instagram/dmPipeline';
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
