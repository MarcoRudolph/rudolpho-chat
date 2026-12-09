---
description: "Review of the plan to cancel staged auto-replies when DM auto-reply is disabled (Hermes defect #3)"
paths:
  - "./2026-12-08_182740-cancel-staged-autoreplies.md"
  - "../../src/lib/outbound/outboundReplies.ts"
  - "../../src/lib/billing/service.ts"
  - "../../src/lib/instagram/dmPipeline.ts"
  - "../../src/lib/telegram/telegramPipeline.ts"
  - "../../src/lib/autorespond/settings.ts"
  - "../../test/queue-billing-concurrency.test.ts"
---

# Review: Cancel staged auto-replies when auto-reply is disabled

**Verdict: approve with changes.** The design is right: a `canSend(row)` gate placed after the terminal-status checks and before `recordUsageDebit`, with a cancel and refund in one transaction. The plan's claims match the code. Fix finding 1 before you implement. Fold findings 2 to 5 into the tasks.

## Claims checked against the code

| Plan claim | Status | Evidence |
|---|---|---|
| Only `stage()` checks the setting. Persisted `staged` rows skip the check. | ✅ | `dmPipeline.ts:570`, `telegramPipeline.ts:309`. The `staged` branch in `outboundReplies.ts:184-204` has no check. |
| A retryable rejection returns the row to `staged` after the debit, so a refund is needed. | ✅ | `outboundReplies.ts:186` debits. `:231-233` sets `staged` and throws `RetryLater`. |
| `refundUsageDebit` is idempotent, returns 0 when nothing was debited, and accepts `tx`. | ✅ | `service.ts:306-348`. It uses a unique index on `(event_type, platform_message_id)` with `ON CONFLICT DO NOTHING`. |
| A cancel inside a transaction matches the existing pattern. | ✅ | It mirrors `failAndRefund` (`outboundReplies.ts:93-111`). |
| The Telegram `updateKind` closure is correct when a job is replayed. | ✅ | It is stored in `telegram_pending.update_kind` and passed back by `api/telegram/process-pending/route.ts:48`. |
| The red step fails for the right reason. | ✅ | `tsx` does not type-check, so the unknown `canSend` is ignored. The persisted-row test then gets `'sent'` instead of the cancel outcome. |
| `npm run test:queue-billing` exists. | ✅ | `package.json:28`. You still have to set `QUEUE_BILLING_TEST=1` and `POSTGRES_URL` yourself. |
| No other caller depends on `OutboundOutcome`. | ✅ | The only callers are the two pipelines and the test, and all of them ignore the return value. |

## Findings

### 1. [Medium, introduced by this plan] A debit can land after a cancel and stay charged

The cancel path is a new way for a `staged` row to leave `staged` without a send. Here is the sequence. It needs two workers on the same source message, for example after a job lease expires.

1. Worker A: `canSend` → true, and A enters `recordUsageDebit` (separate transaction).
2. Worker B: `canSend` → false. B cancels the row (`staged→cancelled`). `refundUsageDebit` finds no usage row yet and returns 0.
3. Worker A: the debit commits. The claim `staged→sending` matches no row (`:206-210`), so A returns `'contended'`.

Result: the row is `cancelled`, a usage debit exists, and there is no refund. This breaks the plan's stated goal.

**Fix (cheap, idempotent):** in the `if (!claimed)` branch, reload the row. If its status is `cancelled`, call `refundUsageDebit(row.debitKey, 'autorespond_disabled')` and set `refundedAt` when the result is > 0. Use the same transaction shape as the cancel branch.

**Deterministic test:** pass a `canSend` that runs the cancel `UPDATE` directly (status `cancelled`, `errorMessage 'autorespond_disabled'`) and then returns `true`. Expect: outcome `'contended'`, one `usage` and one `refund` ledger row, `used() === 0`, `send === 0`.

### 2. [Medium] One valid path is not stated clearly and has no test: `sending → not_sent → staged → guard`

When reconcile returns `not_sent` and attempts remain, the row goes back to `staged` (`:171-173`) and falls through to the new guard. That is correct and safe: the provider confirmed nothing was delivered, so cancel plus refund is right. But the plan says "Never run this guard in the `sending` reconciliation … branches". An implementer could read that as "skip the guard for rows that came from `sending`".

- **Clarify:** the guard runs on any row whose status is `staged` at that point, including one just moved back from `sending` after `not_sent`. It never runs while the row is still `sending`, `sent` or `uncertain`.
- **Add a test:** send `unknown` (row stays `sending`) → disable → reconcile `not_sent`. Expect `cancelled_autorespond_disabled`, one refund, `send === 1`, `used() === 0`.

### 3. [Low] No test for a throwing `canSend`

The "Review focus" section requires that a failing settings lookup propagates and never charges, but no task tests it. Add one: `canSend` throws, so `run()` rejects, the status stays `staged`, there is no `usage` ledger row and `send === 0`.

### 4. [Low] Docs and comments go stale

- The state diagram and the refund policy in the `outboundReplies.ts:7-24` header need updating:
  - Add `staged ──autorespond off──▶ cancelled (+refund if previously debited)`.
  - The line "refunded only when the provider definitively did not deliver" now has an exception.
- The comment on `src/lib/autorespond/settings.ts:33` ("Checked right before a reply is generated") is no longer complete. Add this file to *Files and interfaces*.

### 5. [Low] No audit trail for the new cancellation

Instagram `stage()` writes a `promo_skipped / autorespond_disabled` audit row (`dmPipeline.ts:571-578`). The new cancel path writes nothing apart from `outbound_replies.error_message`. Either accept the outbound row as the record and say so in the plan, or add an optional `onCancelled(row)` hook. Recommendation: accept it and add a `console.info` line. Do not widen the interface for this.

### 6. [Low] Committing is not possible as written

The whole of `src/lib/outbound/` and `test/queue-billing-concurrency.test.ts` are **untracked**. `git add -p` does not work on untracked files, so "commit only task-owned hunks" cannot be done for 2 of the 4 files. The plan already hedges on this; make it the default: **leave the change uncommitted** and report it, unless the owner commits the outbound feature first.

### 7. [Nit] The harness now takes 5 positional arguments

`harness(userId, sends, reconciles, canSend, afterStage)` is getting hard to read. Consider changing the tail to an options object `{ canSend, afterStage }`. This is optional and has no effect on behaviour.

## Out of scope: pre-existing gap that limits the goal

`processIncomingDm` returns early, before `deliverOutboundReply`, when the connection, access token or persona is missing (`dmPipeline.ts` ~L470-530). `processIncomingTelegram` does the same when the persona is missing. A row that was debited and moved back to `staged` by a retryable rejection never reaches the new guard if one of those becomes true before the retry. The job finishes and the charge stays. This is not made worse by the plan, but it means "without leaving an undelivered reply charged" only holds when the pipeline reaches `deliverOutboundReply`. Track it with the defect #1 backfill: a sweeper that refunds `staged`/`cancelled` rows older than N that have a `usage` ledger row and no `refund` row.

## Things done well

- The plan corrects the request's "nothing has been charged" assumption: retried rows are already debited.
- It keeps the early `stage()` checks, so no AI generation runs when the setting is off.
- The conditional `WHERE status='staged'` update makes concurrent cancels safe, and the idempotent refund makes replays safe.
- Telegram groups and channels short-circuit without a database read.
- It is careful about pre-existing dirty work and about not pointing tests at a production database.

## Suggested changes to the task list

- **Task 1:** add the tests from findings 1, 2 and 3.
- **Task 2:**
  - Add the `!claimed` → refund-if-cancelled branch (finding 1).
  - Update the comments in `outboundReplies.ts` and `settings.ts` (finding 4).
  - Change the guard wording (finding 2).
- **Commit step:** default to leaving the change uncommitted (finding 6).
