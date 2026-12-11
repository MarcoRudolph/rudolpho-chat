---
description: "Design spec for the dashboard redesign: right-side menu (Instagram, Telegram, Live, Craft) with connection badges, dedicated Telegram/Instagram views, per-view translated subtitles"
paths:
  - "./TASK_DASHBOARD_UI_plan.md"
  - "./TASK_DASHBOARD_UI-review.md"
  - "../src/app/dashboard/page.tsx"
  - "../src/components/dashboard/TelegramIntegrationPanel.tsx"
  - "../src/messages/en.json"
---

# TASK_DASHBOARD_UI — Design Specification

Date: 2026-12-10 · Status: approved for planning, review resolved (§10) · Owner: Marco

## 1. Intent

The dashboard (`/dashboard`) currently mixes three concerns in its header: an Instagram connect button,
a Live/Craft segmented switch, and the full Telegram login panel rendered centrally under the
"Dashboard" heading. This is cluttered and hides connection state. Goal: one clear navigation, on the
**right side**, that tells the user at a glance which channels still need connecting and lets them
switch between the four areas of the dashboard.

## 2. Requirements (from Marco, verbatim intent)

| # | Requirement |
|---|-------------|
| R1 | Replace the Live/Craft switch with a menu on the right side. |
| R2 | Menu items, top → bottom: "Connect to Instagram", "Connect to Telegram", "Live", "Craft". |
| R3 | A connected portal (Instagram / Telegram) shows a **green checkmark** on its item. |
| R4 | A not-connected portal shows a **pulsing exclamation mark** on its item. |
| R5 | The Telegram configuration panel gets its own page (no longer under the "Dashboard" heading). |
| R6 | Subtitle under the "Dashboard" heading changes per selected item: Live = "Deine aktuellen Avatare", Craft = "Verwalte deine Avatare", Instagram = "Verbinde dein Instagram-Account", Telegram = "Verbinde deinen Telegram-Account". |
| R7 | All new/changed strings go through the i18n system with parity across all 6 locales (`de en es fr it pt`). |

**Interpretation of R3/R4 (review #5):** "connected" means
- Telegram: the authenticated status API (`GET /api/telegram/status`) confirmed `connected: true`.
- Instagram: the **last locally known** connection state for the signed-in user (there is no Instagram
  status endpoint; §4 non-goal). The badge is a display hint, not proof of a working token.

## 3. Current state (verified in code, 2026-12-10)

- `src/app/dashboard/page.tsx` (~3300 lines, client component `DashboardContent`, wrapped in `Suspense`).
  - Already imports `useRouter, useSearchParams` from `next/navigation` (line 4, 66–67).
  - State: `dashboardTab: 'live' | 'craft'` (~137), `instagramConnected: boolean` (~136),
    `telegramConnected: boolean` (~138), `userId: string` (~121, filled async), `simulatingWebhook` (~139).
  - Header block (~1612–1755): user dropdown, `<h1>` `dashboard.title`, `<p>` `dashboard.automateInstagram`
    (~1703), Instagram connect button calling `handleInstagramLogin` (~1705–1712, labels already via `t`),
    Live/Craft switch with **hardcoded** labels "Live"/"Craft" (~1714–1737), `<TelegramIntegrationPanel …/>`
    (~1739–1744), test-mode Simulate button (`isTestMode && instagramConnected`, ~1745–1753) with
    **hardcoded** labels `'Creating test DM...'` / `'Simulate Review DM'` (~1751).
  - Content grid `grid grid-cols-1 md:grid-cols-2 gap-6` (~1756): `dashboardTab === 'craft'` renders the
    persona editor card (~1757) and the right-column cards (~2816); `dashboardTab === 'live'` renders
    "Your Personas" with `md:col-span-2` (~2682–2813). The "no personas" CTA calls `setDashboardTab('craft')` (~2803).
  - Instagram state (~1027–1048), effect deps `[searchParams]`: `?instagramConnected=true` → state true,
    writes **unscoped** `localStorage['instagramConnected']='true'`, deletes both params; `=false` → state
    false, `alert(...)` if `instagramError`, **params not removed, localStorage not cleared**; no param →
    reads the unscoped key. There is no server status endpoint.
  - Telegram status effect (~973–990): `if (!res.ok || cancelled) return;` → an HTTP error leaves the
    state untouched; only a thrown error sets `false`.
  - A `#_=_` cleanup effect (~1019–1025) calls `window.history.replaceState({}, '', …)`.
- `src/components/dashboard/TelegramIntegrationPanel.tsx`: self-contained card (props `locale`, `userId`,
  `telegramConnected`, `onConnected`); holds the login dialog only in local state (`phoneNumber`,
  `phoneCode`, `codeSent`, `busy`). `telegramConnected === false` shows the phone/code form.
- `POST /api/telegram-user/request-code` upserts `telegram_user_sessions` on `userId` and sets
  `encryptedSession: null` (+ new `phoneCodeHash`) → requesting a code **destroys an existing session**,
  and a second request overwrites the first `phoneCodeHash`.
- `GET /api/telegram/status` always answers `{ connected: boolean }` on success.
- Next.js: installed `node_modules/next` 14.2.15, `package-lock.json` pins 14.2.35. The app router patches
  `window.history.pushState/replaceState` (14.1+): calls whose `data` carries `__NA`/`_N` are passed
  through **without** updating `useSearchParams`; any other `data` (e.g. `null`) dispatches
  `ACTION_RESTORE`, which updates `useSearchParams` without a server round trip.
  `router.replace` instead performs a soft navigation; the page segment's cache key includes the search
  string (`createRouterCacheKey`), so it risks remounting `DashboardContent` → rejected (anti-goal §4).
- i18n: `src/hooks/useI18n.ts` → `t('dashboard.x')` reading `src/messages/<locale>.json`.
  `src/lib/i18n/messages-parity.test.ts` (`npm run test:i18n`, CI `.github/workflows/i18n-parity.yml`)
  requires identical key sets and placeholders in all locales; it does **not** check usage in JSX.
- Tests: `npm test` = `tsx --test src/lib/**/*.test.ts …`; no React testing library / jsdom installed →
  testable logic must live in pure modules under `src/lib/`.
- `lucide-react` (`CheckCircle2` already used), Tailwind 3.4 (`animate-pulse`, `motion-reduce:`, `order-*`).
- `src/components/auth/AuthenticatedDashboard.tsx` is **not imported anywhere** → out of scope, untouched.

## 4. Goals / Non-goals / Anti-goals

**Goals**
- Single navigation component on the right (desktop) with 4 items and connection badges.
- Four mutually exclusive views: `instagram`, `telegram`, `live`, `craft`.
- Per-view subtitle, fully translated.
- Telegram panel only visible in the Telegram view; Instagram connect button only in the Instagram view.

**Non-goals**
- No new API routes, no DB/schema changes, no migrations (other sessions may use the DB — this task never
  touches it).
- No server-side Instagram connection status (see §2 interpretation, §9).
- No refactor of the 3300-line page beyond what the views require.
- No changes to `TelegramIntegrationPanel.tsx` or any API route (the request-code upsert stays; the page
  prevents reaching it unless Telegram is confirmed disconnected).
- No removal of the now-unused `dashboard.automateInstagram` key.
- No touching `AuthenticatedDashboard.tsx` (dead code).

**Anti-goals** (would be failure even if it "works")
- Persona editor state lost when switching views (remount via route, `key`, or `router.replace`).
- Telegram login dialog state lost when switching views (code sent, then form gone).
- Offering a Telegram code request while the status is loading or unknown (would wipe a live session).
- Any locale missing a key → CI parity test red.
- Badge that pulses for a connected user because status hasn't loaded yet; badge stuck in loading forever.
- Hardcoded user-facing strings in new **or moved** JSX.
- URL `view` and rendered view disagreeing.

## 5. Approaches considered

| Approach | Description | Trade-off | Verdict |
|----------|-------------|-----------|---------|
| A. Separate Next routes (`/dashboard/telegram`, …) with a shared layout | True "own page" per item | Requires extracting state out of the monolithic `DashboardContent`; route changes remount and lose unsaved Craft edits; large diff | Rejected |
| **B. Single page, view derived from `?view=`** | Extend `dashboardTab` to 4 values, render views conditionally, URL is the single source of truth | Small diff, keeps all state in memory, each view addressable as `/dashboard?view=telegram` | **Chosen** |

**Decision (Claude's call, Marco may override):** Approach B.

## 6. Design

### 6.1 Pure modules (unit-tested with `tsx --test`, no React/Next imports)

`src/lib/dashboard/dashboardView.ts`
```ts
export const DASHBOARD_VIEWS = ['instagram', 'telegram', 'live', 'craft'] as const; // menu order
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];
export function parseDashboardView(raw: string | null | undefined): DashboardView; // exact match, else 'live'
export function withDashboardView(href: string, view: DashboardView): string;
// sets/overwrites `view`, keeps every other param and the #fragment; returns an absolute href
```

`src/lib/dashboard/telegramStatus.ts`
```ts
export type TelegramStatus = 'loading' | 'error' | 'connected' | 'disconnected';
export type StatusFetcher = (url: string) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
export async function fetchTelegramStatus(fetcher: StatusFetcher, userId: string): Promise<Exclude<TelegramStatus, 'loading'>>;
// never rejects: ok && connected===true → 'connected'; ok && connected===false → 'disconnected';
// non-ok HTTP, network error, invalid JSON, missing/non-boolean `connected` → 'error'
export function startTelegramStatusLoad(fetcher: StatusFetcher, userId: string,
  set: (s: Exclude<TelegramStatus, 'loading'>) => void): () => void;
// starts fetchTelegramStatus; returns a cancel fn; after cancel the result is never passed to `set`
export function canRequestTelegramCode(status: TelegramStatus): boolean; // true only for 'disconnected'
```

`src/lib/dashboard/instagramConnection.ts`
```ts
export const LEGACY_INSTAGRAM_KEY = 'instagramConnected';
export function instagramStorageKey(userId: string): string; // `instagramConnected:${userId}`
export function resolveInstagramConnection(input: {
  param: string | null;   // ?instagramConnected
  stored: string | null;  // localStorage[instagramStorageKey(userId)]
  legacy: string | null;  // localStorage['instagramConnected'] (pre-redesign, unscoped)
}): { connected: boolean; store: 'true' | 'remove' | 'keep'; consumeParams: boolean; removeLegacy: boolean };
// param 'true'  → connected true,  store 'true',   consumeParams true
// param 'false' → connected false, store 'remove', consumeParams true
// other/none    → connected = stored==='true' || (stored===null && legacy==='true'),
//                 store 'true' if legacy adopted else 'keep', consumeParams false
// removeLegacy is true whenever legacy !== null (one-time migration of the unscoped key)
```

### 6.2 Page state (`page.tsx`)
- **View is derived, not stored:** `const view = parseDashboardView(searchParams.get('view'));` on every
  render. `dashboardTab` state is deleted.
- `setView(next)`: `window.history.replaceState(null, '', withDashboardView(window.location.href, next))`.
  `null` data (never `window.history.state`) lets the Next router dispatch `ACTION_RESTORE`, which updates
  `useSearchParams` → re-render → `view`. No `router.replace/push` (remount risk, §3). No history entries.
- Telegram: `useState<TelegramStatus>('loading')` + `telegramStatusReload` counter. Effect on
  `[userId, telegramStatusReload]`: if no `userId` return; `setTelegramStatus('loading')`;
  `return startTelegramStatusLoad((u) => authedFetch(u), userId, setTelegramStatus);`.
  Retry = `setTelegramStatusReload((n) => n + 1)`. `onConnected` → `setTelegramStatus('connected')`.
- Instagram: `useState<boolean | null>(null)` (`null` = not yet resolved). Effect on `[searchParams, userId]`:
  return until `userId` is set; apply `resolveInstagramConnection`; write/remove the scoped key; remove the
  legacy key if flagged; if `consumeParams`, delete `instagramConnected` **and** `instagramError` via
  `window.history.replaceState(null, '', url)`. The failure `alert` fires only in the `param === 'false'`
  branch, which consumes the params → re-runs of the effect (e.g. after view changes) cannot re-alert.
  The alert text is pre-existing and stays as is (not new/moved JSX).

### 6.3 Layout
```
┌──────────────────────────── header (h1 Dashboard + subtitle + user menu) ────────────┐
└──────────────────────────────────────────────────────────────────────────────────────┘
┌─────────────────────────────── main (flex-1) ─────────────────┐ ┌── aside (md:w-64) ──┐
│  view === 'instagram' → Instagram card                        │ │ [IG] Connect to IG ✔│
│  view === 'telegram'  → Telegram status / panel               │ │ [TG] Connect to TG !│
│  view === 'live'      → Your Personas card (existing)         │ │ ▸ Live              │
│  view === 'craft'     → persona editor grid (existing)        │ │   Craft             │
└───────────────────────────────────────────────────────────────┘ └─────────────────────┘
```
- Wrapper below the header: `flex flex-col gap-6 md:flex-row-reverse md:items-start`.
  `<aside className="md:w-64 md:shrink-0">` comes **first in the DOM** (keyboard Tab from the header reaches
  the menu before the editor, review #7); `md:flex-row-reverse` places it on the right on desktop; on mobile
  it sits above the content as a horizontally scrollable row. `<main className="min-w-0 flex-1">` second.
- Craft grid `md:grid-cols-2` → `lg:grid-cols-2`, Live card `md:col-span-2` → `lg:col-span-2`.
- Header keeps h1 + subtitle + user dropdown; Instagram button, Live/Craft switch, Telegram panel and
  Simulate button leave the header.

### 6.4 Menu component — new `src/components/dashboard/DashboardSideMenu.tsx`
Props: `{ locale: string; view: DashboardView; onSelect(v: DashboardView): void; instagramConnected: boolean | null; telegramStatus: TelegramStatus }`.
- `<nav>` with a `<ul>` of 4 `<button type="button">` items in `DASHBOARD_VIEWS` order; active item gets
  `aria-current="page"` and `bg-white text-indigo-700 shadow-sm`; inactive `text-white/80 hover:bg-white/10 hover:text-white`.
- Labels: `dashboard.nav.connectInstagram`, `dashboard.nav.connectTelegram`, `dashboard.nav.live`, `dashboard.nav.craft`.
- Badge (instagram/telegram items only). Instagram: `true` → connected, `false` → notConnected, `null` → none.
  Telegram: `connected` → connected, `disconnected` → notConnected, `error` → unknown, `loading` → none.
  - connected → `<CheckCircle2 className="size-5 text-emerald-400" aria-hidden />` + `sr-only` `dashboard.nav.connected`.
  - notConnected → `<span aria-hidden className="inline-flex size-5 items-center justify-center rounded-full bg-amber-400 text-xs font-black text-slate-900 animate-pulse motion-reduce:animate-none">!</span>` + `sr-only` `dashboard.nav.notConnected`.
  - unknown → same span shape, **no pulse**, `bg-white/20 text-white`, content `?` + `sr-only` `dashboard.nav.statusUnknown`.
  - none → nothing.
- Card styling: `bg-[#15192a]/80 backdrop-blur-lg rounded-xl shadow-2xl p-3 text-white`.

### 6.5 Views and subtitle
- **instagram**: card (existing card styling) with the moved connect button (handler and label logic
  unchanged; `instagramConnected === true` selects the connected style/label) and the moved
  `isTestMode && instagramConnected === true` Simulate button whose labels become
  `t('dashboard.simulatingReviewDm')` / `t('dashboard.simulateReviewDm')`.
- **telegram** (review #1, #2, #4):
  - Mounted on first entry into the Telegram view (`telegramMounted` flag set when `view === 'telegram'`)
    and then **kept mounted** for the lifetime of `DashboardContent`, wrapped in `<div hidden={view !== 'telegram'}>`.
    Phone number and code stay in the panel's in-memory state only (never URL/localStorage).
  - Inside: `loading` → `<p role="status">{t('dashboard.telegramStatus.loading')}</p>`;
    `error` → `<p role="alert">{t('dashboard.telegramStatus.error')}</p>` + button `t('dashboard.telegramStatus.retry')`;
    `connected` / `disconnected` → `<TelegramIntegrationPanel locale userId telegramConnected={telegramStatus === 'connected'} onConnected={() => setTelegramStatus('connected')} />`.
  - Consequence: the panel's code-request form is reachable **only** when `canRequestTelegramCode(status)`.
    Once rendered, the panel is not unmounted again (status only re-loads from `error`, where the panel
    was never shown).
- **live** / **craft**: existing blocks; the "create persona" CTA calls `setView('craft')`.
- Subtitle: `<p className="text-sm mt-2 opacity-80">{t(`dashboard.subtitle.${view}`)}</p>` replaces `dashboard.automateInstagram`.

### 6.6 i18n keys (added to all 6 files under `dashboard`)

| Key | de | en | es | fr | it | pt |
|-----|----|----|----|----|----|----|
| `subtitle.live` | Deine aktuellen Avatare | Your current avatars | Tus avatares actuales | Vos avatars actuels | I tuoi avatar attuali | Os teus avatares atuais |
| `subtitle.craft` | Verwalte deine Avatare | Manage your avatars | Gestiona tus avatares | Gérez vos avatars | Gestisci i tuoi avatar | Gere os teus avatares |
| `subtitle.instagram` | Verbinde dein Instagram-Account | Connect your Instagram account | Conecta tu cuenta de Instagram | Connectez votre compte Instagram | Collega il tuo account Instagram | Liga a tua conta de Instagram |
| `subtitle.telegram` | Verbinde deinen Telegram-Account | Connect your Telegram account | Conecta tu cuenta de Telegram | Connectez votre compte Telegram | Collega il tuo account Telegram | Liga a tua conta de Telegram |
| `nav.connectInstagram` | Mit Instagram verbinden | Connect to Instagram | Conectar con Instagram | Se connecter à Instagram | Connetti a Instagram | Ligar ao Instagram |
| `nav.connectTelegram` | Mit Telegram verbinden | Connect to Telegram | Conectar con Telegram | Se connecter à Telegram | Connetti a Telegram | Ligar ao Telegram |
| `nav.live` | Live | Live | Live | Live | Live | Live |
| `nav.craft` | Craft | Craft | Craft | Craft | Craft | Craft |
| `nav.connected` | Verbunden | Connected | Conectado | Connecté | Connesso | Ligado |
| `nav.notConnected` | Nicht verbunden | Not connected | No conectado | Non connecté | Non connesso | Não ligado |
| `nav.statusUnknown` | Status unbekannt | Status unknown | Estado desconocido | Statut inconnu | Stato sconosciuto | Estado desconhecido |
| `telegramStatus.loading` | Telegram-Status wird geladen… | Loading Telegram status… | Cargando el estado de Telegram… | Chargement du statut Telegram… | Caricamento dello stato di Telegram… | A carregar o estado do Telegram… |
| `telegramStatus.error` | Dein Telegram-Status konnte nicht geladen werden. | Couldn't load your Telegram status. | No se pudo cargar tu estado de Telegram. | Impossible de charger votre statut Telegram. | Impossibile caricare il tuo stato di Telegram. | Não foi possível carregar o teu estado do Telegram. |
| `telegramStatus.retry` | Erneut versuchen | Try again | Reintentar | Réessayer | Riprova | Tentar novamente |
| `simulateReviewDm` | Review-DM simulieren | Simulate Review DM | Simular DM de revisión | Simuler un DM de vérification | Simula DM di revisione | Simular DM de revisão |
| `simulatingReviewDm` | Test-DM wird erstellt... | Creating test DM... | Creando DM de prueba... | Création du DM de test... | Creazione del DM di test... | A criar DM de teste... |

Tone follows each file's existing register (de/es/it/pt informal, fr formal "vous"). German subtitle strings
are Marco's verbatim wording. "Live"/"Craft" stay untranslated product terms but are now keys. If a key
named `simulateReviewDm`/`simulatingReviewDm`/`telegramStatus` already exists under `dashboard` at
implementation time, stop and report instead of overwriting.

## 7. Acceptance criteria

| ID | Criterion | Verified by |
|----|-----------|-------------|
| AC1 | Header no longer contains the Live/Craft switch, the Instagram button, the Telegram panel or the Simulate button. | Code review; grep `dashboardTab` → 0 hits |
| AC2 | `<nav>` lists exactly 4 items in order Instagram, Telegram, Live, Craft; right of the content on ≥ md, above it on mobile; `<aside>` precedes `<main>` in the DOM. | Unit test of `DASHBOARD_VIEWS`; static DOM-order check; Marco manual (Tab from header reaches menu first) |
| AC3 | Instagram badge: check iff `instagramConnected === true`, pulsing "!" iff `false`, none while `null`. The value is the last locally known state **for the current `userId`**; `?instagramConnected=false` clears it; a stored value of another user never sets the check. | Unit tests of `resolveInstagramConnection` / `instagramStorageKey` + code review |
| AC4 | Telegram badge: check iff status `connected`; pulsing "!" iff `disconnected` (API returned `connected:false`); static "?" iff `error` (HTTP non-2xx, network error, malformed body); none while `loading`. Every finished, non-cancelled load leaves `loading`. | Unit tests of `fetchTelegramStatus`/`startTelegramStatusLoad` with mocked fetcher (delayed success, HTTP 503, rejection, `connected:false`, success after cancel) |
| AC5 | Pulse respects `prefers-reduced-motion` (`motion-reduce:animate-none`); "?" never pulses. | Code review |
| AC6 | The Telegram code-request form is reachable only when status is `disconnected`; while `loading`/`error` the view shows the translated loading/error text (error with retry). After first visit the Telegram view stays mounted and is hidden (not unmounted) in other views, so a sent code can still be verified after switching views; exactly one `TelegramIntegrationPanel` usage in `page.tsx`. | Unit test of `canRequestTelegramCode`; grep; code review; Marco manual (checklist item) |
| AC7 | Subtitle text equals `dashboard.subtitle.<view>` for the active view in the active locale; DE strings match §6.6 exactly. | Code review + JSON inspection |
| AC8 | `view` is derived from `useSearchParams()` on every render. `/dashboard?view=telegram` opens Telegram; invalid/missing `view` opens Live; selecting an item writes `view` via `replaceState(null, …)` keeping other params and the fragment; no `router.replace/push` for view changes; no `window.history.state` passed. | Unit tests of `parseDashboardView` + `withDashboardView('…?lang=de&view=live#abschnitt', …)`; grep; Marco manual (address bar = active item) |
| AC9 | Switching Craft → Live → Craft keeps unsaved persona edits (no remount). | By construction (AC8); Marco manual |
| AC10 | No user-facing hardcoded strings in new or moved JSX (incl. both Simulate states). | grep `Simulate Review DM\|Creating test DM` in `page.tsx` → 0; parity test + per-locale non-empty check of the new keys |
| AC11 | `npm test` and `npm run test:i18n` pass; `tsc`/ESLint report no new errors in changed files. | Command output |
| AC12 | No DB, API or migration files changed. Feature commits contain only this task's hunks: neither the pre-existing `console.log` removal in `page.tsx` nor foreign changes from other sessions. | `git diff --stat <start>..HEAD`; `git show` per commit vs. baseline snapshot |
| AC13 | A failed Instagram OAuth return shows the failure alert exactly once, even after further view changes. | Code review (params consumed in the `false` branch) + Marco manual |

## 8. Verification constraints

- **No UI/browser tests by the agent** — a human is using this machine. Visual/interaction checks are
  Marco's manual step (checklist in the plan).
- **No DB access** during implementation or verification; other sessions may be using it.
- **No new git branch.** No `npm install`/`npm ci` (would change the installed Next version under other sessions).
- Automated verification = unit tests (`tsx --test`) of the pure modules, i18n parity, `tsc`, ESLint,
  static greps. React effects/rendering are verified by code review against these pure modules.

## 9. Risks

| Risk | Mitigation |
|------|-----------|
| Instagram state is local-only → wrong badge on a new device / after token revoke; a hand-crafted `?instagramConnected=true` sets the local hint. | Accepted, display-only (no permission is derived from it); R3/R4 scoped in §2; scoped per `userId`. |
| Legacy unscoped `instagramConnected=true` is adopted by the first user who opens the dashboard in that browser. | One-time migration, key removed afterwards; same exposure as today. |
| Telegram status unavailable → user cannot request a code until retry succeeds. | Deliberate: protects existing sessions from the destructive upsert; retry button. |
| Installed Next 14.2.15 vs lockfile 14.2.35. | Both are ≥14.1 with the same `__NA` guard; plan verifies the installed router statically; Marco's manual check covers the deployed build. |
| Missing key in one locale breaks CI. | Parity test is a mandatory plan step. |
| `page.tsx` has an uncommitted pre-existing change; other sessions may edit the same files. | Baseline snapshot + hunk-selective staging (plan Global Constraints). |

## 10. Review resolution (TASK_DASHBOARD_UI-review.md, 2026-12-10)

| # | Verdict | Resolution |
|---|---------|-----------|
| 1 Telegram re-connect can wipe session | Valid (request-code upsert sets `encryptedSession: null`) | 4-state status; form only when `disconnected` (§6.1, §6.5, AC4, AC6). Panel and API untouched. |
| 2 HTTP error keeps badge loading | Valid (`if (!res.ok …) return`) | `fetchTelegramStatus` maps every failure to `error`; cancel-safe loader (AC4). |
| 3 URL/view divergence | Valid for derivation and for passing `window.history.state` (`__NA` skips sync, verified in installed router). **Partially rejected:** the suggested router replace call is not adopted — it risks remounting the page (cache key includes search) and losing Craft edits; native `replaceState(null, …)` is the supported sync path. OAuth re-alert: valid (AC13). | §6.2, AC8, AC13. |
| 4 View switch interrupts Telegram code entry | Valid | Keep-mounted hidden Telegram view (§6.5, AC6). |
| 5 Instagram check reappears after failed OAuth | Valid (no clear on `false`, unscoped key) | User-scoped key, `false` clears, params consumed; R3/R4 scoped to last locally known state (§2, §6.1, AC3). No authenticated Instagram status source (non-goal kept). |
| 6 Simulate button hardcoded strings | Valid | Two keys in all locales, used via `t` (§6.5, §6.6, AC10). |
| 7 Mobile tab order | Valid | Aside first in DOM + `md:flex-row-reverse` (§6.3, AC2). |
| 8 Commit would carry foreign changes | Valid | Baseline snapshot + selective staging, foreign console.log hunk stays uncommitted (AC12; plan). |

No finding was fully rejected. No open human decision.
