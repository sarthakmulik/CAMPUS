# CAMPUS — What's New & Interactive Feature Walkthrough Implementation

**Date:** 2026-12-25  
**Base Candidate Preserved:** `backup/pre-production-2026-12-24` (`df86daf`)  
**Target Release ID:** `2026.12-pilot` (`CAMPUS 2026.12`)

---

## 1. Architecture Summary

The What's New system is cleanly decoupled from `App.tsx`, configuration-driven, release-aware, offline-capable (device-local persistence, zero new database migrations), and strict about honest feature availability.

### Modules & Components Created / Updated

| File | Responsibility |
|---|---|
| [vite.config.ts](file:///c:/CAMPUS/vite.config.ts) & [src/vite-env.d.ts](file:///c:/CAMPUS/src/vite-env.d.ts) | Injects `__CAMPUS_APP_VERSION__` at Vite build time from [public/android-version.json](file:///c:/CAMPUS/public/android-version.json) without modifying [package.json](file:///c:/CAMPUS/package.json). |
| [src/lib/whatsNewReleases.ts](file:///c:/CAMPUS/src/lib/whatsNewReleases.ts) | Declarative `WHATS_NEW_RELEASES` catalog (`highlights` + `tourSteps`) with per-item `isAvailable(ctx)` filters reflecting authentication and feature flags. |
| [src/lib/whatsNew.ts](file:///c:/CAMPUS/src/lib/whatsNew.ts) | Pure update detector (`resolveActiveRuntimeIdentity`, `hasPriorCampusFootprint`, `evaluateWhatsNewAutoTrigger`) and per-user/guest persistence state machine (`unseen`, `postponed`, `in_progress`, `completed`, `skipped`). |
| [src/components/whatsNew/WhatsNewManager.tsx](file:///c:/CAMPUS/src/components/whatsNew/WhatsNewManager.tsx) | Lifecycle coordinator handling auto-trigger on upgrades, mid-tour resume after restart, Settings replay (`campus:open-whats-new`), UI collision deferral, and Android `useOverlayBackGuard` hooks. |
| [src/components/whatsNew/WhatsNewWelcome.tsx](file:///c:/CAMPUS/src/components/whatsNew/WhatsNewWelcome.tsx) | Full-screen Android-style introduction featuring `#6654F5` Indigo + Violet + Rose accents, responsive highlight cards, `"Explore What's New"` CTA, and `"Maybe Later"` secondary action. |
| [src/components/whatsNew/FeatureTour.tsx](file:///c:/CAMPUS/src/components/whatsNew/FeatureTour.tsx) | Multi-module interactive tour runner with `MutationObserver`/`ResizeObserver` target tracking, auto `scrollIntoView`, mid-tour progress saving, and completion celebration. |
| [src/components/whatsNew/SpotlightOverlay.tsx](file:///c:/CAMPUS/src/components/whatsNew/SpotlightOverlay.tsx) | GPU-friendly cutout spotlight overlay avoiding costly SVG blur passes on mid-range Android phones (e.g., Moto G72). |
| [src/components/whatsNew/FeatureTooltip.tsx](file:///c:/CAMPUS/src/components/whatsNew/FeatureTooltip.tsx) | Viewport-clamped contextual tooltip (`computeTooltipPlacement`) with mobile topbar/bottom-nav clearance, automatic top/bottom flip, landscape centering, and honest capability notes. |
| [src/components/whatsNew/TourProgress.tsx](file:///c:/CAMPUS/src/components/whatsNew/TourProgress.tsx) | Animated segmented progress bar, step counter (`X of Y`), `Back`, `Next`/`Finish`, and `Skip Tour` controls. |
| [src/components/whatsNew/WhatsNewHistory.tsx](file:///c:/CAMPUS/src/components/whatsNew/WhatsNewHistory.tsx) | Settings screen (`Settings → What's New in CAMPUS`) showing current & past releases with status pills and instant tour replay. |
| [src/styles.whatsNew.css](file:///c:/CAMPUS/src/styles.whatsNew.css) | Dark/light token-compatible styles, safe-area inset handling, landscape & tablet rules, and `@media (prefers-reduced-motion: reduce)` + `.campus-reduce-motion` opt-outs. |

### Minimal Integration Hooks in Existing Screens
* **Live target markers (`data-tour`):** Added one attribute each on real containers in [Marketplace.tsx](file:///c:/CAMPUS/src/components/Marketplace.tsx), [OrgStudio.tsx](file:///c:/CAMPUS/src/components/organizations/OrgStudio.tsx), [Events.tsx](file:///c:/CAMPUS/src/components/Events.tsx), [Opportunities.tsx](file:///c:/CAMPUS/src/components/Opportunities.tsx), [NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx), and [Communities.tsx](file:///c:/CAMPUS/src/components/Communities.tsx).
* **Settings entry:** Added `"What's New in CAMPUS"` row in [ProfileSettings.tsx](file:///c:/CAMPUS/src/components/ProfileSettings.tsx) under **App & updates**.
* **Shell wiring:** Mounted `<WhatsNewManager>` in [App.tsx](file:///c:/CAMPUS/src/App.tsx) alongside `whatsNewTourActiveRef` so cross-module tour navigation uses `navHistory.replaceView` without stacking spurious entries over the Android Back guard.

---

## 2. Included Release Features & Honesty Compliance

| Step | Module | Logged-Out? | Logged-In? | What It Showcases |
|---|---|---|---|---|
| 1 | **Marketplace** | Yes | Yes | Discovering student listings, saving items, messaging sellers, and completing offline inspection/deals (**explicitly notes CAMPUS does not collect/process payments; excludes disabled photo uploads**). |
| 2 | **Organization Workspaces** | Hidden | Yes | Switching between personal student accounts and official clubs, committees, placement cells, or companies on the **free tier** (zero paid tier CTAs). |
| 3 | **Events** | Yes | Yes | Discovering campus events, organizer-type filtering, RSVPs, and free passes (no paid ticketing promoted). |
| 4 | **Careers** | Yes | Yes | Exploring campus opportunities, submitting in-app applications with links/notes, and tracking interview status (**explicitly notes private resume file downloads remain paused**). |
| 5 | **Notifications** | Hidden | Yes | Grouped notification feed, cleaner filters, and synced unread counters. |
| 6 | **Communities** | Yes | Yes | Instant cached loading across community tabs and refined Community Chat. |

---

## 3. Version-Aware Display & Persistence Policy

1. **Fresh installations:** When storage has no prior CAMPUS footprint and the user has no aged `onboarding_completed_at` timestamp (> 10 minutes), `evaluateWhatsNewAutoTrigger` silently baselines the release so new users are not interrupted immediately after onboarding/welcome. It remains accessible in **Settings → What's New**.
2. **Existing upgraded users:** Triggered automatically once when a prior `lastSeenRuntimeKey`, prior `lastActiveReleaseId`, legacy CAMPUS storage keys, or aged `onboarding_completed_at` exist.
3. **"Maybe Later" postponement:** Dismisses for the current session (`sessionStorage`), enforces a 12-hour cooldown (`POSTPONE_COOLDOWN_MS`), and retires auto-prompts after `3` postponements (`MAX_POSTPONES = 3`).
4. **Skip / Complete:** Persists `'skipped'` / `'completed'` per `userId` (or `'guest'`) in `localStorage` (`campus.whats_new.v1:<scope>`), never auto-showing again for that `releaseId`—even across hotfix OTAs—until a new `releaseId` ships.
5. **Interrupted walkthrough recovery:** Step transitions record `'in_progress'` with `lastStepId` / `lastStepIndex`; reopening the app resumes directly at the last valid step. Manual replays from Settings never overwrite `'completed'` or `'skipped'` back to `'in_progress'`.

---

## 4. How to Add Future Release Announcements

1. Open [src/lib/whatsNewReleases.ts](file:///c:/CAMPUS/src/lib/whatsNewReleases.ts).
2. Prepend a new `WhatsNewRelease` object at index `0` of `WHATS_NEW_RELEASES` with a unique `releaseId` (e.g., `'2027.02-verified-media'`).
3. Update `highlights` and `tourSteps` (using `isAvailable(ctx)` predicates for gated features) and tag any newly targeted component element with `data-tour="<name>"`.
4. Bump [public/android-version.json](file:///c:/CAMPUS/public/android-version.json) (`versionCode`/`versionName` or `ota.bundleCode`/`ota.bundleVersion`) and ship via APK/OTA or web build—zero changes to the tour engine are required.
