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
