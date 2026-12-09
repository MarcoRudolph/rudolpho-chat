---
description: "Handoff (2026-12-08, evening): open TODOs after outbound-delivery / billing defects A–D were implemented: live verification, migration ledger, flaky test, commit, wider backlog"
paths:
  - "./handoff-outbound-delivery-2026-12-08.md"
  - "../src/lib/billing/stripeUserResolution.ts"
  - "../src/app/api/stripe/webhook/route.ts"
  - "../src/lib/billing/stripeWebhookEvents.ts"
  - "../src/scripts/backfill-outbound-refunds.ts"
  - "../src/lib/outbound/outboundReplies.ts"
  - "../src/lib/telegram/sendMessageResult.ts"
  - "../src/lib/telegram/gramjsUserClient.ts"
  - "../src/lib/telegram/telegramPipeline.ts"
  - "../drizzle/migrations/0021_users_stripe_customer_unique.sql"
  - "../drizzle/migrations/0022_outbound_provider_random_id.sql"
  - "../test/queue-billing-concurrency.test.ts"
---

# Handoff: open TODOs (state as of 2026-12-08, ~19:10 UTC)

Predecessor: `docs/handoff-outbound-delivery-2026-12-08.md`. Its section 0 has the status table for items A–D.
**Everything is still uncommitted on `main`.** Don't commit or push unless Marco asks.

## Where things stand

Production runs on the self-hosted stack (`https://supabase-rudolphochat.rudolpho-ai.de`, container
`supabase-rudolphochat-db`). The old Supabase cloud project was deleted, so there is no cloud DB to migrate.

| Item | Code | Unit/DB tests | Prod DB (self-hosted) | Live |
|---|---|---|---|---|
| D Stripe user resolution (no email) | ✅ | ✅ 7 unit + 6 webhook-store + 6 webhook DB (queue-billing) | ✅ 0021 applied; 0 at-risk paying users | ❌ |
| B Refund backfill script | ✅ | ✅ fixtures (apply + re-run) | ✅ dry-run: 0 rows | n/a |
| C Autorespond gate (Hermes) | ✅ | ✅ in queue-billing | n/a | ❌ |
| A Telegram fixed randomId | ✅ | ✅ 8 unit + 1 DB | ✅ 0022 applied | ❌ |

Checks: `npm test` 71/71, `npx tsc --noEmit` clean, eslint clean. On a throwaway DB: `test:stripe-webhook` 6/6,
`test:queue-billing` 35/35 (with one flaky test, see TODO 4). Stripe event handlers now live in
`src/lib/billing/stripeWebhookEvents.ts` (the route only verifies, dedups and records), so the DB tests drive the real handler code.

## TODOs, in priority order

### 1. Migrations: drizzle ledger
- 0016–0022 are applied on the production (self-hosted) DB. Each was applied by hand as the table owner:
  `psql ... -v ON_ERROR_STOP=1 -1 -f drizzle/migrations/00NN_*.sql`.
- **Order matters for future deploys:** a new migration that adds a schema column must be applied *before* the code
  that uses it. Drizzle's `select()` lists every schema column, so a missing column breaks every query on that table.
- The drizzle migration ledger (`drizzle.__drizzle_migrations`) is out of sync: 0017–0022 were applied by hand.
  Decide whether to backfill the ledger rows or keep applying by hand. Don't run `npm run db:migrate` until this is
  settled: it would try to re-run migrations.

### 2. Stripe: live test-mode run (D)
- Data check done on 2026-12-08: there are no paying users without `stripe_customer_id` and without a `subscriptions`
  row (prod has 1 user and 0 subscriptions), so no backfill is needed.
- Live test-mode run (`stripe listen --forward-to .../api/stripe/webhook` plus `stripe trigger`):
  1. Normal checkout → `checkout.session.completed` and `customer.subscription.created` both reach the same user.
  2. Change the customer's email in Stripe → `customer.subscription.updated` still reaches the right user.
  3. A subscription without metadata, for a known `stripe_customer_id` → it resolves through the customer id.
  4. An unknown customer → 500, and a `failed` row in `webhook_events`. No write to `users` or `subscriptions`.
- Watch the `webhook_events` rows with `status = 'failed'` after the deploy. "No user resolvable" or
  "customer mismatch" means data needs fixing; it is not a code bug.

### 3. Telegram: live check of the randomId guard (A)
- Use a test account and a test chat. Call `gramjsSendMessageAsUser` twice with the **same** `randomId`.
  Expect the first call to return a message id and the second to throw `RANDOM_ID_DUPLICATE`.
  - Check whether the error has a numeric `code`. It is currently unknown, and the classifier matches on the message
    text, so it works either way. Note the code in `sendMessageResult.ts`.
  - Check what an `UpdateShortSentMessage` or `Updates` reply looks like for a private chat, a reply-to and a group,
    so that `extractSentMessageId` never throws on a real success. If it ever throws after a real send, the result is
    `unknown`, then reconcile, then `sent`. That is safe, but it is slower.
- Run end-to-end through the pipeline: make the first attempt's response get lost (kill the connection after
  `invoke`), then let the job retry. Expect the result `sent` (reconcile finds the message, or RANDOM_ID_DUPLICATE then
  reconcile), one message in the chat, and no refund.
- Still open from the earlier handoff: run the reconcile scan against a chat with more than 50 messages after the reply.
- Markdown check: a reply that contains `**bold**` or a link. The raw-API path must look identical to the old
  `client.sendMessage` output (`noWebpage: false` keeps link previews).

### 4. Flaky test: `#9 orphan reconciler` in `test:queue-billing` — resolved
- [x] Resolved 2026-12-09 — confirmed global orphan-fixture contamination and fixed test isolation in
  `test/queue-billing-concurrency.test.ts`; no production-code changes.
- Reproduction: seed 25 incoming DMs without jobs, aged 10 minutes, then run the unchanged suite with
  `--test-reporter=spec`. The second reconciler call fails with `6 !== 0`: the first batch takes 20 older
  messages, leaving five older messages plus the test fixture. The actual grace window is **2 minutes**;
  the fixture is aged 5 minutes, and the lookback is 24 hours.
- Fix: before this serial subtest, clear incoming DM fixtures without jobs from the disposable DB, including
  recent rows that could age into the scan. Assert exactly one recovery on the first scan, one job for the
  fixture, and zero recoveries on the second scan. A test cleanup hook removes the fixture and its job.
  The suite requires a dedicated disposable database; do not share it with another concurrent test process.
- Verification: three consecutive full queue-billing runs on the same isolated PostgreSQL 17 database,
  each with 25 additional older orphans: **35/35 passed, exit 0** each time. In the last two runs, leftover
  incoming messages were also aged into the scan window. `npm test`: **71/71**; `npx tsc --noEmit` and
  targeted ESLint passed. The temporary database container was removed; production was untouched.

### 5. Product decision: debited replies parked in `staged`
- The pipelines return before `deliverOutboundReply` when the connection, access token or persona is missing. A
  reply that was already debited and moved back to `staged` by a retryable rejection then stays charged forever.
- The backfill script **reports** these rows (`staged`, older than 24h, usage debit, no refund) but never changes them.
- Decide: (a) a periodic sweeper that moves them to `cancelled` with error `stale_staged_swept` and refunds, in one
  transaction (reuse `refundRowInTx`), or (b) leave them for manual handling. Option (a) is safe only if no job can
  later pick the row up again, so check the pending-job lease and retry limits first.

### 6. Refund backfill (B): done
- The dry-run on the production DB found 0 rows, so there is nothing to apply. Re-run
  `npm run ops:backfill-refunds` (a dry-run) if outbound failures appear later; add `-- --apply` after review.

### 7. Commit strategy
- `src/lib/outbound/` and `test/queue-billing-concurrency.test.ts` are untracked, and many files carry earlier
  review.md work. Separate commits per defect are not practical.
- Proposal for Marco: one commit for the review.md WIP and the outbound feature, then one commit per defect only if
  he wants that history. Otherwise make a single "outbound delivery hardening" commit. Never `git add .`: `.hermes/`
  and `review.md` are untracked too, so decide whether they belong in the repo.

### 8. Small items
- [x] Resolved 2026-12-09 — Nit (C review finding 7): the queue-billing `harness(...)` now takes an
  optional fourth options object with `canSend` and `afterStage`; all eight affected calls were updated.
  The first three arguments, callback defaults and assertions are unchanged.
  Verification: `npx tsc --noEmit`, targeted ESLint, `npm test` (71/71), and queue-billing with
  `--test-reporter=spec` on a disposable DB (final run: 35/35, exit 0). Both temporary DBs were removed.
  Test-environment observation: the initial run passed all 35 tests but exited 1 after an asynchronous
  `{:shutdown, :db_termination}` error attributed to `#10 concurrent first use creates one cycle and one grant`.
  The same error reproduced with the unchanged pre-refactor test file; the final refactored run exited cleanly.
  This intermittent connection-lifecycle issue remains unresolved; TODO 4 was resolved separately on 2026-12-09.
- Hermes's C deviates from its own plan: a throwing `canSend` raises `RetryLater`, not the plain error. That is
  deliberate (fail closed, retry later) and tested. Just be aware of it.
- `src/lib/telegram/sendMessageResult.test.ts` uses `returnBigInt` from `telegram/Helpers.js`. Don't add
  `big-integer` as a direct dependency unless you import it directly.

### 9. Wider backlog (not part of these defects)
- `npm audit`: Next 14.2.35 has critical and high advisories. Fixing them needs Next ≥15.5.28 or 16.x (a major upgrade).
- There is no PR CI gate for lint, typecheck, tests, audit and build. Only `i18n-parity.yml` exists.
- The `test/*.test.ts` files (DB-gated) are not part of `npm test`. They need a CI job with a throwaway Postgres.
- Nothing is deployed or browser-tested yet.

## How to get a throwaway test DB (local, self-hosted Supabase)
```bash
docker exec supabase-rudolphochat-db psql -U supabase_admin -d postgres -c "CREATE DATABASE rudolpho_test"
docker exec supabase-rudolphochat-db psql -U supabase_admin -d postgres -c "ALTER DATABASE rudolpho_test OWNER TO postgres"
export TEST_DB_URL=$(grep -E '^POSTGRES_URL=' .env | cut -d= -f2- | sed -E 's#/postgres\?#/rudolpho_test?#')
POSTGRES_URL="$TEST_DB_URL" npx drizzle-kit push --force          # schema
QUEUE_BILLING_TEST=1 POSTGRES_URL="$TEST_DB_URL" npm run test:queue-billing
STRIPE_WEBHOOK_TEST_DB_URL="$TEST_DB_URL" npm run test:stripe-webhook
docker exec supabase-rudolphochat-db psql -U supabase_admin -d postgres -c "DROP DATABASE rudolpho_test WITH (FORCE)"
```
Direct connections to the container IP are refused. Go through the pooler URL from `.env` and change only the
database name. **Never** point these tests or `drizzle-kit push` at the `postgres` database: that is the live
local app DB.
