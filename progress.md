# Progress Log

- 2026-03-25 18:50 UTC - Deployed Worker version `04f5e9cf-a730-45ea-949d-f26828ea324b`.
- 2026-03-25 20:02 UTC - Added central server-side auth guard coverage for userId-based endpoints (IDOR hardening).
- 2026-03-25 20:09 UTC - Removed noisy persona debug logs from runtime paths.
- 2026-03-25 20:24 UTC - Added frontend `authedFetch` helper and updated affected API calls to send Supabase bearer token automatically.
- 2026-03-25 20:24 UTC - Added API guard contract tests under `src/app/api/test-user/frontend-adjusted-api-auth.test.ts`; combined test run passed.
- 2026-03-25 20:22 UTC - Deployed Worker version `d6362496-6a99-4d81-9f0f-480736d87077` with `APP_BASE_URL`.
- 2026-03-25 20:24 UTC - Verified webhook ingest end-to-end with controlled payload; `instagram_messages` and `instagram_dm_pending` received new rows.
- 2026-03-25 20:24 UTC - Confirmed Meta dashboard sample wrapper payload (`sample.field/messages`) did not create DB rows by itself.
- 2026-12-11 16:11 UTC - Cloudflare Workers Builds deploy failed with `Unknown arguments: experimental-autoconfig`: the lockfile bump in `7fe5738` moved wrangler 4.71.0 -> 4.162.0, which renamed the flag to `--autoconfig`, while the dashboard Deploy command still passes the old one. Pinned wrangler to exactly `4.71.0` (last version that deployed) so the dashboard command works again.
- 2026-12-11 16:11 UTC - Added `npm run cf:deploy` (`scripts/cf-deploy.js`), which picks the autoconfig flag the installed wrangler supports. Set the Workers Builds Deploy command to `npm run cf:deploy` before upgrading wrangler again.
- 2026-12-11 16:11 UTC - `/api/test-stripe` is now `force-dynamic`; it was executed during `next build` and called Stripe on every build.
- 2026-12-11 16:20 UTC - Build `86ff3ef` failed at `npm clean-install`: the lockfile had been regenerated with local npm 11, and Workers Builds uses npm 10.9.2, which rejected it (`Missing: @swc/helpers@0.5.24 from lock file`). Regenerated with `npx npm@10.9.2 install --package-lock-only`. Check lockfile changes with `npx npm@10.9.2 ci --dry-run` before pushing.
- 2026-12-12 09:20 UTC - AI Persona Builder failed in production with "Failed to generate persona" although the model fix was live. Cause: `src/drizzle/index.ts` kept one `pg` Pool at module scope. Cloudflare Workers tie a TCP socket to the request that opened it, so a later request that got a pooled connection hung and the runtime cancelled it ("your Worker's code had hung") with a 500 that has no JSON body. Reproduced with the built app in local workerd (`wrangler dev --local`): every second `/api/test-db` call failed; with one pool per request (keyed on OpenNext's request context, `src/lib/db/requestScoped.ts`) 11 of 11 calls passed. This affected every DB route, not only persona generation.
- 2026-12-12 09:20 UTC - `/api/generate-persona` failures now carry a content-free `code` (`quota_check_failed`, `generation_<category>`, `safety_<category>`), the quota stage logs its root cause, and the dashboard prints HTTP status + code in the browser console. A 5xx without a code did not come from the handler.
- 2026-12-12 09:20 UTC - Open: the Worker cron (`*/1 * * * *`) ends every run with outcome `exception` after ~7 ms and no log (seen in `wrangler tail`); `OPENAI_COST_INPUT_PER_1M_USD` / `OPENAI_COST_OUTPUT_PER_1M_USD` are not set on the Worker, so usage is recorded at cost 0.
- 2026-12-13 18:37 UTC - Cause: the callback stored the token exchange's app-scoped `user_id`; webhooks carry the professional account ID, so every message insert violated a foreign key and the webhook answered 503.
- 2026-12-13 18:37 UTC - Fix: the callback stores `/me` `user_id`; `recordInstagramMessage` creates the thread row before the message row.
- 2026-12-13 18:37 UTC - Open: relink required after deploy; the legacy row `9873982649372272` is removed only with Marco's OK; the stored token is a one-hour token (long-lived exchange is a separate task).
