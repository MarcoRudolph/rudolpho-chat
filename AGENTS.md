# AGENTS.md

This file is for future agents and maintainers. It is the fastest context handoff for this repo.

## Read This First

- Full system specification: [SPEC.md](./SPEC.md)
- Security findings report: [security_best_practices_report.md](./security_best_practices_report.md)
- Instagram app-review and E2E checklist: `docs/instagram-dm-e2e-and-app-review.md`
- Telegram MTProto notes: `docs/telegram-mtproto-user.md`

## Recent Progress

- Timestamped fixes and learnings log: [progress.md](./progress.md)

## Project Summary

- Product: AI assistant for creators/influencers that automates Instagram DM replies and Telegram DM replies.
- Stack: Next.js (Node runtime route handlers), TypeScript, Drizzle ORM, PostgreSQL, Supabase auth, OpenAI completions.
- Core business flow: inbound message -> persist message + thread state -> enqueue pending work -> process pending -> generate AI reply -> send reply -> audit + billing.

## Hard Requirements

- Database schema must exist before runtime starts.
  - Instagram requires `instagram_*` tables.
  - Telegram worker requires `telegram_user_sessions` and related `telegram_*` tables.
- Required env categories:
  - DB/auth: `POSTGRES_URL`, Supabase keys.
  - AI: `OPENAI_API_KEY`. Model defaults to `gpt-5.6-terra` (`src/lib/persona/openaiModel.ts`); `OPENAI_MODEL` only accepts models with a probed profile there. `OPENAI_MODEL`, `OPENAI_COST_INPUT_PER_1M_USD` and `OPENAI_COST_OUTPUT_PER_1M_USD` are one configuration set — change and roll back all three together, or usage is billed at the wrong rate (unset rates bill 0).
  - Instagram: webhook verify token + app secret + IG access-token flow vars.
  - Telegram MTProto: `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_SECRET`.
  - Pending processors: `INSTAGRAM_CRON_SECRET` / `TELEGRAM_CRON_SECRET` / `CRON_SECRET`.
- Route handlers use `runtime = 'nodejs'`; do not convert critical API routes to edge without redesigning DB/network access.

## Key Learnings (Operational)

- Fly worker "started" does not mean healthy. Always verify by logs and endpoint behavior.
- Telegram worker can fail in a restart loop when DB schema is missing.
  - Symptom: `relation "telegram_user_sessions" does not exist`.
  - Effect: health endpoint eventually returns `502` because process exits.
- Worker-only images may not include migration artifacts; "run migration inside worker container" can fail. Prefer schema migration in deployment pipeline against the same `POSTGRES_URL`.
- Strict TypeScript config (`noUncheckedIndexedAccess`) can break previously valid index access. Treat `arr[0]` as nullable.

## Instagram Integration (Critical)

- Inbound:
  - `POST /api/instagram/webhook` verifies optional HMAC signature and parses both `messaging` and `changes` entries.
  - Messages/comments are normalized and written via `recordInstagramMessage`.
  - New incoming DMs are enqueued into `instagram_dm_pending` with a due time (`process_after_at`) drawn once from the persona delay window.
- Processing:
  - `POST /api/instagram/process-pending` (cron-secret protected, GitHub cron every 2 min) claims due jobs with a lease (`lib/queue/pendingJobs`) and calls `processIncomingDm`.
  - Replies go through `outbound_replies` (`lib/outbound/outboundReplies`): stage text → debit once → send → `sent`; definitive provider rejection → `failed` + credit refund; ambiguous send → reconcile, else `uncertain` (never re-sent, no refund).
- Outbound:
  - Sends replies via Instagram Graph endpoint `/v23.0/{igAccountId}/messages`.
  - Records delivery success/failure in `instagram_delivery_audit`.
- Promotion controls:
  - Product links are governed by `decideProductLink` and cooldown/thread counters.
  - Audit table: `instagram_promo_audit`.

## Telegram MTProto Worker (Critical)

- This is user-account automation (GramJS), not Bot API.
- Session lifecycle:
  - Login code/request routes create encrypted session state in `telegram_user_sessions`.
  - `TELEGRAM_SESSION_SECRET` encrypts stored session string.
- Worker:
  - Entrypoint: `src/scripts/telegram-user-worker.ts`.
  - Reconciles `connected` sessions every `TELEGRAM_SESSION_RECONCILE_MS` (default 60s): new logins get a listener, disconnected/replaced sessions are stopped; it does not exit when there are none.
  - Listens private incoming messages, persists to `telegram_messages`, enqueues `telegram_dm_pending` with a persisted due time, then triggers `POST /api/telegram/process-pending` (latency only).
  - Health: `/healthz` (liveness), `/readyz` (503 unless every connected, authorized session has a live listener).
- Pending processor:
  - `POST /api/telegram/process-pending` runs on the same GitHub cron as Instagram, processes due jobs only, and runs `processIncomingTelegram`.
  - Sends via `outbound_replies` (same states as Instagram); ambiguous sends are reconciled against the chat history with `gramjsFindOutgoingMessage`.
- Health behavior:
  - Worker serves `ok` on `/` when `PORT` is set.
  - If no connected sessions it exits by design.

## Practical Validation Checklist

- Instagram:
  - Verify webhook handshake works (`GET /api/instagram/webhook` from Meta).
  - Confirm inbound rows in `instagram_messages` and pending rows in `instagram_dm_pending`.
  - Confirm outbound rows + delivery audit after processing.
- Telegram:
  - Confirm at least one `telegram_user_sessions.status = connected` row.
  - Start worker and check logs for `[telegram-worker] listening as app user ...`.
  - Send a real DM and verify `telegram_messages` incoming/outgoing + `telegram_dm_pending` transitions.

## Common Failure Modes

- 401 on process-pending: cron header does not match secret env.
- 502 on Fly app: process crash loop (often missing tables/env).
- Webhook receives events but no reply: message persisted but processor not running or blocked by delay/credits/affordability checks.
- Telegram connected but no output: missing/invalid decrypted session or not authorized session.
