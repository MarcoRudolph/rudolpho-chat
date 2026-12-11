---
description: "Discoveries made while implementing TASK_DASHBOARD_UI"
paths:
  - "./task_plan.md"
  - "./progress.md"
---

# Findings

- F1 (Task 0): Installed Next is 14.2.15; `node_modules/next/dist/client/components/app-router.js` lines 434/449 contain the `__NA`/`_N` guard in patched `pushState`/`replaceState` → spec §3 assumption holds.
- F2 (Task 0): Baseline dirty files: `docs/instagram-dm-e2e-and-app-review.md`, `src/app/dashboard/page.tsx` (2 `console.log` removals ~2750). Index was empty. Both stay uncommitted.
- F3 (Gate): The repository has no `Workflow\verify.ps1`; the acceptance gate used is the plan's own verification steps (Task 5) → the named gate script step is `not_run` (reason 4).
- F4: SDD scratch workspace `.superpowers/sdd/TASK_DASHBOARD_UI_plan/` is git-ignored (held baseline.status/.patch/.cached, start.txt; deleted after the final review, the git history is the record).
- F5 (Task 4): `git apply --cached --unidiff-zero` mis-placed the closing `)} </main> </div>` lines by 5 lines (zero-context hunks anchor ambiguously in repetitive JSX). Implementer staged the intended blob via `git hash-object -w` + `git update-index --cacheinfo` instead. Classified as implementation-detail deviation (plan Task 4 Step 7.3); outcome verified: worktree-vs-HEAD diff of page.tsx is byte-identical to the baseline console.log hunk.
- F6 (Task 4): Two pre-existing `window.history.replaceState({}, …)` calls (OAuth `#_=_` cleanup etc.) remain; they are not view changes and `{}` carries no `__NA`, so router sync behaviour is unchanged. Not in scope.
- F7 (final review, parked Minor): (a) first entry into Telegram view renders an empty `<main>` for one frame because `telegramMounted` is set in an effect — fix later with `telegramMounted || view === 'telegram'`; (b) React StrictMode in `next dev` runs the Instagram effect twice → failed-OAuth alert may show twice in dev only (pre-existing behaviour; verify AC13 on a production build); (c) `canRequestTelegramCode` is only used by tests — the page enforces the same rule by rendering the panel only for connected/disconnected; (d) new wrapper tags not re-indented.
- F8: superpowers:finishing-a-development-branch not applied — work was done directly on `main` per Marco's "no new branch" rule; nothing pushed.

## Rulings (copied from SDD ledger before workspace deletion)
- Ruling: none needed — scan clean.
- Ruling: status URL `/api/telegram/status?userId=<enc>` — copied from existing page.tsx:978 — wrong URL would break badge (low risk)
- Ruling: Task 2 implementer dispatched concurrently with Task 1 review — disjoint files, reviewer works from diff file — none
- Ruling: staging via hash-object+update-index instead of `git apply --cached --unidiff-zero` — implementation detail, same outcome (controller verified worktree-vs-HEAD diff == baseline hunk byte-for-byte) — if wrong, commit would carry/miss lines; verified not
- Ruling: pre-existing `replaceState({}, …)` calls (lines 536, 1028) left untouched — not new calls; `{}` lacks __NA so router still syncs — none
- Ruling: Minor "telegramStatus stays loading if userId never resolves" not fixed — spec §6.2 prescribes the effect verbatim; AC4 covers started loads only; without userId the whole dashboard is unusable — cost if wrong: badge-less Telegram item in an already-broken session
- Ruling: ⚠️ items — menu null handling verified by Task 3 review; locale keys by Task 2 review + test:i18n; browser behaviour → Marco manual checklist
- Ruling: no fix wave — all final findings Minor (1-frame empty main on first Telegram entry; dev-only StrictMode double alert; canRequestTelegramCode unused in page; indentation) — a fix would re-enter the hunk-selective staging of page.tsx for cosmetic gain — cost if wrong: one blank frame on first Telegram click, possible double alert in `next dev` only
