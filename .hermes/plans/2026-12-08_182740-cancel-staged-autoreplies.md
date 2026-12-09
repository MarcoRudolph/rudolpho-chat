# Cancel staged auto-replies when auto-reply is disabled — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop a queued Instagram or private Telegram auto-reply before sending when its owner turns off DM auto-reply, without leaving an undelivered reply charged.

**Architecture:** Keep the early `stage()` checks to avoid unnecessary AI generation, but pass a fresh `canSend(row)` check to the shared outbound sender immediately before its debit. A disabled staged row transitions to terminal `cancelled` with `errorMessage: 'autorespond_disabled'`; cancellation refunds an earlier retry debit atomically, and a worker that loses the post-debit claim repairs a debit racing with cancellation. Apply the DM setting only to Instagram and private Telegram DMs; a `sending` row must first reconcile, and if confirmed `not_sent` it re-enters `staged` and reaches the guard.

**Tech Stack:** TypeScript, Next.js, Drizzle ORM, PostgreSQL, node:test/tsx.

**Spec:** This plan implements the request in this conversation; no separate design document (plan-only turn).

## Current context / assumptions

- Work from `/root/repo/rudolpho-chat` for every command below. The repo has extensive pre-existing tracked and untracked work, including all three target source files and the test file. Do not reset or stage unrelated work; inspect `git diff` and `git status` before any commit. In particular, two target files and the test are already modified/untracked, so a clean isolated commit may require selective staging or deferring the commit until the owner's existing changes are safely separated.
- `src/lib/outbound/outboundReplies.ts` loads/inserts `outbound_replies`, reconciles `sending`, then debits `staged` via `recordUsageDebit` and claims `sending`. Only `stage()` currently checks the setting; persisted `staged` rows bypass it.
- `src/lib/instagram/dmPipeline.ts` checks `isDmAutorespondEnabled(userId)` within `stage()`; `src/lib/telegram/telegramPipeline.ts` checks it there only when `updateKind === 'dm_private'`. Preserve both early guards.
- `src/lib/billing/service.ts` makes debits idempotent and offers `refundUsageDebit(debitKey, reason, tx?)`. A retryable provider rejection leaves `status='staged'` *after* a debit; a refund is necessary for that path. The statement “nothing has been charged” applies only to never-attempted staged rows.
- DB integration tests are in `test/queue-billing-concurrency.test.ts`, gated by `QUEUE_BILLING_TEST=1` and requiring `POSTGRES_URL` to point to a disposable database with the current schema. Do not point these tests or schema-push commands at production.

## Files and interfaces

- Modify `src/lib/outbound/outboundReplies.ts`: require `canSend: (row: OutboundRow) => Promise<boolean>` in `deliverOutboundReply` options; add `'cancelled_autorespond_disabled'` to `OutboundOutcome`, cancel before debit, repair a post-debit lost-claim race, distinguish that outcome on replay, and update the state/refund comments.
- Modify `src/lib/instagram/dmPipeline.ts`: supply `canSend: (row) => isDmAutorespondEnabled(row.userId)`.
- Modify `src/lib/telegram/telegramPipeline.ts`: supply `canSend: async (row) => updateKind !== 'dm_private' || isDmAutorespondEnabled(row.userId)`.
- Modify `src/lib/autorespond/settings.ts`: document that the setting is rechecked before staged delivery as well as before generation.
- Modify `test/queue-billing-concurrency.test.ts`: cover persisted/newly staged cancellation, replay idempotency, retry/reconciliation refunds, settings failure, a debit/cancel race, and successful enabled delivery using the existing outbound harness. No schema migration or new dependencies.

## Task 1: Regression tests for the shared outbound state machine (2–5 min)

- [ ] **Write the failing tests.** In `test/queue-billing-concurrency.test.ts`, add `type OutboundRow` to the import from `../src/lib/outbound/outboundReplies`. Change `harness` to accept a fourth optional argument `canSend: (row: OutboundRow) => Promise<boolean> = async () => true`; add `canSend` to its `calls` counter, pass `canSend: async (row) => { calls.canSend += 1; return canSend(row); }` into `deliverOutboundReply`, and expose `source` in its return object. Insert the following subtests immediately after the existing `#11 happy path` test:

```ts
  await t.test('disabled persisted staged reply is cancelled before debit; replay stays cancelled', async () => {
    const userId = await newUser();
    const h = harness(userId, [{ kind: 'sent', providerMessageId: 'unexpected' }], [], async () => false);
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
      async () => enabled, () => { enabled = false; }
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
    const h = harness(userId, [{ kind: 'rejected', error: '429', retryable: true }], [], async () => enabled);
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
      [{ kind: 'not_sent' }], async () => enabled);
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
    const h = harness(await newUser(), [], [], async () => { throw new Error('settings unavailable'); });
    await assert.rejects(h.run(), /settings unavailable/);
    assert.equal((await h.row()).status, 'staged');
    assert.equal(h.calls.send, 0);
    const debits = await db.select().from(billingLedger)
      .where(and(eq(billingLedger.eventType, 'usage'), eq(billingLedger.platformMessageId, h.source)));
    assert.equal(debits.length, 0);
  });

  await t.test('debit racing with cancellation is refunded after lost claim', async () => {
    const userId = await newUser();
    let source = '';
    const h = harness(userId, [], [], async () => {
      await db.update(outboundReplies)
        .set({ status: 'cancelled', errorMessage: 'autorespond_disabled' })
        .where(and(eq(outboundReplies.platform, 'instagram'), eq(outboundReplies.sourceMessageId, source)));
      return true; // worker A read enabled; worker B cancelled before worker A's debit
    });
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
```

For the middle test, make the optional fifth harness parameter `afterStage: () => void = () => {}`; in its stage function, construct the staged reply in a local variable, call `afterStage()`, then return that reply. The existing happy-path test already checks allowed delivery; add `assert.equal(h.calls.canSend, 1)` after its first run and verify a second run does not increase it. Keep the existing retry and reconciliation tests unchanged.

- [ ] **Run the red test** (only on a disposable DB with current schema): `QUEUE_BILLING_TEST=1 POSTGRES_URL="$DISPOSABLE_POSTGRES_URL" npm run test:queue-billing`. Expected: exit nonzero; the new tests fail on missing `canSend` behavior/outcome (not connection, migration, or authentication errors). If no disposable database is available, mark DB integration unverified rather than treating a skipped test as a pass.

## Task 2: Guard, refund, and platform wiring (2–5 min)

- [ ] **Implement the minimal change.** In `src/lib/outbound/outboundReplies.ts`, add the required `canSend` option beside `stage`, and add `'cancelled_autorespond_disabled'` to `OutboundOutcome`. After all terminal-status checks and immediately above `const usage = ...`, call `await opts.canSend(row)`. If false, use a single `db.transaction(async (tx) => { ... })` that conditionally updates this row only when `status='staged'` to `{ status: 'cancelled', errorMessage: 'autorespond_disabled', updatedAt: new Date() }`, returning the updated row. If the update returns no row, return `'contended'` (another worker claimed it). Use this exact branch immediately after the terminal checks and before `const usage = ...`:

```ts
  if (!(await opts.canSend(row))) {
    const cancelled = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(outboundReplies)
        .set({ status: 'cancelled', errorMessage: 'autorespond_disabled', updatedAt: new Date() })
        .where(and(eq(outboundReplies.id, row.id), eq(outboundReplies.status, 'staged')))
        .returning();
      if (!updated) return false;
      const refunded = await refundUsageDebit(row.debitKey, 'autorespond_disabled', tx);
      if (refunded > 0) {
        await tx.update(outboundReplies)
          .set({ refundedAt: new Date(), updatedAt: new Date() })
          .where(eq(outboundReplies.id, row.id));
      }
      return true;
    });
    return cancelled ? 'cancelled_autorespond_disabled' : 'contended';
  }
```

The idempotent refund helper returns zero for never-charged staged rows. Replace the existing `row.status === 'cancelled'` return with `return row.errorMessage === 'autorespond_disabled' ? 'cancelled_autorespond_disabled' : 'cancelled_insufficient_credits';` inside that condition, preserving replay behavior. Run the guard whenever the current row is `staged`, **including after** a `sending` row reconciles as `not_sent` and transitions back to `staged`; never run it while the row remains `sending`, `sent` or `uncertain`.

Replace `if (!claimed) return 'contended';` immediately after the debit/claim with the following repair. It serializes the status check with cancellation and makes the debit/cancel race refundable without refunding a competing sender:

```ts
  if (!claimed) {
    await db.transaction(async (tx) => {
      const [current] = await tx.select().from(outboundReplies)
        .where(eq(outboundReplies.id, row.id)).for('update');
      if (current?.status !== 'cancelled' || current.errorMessage !== 'autorespond_disabled') return;
      const refunded = await refundUsageDebit(row.debitKey, 'autorespond_disabled', tx);
      if (refunded > 0) {
        await tx.update(outboundReplies)
          .set({ refundedAt: new Date(), updatedAt: new Date() })
          .where(eq(outboundReplies.id, row.id));
      }
    });
    return 'contended';
  }
```

In the state diagram at `src/lib/outbound/outboundReplies.ts:7-24`, add `staged → cancelled` when auto-reply is disabled, with refund only if already debited; change the refund policy comment to include disabled cancellations after definitive non-delivery. In `src/lib/autorespond/settings.ts:33`, change the comment to `/** Checked before generation and again before charging/sending a staged DM reply. */`. The cancelled outbound row's `errorMessage` is the durable audit record; do not introduce `onCancelled` or a second promo-audit write. Logging is optional, not part of this fix.

  In `src/lib/instagram/dmPipeline.ts` pass `canSend: (row) => isDmAutorespondEnabled(row.userId),` immediately after `sourceMessageId` in the options. In `src/lib/telegram/telegramPipeline.ts` pass `canSend: async (row) => updateKind !== 'dm_private' || isDmAutorespondEnabled(row.userId),` at the same spot. This exactly repeats the existing Telegram DM-only condition, with short-circuiting for group/channel updates.

- [ ] **Run green tests.** `QUEUE_BILLING_TEST=1 POSTGRES_URL="$DISPOSABLE_POSTGRES_URL" npm run test:queue-billing`. Expected: exit 0; new cancellation/retry subtests and existing `#11` success, refund, and reconciliation subtests pass. Run `npx tsc --noEmit`; expected exit 0, including both platform callers and the test harness. Run `npm test`; expected exit 0 (note DB-gated tests are not included in this command).

- [ ] **Check the diff and preserve the owner's work.** Run `git diff --check; git status --short; git diff -- src/lib/outbound/outboundReplies.ts src/lib/autorespond/settings.ts src/lib/instagram/dmPipeline.ts src/lib/telegram/telegramPipeline.ts test/queue-billing-concurrency.test.ts`; expected no whitespace errors and only intended new hunks on top of existing work. `src/lib/outbound/outboundReplies.ts` and `test/queue-billing-concurrency.test.ts` are currently entirely untracked, so `git add -p` cannot isolate this change from their other contents. **Default: leave this change uncommitted and report that fact.** Commit only after the owner has committed the existing outbound feature or explicitly authorizes staging those whole untracked files; then stage only task-owned hunks on tracked files and use `git commit -m "fix: cancel staged auto-replies when disabled"`. Never use `git add .` or claim a clean isolated commit otherwise.

## Tests / validation and review focus

- Test from `/root/repo/rudolpho-chat` against a disposable migrated Postgres; `QUEUE_BILLING_TEST` without `POSTGRES_URL` is not valid, and omitting the gate skips the suite. Check existing schema is present (`outbound_replies`, billing tables, `user_autorespond_settings`) before running; do not use `drizzle-kit push --force` on a shared DB.
- Check that false is tested on a persisted staged row (no new generation, ledger usage absent), a newly staged row whose setting changes during generation, a retried staged row (one historical debit, one refund, no second send), and a reconciled `not_sent` row returning to staged.
- Check true is tested on the existing happy path; Telegram group/channel short-circuit and private-DM setting behavior are enforced by the exact callback expressions above and by TypeScript compilation. If adding a pipeline integration test later, mock the settings lookup rather than calling a real provider.
- Check replay of cancelled rows never calls `canSend`, `send`, or `onSent`; disabled must be a terminal decision. A thrown settings lookup must propagate, not be interpreted as `true`, and must not charge/send (explicit test above).
- Confirm `sending` rows reconcile before any setting check: an ambiguous earlier send may already have reached the provider. Only `not_sent` may transition to `staged`, where it is guarded.
- The cancellation race test simulates a second worker updating the row during `canSend`; it does not exercise actual simultaneous transactions. The lost-claim repair must condition on `status='cancelled'` and `errorMessage='autorespond_disabled'` under a row lock, so another worker's legitimate sending is not refunded.

## Risks, tradeoffs, open questions

- **Important correction to the request:** a retryable rejection already ran `recordUsageDebit` before returning to `staged`. A no-refund cancellation would strand a charge; refunding only this previously charged case is required for the stated billing outcome. The existing idempotent refund helper plus conditional status update makes retry cancellation safe on replay. If product policy intentionally charges failed retries, obtain explicit approval before dropping this refund.
- The setting can change between the read-only `canSend` check and the debit/provider send; this approach closes the queued/staged gap, not an absolute simultaneous-toggle race. Guaranteeing strict ordering would require synchronization with settings updates and is outside this focused fix. A debit whose claim loses to cancellation is repaired immediately (tested above).
- A pre-existing early return in either pipeline (e.g. missing persona; for Instagram, missing connection/token) may prevent a previously debited, staged retry from ever reaching `deliverOutboundReply`. No new cancellation gate can repair a job that never enters the sender; track stale debited/unsent rows with the separate backfill/sweeper work, rather than quietly claiming this fix covers them.
- Existing staging/claim code already has separate debit-then-status-transition behavior; do not refactor it under this task beyond the targeted lost-claim refund. If concurrent workers expose another pre-existing duplicate-debit/claim issue, report it separately.
- The test and source files contain unrelated in-progress work. Preserve it; do not turn this bugfix into a repo-wide cleanup.

## Review disposition

- Accepted findings 1–4 and 6: added lost-claim race repair/test, `sending → not_sent → staged` test and wording, throwing-settings test, comment changes, and uncommitted-by-default handoff.
- Modified finding 5: use the durable `outbound_replies` cancellation status/error as the audit record; no new hook or log (the latter would be redundant operational noise).
- Declined optional finding 7: five harness parameters are local to this test and changing them to an options object does not affect the defect. No change outside scope.
- The review's out-of-scope early-return gap is documented above, not silently folded into this fix.
