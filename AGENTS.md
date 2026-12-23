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
  - DB/auth: `POSTGRES_URL`, Supabase keys. Production does not use `POSTGRES_URL`: the Worker connects through the `HYPERDRIVE` binding in `wrangler.toml`, which wins whenever it is bound (`resolveDatabase` in `src/drizzle/index.ts`). `POSTGRES_URL` is for local use, scripts, the Telegram worker and rollback.
  - Query caching on the Hyperdrive config must stay **off**. Hyperdrive would otherwise serve queue, credit and connection rows up to 60 s stale.
  - AI: `OPENAI_API_KEY`. Model defaults to `gpt-5.6-terra` (`src/lib/persona/openaiModel.ts`); `OPENAI_MODEL` only accepts models with a probed profile there. Each model's price is in the same file; a model without a price is refused, and every usage costs at least 1 credit. `OPENAI_COST_INPUT_PER_1M_USD` and `OPENAI_COST_OUTPUT_PER_1M_USD` override the price when both are positive, whatever the model: while they are set, change or remove them together with `OPENAI_MODEL`, or usage is billed at the wrong rate.
  - Instagram: webhook verify token + app secret + IG access-token flow vars.
  - Telegram MTProto: `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_SECRET`.
  - Pending processors: `INSTAGRAM_CRON_SECRET` / `TELEGRAM_CRON_SECRET` / `CRON_SECRET`.
  - E-mail: `RESEND_API_KEY`, `SENDER_EMAIL` (credit notice, see below).
- Route handlers use `runtime = 'nodejs'`; do not convert critical API routes to edge without redesigning DB/network access.

## Key Learnings (Operational)

- Fly worker "started" does not mean healthy. Always verify by logs and endpoint behavior.
- Telegram worker can fail in a restart loop when DB schema is missing.
  - Symptom: `relation "telegram_user_sessions" does not exist`.
  - Effect: health endpoint eventually returns `502` because process exits.
- Worker-only images may not include migration artifacts; "run migration inside worker container" can fail. Prefer schema migration in deployment pipeline against the same `POSTGRES_URL`.
- Strict TypeScript config (`noUncheckedIndexedAccess`) can break previously valid index access. Treat `arr[0]` as nullable.
- The live database enforces foreign keys on the Instagram tables that the Drizzle schema does not declare. A message row needs its connection row and its thread row first. A database built only with drizzle-kit push has no such constraints; test/queue-billing-concurrency.test.ts adds the message→thread one itself.
- The host's `INPUT` allowlist does not protect ports that Docker publishes: that traffic is DNATed and passes `FORWARD`. 5435 and 6546 are open to the internet.
- A `[db] call failed` after ~19.5 s on the public path (`databaseSource` is not `hyperdrive`) means the SYN was lost before it reached the server. It depends on the Cloudflare egress address, so it is constant for the cron and random for dashboard requests.
- Run `npx tsc --noEmit` and `npm run cf:build` one after the other: the build replaces `.next/types`, which `tsconfig` includes.
- DB-gated suites (test:queue-billing, test:instagram-account-id) need DISPOSABLE_DB_NAME=<database> next to their flag. They refuse to run unless POSTGRES_URL opens exactly that database (src/lib/testing/disposableDb.ts) and never run against postgres. Use a database name of your own per run; never adopt or drop a test database you did not create.

## Instagram Integration (Critical)

- Account ID: instagram_connections.ig_account_id is the Instagram professional account ID — user_id of GET graph.instagram.com/me, the value of entry.id in webhooks. It is not the user_id returned by the OAuth token exchange (app-scoped). The callback reads it from /me and refuses to link without it.
- Token: the callback exchanges the one-hour login token for a 60-day token and refuses to link without it (`src/lib/instagram/accessToken.ts`). `process-pending` renews tokens that expire within 10 days, before the DM batch, in minutes 0-4 of each hour, at most 3 per run. Meta's code 190 sets the row to `disconnected` and clears the token; any other failure is retried. Both writes require the token that was read, so a relink wins.
- Replies need a connection that passes `isInstagramConnectionUsable`. There is no fallback to an environment token.
- Inbound:
  - Webhook answers: 200 when every event was stored, was a duplicate or belongs to an account nobody linked (dropped, one warning); 503 when the database fails, so Meta redelivers.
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

## Persona Skills (paid plans)

- Three skills per persona: `humanize`, `conversationContext`, `knowledgeAnswer`. All rules are in `src/lib/persona/personaSkills.ts`.
- Stored as `personas.data.skills`, at the top level, never inside `personality`. A skill is off only when its value is exactly `false`; a persona without the key has all three on. In a legacy nested row (`data.data`) the skills are read from the nested object and a top-level value next to it is ignored (`readStoredSkills`).
- Applied when the reply is written: `prepareReplyInputs` in `src/lib/persona/personaAi.ts` is the only place that turns plan and stored skills into history limit, history and prompt; `processIncomingDm` and `processIncomingTelegram` call it. On the `free` plan no skill is active and prompt and history are the ones from before skills existed (`personaAiSkills.test.ts` and `prepareReplyInputs.test.ts` pin the prompt against `promptBeforeSkills.fixture.json`; `prepareReplyInputs.test.ts` also pins the history).
- `conversationContext` reads up to 100 messages: the 20 newest always, older ones while they are within 14 days and 12,000 characters of history text.
- The dashboard panel is in `src/app/dashboard/page.tsx` under the System Prompt card. `/api/edit-persona` replaces `personas.data`; the one key it keeps when the client sends none is `skills` (`keepStoredSkills`). Anything else stored there must be sent by the dashboard on every save.
- Rollback: revert the feature commits, but keep the commit that changes `/api/edit-persona` and the two `personaSkills.ts` commits before it, so a save from the old dashboard does not erase a stored choice. `wrangler rollback` restores the old route as well: once a paid account exists, record the choices first (`select id, "userId", data->'skills' from personas where data ? 'skills'`).

## Credit Notice E-Mail

- Users get an e-mail when credits run low (`low`: at most 10 % left) and when they no longer suffice for a reply (`empty`). Code: `src/lib/billing/creditNotice.ts`, called after `deliverOutboundReply` in both pipelines. It never throws, so a failed notice does not change the DM job.
- A reply refused for its real price counts as `empty` at any balance (`outbound_replies.usage` against the current cycle).
- Each stage goes out at most once per billing cycle. The claim is a row in `billing_ledger`: event `credit_notice`, 0 credits, `platform_message_id` = `credit_notice:<stage>:<cycleId>`. `metadata.status` is `sending` (result open, retried by a DM after the 120 s lease), `sent`, or `uncertain` (still open after 23 hours, never sent again). Delete the row to allow a notice again.
- Sent through Resend's REST API (`src/lib/email/sendEmail.ts`) with `RESEND_API_KEY`. Sender is `info@rudolpho-ai.de`. Until `rudolpho-ai.de` is verified at Resend, the first request gets a 403 and the e-mail goes out from `SENDER_EMAIL`; after verification this switches by itself.
- Log lines: `[credit-notice] failed` (user id, stage, kind, reason) and `[email] sender … rejected`. Never log the address, the content, the key or Resend's `message`.
- Texts: `creditNotice` in the six files of `src/messages`. Layout: `src/lib/email/creditNoticeEmail.ts`.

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

## Cloudflare: Investigating Production (verified 2026-12-12)

Production is one Cloudflare Worker, `rudolpho-chat` (OpenNext build, entry `worker-wrapper.mjs`), serving `rudolpho-chat.de` and `www.rudolpho-chat.de`. There are two ways in. Pick by task, and check which one is authenticated before planning around it.

| Task | Use |
|---|---|
| What is deployed, logs, build results, bindings, DNS, custom domains | Cloudflare MCP (`cloudflare-api`) |
| Reproduce a bug in the real runtime | `npm run cf:preview` (local workerd, no login needed) |
| Live log stream, set a secret, manual deploy, rollback | Wrangler (needs login or `CLOUDFLARE_API_TOKEN`) |

### State of access

- **Cloudflare MCP**: OAuth-connected. Confirm with its `whoami` tool. The account is the only one on the session, so `accountId` resolves by itself inside `execute`. Reads of Workers, observability, builds and DNS all work. Writes were not tested; a refused call names the permission it needs.
- **Wrangler**: installed (`npx wrangler`, pinned in `package.json`) but **not logged in on the Hermes server**, and no `CLOUDFLARE_API_TOKEN` exists in `.env`. `npx wrangler whoami` tells you in two seconds. `wrangler login` needs a browser callback to localhost, so on this remote machine use an API token in the environment instead. Until then, every wrangler command that talks to the account fails; do not conclude that production is unreachable, use the MCP.
- If the MCP tools are missing, the session needs re-authorization (`/mcp`). `uvx mcp2cli @cloudflare` is the shell fallback.

### Database path (since 2026-12-22)

Worker → Hyperdrive → Workers VPC service → Cloudflare Tunnel → `supabase-rudolphochat-db`, TLS with `verify_full`.

| Part | Name / ID |
|---|---|
| Hyperdrive | `rudolphochat-postgres`, `0d61e20231e84ed89637ecd3485db808`, caching off, 20 connections |
| VPC service | `rudolphochat-postgres`, `01a29c27-b91c-75b1-a6a5-e3d6844d0f7e`, port **5435** (the port Postgres uses inside its container) |
| Tunnel | `rudolphochat-db`, `e6424ea4-c724-473b-a916-bd079e127084` |
| CA certificate | `rudolphochat-db-ca`, `f6ba2006-ad07-4277-bfb2-acbefa3e7143` |
| Server | `/opt/cloudflared-rudolphochat` (compose project, tunnel token in `.env`, CA and server certificate in `tls/`) |

- CA and server certificate expire on **2036-12-19**. After that every connection fails.
- The server certificate is in the database container under `/etc/postgresql-custom/tls` (volume `supabase-rudolphochat_db-config`). Postgres does not start with `ssl = on` if it cannot read the key. Reset: `ALTER SYSTEM RESET ssl`, `ssl_cert_file`, `ssl_key_file`, then `SELECT pg_reload_conf()`; if Postgres is down, remove the three lines from `/opt/supabase-rudolphochat/volumes/db/data/postgresql.auto.conf`.
- Which path is in use: `GET /api/test-db` (internal key) reports `databaseSource`: `hyperdrive`, `env` or `binding`.
- Rollback: `wrangler rollback`, or revert the `[[hyperdrive]]` block. That returns to the public path with its random timeouts.
- `npm run cf:preview` needs `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` set to a Postgres URL.

### How deploys happen

- Push to `main` on GitHub triggers Workers Builds: `npm run cf:build`, then `npx wrangler deploy`. Other branches only upload a version (`wrangler versions upload`), they do not go live.
- Nobody deploys from this machine by default. A deploy changes production: ask Marco first.
- `wrangler.toml` has `keep_vars = true` and no routes. Variables, secrets, the cron trigger (`*/1 * * * *`) and custom domains live in Cloudflare only, not in the repo. Read them through the MCP.
- **This clone can be behind `origin/main`.** Run `git fetch` and compare `git log -1 origin/main` with the commit of the latest build before reasoning from local source about production behavior.

### First five minutes of an incident

All of these are `execute` calls on the MCP; `search` gives the exact schema of any endpoint.

1. **What is live**: `GET /accounts/{accountId}/workers/scripts/rudolpho-chat/deployments`. The first entry is the active one, with version id and time.
2. **Which commit that is**: take `tag` of the script from `GET /accounts/{accountId}/workers/scripts`, then `GET /accounts/{accountId}/builds/workers/{tag}/builds`. Each build has `build_outcome` and `build_trigger_metadata` (branch, commit hash). Build output: `GET /accounts/{accountId}/builds/builds/{build_uuid}/logs`.
3. **Is it failing, and since when**: `POST /accounts/{accountId}/workers/observability/telemetry/query` with `view: "calculations"`, grouped by `$workers.scriptVersion.id`, `$workers.outcome` and `$workers.eventType`.
4. **The log lines**: same endpoint with `view: "events"`, filtered to the failing request.
5. **Config drift**: `GET .../scripts/rudolpho-chat/settings` lists bindings. Map to `name` and `type` only (see rules below).

Query body that works:

```js
{
  queryId: "adhoc",                              // any string for an inline query
  timeframe: { from: Date.now() - 30 * 60e3, to: Date.now() },   // ms
  view: "events",                                // or "calculations"
  limit: 50,
  parameters: {
    datasets: ["cloudflare-workers"],
    filters: [
      { key: "$metadata.service", operation: "eq", type: "string", value: "rudolpho-chat" },
      { key: "$metadata.level",   operation: "eq", type: "string", value: "error" },
    ],
    // calculations view only:
    // calculations: [{ operator: "count" }],
    // groupBys: [{ type: "string", value: "$workers.outcome" }],
  },
}
```

Events are in `result.events.events`; aggregates in `result.calculations[0].aggregates`. Useful fields: `$metadata.{level,message,error,requestId,type}`, `$workers.{outcome,eventType,scriptVersion.id,wallTimeMs,cpuTimeMs}`. All lines of one invocation share `$metadata.requestId`. Keep the timeframe narrow and pass `truncate: true`.

### Reading the results

- **Group by `$workers.scriptVersion.id` before calling anything broken.** A window that straddles a deploy mixes the old version's failures with the new version's successes and looks like an intermittent fault.
- `outcome: "canceled"` on a `fetch` means the runtime gave up on a hung request. Here that has meant a database connection reused across requests (see `src/lib/db/requestScoped.ts`); the client sees a non-JSON 500.
- A `scheduled` run that ends in `exception` after a few ms failed before any app code logged. Healthy cron runs log `[scheduled] process-pending response` with `status: 200`.
- The invocation event of a cron run carries the cron expression as its message. The real error, if any, is in the other lines with the same `requestId`.
- Pending jobs are triggered twice: the Worker cron every minute (Instagram only, via `worker-wrapper.mjs`) and the GitHub Actions workflow `process-pending.yml` every 2 minutes. A 401 there is a cron-secret mismatch between GitHub and the Worker variables.

### Rules

- The settings endpoint returns the **values** of `plain_text` bindings, and several credentials are stored as plain text on this Worker. Never return or print binding values; select `name` and `type`.
- `secret_text` values cannot be read back by anyone. To test a route that needs one, call the deployed app, not a local copy.
- Read freely. Changing variables, secrets, DNS, domains or the cron trigger, and any deploy or rollback, needs Marco's go-ahead for that specific change.
- With wrangler authenticated: `npx wrangler tail rudolpho-chat --format pretty` for live logs, `npx wrangler versions list` and `npx wrangler rollback` for versions, `npx wrangler secret put NAME` for secrets. Never run plain `wrangler deploy` with a stale or dirty working tree; it ships whatever is on disk.
