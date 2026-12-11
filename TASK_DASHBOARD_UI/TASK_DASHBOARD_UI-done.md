---
description: "Completion report for TASK_DASHBOARD_UI (dashboard right-side menu redesign): gate results and open manual items"
paths:
  - "./TASK_DASHBOARD_UI_spec.md"
  - "./TASK_DASHBOARD_UI_plan.md"
  - "./task_plan.md"
  - "./progress.md"
  - "./findings.md"
---

The dashboard now has a right-side menu (Instagram, Telegram, Live, Craft) with connection badges and a translated subtitle for each view. The view is read from the URL. The Telegram status has 4 states, Instagram state is stored per user, and the Telegram view stays mounted (hidden) after the first visit. Commits de5e866, e27aff8, d66925f, 4995e28 on main.

## Gate-Ergebnis
- Workflow\verify.ps1: not_run - the named gate script does not exist in this repository (reason 4)
- T5.1 npm test: passed - `npm test` exit 0 (93/93)
- T5.1 test:i18n: passed - `npm run test:i18n` exit 0 (10/10)
- AC11 tsc: passed - `npx tsc --noEmit -p .` exit 0
- AC11 eslint: passed - `npx eslint src/app/dashboard/page.tsx src/components/dashboard/DashboardSideMenu.tsx src/lib/dashboard/` exit 0
- T5.2 AC12 diff scope: passed - `git diff --name-only f076a0e..HEAD` exit 0 (only 14 feature files); `git log -p f076a0e..HEAD -- src/app/dashboard/page.tsx | grep -c "console.log('Selected persona"` → 0; docs/ and page.tsx worktree diffs identical to baseline
- T4.6 static greps: passed - `grep -c "dashboardTab\|automateInstagram\|Simulate Review DM\|Creating test DM"` → 0; `grep -c "<TelegramIntegrationPanel"` → 1; router/history.state grep → 0; `<aside` (1714) before `<main` (1723)
- T5.3 manual checklist: not_run - the gate lists it as a manual human checkpoint (reason 1)

## Offene Punkte
- T5.3-1: Open `/dashboard` (de). The right-side menu shows 4 items in order and the subtitle reads "Deine aktuellen Avatare". The Telegram badge does not flicker from "!" to ✔.
- T5.3-2: Click each menu item. The subtitle changes to the §6.6 text, the address-bar `?view=` matches the highlighted item, and other params such as `lang` are kept.
- T5.3-3: Browser back/forward and opening `/dashboard?view=telegram` directly show the view that matches the URL. `/dashboard?view=foo` opens Live.
- T5.3-4: With Telegram already connected, open `?view=telegram`. Only the connected state shows, never the phone/code form.
- T5.3-5: With Telegram not connected, the "!" badge pulses. Request a code, switch to Live, come back to Telegram: the code field is still there. Entering the first code turns the badge into a green check without a reload, and only one code is received.
- T5.3-6: With the Telegram status unavailable (e.g. offline), the badge shows "?" plus the error text and "Erneut versuchen", and no form.
- T5.3-7: With Instagram connected, the badge shows a check. After a failed OAuth return (`?instagramConnected=false&instagramError=x`), exactly one alert appears and the badge shows "!". Two menu switches cause no further alert, and a reload still shows "!". Check this on a production build: in `next dev`, StrictMode can show the alert twice (findings F7b).
- T5.3-8: Log in as a different user in the same browser. That user's Instagram badge is not taken over from the first user.
- T5.3-9: In test mode with Instagram connected and locale de, the Simulate button text is German in both states.
- T5.3-10: In Craft, edit a field without saving, switch to Live and back to Craft. The edit is still there.
- T5.3-11: Below 768 px the menu sits above the content. Tab from the header reaches the menu before the editor. Switching the language translates the menu and the subtitle.
- T5.3-12: With OS "reduce motion" on, the "!" badge does not pulse.
