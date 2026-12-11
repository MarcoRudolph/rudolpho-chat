---
description: "Simplification report for TASK_DASHBOARD_UI spec and plan: what was removed, what was kept and why, open questions"
paths:
  - "./TASK_DASHBOARD_UI_spec.md"
  - "./TASK_DASHBOARD_UI_plan.md"
---

# TASK_DASHBOARD_UI — Simplification Report

## Removed or reduced
- `git switch -c feat/dashboard-side-menu` step — forbidden (no new branch); diff check now compares against the recorded start commit.
- `initialDashboardView` + "open Instagram view after OAuth return" rule and its tests — not requested; the default `live` view (current behaviour) plus the menu badge already shows the connection result.
- `withViewParam` helper + tests — a 3-line inline `new URL(location.href)` / `searchParams.set` / `replaceState` in `setView` does the same.
- `dashboardSubtitleKey` helper + test and `DEFAULT_DASHBOARD_VIEW` constant — an inline template `t(\`dashboard.subtitle.${view}\`)` and the parser's fallback cover it.
- `useCallback` wrapper for `setView` — not needed (`page.tsx` does not import it; plain function suffices).
- Removal of `dashboard.automateInstagram` from all 6 locale files — an unused key is harmless; not part of the task.
- `dashboard.nav.ariaLabel` key (×6 locales) — not requested; the `<nav>` landmark works without a label.
- Exported `DashboardSideMenuProps` type — single consumer; props typed inline.
- `md:sticky md:top-6` on the aside — unrequested polish.
- Approach C row in spec §5, §10 "left to the builder", §11 follow-ups, several risk rows (replaceState effect re-run, OAuth landing, cramped layout, missing-key display) — tied to removed elements or not decisions for this task.
- Separate i18n task (old Task 2) merged into the menu-component task; tsc/ESLint baseline ceremony reduced to "no new errors in changed files"; plan shrank from 5 to 4 tasks, ACs from 13 to 12 (old AC11/AC12 merged).
- Manual checklist: removed "Back button does not step through views" and the 768–1023 px check (both verify removed/minor details).

## Kept although complex
- `?view=` URL read + `replaceState` — R5 ("Telegram panel gets its own page"): makes each view addressable (`/dashboard?view=telegram`) without new routes.
- Small pure module `src/lib/dashboard/dashboardView.ts` (view list, type, parser) + unit test — R2 menu order and safe fallback for invalid `?view=` are real behaviour; `src/lib/**` is where `npm test` picks up tests.
- Separate `DashboardSideMenu.tsx` — R1–R4; follows the existing `src/components/dashboard/TelegramIntegrationPanel.tsx` convention instead of growing the 3300-line page.
- Tri-state Telegram status (`boolean | null`) — R3/R4: prevents showing "not connected" for a connected user while the status request is pending.
- `dashboard.nav.connected` / `notConnected` sr-only strings — R3/R4 state must not be conveyed by icon alone; R7 requires them translated.
- `dashboard.nav.live` / `nav.craft` keys — R7: the existing labels are hardcoded.
- Mobile `flex-col-reverse` + horizontal scroll and `lg:grid-cols-2` for Craft — R1 right-side menu must still render usably on narrow screens / beside the editor.

## Open questions for the reviewer
- Is URL addressability (`?view=`) wanted for "eigene Seite", or is an in-page view enough? Dropping it would remove `parseDashboardView`, the URL rewrite and AC8, but changes behaviour (no deep link to the Telegram view), so it was kept.
- After the Instagram OAuth return the user now lands on Live (as today) instead of the Instagram view; confirm this is acceptable.
