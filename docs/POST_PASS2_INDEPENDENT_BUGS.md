# Post-QA Remediation Pass 2 — Independent Bug / Regression Report

**Date:** 2026-12-23  
**Frontend under test:** `http://127.0.0.1:5173/` (local Vite dev server)  
**Backend:** live production Supabase `ggjdhqokzdidmucvxrgz` (not staging)  
**QA account:** existing authorized Student B (`@student_b_test`, IIT Bombay, moderator of `Campus Test Circle`)  
**Scope:** Pass 2 verification findings against `docs/POST_QA_REMEDIATION_PASS2.md`; read-only QA.  
**Safety:** No source, test, config, `.env`, SQL/migration, policy, secret, account, deployment, or production data mutation. No mark-read/mark-all-read/unread-row click, cleanup, archive, delete, payment, or logout was performed. No credentials, cookies, tokens, or API keys were captured.

## 1. Severity Definitions & Counts

| Severity | Definition | Open Pass 2 issues |
|---|---|---:|
| **P0** | Catastrophic: data loss, security breach, payment/account compromise, app unusable for all users | 0 |
| **P1** | Critical workflow broken with no practical workaround; release blocker | 1 (`REG-002`) |
| **P2** | Major feature broken or significant production-readiness issue; workaround exists or scope is limited | 2 (`QA-002`, `QA-004`) |
| **P3** | Minor functional, accessibility, polish, or console-noise issue | 0 open (`REG-001` fixed) |
| **Total open** | | **3** |

*P0 count is not proof no P0 exists: writes, payments, moderation, native Android, and penetration testing remain out of scope/blocked.*

**Resolved/verified in Pass 2:** `QA-001` original P1 empty-state defect (fixed), `QA-003` (fixed), `REG-001` (fixed count reconciliation). `REG-002` is a **new Pass 2 P1 regression**.

**Release verdict: NO-GO.**

---

## 2. Active Findings

### REG-002 — Notification Center enters an infinite refetch/loading loop and can stick on skeleton (P1, REGRESSION)

| Field | Detail |
|---|---|
| **ID** | REG-002 |
| **Severity** | **P1** |
| **Status** | **REGRESSION** (new in Pass 2) |
| **Module** | Notifications — Notification Center (`All` / `Unread` tabs) |
| **Account / role** | `@student_b_test` (Student B, member) |
| **Viewports reproduced** | Desktop 1440x900, mobile 390x844, tablet 768x1024 |
| **Reproducibility** | 100% on opening Notifications with All/Unread |
| **Screenshots** | `docs/POST_PASS2_INDEPENDENT_QA_SCREENSHOTS/01_desktop_1440x900_notifications_all_stuck_skeleton.png`, `11_desktop_1440x900_notifications_unread_stuck_skeleton.png`, `07_mobile_390x844_notifications_unread_stuck_skeleton.png`, `10_tablet_768x1024_notifications_unread_stuck_skeleton.png` |

**Steps to reproduce**
1. Use the existing authorized Student B session at a tested viewport.
2. Fresh reload Home (so Notification Center is unmounted) and wait for shell badge `8`.
3. Open **Notifications** (desktop sidebar/bell, mobile drawer, or tablet nav).
4. Observe the list and network activity. Optionally click **Unread**.

**Expected**
- Notification Center loads page one once and renders stable rows (All: 26 rows / 6 unread display rows; Unread: 6 grouped unread rows) with chip `8 new` and shell badge `8`.
- No repeated reset to skeletons and no pending request accumulation.

**Actual**
- On open, All/Unread repeatedly alternates between 6 skeleton rows (`loading=true`) and rendered rows, then frequently settles on a **stuck 6-row skeleton** with pending `POST /rest/v1/rpc/list_notifications` and `HEAD /rest/v1/notifications?...` requests.
- Rendered rows are visible only briefly:
  - Desktop 1440x900: sample events showed 26 rows at ~1.2 s, skeleton again ~40 ms later, 26 rows again at ~2.17 s, skeleton again ~27 ms later; final state after 5 s was 6 skeletons / `loading=true`.
  - Mobile 390x844: All rows visible **94 ms of 4500 ms** (~2.1%); Unread rows visible **31 ms of 3500 ms** (~0.9%); final state 6 skeletons / `loading=true`.
  - Tablet 768x1024: All rows visible **45 ms of 4500 ms** (~1.0%); Unread rows visible **26 ms of 3500 ms** (~0.7%); final state 6 skeletons (screenshot captured actual skeleton state).
- Request burst: **28 `POST /rpc/list_notifications` + 12 `HEAD /rest/v1/notifications?select=id...` in 5 s** on desktop (and 28 RPC + 12 HEAD in 4.5 s on mobile/tablet All sample). A later cumulative mobile/tablet browser network-buffer inspection showed **345+ requests (truncated)** with pending notification POST/HEAD, confirming ongoing production traffic while the view remains open.
- When rows briefly render, counts are correct: All `26 rows / 6 unread / chip 8 new`, Unread `6 rows / chip 8 new`, sidebar/bell badge `8`. Chip mismatch (REG-001) is fixed, but the view is unusable.
- All completed notification RPC/HEAD requests returned HTTP `200`; no notification RPC error is causing the loop. **0 uncaught JS exceptions** were observed on desktop/mobile/tablet; console entries were resource HTTP errors (media signing 400/static 404) and harness BFCache WebSocket messages.
- Filters `Following`, `Mentions`, `Messages`, `Communities`, `Events` remain stable after settling and do not exhibit the loop.

**Evidence (root-cause correlation, not sole proof)**
- `src/App.tsx`: inline `const flash = (message) => ...` changes identity on every App render and is passed as `notify={flash}`; `onCountsChanged={() => setBellRefetch(n => n + 1)}` increments App state.
- `src/components/NotificationCenter.tsx`: `fetchPage` is memoized with `notify` in its dependency array; the effect depends on `fetchPage` and on each run resets rows/items and calls `fetchPage(true, 0)`. After a successful replace on `all` or `unread`, `fetchPage` calls `onCountsChangedRef.current()`.
- Cycle: successful fetch -> `setBellRefetch` -> App rerender -> new `flash` -> new `fetchPage` -> effect clears rows and fetches -> success -> `setBellRefetch` -> repeat. This is consistent with the new Pass 2 changes; Pass 1 recorded stable 26-row rendering.

**Impact**
- Primary notification workflow is broken: All and Unread flicker/stick on skeleton, rows cannot be reliably read or interacted with, and a single open tab continuously generates RPC/HEAD load against production. Release blocker.

**Recommended remediation (not performed by QA)**
- Stabilize `notify` (e.g., `useCallback` or ref) and/or remove it from `fetchPage` dependencies.
- Do not invoke parent `onCountsChanged` from the initial effect-driven fetch; trigger it only after explicit refresh/read mutations, or guard it so it cannot retrigger the mount effect.
- Ensure effect dependency identity does not reset rows when only the parent badge state changes. Add a regression test asserting bounded request count and stable row/chip state on opening and switching All/Unread.
- Re-test desktop/mobile/tablet with fresh reload and confirm rows remain stable, no pending accumulation, chip `8 new`, badge `8`.

---

### QA-002 — Authenticated Storage signing still fails; media remains unavailable (P2, PARTIALLY FIXED)

| Field | Detail |
|---|---|
| **ID** | QA-002 |
| **Severity** | **P2** |
| **Status** | **PARTIALLY FIXED** (frontend cooldown verified; backend unresolved) |
| **Module** | Media signing / Discover reels / Marketplace photo / Supabase Storage + ATS RLS |
| **Account / role** | `@student_b_test` (authenticated member) + read-only backend probes |
| **Viewports** | Desktop 1440x900, mobile 390x844, tablet 768x1024 |
| **Screenshots** | `02_desktop_1440x900_discover_public_reel_playing.png`, `03_desktop_1440x900_discover_reel_unavailable.png`, `08_mobile_390x844_discover_reel_unavailable.png`, `14_desktop_1440x900_marketplace_lamp_no_photo.png`, `15_desktop_1440x900_profile_initials.png`, `16_desktop_1440x900_marketplace_listings.png` |

**What is fixed**
- Frontend signing cooldown works. Fresh desktop reload produced exactly **4** signing POSTs total at ~797, 798, 2061, and 2062 ms for the 4 unique private media assets; count remained **4** after 7 more seconds and after Home -> Discover navigation at ~24.5 s (within the 60 s cooldown). Mobile and tablet fresh reloads also showed 4 -> 4 after navigating to Notifications. After cooldown expiry, only bounded re-attempts occurred (e.g., later 5th marketplace asset / mobile Discover total 6), not a continuous retry loop.

**What remains broken**
- Direct `createSignedUrl` on `media` returned **`StorageApiError` status `503`** (`The database schema is invalid or incompatible.`) for all five tested paths:
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp`
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg`
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4`
  - `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4`
  - `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png`
- Browser `POST /storage/v1/object/sign/media/...` requests completed as **HTTP 400**, and console logged `Failed to load resource: the server responded with a status of 400 ()`. No uncaught JS exception occurred.
- `can_view_media_object` RPC returned `200 true` for the four post/reel paths, but `200 false` for the Marketplace PNG (`1b345602-.../1792352936964.png`), reflecting the separate missing Marketplace media-authorization branch.
- Read-only direct selects on `opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, and `opportunity_application_messages` returned **HTTP 500, code `42P17`** (`infinite recursion detected in policy for relation "opportunity_applications"`). Source inspection of `supabase/migrations/0121_advanced_recruitment_ats.sql` confirms the mutual `opportunity_applications` <-> `opportunity_interviews` policy recursion and the `career_resumes_select_authorized` policy on `storage.objects`.
- The root cause is documented in `docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md`, but the proposed SQL correction is **review-only and not applied**.

**UI behavior**
- Home feed desktop: after scrolling, 9/9 images (avatars and reel poster) loaded, 0 broken images, 1 `<video class="reel-video">` element present, 0 unavailable/missing placeholders, no extra signing requests (`4 -> 4`). No horizontal overflow (`1425 = 1425`).
- Discover desktop: slide 0 public Backblaze reel loaded `<video>` (`readyState=4`, video 402x720); slides 1 and 2 (`test1 bot — Cute cat found nearby`, `Campus Admin — Process of campus backend`) show `This reel is unavailable right now.` with no `<video>`. Mobile shows 2 unavailable fallbacks.
- Profile desktop: `SB` initials; `student_b_test.avatar_url = null`, expected fallback, not a broken image.
- Marketplace desktop: `Desk lamp with photo (updated)` has `images` length 1 in the DB (`active`, IIT Bombay college scope), yet detail displays `No photo uploaded` with 0 `<img>` elements and no new sign request on navigation.
- No horizontal overflow on tested Discover views (`scrollWidth = clientWidth`).

**Needed closure:** approved additive production migration (after staging verification) to break `42P17` recursion in ATS/storage policies and extend `can_view_media_object` for visible Marketplace media, then re-verify all five signed URLs `200`, absence of `42P17`, Discover slides and Marketplace photo rendering, while retaining the frontend cooldown.

---

### QA-004 — Production QA/test data remains live; V2 inventory is review-only (P2, NOT FIXED)

| Field | Detail |
|---|---|
| **ID** | QA-004 |
| **Severity** | **P2** |
| **Status** | **NOT FIXED** (cleanup **BLOCKED** from QA execution) |
| **Module** | Production data hygiene (profiles, communities, marketplace, posts/reels, events) |
| **Account / role** | `@student_b_test` read-only/UI plus read-only queries |
| **Screenshots** | `05_mobile_390x844_communities.png`, `06_mobile_390x844_community_detail.png`, `09_tablet_768x1024_communities.png`, `12_desktop_1440x900_communities.png`, `14_desktop_1440x900_marketplace_lamp_no_photo.png`, `16_desktop_1440x900_marketplace_listings.png` |

**Observed**
- `docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md` exists and is marked read-only; it documents refreshed profiles, communities, marketplace, events, and test posts/reels with owner/dependency guidance.
- Independent read-only queries under the existing Student B session confirm test data is still live:
  - **17 profiles** (including `@test1`, `@test2`, `@test3`, `@student_b_test`, `@campus`, `@harrystyles`, and named QA/probe accounts).
  - **4 communities** via `list_clubs`: `Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`, `IIT Test Hub`.
  - **7 marketplace rows**: `Ncert physics set free`, `Badminton racket for headphones`, `Looking for engineering maths textbook`, `Casio FX-991ES Plus calculator` (sold), `Desk lamp with photo (updated)`, `Admin test gaming mouse`, `Draft bicycle listing`.
  - `list_public_posts` returned **32** rows under Student B (`V2` reports 35 under `@test1` scope).
- UI still shows test communities and marketplace fixtures; test reels appear in Discover (unavailable due QA-002).
- No cleanup/archive/delete was observed or performed; zero mutations.

**V2 documentation accuracy notes**
- `Draft bicycle listing` is described as `draft/owner-only`, but live row data shows `status=active`, `audience=college` (IIT Bombay), owner `@student_b_test`; it is hidden from COEP `@test1` due college RLS, not because it is a draft. Correct this before cleanup planning.
- `Admin college notes set` appears in V2's combined inventory but is not in Student B's 7-row IIT Bombay query (college-scope visibility).
- Scope-dependent counts (`list_public_posts` 35 vs 32) should be explicitly labeled by viewer account in the inventory.

**Impact / blocker:** leftover QA fixtures remain visible in production; cleanup requires data-owner approval and an approved maintenance window, and is blocked from QA execution by read-only safety.

---

## 3. Verified Fixed / Closed in Pass 2

### REG-001 — Unread flip count / chip mismatch (P3): FIXED

- Previous defect: Unread tab showed grouped-row count `6 new` while shell/server unread was `8`.
- Live Pass 2 verification: when rows render on desktop, mobile, and tablet, Unread shows **6 grouped rows** with chip **`8 new`**, matching sidebar/bell badge **`8`** and the server reconciliation (8 unread source items; All = 36 items -> 26 display rows).
- Backend RPC `list_notifications` returned `all` 36 items / `unread` 8 items, HTTP `200`, no error.
- No `6 new`, `0 new`, or false `All caught up` observed on All/Unread while unread records existed. Initial skeleton may briefly omit the chip before resolving to `8 new`; shell badge is `8` from load.
- **Caveat:** rendered-row observations are transient because of REG-002; overall notification usability is not signed off. Once REG-002 is fixed, re-verify stable chip/badge rendering.

### QA-001 — Original Notification Center false empty state / missing rows (P1): FIXED (original defect)

- Original `Quiet so far` / `All caught up` false empty state was not observed while 8 unread notifications existed; live rows render as 26 All / 6 Unread with 0 blank rows and 6 unread display rows.
- Row duplicates in rendered list are legitimate grouped/distinct records (22 unique text strings across 26 rows; e.g., grouped likes and multiple distinct chat replies), not duplicate rendering.
- **Thumbnail caveat:** all 36 All items and 8 Unread items returned `metadata.thumb = null`; therefore 0 `.nc-row-thumb` elements, 0 loaded thumbnails, and 0 broken thumbnails occurred. `<SignedImage>` thumbnail loading was not exercised by current data and should be re-checked when thumb-bearing notifications exist.
- Safe filters stable on desktop: Following 1 row / `All caught up`; Mentions 1 / `All caught up`; Messages 3 / `1 new`; Communities 8 / `All caught up`; Events 3 / `All caught up`.
- Notification Center is currently compromised by new REG-002; QA-001's original empty-state defect itself is fixed.

### QA-003 — Scaffolded `Clubs` navigation placeholder (P2): FIXED

- Desktop sidebar labels contain **no `Clubs`** (includes `Communities`); mobile drawer and tablet navigation contain **no `Clubs`**.
- Desktop, mobile, and tablet Communities loads the real page and test community cards; opening `Campus Test Circle` shows all six detail tabs (`Feed`, `Chat`, `Resources`, `Events`, `Members`, `About`); Back restores Communities; no scaffold/`coming soon` placeholder and no horizontal overflow.

---

## 4. Blocked / Safety-Limited

- Clicking unread notification rows, marking one/none/all read: **BLOCKED** (would mutate production `notifications.read_at`).
- Logout/re-login: **BLOCKED** (credentials unavailable/should not be collected).
- QA-004 cleanup/archive/delete or storage blob deletion: **BLOCKED** (owner approval and read-only QA policy).
- Payments/refunds/orders, staff moderation, account/role changes, native Android: **BLOCKED / OUT OF SCOPE**.

## 5. Evidence / Safety Confirmation

- Screenshots: 16 PNGs in `docs/POST_PASS2_INDEPENDENT_QA_SCREENSHOTS/`; temporary `_harness.html` deleted before delivery.
- Associated full report: `docs/POST_PASS2_INDEPENDENT_QA.md`.
- QA made zero source, test, configuration, `.env`, SQL/policy, Edge Function, secret, deployment, account, or production data mutations; no credentials/cookies/tokens/API keys were requested/printed/screenshotted; no logout/re-login was performed.
