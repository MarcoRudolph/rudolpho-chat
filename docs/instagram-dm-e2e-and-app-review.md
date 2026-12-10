# Instagram DM E2E + App Review Checklist

This checklist verifies the full DM pipeline before Meta App Review submission.

## 1) Environment and deployment

- `SUPABASE_SERVICE_ROLE_KEY` is set in production.
- `NEXT_PUBLIC_SUPABASE_URL` is set in production.
- `OPENAI_API_KEY` is set in production.
- One of these is set: `INSTAGRAM_APP_SECRET`, `META_APP_SECRET`, or `FACEBOOK_APP_SECRET`.
- Webhook verify token env is set: `INSTAGRAM_WEBHOOK_VERIFY_TOKEN`.
- DB migrations are applied (`0008`, `0009`).

## 2) Connection and account mapping

- Connect Instagram from dashboard while logged in.
- Confirm row exists in `instagram_connections` with:
  - `ig_account_id`
  - `user_id`
  - `access_token`
  - `provider`
- Confirm `webhook_verified = true` after first webhook event.

## 3) DM ingestion and history

- Send tester DM to connected Instagram account.
- Confirm inbound row in `instagram_messages`:
  - `message_kind = dm`
  - `direction = incoming`
  - `thread_key` starts with `dm:`
- Confirm `instagram_threads` updates:
  - `incoming_message_count` increments
  - `last_incoming_at` updated

## 4) Persona-aware reply and history context

- Ensure one persona is active for the mapped `user_id`.
- Send two sequential DMs and check second response references prior context naturally.
- Confirm outbound row in `instagram_messages`:
  - `message_kind = dm`
  - `direction = outgoing`
  - outbound message has provider message id

## 5) Product link decisioning

- Proactive rule:
  - send at least 5 user DMs in one thread
  - verify one proactive link can appear
  - verify only one promo in 24h (`cooldown`)
- Situational rule:
  - ask directly for link/price/buy
  - verify situational link may appear before threshold

Audit rows should appear in `instagram_promo_audit` with `decision` and `reason`.

## 6) Evidence package for App Review

- Screencast: login/connect -> DM received -> persona reply -> promo rule behavior.
- Permission justification text for each requested scope.
- Data deletion URL and deauthorization callback URL configured and reachable.
- Privacy policy and terms URLs reachable.
- Tester account credentials and deterministic reproduction steps documented.

## 7) Suggested permission justification text

Use this wording as baseline in App Review and adapt to your final UI labels.

- `instagram_business_basic`
  - Needed to identify and map the connected professional Instagram account (`ig_account_id`) to the correct app user in our SaaS backend.
- `instagram_business_manage_messages`
  - Needed to receive and respond to Instagram Direct Messages with user-configured AI persona automation.
- `instagram_business_manage_comments` (or `instagram_manage_comments` depending on selected flow)
  - Needed to read and respond to comments when the user enables comment automation for their account.
- `pages_show_list` / `business_management` / `pages_manage_metadata` (Meta Business fallback flow only)
  - Needed only for account discovery/linking and webhook subscription management in Facebook Login for Business flow.

## 8) Structured logging checklist (for reviewer evidence)

- Show webhook ingestion counts (`events`, `stored`, `duplicates`, `processedDm`, `failedDm`).
- Show message persistence (`instagram_messages`) with `incoming` and `outgoing` rows.
- Show promo decisions (`instagram_promo_audit`) with `promo_sent` and `promo_skipped_reason`.
- Show delivery outcomes (`instagram_delivery_audit`) including retry and failure metadata.

## 9) Daily progress log

### 2026-03-21

- Goal for the day:
  - Make Instagram-login DM automation testable end-to-end without relying on Meta Business Login flow.
  - Diagnose why no webhook-triggered DM response was sent.

- What was confirmed working:
  - Instagram account connection is stored and shows `status=connected`.
  - Subscription on `/subscribed_apps` now succeeds from debug endpoint (`messages,comments` visible).
  - Token works against `graph.instagram.com/me`.
  - Manual trigger of pending processor works:
    - `POST /api/instagram/process-pending` with correct cron secret returned `{"processed":1,"failed":0,"skipped":0,"total":1}`.

- Root causes identified:
  - Token type mismatch on some Graph calls:
    - Instagram Login token can work on `graph.instagram.com` endpoints but can fail on some `graph.facebook.com` IG edges with `code 190`.
  - Processing backlog:
    - `instagram_dm_pending` had pending rows while no successful outbound delivery was recorded.
  - Cron misconfiguration/runtime mismatch:
    - Cloudflare log showed `Handler does not export a scheduled() function`.
  - Build failure in CI/Cloudflare:
    - `next build` failed because `worker-wrapper.ts` statically imported `./.open-next/worker.js` before that file existed.

- Code changes completed:
  - Added explicit dashboard state for webhook subscription failure and backend error visibility.
  - Added/extended debug routes:
    - `/api/instagram/debug-graph`
    - `/api/instagram/debug-subscribe`
    - `/api/instagram/debug-health`
  - Simplified login path to Instagram-first flow and reduced Meta Business fallback usage.
  - Updated IG subscription and relevant IG token calls to Instagram Graph host where required.
  - Added Cloudflare cron bridge worker and switched entrypoint in `wrangler.toml`.
  - Added robust error handling in `debug-health` to return structured JSON instead of surfacing as generic Worker 1101.
  - Fixed cron handler export compatibility and then fixed build pipeline by migrating wrapper from TypeScript to JS module:
    - `worker-wrapper.ts` -> `worker-wrapper.mjs`.

- Current verified state at end of day:
  - `debug-subscribe`: healthy (`postSubscribedApps.ok=true`, `verifySubscribedApps.ok=true`).
  - `process-pending` manual POST: healthy.
  - Remaining blocker for real DM E2E:
    - New incoming DMs still not confirmed in webhook ingestion logs/tables during live tests (latest inbound remained old test row in debug-health output).
    - This points to webhook delivery/app mode/tester-role constraints or webhook delivery configuration, not account connection itself.

- First checks for tomorrow:
  - Verify Cloudflare scheduled logs now show `[scheduled] process-pending response` every minute after latest deploy.
  - Run one controlled DM test from second IG account while tailing Worker logs for `/api/instagram/webhook`.
  - If no webhook POST arrives, validate Meta app mode + tester roles + webhook product subscription configuration.
  - If webhook POST arrives but no DB row appears, inspect webhook signature validation and insert path logs.

### 2026-08-07 — HANDOFF (read this first if resuming)

- Goal for the day:
  - Resume the DM E2E diagnosis above, now complicated by a recent infra change: Supabase was migrated to a self-hosted VPS (`supabase-rudolphochat.rudolpho-ai.de`, Postgres at `76.13.157.62:5435`). The project had been untouched for ~6 months, so stale/duplicate env vars were a real risk going in — confirmed correct.
  - Goal for the DM test itself is unchanged: send a DM to the test account linked in rudolpho-chat and confirm Meta's webhook actually reaches `/api/instagram/webhook` and produces the expected Postgres rows.

- Since the 2026-03-21 entry above, `origin/main` had gained 3 relevant commits (pulled this session): `aed4e1e` harden Instagram webhook verification, `954f891` add `/api/instagram/debug-conversations` debug endpoint, `869bcb1` WIP webhook-debugging notes — all 2026-05-24, not reflected in the entry above.

- What was confirmed working this session:
  - `POSTGRES_URL` resolves correctly in the live production runtime: `GET /api/debug-env` (see auth note below) returned `{"hasProcessEnvPostgresUrl":true,"hasBindingPostgresUrl":true,"hasResolvedPostgresUrl":true}`. **DB connectivity is ruled out** as the cause of missing rows.
  - Internal debug routes are gated by `requireInternalApiKey()` (`src/lib/security/internalApiAuth.ts`): accepts secret via header `x-internal-api-key`, `x-debug-key`, `x-admin-secret`, `Authorization: Bearer <secret>`, or query `?key=`. `/api/debug-env` accepts `INTERNAL_API_SECRET` or `ADMIN_SECRET`; `/api/instagram/debug-health` additionally accepts `INSTAGRAM_DEBUG_KEY`/`META_DEBUG_KEY`.

- Root causes identified/fixed this session (env hygiene, not yet the webhook delivery itself):
  - `ADMIN_SECRET`/`INTERNAL_API_SECRET` were missing from local `.env` even though production had one configured (`403 invalid debug key`, not `secret is not configured`, proved this). Marco added `ADMIN_SECRET` to `.env` and redeployed — confirmed live-working via `/api/debug-env`.
  - Four Supabase Auth vars (`NEXT_PUBLIC_SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`) still held the **stock Supabase local-dev demo placeholder JWT** (`iss: "supabase-demo"`) left over from before the VPS migration, while the real new keys were already correctly set in sibling vars (`NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`). Four files each implement their own fallback-chain lookup over these var names in different orders (`src/lib/supabase/serverConfig.ts`, `src/middleware.ts`, `src/lib/auth/supabaseClient.client.ts`, `src/lib/auth/supabaseClient.middleware.ts`) — the stale demo key was silently winning on every request through `src/middleware.ts`. **Fixed**: overwrote the 4 stale vars in local `.env` with the correct current values. **Not yet redeployed/re-verified live** — do this first if resuming.
  - Confirmed no `INSTAGRAM_APP_SECRET`/`META_APP_SECRET`/`FACEBOOK_APP_SECRET` set anywhere → the webhook POST handler's HMAC check (`src/app/api/instagram/webhook/route.ts`) is unconditionally skipped (logged as a warning, not blocking). This rules out "signature mismatch" as a cause of dropped events during the live test — the check never runs.
  - `INSTAGRAM_WEBHOOK_VERIFY_TOKEN` in local `.env` is currently `1234567890` — looks like a placeholder, not yet cross-checked against what's registered in the Meta App dashboard. Also 5 possible verify-token var names exist (`src/lib/instagram/webhookVerify.ts`), only checked for duplicates locally, not yet in Cloudflare.

- Current verified state at end of session:
  - DB connection: confirmed healthy in production.
  - Debug-key auth (`ADMIN_SECRET`): confirmed working in production.
  - Supabase Auth key fix: applied locally only, **pending redeploy + re-verification**.
  - Not yet started: Instagram verify-token/app-secret duplicate check in Cloudflare, Meta Webhook Debugger tool, live DM test to the test account, `/api/instagram/debug-health` evaluation, updating this doc with the final result.

- Next checks (pick up here, in order):
  1. Confirm Marco redeployed after the Supabase-key fix; no dedicated live-verification endpoint exists for this yet (unlike `/api/debug-env` for Postgres) — either add one or verify indirectly via a real login/auth attempt against the app.
  2. Check Cloudflare dashboard for duplicate/stale Instagram verify-token or app-secret variables (local `.env` has no app-secret at all, and a suspicious placeholder-looking verify token).
  3. Meta for Developers → Webhook Debugger tool: confirm the test account is linked as a Connected Page/IG account, permissions are active, and the `messages`/`messaging` field subscription is confirmed for that specific account (`GET /api/instagram/debug-subscribe` can help).
  4. Live DM test: tail Worker logs (`wrangler tail`) for `/api/instagram/webhook` while sending a DM to the rudolpho-chat test account. The route already logs POST receipt, payload summary, and store/enqueue counts verbosely — no POST log at all points back to step 3 (Meta-side config), a POST log with `Invalid webhook signature` would be surprising given the HMAC check is currently skipped.
  5. `GET /api/instagram/debug-health?igAccountId=<id>` (header `x-debug-key`) — 4-stage funnel `webhookIngest → enqueuePending → pendingProcessor → outboundDelivery` with a `warnings` array; use this to pinpoint exactly where the chain breaks.
  6. Update this doc with the final result once the chain is confirmed working end-to-end.

- Deeper context: OpenBrain has `reference` thoughts tagged `project-rudolphochat` (captured 2026-08-07) with the full session detail — exact env-var fallback chains, the debug-endpoint auth mechanism, and reasoning behind each fix. Retrieve via `list_thoughts({type:"reference", topic:"project-rudolphochat"})` or semantic `search_thoughts`.
