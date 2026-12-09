---
description: "Handoff (2026-12-08) for outbound-delivery hardening; status update: items A–D (randomId guard, refund backfill, autorespond gate, Stripe user resolution) implemented, uncommitted"
paths:
  - "../src/lib/telegram/gramjsUserClient.ts"
  - "../src/lib/telegram/telegramPipeline.ts"
  - "../src/lib/telegram/outgoingMessageScan.ts"
  - "../src/lib/outbound/outboundReplies.ts"
  - "../src/drizzle/schema/outbound.ts"
  - "../src/app/api/stripe/webhook/route.ts"
  - "../src/lib/billing/service.ts"
  - "../drizzle/migrations/0019_outbound_replies_due_times.sql"
---

# Handoff: outbound delivery hardening (state as of 2026-12-08)

## 0. STATUS UPDATE (2026-12-08, 19:xx UTC): all four items implemented, uncommitted

| Item | State | Where |
|---|---|---|
| D Stripe user resolution (#4) | Done. Order: sub.metadata → customer.metadata → `stripe_customer_id` → `subscriptions` row. Throws on no match or a customer mismatch. The checkout path no longer needs an email. | `src/lib/billing/stripeUserResolution.ts` (+7 unit tests), `stripe/webhook/route.ts`, migration **0021** (partial unique index), applied locally |
| B Refund backfill (#1) | Done. `npm run ops:backfill-refunds` runs a dry-run by default; add `-- --apply` to change data. Uses ledger proof. Lists staged rows >24h with an unrefunded debit and never changes them. Local dry-run: 0 rows. Apply and its idempotency were checked on fixtures in a throwaway DB. | `src/scripts/backfill-outbound-refunds.ts`, shared `refundRowInTx` in `outboundReplies.ts` |
| C Autorespond gate (#3) | Done (implemented by Hermes; review findings 1–5 resolved). Cancel paths use `refundRowInTx` and log a `console.info` line. A throwing `canSend` raises `RetryLater`, not the plain error. Finding 7 (harness options object) is not done; it is a nit. | `outboundReplies.ts`, both pipelines, `settings.ts`, `test/queue-billing-concurrency.test.ts` |
| A Telegram randomId (#2 step 2) | Done. `provider_random_id` is assigned at the staged→sending claim (coalesce) and sent through raw `messages.SendMessage`. `RANDOM_ID_DUPLICATE` → `unknown`. Send and reconcile share one parse step. | `sendMessageResult.ts` (+8 unit tests), `gramjsUserClient.ts`, `telegramPipeline.ts`, migration **0022**, applied locally, +1 DB test |

Verified: `npm test` 71/71, `tsc`, eslint. On a throwaway DB: `test:stripe-webhook` 6/6 and `test:queue-billing`
28/28. `#9 orphan reconciler` failed intermittently (2 of 4 runs). The cause is not pinned down: the failing logs don't name
the assertion, and none of this work touches `dmQueue.ts`. **Not verified:** a live Telegram duplicate send,
and a live Stripe test-mode event. (The cloud DB has since been deleted; production runs on the self-hosted stack.) The drizzle migration ledger was
not updated for 0021/0022 (they were applied by hand with psql, the same as 0017–0020).

The original handoff follows, unchanged.

Read this first. Everything below was checked against the working tree on 2026-12-08.
**Nothing is committed.** All work sits on `main` alongside the earlier review.md WIP (see
`git status`). Do not commit or push unless Marco asks.

## 1. Background: how outbound delivery works

`deliverOutboundReply()` in `src/lib/outbound/outboundReplies.ts` runs a state machine on
`outbound_replies` (schema: `src/drizzle/schema/outbound.ts`, created by migration 0019):

```
stage() → INSERT row 'staged' → debit (recordUsageDebit) → claim 'staged'→'sending' (send_attempts+1)
       → send(row) → 'sent' | rejected(retryable → 'staged' + RetryLater | else failAndRefund → 'failed')
                     | unknown → stays 'sending' + RetryLater
next run, row in 'sending' → reconcile(row):
       sent → 'sent' | not_sent → back to 'staged' (resend) | unknown → 'uncertain' (manual review)
```

- `transition(row, from, set)` is a compare-and-set update (`WHERE id AND status = from`).
- Platforms plug in `stage / send / reconcile / onSent`. Telegram: `src/lib/telegram/telegramPipeline.ts`
  (around lines 303–411). Instagram: `src/lib/instagram/dmPipeline.ts` (around line 565).
- `OUTBOUND_MAX_SEND_ATTEMPTS`: reconcile `not_sent` at max attempts → `failAndRefund`.

## 2. Done today: Hermes defect #2 (Telegram double send)

- `gramjsFindOutgoingMessage` (`src/lib/telegram/gramjsUserClient.ts`) now returns
  `found | not_found | truncated` (`OutgoingLookup`). It walks forward with
  `client.iterMessages(peer, { reverse: true, offsetDate: since - 1, limit: 2001 })` into the
  pure scanner `src/lib/telegram/outgoingMessageScan.ts` (cap `OUTGOING_SCAN_MAX = 2000`).
- It compares against `client.parseMode.parse(text)[0]`. gramjs `sendMessage` parses Markdown
  by default, so Telegram stores the text with formatting marks stripped. The old raw-text
  compare was a second cause of false `not_sent`.
- Pipeline mapping: `found → sent`, `not_found → not_sent`, `truncated → unknown` (goes to `uncertain`, never resent).
- Tests: `src/lib/telegram/outgoingMessageScan.test.ts` (6 cases). `npm test` 56/56, `tsc` and eslint clean.
- **Not done:** a live check against a real Telegram session (a chat with more than 50 messages
  after the reply).

## 3. TODO A: fixed `randomId` send guard (the "second step" of defect #2)

**Goal:** if a reply is ever sent twice (for example the reconcile scan says `not_found`
while the first request was still in flight at Telegram), Telegram rejects the repeat because
both sends carry the same `random_id`. This is a backup guard. The reconcile scan stays the main fix.

### A1. Schema + migration
- Add a nullable `provider_random_id text` column to `outbound_replies`. Telegram's `random_id` is
  a signed int64, and text avoids JS bigint precision problems. Drizzle: `providerRandomId: text('provider_random_id')`.
- Migration file: hand-written, idempotent SQL like 0019 (`ADD COLUMN IF NOT EXISTS`), plus an
  entry in `drizzle/migrations/meta/_journal.json`. The last entry today is idx 13 = `0020_user_autorespond_settings`.
- **Numbering:** 0021 is earmarked for the Stripe `users.stripe_customer_id` unique index (TODO D).
  Take the next free number when you write it, and keep the journal `idx` and `when` increasing.
- Apply with `npm run db:migrate` (`src/drizzle/migrate.ts`). Note: migrations 0016–0020 were
  never confirmed as applied to the local Supabase. Check that first. (Update: 0016–0022 are applied there; the old cloud project is deleted.)

### A2. Generate and persist BEFORE the first send
- The id must be stored durably before any send attempt, and the same id must be reused on every attempt.
- Recommended: set it in the claim transition `staged → sending` in `deliverOutboundReply`,
  but only for `platform === 'telegram'` and only when it is null (`coalesce`). Rows already in flight
  before the migration then get one too, and the claim always happens before `send()`.
  Alternative: add an optional `providerRandomId` to `StagedReply` and set it in the Telegram `stage()`.
  That does not cover legacy rows.
- Generation: `Helpers.generateRandomBigInt()` / `generateRandomLong()` from `telegram/Helpers`,
  then `.toString()`. `big-integer` is only a transitive dependency (through `telegram`). Add it to
  `package.json` if you import it directly.

### A3. Send with the raw API (`gramjsSendMessageAsUser`)
Replace `client.sendMessage` with a request built the same way gramjs builds it internally
(`node_modules/telegram/client/messages.js`, around lines 530–565):
```ts
const peer = await client.getInputEntity(peerId);
const [message, entities] = parseMode ? parseMode.parse(text) : [text, []];   // same parse as reconcile
const result = await client.invoke(new Api.messages.SendMessage({
  peer, message, entities,
  randomId: bigInt(randomIdString),
  replyTo: replyToMsgId ? new Api.InputReplyToMessage({ replyToMsgId }) : undefined,
  noWebpage: false,              // sendMessage default linkPreview = true
}));
```
- Message id: `Api.UpdateShortSentMessage` → `result.id`. `Api.Updates` / `UpdatesCombined` → find the
  `Api.UpdateMessageID` whose `randomId` equals ours, then use its `.id`. Put this in a pure,
  unit-tested function. Don't depend on gramjs's private `_getResponseMessage`.
- Share the parse step with `gramjsFindOutgoingMessage` (one helper) so send and reconcile can't drift apart.
- If `randomId` is null (should not happen after A2), fall back to the current behaviour.

### A4. Error mapping (important, easy to get wrong)
- Telegram answers a reused id with **`RANDOM_ID_DUPLICATE`**. In practice that means the first send
  went through. The current catch in `telegramPipeline.ts` `send()` treats any numeric `code` as
  "Telegram answered, nothing delivered": code 420 or ≥500 → retryable rejection, otherwise →
  `failAndRefund`. Both are wrong for a duplicate: they would refund a reply that was delivered, or retry forever.
- Check `error.errorMessage === 'RANDOM_ID_DUPLICATE'` **before** the `code` branch and return
  `{ kind: 'unknown' }`. The row stays `sending`, and the next run's reconcile finds the message
  (`sent`). The exact HTTP-like code for this error was NOT verified (grep of
  `node_modules/telegram/errors` found nothing), so match on the message, not the code.
- Pull the classification into a pure `classifyTelegramSendError(err)` and unit-test it.

### A5. Caveat
Telegram doesn't document how long it remembers a `random_id`. Treat the guard as best effort and
keep the reconcile scan. Don't remove or weaken `outgoingMessageScan.ts`.

### A6. Verify
Unit tests for id extraction and error classification. `npm test`, `npx tsc --noEmit`, `npx eslint src/lib/telegram`.
Live: send the same `randomId` twice to a test chat and confirm the second call raises
`RANDOM_ID_DUPLICATE` and the pipeline ends in `sent`, not `failed` or refunded.

## 4. Other open Hermes review defects (from the same 2026-12-08 review)

Recommended order: **D (Stripe) → B backfill → C (autorespond) → A (randomId)**.

### B. Defect #1: fail + refund atomicity: code fix DONE, backfill NOT done
- Done in the working tree: `failAndRefund` uses `db.transaction` and
  `refundUsageDebit(debitKey, reason, tx)` (`src/lib/billing/service.ts:306` accepts `tx`).
- Open: a one-off backfill for rows `status = 'failed'` that were charged but never refunded (crashes
  before this fix). `refunded_at IS NULL` alone is not proof: `refundUsageDebit` can return 0
  when there was nothing to refund. Check the `billing_ledger` refund entry for `debit_key`. Confirm
  `refundUsageDebit` is idempotent before running it in a loop, and dry-run first (count + list).

### C. Defect #3: autorespond only checked in `stage()`: NOT done
- Telegram checks `isDmAutorespondEnabled` only for `updateKind === 'dm_private'`, and only in `stage()`.
  Instagram checks it in `stage()` too. A row that is already staged or retried still gets debited
  and sent after the user turns autorespond off.
- Fix: add an optional `canSend(row)` to the `deliverOutboundReply` options. Call it on the `staged`
  path **before** `recordUsageDebit`. If it returns false, `transition(row, 'staged', { status: 'cancelled',
  errorMessage: 'autorespond_disabled' })`. Don't gate the `sending` reconcile path: the message may already be out.
- Watch: `row.status === 'cancelled'` currently always returns `'cancelled_insufficient_credits'`.
  Add a separate outcome (for example `'cancelled_autorespond_disabled'`, derived from `errorMessage`)
  and update callers and logging.

### D. Defect #4: Stripe webhook resolves the user by email: NOT done
- `prepareSubscriptionChange` in `src/app/api/stripe/webhook/route.ts` (around lines 148–178) still looks up
  `users.email = customer.email`. A changed email or a shared email binds the subscription to the wrong user.
- Fix: resolve in this order: `sub.metadata.appUserId` → `customer.metadata.appUserId` →
  `users.stripe_customer_id = customerId` → the existing `subscriptions` row for `sub.id`. Fail loudly
  if none match (don't fall back to email). Checkout already writes `users.stripeCustomerId` (same file, around line 132).
- Migration 0021: a partial unique index on `users.stripe_customer_id WHERE stripe_customer_id IS NOT NULL`.
  Check for existing duplicates first.
- Test: `test/stripe-webhook-store.test.ts` (`npm run test:stripe-webhook`).

## 5. Wider open items (context, not part of this handoff's scope)
- `npm audit`: Next 14.2.35 has a critical and a high advisory. The fix needs Next ≥15.5.28 / 16.x.
- No PR CI gate (lint/typecheck/test/audit/build). The `test/*.test.ts` files are not in `npm test`.
- Migrations 0016–0020 are not confirmed as applied anywhere. Nothing is deployed or browser-tested.

## 6. Memory pointers
OpenBrain, `project-rudolphochat`, type `reference`: "Hermes review (2026-12-08), 4 confirmed defects"
and "Hermes defect #2 … FIXED". Lesson (gramjs markdown / iterMessages reverse) is under topic `gramjs`.
