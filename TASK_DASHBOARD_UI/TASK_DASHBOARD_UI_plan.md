---
description: "Implementation plan for the dashboard redesign (right-side menu with connection badges, Instagram/Telegram/Live/Craft views, translated per-view subtitles)"
paths:
  - "./TASK_DASHBOARD_UI_spec.md"
  - "./TASK_DASHBOARD_UI-review.md"
  - "../src/app/dashboard/page.tsx"
  - "../src/components/dashboard/TelegramIntegrationPanel.tsx"
  - "../src/messages/en.json"
---

# Dashboard Side-Menu Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Status:** frozen after review resolution (spec §10). Ready for execution.

**Goal:** Replace the dashboard header's Live/Craft switch, Instagram button and Telegram panel with a right-side menu (Instagram, Telegram, Live, Craft) showing connection badges, four views, and a translated per-view subtitle.

**Architecture:** Single client page (`src/app/dashboard/page.tsx`) keeps all state. The view is **derived** from `useSearchParams()` each render and written with `window.history.replaceState(null, '', …)` (Next 14.2 syncs `useSearchParams` for non-`__NA` data; no `router.replace` → no remount). All decision logic lives in pure, unit-tested modules under `src/lib/dashboard/` (view parsing/URL building, Telegram status loading, Instagram local state). The menu is a new presentational component `src/components/dashboard/DashboardSideMenu.tsx`. The Telegram view stays mounted (hidden) after first visit.

**Tech Stack:** Next.js 14.2 (app router, client component), React 18, TypeScript (strict, `noUncheckedIndexedAccess`), Tailwind 3.4, `lucide-react`, custom `useI18n` hook, `tsx --test` (node:test). No React testing library → effects are verified by code review against the tested pure modules.

**Spec:** `TASK_DASHBOARD_UI/TASK_DASHBOARD_UI_spec.md` — read it first; section numbers (§) and AC IDs refer to it.

## Global Constraints

- No DB access, no migrations, no new/changed API routes (other sessions use the DB). Do not modify `TelegramIntegrationPanel.tsx`, `AuthenticatedDashboard.tsx`, or anything under `src/app/api/`.
- No browser/UI automation (Playwright, Puppeteer, `npm run dev` + screenshots): a human is using this machine. Visual/interaction checks are Marco's (Task 5 checklist).
- No `npm install`/`npm ci`. Do **not** create a git branch; work on the current branch.
- Every user-facing string in new or moved JSX goes through `t('dashboard.…')`; keys exist in all 6 files `src/messages/{de,en,es,fr,it,pt}.json` (spec §6.6 verbatim).
- Menu order fixed: `instagram`, `telegram`, `live`, `craft`. Default view `live`.
- View changes: only `window.history.replaceState(null, '', withDashboardView(window.location.href, v))`. Never pass `window.history.state`; never `router.replace/push` for the view.
- Pulse animation must include `motion-reduce:animate-none`.
- **Commit hygiene (review #8, AC12):**
  - Never `git checkout`/`restore`/`stash`/revert any file; never `git add -A`, `git add .` or globbed `git add src/messages/*.json` without the checks below.
  - The pre-existing `console.log` removal in `page.tsx` (~2750) and the unrelated `docs/instagram-dm-e2e-and-app-review.md` change are **not ours**: they must stay uncommitted in the working tree, unchanged.
  - Before every commit: `git diff --cached` must contain only this task's hunks; compare against the Task 0 baseline. If a file you are about to stage contains changes that are neither yours nor in the baseline (another session), or one of your hunks overlaps a foreign hunk, **stop and report to Marco** instead of committing.

## Review Focus

1. **Garbage `?view=`** (`TELEGRAM`, `foo`, empty) → Live. Pinned in Task 1.
2. **Telegram status**: loading → no badge and no login form; HTTP/network error → error state with retry, never stuck in loading; code request only when confirmed `disconnected`. Pinned in Task 1, wired in Task 4.
3. **No state loss on view switch**: Craft edits (no remount; derived view + native replaceState) and Telegram dialog (kept-mounted hidden view). Task 4 code review + Task 5 manual.
4. **Instagram local state**: per-user key, failed OAuth clears it, one alert only. Pinned in Task 1, wired in Task 4.

---

### Task 0: Baseline snapshot (no code changes)

- [ ] **Step 1:** `git rev-parse HEAD` → record as `<start>`.
- [ ] **Step 2:** In the session scratchpad dir `$S`: `git status --porcelain > $S/baseline.status`; `git diff -U0 > $S/baseline.patch`; `git diff --cached > $S/baseline.cached` (expect empty; if not empty, stop and report).
- [ ] **Step 3:** Confirm the router assumption statically: `grep -n "__NA" node_modules/next/dist/client/components/app-router.js` shows the guard inside the patched `replaceState` (≈ lines 434/449 in 14.2.15). If absent, stop and report (spec §3/§9).

---

### Task 1: Pure modules + tests

**Files (create):**
- `src/lib/dashboard/dashboardView.ts` + `dashboardView.test.ts`
- `src/lib/dashboard/telegramStatus.ts` + `telegramStatus.test.ts`
- `src/lib/dashboard/instagramConnection.ts` + `instagramConnection.test.ts`

All auto-included by `npm test` (`src/lib/**/*.test.ts`). No React/Next imports. Signatures exactly as spec §6.1.

- [ ] **Step 1: Write failing tests** (style: `import test from 'node:test'; import assert from 'node:assert/strict';`):
  - `dashboardView`:
    - `DASHBOARD_VIEWS` deep-equals `['instagram','telegram','live','craft']`.
    - each view parses to itself; `null, undefined, '', 'foo', 'TELEGRAM', ' live'` → `'live'`.
    - `withDashboardView('https://x.test/dashboard?lang=de&view=live#abschnitt','telegram')` → `'https://x.test/dashboard?lang=de&view=telegram#abschnitt'`; without existing `view` it appends `view=craft`; other params' order and values preserved.
  - `telegramStatus` (mock fetcher returning `{ ok, json }`; use deferred promises for timing):
    - `ok` + `{connected:true}` → `'connected'`; `ok` + `{connected:false}` → `'disconnected'`.
    - `ok:false` (503) → `'error'`; fetcher rejects (network) → `'error'`; `json()` rejects → `'error'`; `{}` / `{connected:'yes'}` → `'error'`.
    - `startTelegramStatusLoad`: delayed success calls `set` exactly once with `'connected'`; 503 calls `set('error')`; rejection calls `set('error')`; cancel before resolution → `set` never called.
    - `canRequestTelegramCode`: true only for `'disconnected'` (false for `loading`, `error`, `connected`).
  - `instagramConnection`:
    - `instagramStorageKey('u1')` → `'instagramConnected:u1'`.
    - param `'true'` → `{connected:true, store:'true', consumeParams:true}`.
    - param `'false'` with stored `'true'` → `{connected:false, store:'remove', consumeParams:true}`.
    - no param, stored `'true'` → connected true, `store:'keep'`, `consumeParams:false`.
    - no param, stored `null`, legacy `'true'` → connected true, `store:'true'`, `removeLegacy:true`.
    - no param, stored `null`, legacy `null` → connected false.
    - user switch: stored value of user A is never read for user B (stored `null` for B's key → false unless legacy) — assert via key difference + resolver.
    - `removeLegacy` true iff legacy !== null.
- [ ] **Step 2: Run, expect FAIL** — `npx tsx --test src/lib/dashboard/*.test.ts` → modules not found.
- [ ] **Step 3: Implement** the three modules.
- [ ] **Step 4: Run, expect PASS** — same command.
- [ ] **Step 5: Commit** (new files only, no hygiene risk):
  ```bash
  git add src/lib/dashboard/
  git diff --cached --stat   # only the 6 new files
  git commit -m "feat(dashboard): add pure view, telegram-status and instagram-state helpers"
  ```

---

### Task 2: Translation keys

**Files:** `src/messages/{de,en,es,fr,it,pt}.json` — inside the top-level `"dashboard"` object.

- [ ] **Step 1:** Check none of `dashboard.subtitle`, `dashboard.nav`, `dashboard.telegramStatus`, `dashboard.simulateReviewDm`, `dashboard.simulatingReviewDm` exists yet; if one does, stop and report (spec §6.6).
- [ ] **Step 2:** Add after `"title"`: objects `"subtitle"`, `"nav"`, `"telegramStatus"` and strings `"simulateReviewDm"`, `"simulatingReviewDm"` with the spec §6.6 values; 2-space indentation, UTF-8 preserved, no other edits.
- [ ] **Step 3: Verify**
  - `npm run test:i18n` → pass.
  - Per-locale non-empty check (AC10): `node -e` script that loads each of the 6 files and asserts every one of the 16 new key paths is a non-empty string → exit 0.
- [ ] **Step 4: Commit (hygiene)** — compare `git diff src/messages/` with `$S/baseline.patch`: the messages files must have had no baseline changes and the current diff must contain only added lines of the new keys (plus the comma on the `"title"` line if needed). Then:
  ```bash
  git add src/messages/de.json src/messages/en.json src/messages/es.json src/messages/fr.json src/messages/it.json src/messages/pt.json
  git diff --cached   # inspect: only the new keys
  git commit -m "feat(dashboard): add i18n strings for side menu, telegram status and simulate button"
  ```

---

### Task 3: `DashboardSideMenu` component

**Files:** Create `src/components/dashboard/DashboardSideMenu.tsx`.

**Interface (exact):**
```ts
export function DashboardSideMenu(props: {
  locale: string;
  view: DashboardView;
  onSelect: (view: DashboardView) => void;
  instagramConnected: boolean | null; // null = not yet resolved → no badge
  telegramStatus: TelegramStatus;     // loading → none, error → "?", disconnected → "!", connected → check
}): JSX.Element;
```

- [ ] **Step 1: Implement** (`'use client'`, named export, `useI18n(locale)` like `TelegramIntegrationPanel`), per spec §6.4:
  - `<nav className="bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-3 text-white">`
  - `<ul className="flex gap-2 overflow-x-auto md:flex-col md:overflow-visible">`.
  - One `<li><button type="button">` per `DASHBOARD_VIEWS` entry; label map `{instagram:'connectInstagram', telegram:'connectTelegram', live:'live', craft:'craft'}` → `t(\`dashboard.nav.${…}\`)`; base `flex w-full items-center justify-between gap-3 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-semibold transition`; active `bg-white text-indigo-700 shadow-sm` + `aria-current="page"`; inactive `text-white/80 hover:bg-white/10 hover:text-white`.
  - Badges exactly per spec §6.4 (connected / notConnected with `animate-pulse motion-reduce:animate-none` / unknown without pulse / none), each with its `sr-only` text.
- [ ] **Step 2: Verify** — `npx eslint src/components/dashboard/DashboardSideMenu.tsx` → exit 0; `npx tsc --noEmit -p . 2>&1 | grep DashboardSideMenu` → no output; `grep -n '"[A-Z][a-z]' …DashboardSideMenu.tsx` shows no literal user-facing text.
- [ ] **Step 3: Commit**
  ```bash
  git add src/components/dashboard/DashboardSideMenu.tsx
  git diff --cached --stat
  git commit -m "feat(dashboard): add right-side menu with connection badges"
  ```

---

### Task 4: Wire views into `page.tsx`, remove old header controls

**Files:** Modify `src/app/dashboard/page.tsx` — state (~121–139), Telegram effect (~973–990), Instagram effect (~1027–1048), header (~1702–1755), content grid (~1756–2830), Live CTA (~2803). Do not touch the baseline hunk near ~2750.

- [ ] **Step 1: View.** Import `parseDashboardView`, `withDashboardView`, `DashboardView`; delete the `dashboardTab` state. Add:
  ```ts
  const view = parseDashboardView(searchParams.get('view'));
  const setView = (next: DashboardView) => {
    window.history.replaceState(null, '', withDashboardView(window.location.href, next));
  };
  ```
- [ ] **Step 2: Telegram status.** Replace `telegramConnected` state with `const [telegramStatus, setTelegramStatus] = useState<TelegramStatus>('loading');` and `const [telegramStatusReload, setTelegramStatusReload] = useState(0);`. Replace the status effect with:
  ```ts
  useEffect(() => {
    if (!userId) return;
    setTelegramStatus('loading');
    return startTelegramStatusLoad((url) => authedFetch(url), userId, setTelegramStatus);
  }, [userId, telegramStatusReload]);
  ```
  Add `const [telegramMounted, setTelegramMounted] = useState(false);` and `useEffect(() => { if (view === 'telegram') setTelegramMounted(true); }, [view]);`. Fix any other `telegramConnected` reference (grep) to `telegramStatus === 'connected'`.
- [ ] **Step 3: Instagram state.** `instagramConnected` → `useState<boolean | null>(null)`. Rewrite the OAuth effect (deps `[searchParams, userId]`): return if `!userId`; read `param`, `instagramError`, scoped `stored`, `legacy`; apply `resolveInstagramConnection`; `setInstagramConnected(r.connected)`; `store` `'true'` → `setItem(scopedKey,'true')`, `'remove'` → `removeItem(scopedKey)`; `removeLegacy` → `removeItem(LEGACY_INSTAGRAM_KEY)`; if `consumeParams` → delete `instagramConnected` and `instagramError` from `new URL(window.location.href)` and `window.history.replaceState(null, '', url.toString())`; keep the existing `alert(...)` only in the `param === 'false' && instagramError` path. Existing boolean uses of `instagramConnected` (e.g. Simulate condition, button style) compare `=== true`.
- [ ] **Step 4: Header.** Subtitle `<p>` (~1703) → `{t(\`dashboard.subtitle.${view}\`)}`. Delete from the header: Instagram button wrapper, Live/Craft switch, `<TelegramIntegrationPanel …/>`, Simulate block. Keep h1 and the user dropdown.
- [ ] **Step 5: Layout + views.** Wrap the content between the header's closing `</div>` and the modals/`<Footer>`:
  ```tsx
  <div className="flex flex-col gap-6 md:flex-row-reverse md:items-start">
    <aside className="md:w-64 md:shrink-0">
      <DashboardSideMenu locale={currentLocale} view={view} onSelect={setView}
        instagramConnected={instagramConnected} telegramStatus={telegramStatus} />
    </aside>
    <main className="min-w-0 flex-1">{/* views */}</main>
  </div>
  ```
  Inside `<main>`:
  - `view === 'instagram'`: card `bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-6 text-white` with the moved Instagram button (handler/labels unchanged, `instagramConnected === true` for style/label) and the moved Simulate button (`isTestMode && instagramConnected === true`) with labels `t('dashboard.simulatingReviewDm')` / `t('dashboard.simulateReviewDm')`.
  - Telegram (not conditional on `view`, only on `telegramMounted`):
    ```tsx
    {telegramMounted && (
      <div hidden={view !== 'telegram'}>
        {telegramStatus === 'loading' && <p role="status" className="…">{t('dashboard.telegramStatus.loading')}</p>}
        {telegramStatus === 'error' && (<div …><p role="alert">{t('dashboard.telegramStatus.error')}</p>
          <button type="button" onClick={() => setTelegramStatusReload((n) => n + 1)} …>{t('dashboard.telegramStatus.retry')}</button></div>)}
        {(telegramStatus === 'connected' || telegramStatus === 'disconnected') && (
          <TelegramIntegrationPanel locale={currentLocale} userId={userId}
            telegramConnected={telegramStatus === 'connected'}
            onConnected={() => setTelegramStatus('connected')} />)}
      </div>
    )}
    ```
    The panel is the only `TelegramIntegrationPanel` usage in the file.
  - `view === 'live' || view === 'craft'`: the existing grid with every `dashboardTab === 'x'` → `view === 'x'`, `md:grid-cols-2` → `lg:grid-cols-2`, `md:col-span-2` → `lg:col-span-2`. No `key` props; do not move the persona editor out of `DashboardContent`.
  - Live CTA: `setDashboardTab('craft')` → `setView('craft')`.
- [ ] **Step 6: Static checks.**
  - `rtk proxy grep -n "dashboardTab\|automateInstagram\|Simulate Review DM\|Creating test DM" src/app/dashboard/page.tsx` → no output.
  - `rtk proxy grep -c "<TelegramIntegrationPanel" src/app/dashboard/page.tsx` → `1`.
  - `rtk proxy grep -n ">Live<\|>Craft<\|window.history.state\|router.replace(.*view\|router.push(.*view" src/app/dashboard/page.tsx` → no output.
  - `rtk proxy grep -n "replaceState(" src/app/dashboard/page.tsx` → every new call passes `null` as first argument.
  - DOM order: in the wrapper, `<aside` appears before `<main` (grep line numbers).
  - `npx tsc --noEmit -p . 2>&1 | grep "dashboard/"` and `npx eslint src/app/dashboard/page.tsx` → no errors beyond those present at `<start>`.
  - `npm test` → pass.
- [ ] **Step 7: Commit with selective staging (AC12).** `git add -p` is unavailable (non-interactive), so:
  1. `git diff -U0 src/app/dashboard/page.tsx > $S/page.full.patch`.
  2. Create `$S/page.feature.patch` = `page.full.patch` minus every hunk whose `-`/`+` lines are identical to a hunk of `page.tsx` in `$S/baseline.patch` (the console.log removal). If a baseline line is changed inside one of your hunks (overlap), stop and report.
  3. `git apply --cached --unidiff-zero --check $S/page.feature.patch` then the same without `--check`.
  4. Verify: `git diff --cached` contains no `console.log` removal lines from the baseline; `git diff -U0 src/app/dashboard/page.tsx` (worktree vs index) has exactly the baseline hunk(s) and nothing else.
  5. `git commit -m "feat(dashboard): replace Live/Craft switch with right-side menu, per-view subtitles and safe Telegram/Instagram state"`.

---

### Task 5: Final verification + manual checklist for Marco

- [ ] **Step 1:** `npm test` and `npm run test:i18n` → pass.
- [ ] **Step 2:** `git diff --stat <start>..HEAD` → only `src/lib/dashboard/*`, `src/components/dashboard/DashboardSideMenu.tsx`, `src/app/dashboard/page.tsx`, `src/messages/*.json` (AC12). `git log -p <start>..HEAD -- src/app/dashboard/page.tsx | grep -n "console.log"` → none of the baseline lines. `git status --porcelain` vs `$S/baseline.status`: baseline entries (`page.tsx`, `docs/…`) still modified in the worktree; `git diff -U0 docs/` unchanged vs baseline. Walk spec §7 AC1–AC13 against the diff.
- [ ] **Step 3: Hand Marco this manual checklist** (agent must not run it):
  1. `/dashboard` (locale de) → right menu with 4 items in order; subtitle "Deine aktuellen Avatare"; on load no Telegram badge flicker from "!" to ✔.
  2. Click each item → subtitle changes to §6.6 text; address bar `?view=` equals the highlighted item; other params (e.g. `lang`) kept.
  3. Browser back/forward and opening `/dashboard?view=telegram` directly show the view that matches the URL; `/dashboard?view=foo` opens Live.
  4. Telegram already connected → open `/dashboard?view=telegram`: never a phone/code form, only the connected state.
  5. Telegram not connected → pulsing amber "!"; request code → switch to Live → back to Telegram → code field still there; enter the **first** code → green check without reload (only one code SMS/message received).
  6. Telegram status unavailable (e.g. offline) → "?" badge, error text + "Erneut versuchen", no form.
  7. Instagram connected → green check; failed OAuth return (`?instagramConnected=false&instagramError=x`) → exactly one alert, "!" badge, then two menu switches → no further alert; reload `/dashboard` → still "!".
  8. Log in as a different user in the same browser → that user's Instagram badge is not taken from the first user.
  9. Test mode with Instagram connected, locale de → Simulate button text German in both states.
  10. Craft: edit a field (don't save) → Live → Craft → edit still there.
  11. Narrow window (<768 px): menu above content; Tab from the header reaches the menu before the editor fields; switch language → menu + subtitle translated.
  12. OS "reduce motion" on → "!" does not pulse.

---

## Review resolution

Review `TASK_DASHBOARD_UI-review.md` (8 findings) resolved on 2026-12-10; per-finding verdicts in spec §10.
- #1, #2, #4, #5, #6, #7, #8: valid → incorporated (Tasks 0–5 above).
- #3: valid except the proposed router replace call, which is rejected (page-segment cache key includes the search string → remount risk, violates the Craft-edit anti-goal); native `replaceState(null, …)` with a URL-derived view is used instead.
- Task numbering changed: new Task 0 (baseline), Task 2 split into keys (2) and menu (3); page wiring is Task 4, verification Task 5.
- No unresolved human decisions; plan frozen.
