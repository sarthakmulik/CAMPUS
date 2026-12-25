# CAMPUS — What's New & Feature Walkthrough Test Report

**Date:** 2026-12-25  
**Scope:** Automated verification (`npx tsx --test`), TypeScript compilation (`npx tsc -b`), Vite production build (`npm run build`), diff hygiene (`git diff --check`), and browser/native runtime boundaries.

---

## 1. Automated & Build Verification Summary

Executed after final edits (`task-18524`):

| Check | Command Scope | Result | Exact Counts / Exit Code |
|---|---|---|---|
| **Focused Feature & Updater Suite** | [whatsNew.test.ts](file:///c:/CAMPUS/src/lib/whatsNew.test.ts) + [appUpdater.test.ts](file:///c:/CAMPUS/src/platform/appUpdater.test.ts) | **PASS** | `11/11` passed (`0` failed, `0` skipped) · `FOCUSED_EXIT=0` |
| **Full Repository Test Suite** | All `43` `*.test.ts` files (`src/` + `supabase/tests/`) | **PASS** | `355/355` passed (`0` failed, `0` skipped) · `ALL_EXIT=0` |
| **TypeScript Build** | `npx tsc -b` | **PASS** | `0` errors · `TSC_EXIT=0` |
| **Vite Production Bundle** | `npm run build` | **PASS** | `✓ built in 19.52s` · `BUILD_EXIT=0` |
| **Whitespace / Conflict Check** | `git diff --check` | **PASS** | `DIFF_CHECK_EXIT=0` |

---

## 2. 15-Scenario Matrix Coverage ([src/lib/whatsNew.test.ts](file:///c:/CAMPUS/src/lib/whatsNew.test.ts))

| # | Scenario Tested | Verification Method | Status |
|---|---|---|---|
| **1** | **Fresh installation** | Unit test (`fresh_install_baseline` stamps baseline quietly on clean storage + new account) | **PASS** |
| **2** | **Existing user receiving update** | Unit test (legacy keys + aged `onboarding_completed_at` + changed `lastSeenRuntimeKey`) | **PASS** |
| **3** | **Postponing ("Maybe Later")** | Unit test (session suppression + 12h `POSTPONE_COOLDOWN_MS` + auto-retire after `3` postponements) | **PASS** |
| **4** | **Skipping tour** | Unit test (`markReleaseSkipped` suppresses future auto-triggers) | **PASS** |
| **5** | **Completing tour** | Unit test (`markReleaseCompleted` suppresses future auto-triggers & clears step index) | **PASS** |
| **6** | **Reopening application** | Unit test (`already_resolved` stays quiet across subsequent boots) | **PASS** |
| **7** | **Reopening from Settings** | SSR render (`WhatsNewHistory`) + contract check for `Settings → What's New in CAMPUS` event/prop wiring in [ProfileSettings.tsx](file:///c:/CAMPUS/src/components/ProfileSettings.tsx) | **PASS** |
| **8** | **Logged-out state** | Unit test (`buildTourEligibilityContext({ isAuthenticated: false })` filters out auth-only `Org Studio` & `Notifications` steps, leaving 4 public steps) | **PASS** |
| **9** | **Logged-in state** | Unit test (`buildTourEligibilityContext({ isAuthenticated: true })` includes all 6 steps + per-user `localStorage` isolation) | **PASS** |
| **10** | **Feature unavailable / disabled flags** | Unit test verifies `paymentsEnabled=false`, `marketplaceMediaEnabled=false`, `careerResumeDownloadsReady=false`, unconfigured Marketplace omission, and absence of forbidden paid/upload copy | **PASS** |
| **11** | **Android back button** | Static contract verification (`WhatsNewManager` registers `useOverlayBackGuard` on `welcome`, `tour`, `history`; `App.tsx` keeps `navHistory.replaceView` during active tour hops) | **PASS (Static)** · Live Android device **UNVERIFIED** |
| **12** | **Small-screen Android layout (`360×640` / `390×844`)** | `computeTooltipPlacement` bounds/flip assertions guaranteeing mobile header/bottom-nav clearance and viewport clamping + responsive CSS | **PASS (Layout math)** · Live browser render **UNVERIFIED** |
| **13** | **Landscape & tablet (`844×390`, `768×1024`)** | `computeTooltipPlacement` landscape auto-centering and tablet max-width clamping assertions | **PASS (Layout math)** · Live browser render **UNVERIFIED** |
| **14** | **App restart during walkthrough** | Unit test (`markReleaseInProgress('step-careers', 3)` restores `kind: 'resume_tour'` at saved step on next boot) | **PASS** |
| **15** | **OTA bundle version changes** | Unit test confirms staged OTA does not change `runtimeBundleKey`, hotfix OTA without new release stays quiet, and activated feature OTA triggers `upgraded_runtime` | **PASS (Bridge mock)** · Real APK/OTA flash **UNVERIFIED** |

Also verified via Node file assertion: all 6 live `data-tour="..."` target attributes referenced by `tourSteps` exist verbatim in [Marketplace.tsx](file:///c:/CAMPUS/src/components/Marketplace.tsx), [OrgStudio.tsx](file:///c:/CAMPUS/src/components/organizations/OrgStudio.tsx), [Events.tsx](file:///c:/CAMPUS/src/components/Events.tsx), [Opportunities.tsx](file:///c:/CAMPUS/src/components/Opportunities.tsx), [NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx), and [Communities.tsx](file:///c:/CAMPUS/src/components/Communities.tsx), and all 5 UI components (`WhatsNewWelcome`, `FeatureTooltip`, `TourProgress`, `SpotlightOverlay`, `WhatsNewHistory`) render cleanly under React SSR.

---

## 3. Remaining Unverified Runtime Areas

1. **Interactive Headless / Real Device Browser Walkthrough:** Requires manual or Playwright/Chrome verification (headless browser attach was previously blocked locally by missing `DevToolsActivePort`).
2. **Real Android WebView & Capacitor Hardware Back (`Moto G72` / target devices):** Requires installing the signed debug/staging APK or OTA ZIP and testing Welcome → Explore → 6-step spotlight navigation → Android Back / app kill-reopen end-to-end.
