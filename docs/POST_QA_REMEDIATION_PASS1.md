# CAMPUS — Post-QA Remediation Pass 1 Report

**Date:** 2026-12-23  
**Scope:** P1 & P2 defect remediation against live Supabase (`ggjdhqokzdidmucvxrgz`) without schema/SQL migrations, RLS/storage changes, Edge Function deployments, frontend deploys, or production data mutations.

---

## 1. Defect Summary & Current Status

| QA ID | Priority | Title | Remediation Status | Verification Level |
| :--- | :--- | :--- | :--- | :--- |
| **QA-001** | P1 | Notification Center renders "All caught up" / "Quiet so far" and "2 new" mismatch despite unread rows | **FIXED** *(pending interactive Chrome check)* | Code + 4 new unit tests (`7/7` in `postQaRemediation.test.ts`), `269/269` repo tests, `tsc -b` + `vite build`, live `list_notifications` RPC check (`23` rows under `@test1`) |
| **QA-002** | P2 | Media signing returns HTTP 400 / Discover reels unavailable + repeated signing retry storm | **PARTIALLY FIXED** *(backend policy blocker documented below)* | Code + 2 new unit tests (`signedMedia` cooldown & public pass-through) + live Storage `/sign/media/` diagnostic |
| **QA-003** | P2 | Primary sidebar item "Clubs" opens scaffolded `SectionPage` ("Coming soon..") | **FIXED** *(pending interactive Chrome check)* | Code + 1 new unit test verifying `DesktopChrome.tsx` & `App.tsx` nav consolidation + `tsc -b` / `vite build` |
| **QA-004** | P2 | Pre-existing test-like accounts, communities, events & listings in production | **FIXED (Review Complete, Zero Deletions)** | Verified live read-only REST/RPC inventory in [PRODUCTION_QA_DATA_CLEANUP_REVIEW.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md) |
| **QA-005..QA-008** | P3 | Minor polish / non-blocking UI items from QA matrix | **DEFERRED (Out of Pass 1 P1/P2 scope)** | Unchanged per Pass 1 scope discipline |

---

## 2. QA-001 — Notification Center (`P1`)

### Root Causes Verified
1. **Unauthenticated initial fetch while identity hydrated (`src/App.tsx`, `src/components/NotificationCenter.tsx`)**: `App.tsx` renders `<NotificationCenter identity={identity && user ? ... : { id: '', ... }} />`. `NotificationCenter.fetchPage` previously did not guard against `identity.id === ''`, so mounting before auth settled invoked `list_notifications` without an authenticated `auth.uid()` (`[]` response), set `everLoaded = true`, cached `[]` in `clientCache` under empty user scope, and painted `"All caught up"` / `"Quiet so far"`.
2. **Error masking & cache mutation order (`src/components/NotificationCenter.tsx`, `src/lib/db.ts`)**: `itemsRef.current = keep` executed *before* `decorate(keep)` finished, and `.catch()` suppressed `setError()` whenever `itemsRef.current.length !== 0`. Moreover, `fetchNotifications()` in `db.ts` did not guard against non-array payloads or null/non-object `metadata`.
3. **Unread count vs. 30-row cap mismatch (`src/components/NotificationCenter.tsx`, `src/App.tsx`)**: `list_notifications('all', 30, 0)` applies `LIMIT 30` before `jsonb_agg(... order by created_at desc)`, returning only a subset of unread notifications (e.g., 2 unread out of 8 total) while the sidebar badge showed 8 (`unread_notification_count`).
4. **Duplicate mount fetches & video thumb tags (`src/App.tsx`, `src/components/NotificationCenter.tsx`)**: `subscribeNotifications` callback incremented `notifTick` on initial `'subscribed'` status too, `loadSuggestions` depended on unstable inline `identity` object references, and `.mp4` reel thumbnails (`metadata.thumb`) were passed straight into `<img className="nc-row-thumb" />`.

### Fixes Implemented
- [src/lib/db.ts](file:///c:/CAMPUS/src/lib/db.ts) (`fetchNotifications`): validates array/wrapped payloads safely and sanitizes `actor` and `metadata` into plain objects.
- [src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts): pure shared helpers `isNotificationImageUrl`, `mergeNotificationLists`, `decorateNotificationRows` (per-row `try/catch` isolation so one malformed row cannot blank the entire list), and `computeNotificationUnreadChipCount`.
- [src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx):
  - Waits when `!userId` instead of firing an unauthenticated RPC query or setting `everLoaded = true`.
  - Removes durable `clientCache` reads/writes for notifications (respecting `src/lib/cache.ts`).
  - Decorates rows *before* updating `itemsRef.current` and surfaces errors cleanly (`setError` on replace, `notify` toast on pagination).
  - Queries `list_notifications('all', 50, 0)` alongside `list_notifications('unread', 50, 0)` on initial/All load (`mergeNotificationLists`), reconciling unread rows with the shell `unreadCount` badge.
  - Filters out `.mp4`/`.mov`/`.webm` video URLs in `thumb` and renders valid thumbs via `SignedImage`.
  - Stabilizes `loadSuggestions` deps on `[configured, userId, collegeId]`.
- [src/App.tsx](file:///c:/CAMPUS/src/App.tsx): skips initial `event === 'subscribed'` inside `subscribeNotifications`, and passes `unreadCount={unreadNotifs}` to `<NotificationCenter />`.

---

## 3. QA-002 — Media Signing HTTP 400s & Discover Reels Unavailable (`P2`)

### Root Causes Verified (Live Production Diagnostics)
Testing `POST /storage/v1/object/sign/media/<path>` and `POST /rest/v1/rpc/can_view_media_object` directly against `ggjdhqokzdidmucvxrgz`:
1. **Backend authenticated Storage schema incompatibility (Cannot fix in Pass 1 — SQL/RLS prohibited)**:
   - Under `@test1` (`d41591cc-859f-4c8a-b892-020531f2a1c6`), `rpc/can_view_media_object` returned **`200 true`** for `d41591cc-.../1795897165972.webp`, `1795897083702.jpg`, and `1793187795698.mp4`.
   - Yet `POST /storage/v1/object/sign/media/<path>` with `@test1`'s authenticated JWT returned HTTP **`400`** wrapping:
     `{"statusCode":"503","error":"DatabaseInvalidObjectDefinition","message":"The database schema is invalid or incompatible.","code":"DatabaseInvalidObjectDefinition"}`
     across **all 5** tested paths (whereas `anon` calls returned `404 NoSuchKey` on nonexistent UUIDs / `200` on public objects because `anon` skips `to authenticated` SELECT RLS policies on `storage.objects` added in later migrations such as `0118` / `0120` / `0121`).
2. **Marketplace photo exclusion (`1b345602-.../1792352936964.png`)**: `rpc/can_view_media_object` returned **`200 false`** because migration `0119_hybrid_events_and_orgs.sql` checks `post_media_gate`, `clubs`, and `events`, not `marketplace_listings`. Same for `519a0307-.../1795858313681.mp4` (`200 false` for `@test1`).
3. **Frontend HTTP 400 retry storm (`src/lib/signedMedia.ts`)**: Failed `createSignedUrl` / external sign calls stored `{ url: null, exp: 0 }`. Both `enqueueSignedMedia` and `prefetchSignedMedia` only skipped `e.exp > Date.now()`, so every re-render, scroll, or prefetch immediately re-fired HTTP 400 signing requests indefinitely.

### Fixes Implemented (Frontend Safe Scope)
- [src/lib/signedMedia.ts](file:///c:/CAMPUS/src/lib/signedMedia.ts): added `failedUntil?: number` and `FAIL_COOLDOWN_MS = 60 * 1000` (60-second negative-cache cooldown on signing failure). Repeated `enqueueSignedMedia` / `prefetchSignedMedia` calls skip during cooldown (`blocked = true`, `ready = true`), stopping continuous 400 bursts while keeping explicit `refreshSignedMedia()` able to retry on user interaction.
- [src/components/ReelsFeed.tsx](file:///c:/CAMPUS/src/components/ReelsFeed.tsx): checks `!mediaSigned.blocked` before mounting `<video>`, and on `<video onError>` checks `peekSignedMediaUrl(source)` after single `mediaSigned.refresh(source)` so failed refreshes transition cleanly to `"This reel is unavailable right now."` without repeated retries.

### Backend Blocker Remaining (Future SQL Pass)
Fixing authenticated `/storage/v1/object/sign/media/*` (`DatabaseInvalidObjectDefinition`) and authorizing `marketplace_listings.images` in `can_view_media_object()` requires inspecting live `pg_policies` on `storage.objects` and deploying a corrective SQL migration — explicitly forbidden during Pass 1.

---

## 4. QA-003 — Clubs Scaffolded Placeholder (`P2`)

### Root Cause Verified
`src/components/DesktopChrome.tsx` (`DESK_NAV_GROUPS`) and `src/App.tsx` (`navItems`) exposed a `'Clubs'` navigation item inside `scaffoldNav` (`App.tsx:263`), which triggered `"Clubs is coming soon."` toast and rendered `SectionPage('Clubs')` (`"This screen is scaffolded. Coming soon.."` with hardcoded static labels), duplicating the live `public.clubs`-backed **Communities** module (`src/components/Communities.tsx`).

### Fixes Implemented
- [src/components/DesktopChrome.tsx](file:///c:/CAMPUS/src/components/DesktopChrome.tsx): removed orphaned `'Clubs'` entry from `DESK_NAV_GROUPS`, `DESK_NAV_ICONS`, and unused `BookOpen` import.
- [src/App.tsx](file:///c:/CAMPUS/src/App.tsx): removed `{ label:'Clubs', icon:BookOpen }` from `navItems`, removed `'Clubs'` from `SectionPage.content`, and normalized `navigate(rawLabel)` (`rawLabel === 'Clubs' ? 'Communities' : rawLabel`) so any legacy/internal `'Clubs'` trigger opens real **Communities** directly.

---

## 5. QA-004 — Pre-Existing Test Records Review (`P2`)

- Created [docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md) documenting 17 observed `profiles`, 3 visible `clubs` (`Campus Test Circle`, `Campus Test Vault`, `IIT Test Hub`) + `Campus Test Ghost`, 4 `marketplace_listings`, past QA events, and test media/posts with explicit safety classification and manual cleanup sequence.
- **Zero production data rows or Storage objects were created, altered, or deleted.**

---

## 6. Files Modified & Created

| Action | File Path | Purpose |
| :--- | :--- | :--- |
| Modified | [src/lib/db.ts](file:///c:/CAMPUS/src/lib/db.ts) | Defensive payload & `metadata`/`actor` normalization in `fetchNotifications()` |
| Created | [src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts) | Pure notification merge, per-row fault-tolerant decoration, video-thumb filter, and unread badge helpers |
| Modified | [src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx) | Guard blank `userId`, remove durable `clientCache` usage, reconcile `'unread'` with `'all'`, stabilize suggestions deps, render image-only `SignedImage` thumbs |
| Modified | [src/lib/signedMedia.ts](file:///c:/CAMPUS/src/lib/signedMedia.ts) | Negative-cache cooldown (`FAIL_COOLDOWN_MS`) on failed signs to eliminate HTTP 400 retry storms |
| Modified | [src/components/ReelsFeed.tsx](file:///c:/CAMPUS/src/components/ReelsFeed.tsx) | Respect `mediaSigned.blocked` and verify `peekSignedMediaUrl` on `<video onError>` retry |
| Modified | [src/components/DesktopChrome.tsx](file:///c:/CAMPUS/src/components/DesktopChrome.tsx) | Remove dead scaffolded `'Clubs'` nav entry |
| Modified | [src/App.tsx](file:///c:/CAMPUS/src/App.tsx) | Ignore `'subscribed'` realtime tick, pass `unreadCount={unreadNotifs}`, remove `'Clubs'` nav item & stub `SectionPage`, remap `'Clubs'` -> `'Communities'` |
| Created | [src/lib/postQaRemediation.test.ts](file:///c:/CAMPUS/src/lib/postQaRemediation.test.ts) | 7 regression tests covering QA-001, QA-002, and QA-003 |
| Created | [docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md) | QA-004 read-only dependency & safe manual cleanup proposal |
| Created | [docs/POST_QA_REMEDIATION_PASS1.md](file:///c:/CAMPUS/docs/POST_QA_REMEDIATION_PASS1.md) | This remediation report |

---

## 7. Verification Checks & Results (After Final Code Edits)

| Check | Command / Tool | Outcome | Scope / Notes |
| :--- | :--- | :--- | :--- |
| **Pass 1 Regression Tests** | `npx tsx --test src/lib/postQaRemediation.test.ts` | **PASS (`7/7`)** | Covered notification merge/decoration/badge, auth guard assertions, `signedMedia` negative-cache cooldown (`calls: 1 -> 2` on manual refresh), public pass-through, and Clubs consolidation |
| **Full Automated Test Suite** | `npx tsx --test` across all `*.test.ts` under `src/` | **PASS (`269/269`, exit `0`)** | 0 failed, 0 skipped across repository unit/regression tests |
| **TypeScript & Vite Build** | `npx tsc -b` + `npm run build` | **PASS (exit `0`)** | 2,629 modules transformed; production bundle built in `14.53s` |
| **Whitespace / Patch Check** | `git diff --check` | **PASS (exit `0`)** | Clean diff |
| **Knowledge Graph Update** | `graphify update .` | **PASS (exit `0`)** | Graph rebuilt (`6,313` nodes, `17,492` edges) |
| **Live Production RPC & Sign Check** | Direct read-only HTTPS checks against `ggjdhqokzdidmucvxrgz` | **Observed** | Verified `list_notifications` returns 23 rows (`200`), `can_view_media_object` returns `true` for 3 public objects / `false` for `1795858313681.mp4` & `1792352936964.png`, and Storage `/sign/media/` returns `400 / 503 DatabaseInvalidObjectDefinition` when authenticated |
| **Localhost Browser UI Verification (`127.0.0.1:5173`)** | Browser subagent (`chrome_devtools` MCP, conversation `6fe072f9-0f35-4d01-b55a-1a4328a9b5e1`) | **BLOCKED** | `list_pages` failed: `Could not find DevToolsActivePort for chrome at C:\Users\prano\AppData\Local\Google\Chrome\User Data\DevToolsActivePort (ENOENT)`. No live browser screenshots captured in this pass. |

---

## 8. Recommended Next Steps

1. **Optional live localhost browser spot-check**: Open Google Chrome with remote debugging enabled at `chrome://inspect/#remote-debugging` (click **Allow** if prompted), then resume browser verification on `http://127.0.0.1:5173/` to capture live desktop/mobile screenshots of Notifications, Discover, and sidebar navigation.
2. **Pass 2 SQL / Storage Remediation (separate approved migration)**:
   - Inspect live `pg_policies` on `storage.objects` in `ggjdhqokzdidmucvxrgz` to isolate which `to authenticated` SELECT policy throws `DatabaseInvalidObjectDefinition` (`503`) during `createSignedUrl`.
   - Extend `public.can_view_media_object(p_name)` in a new migration to cover active `marketplace_listings.images` (e.g. `1792352936964.png`).
   - Consider adding `ORDER BY created_at DESC` before `LIMIT` inside `public.list_notifications` so server-side `'all'` pagination matches newest timestamps before slicing.
