# Post-QA Remediation Pass 2 — Independent QA Report

**Date:** 2026-12-23  
**Frontend under test:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend:** live production Supabase `ggjdhqokzdidmucvxrgz` (not staging)  
**QA identity:** existing authorized QA member session **Student B** (`@student_b_test`, IIT Bombay, moderator of `Campus Test Circle`)  
**Scope:** independent verification of the Pass 2 work in `docs/POST_QA_REMEDIATION_PASS2.md`, including **REG-001**, **QA-001**, **QA-002** frontend/backend evidence, **QA-003**, **QA-004 V2** review-only inventory, and cross-viewport regressions.  
**QA safety:** QA-only, read-only against production. No source, test, configuration, `.env`, SQL/migration, RLS/Storage policy, Edge Function, account/role, secret, deployment, or production data/object mutation was performed. No unread row, mark-read, mark-all-read, follow, like, comment, post, listing, community, event, payment, refund, or cleanup action was triggered. No credentials, cookies, tokens, or API keys were requested, printed, or captured. No logout or re-login was performed.

## 1. Final Classifications

| Item | Severity | Pass 2 expected change | Independent classification | Summary |
|---|---:|---|---|---|
| **QA-001** | P1 | Original false empty state remains fixed | **FIXED** (original defect) | Original `Quiet so far` / missing-rows defect is gone; rows render briefly, but the Notification Center is now compromised by new **REG-002**. |
| **QA-002** | P2 | Diagnose backend signing failure; keep frontend cooldown | **PARTIALLY FIXED** | Frontend retry cooldown is verified; authenticated signing still fails (`503` SDK / `400` browser) and the documented `42P17` RLS recursion remains live. |
| **QA-003** | P2 | Scaffolded `Clubs` navigation stays removed | **FIXED** | No `Clubs` navigation item on desktop/mobile/tablet; Communities list, six-tab detail, and Back all work. |
| **QA-004** | P2 | Refreshed read-only QA-data inventory (V2) | **NOT FIXED** | Inventory exists and is read-only, but zero production cleanup has occurred; test accounts/clubs/listings/content remain live. Cleanup itself is **BLOCKED** from QA execution. |
| **REG-001** | P3 | Unread tab chip reconciles to server/shell unread count | **FIXED** | When rows render, Unread shows **6 grouped rows** with chip **`8 new`**, matching sidebar/bell **`8`** on desktop/mobile/tablet. Overall notification usability is still blocked by REG-002. |
| **REG-002** | P1 | N/A — new Pass 2 regression | **REGRESSION** | Notification Center All/Unread enters an infinite re-fetch/loading loop, flickers between skeleton and rows, and becomes stuck on skeleton with pending requests. |

**Remediation summary:** QA-001 (original defect), QA-003, and REG-001 verify as fixed; QA-002 remains partially fixed; QA-004 remains not fixed. A **new P1 regression (REG-002)** blocks release.

**Release verdict: NO-GO.** Do not release/sign off on this Pass 2 build until REG-002 is fixed and re-tested, QA-002 backend signing is remediated through an approved migration, and QA-004 cleanup is approved and executed.

> `QA-005`..`QA-008` remain out of Pass 2 scope and were not reclassified.

---

## 2. REG-001 — Unread Tab Chip Mismatch (P3): **FIXED**

### Live behavior verified

The expected reconciliation is implemented and visible in rendered states on every tested viewport:

| Viewport | All tab when rendered | Unread tab when rendered | Sidebar / bell badge |
|---|---|---|---|
| Desktop 1440x900 | **26 rows**, 6 unread display rows, chip **`8 new`** | **6 grouped unread rows**, chip **`8 new`** | **8** |
| Mobile 390x844 | **26 rows**, 6 unread display rows, chip **`8 new`** | **6 grouped unread rows**, chip **`8 new`** | **8** |
| Tablet 768x1024 | **26 rows**, 6 unread display rows, chip **`8 new`** | **6 grouped unread rows**, chip **`8 new`** | **8** |

- On desktop, Unread row titles included the 3-record `post_like` group collapsed into one row plus five single unread rows (total 6 display rows), while the chip remained `8 new` and the shell badge remained `8`.
- No `6 new`, `0 new`, or `All caught up` was observed on the Unread tab while unread records existed. On the initial skeleton load the chip was briefly absent before resolving to `8 new`; the sidebar badge was already `8`.
- **Important caveat:** on mobile and tablet, the correct rows/chip are visible only transiently because of REG-002 (see Section 3). The REG-001 count behavior is confirmed in the live rendered state, not assumed from source.

### Read-only backend reconciliation

- Total `notifications` rows for the account: **38**.
- In-app-visible unread (`read_at is null`, `inapp_visible = true`): **8**.
- `list_notifications('all', 50, 0)` -> **36** in-app-visible items -> **26** displayed rows after intentional grouping/merging.
- `list_notifications('unread', 50, 0)` -> **8** unread items -> **6** displayed rows (one 3-member `post_like` group + five singles).
- Direct RPC checks returned HTTP `200` with no errors. The two in-app-invisible chat notifications remain correctly excluded.

**Classification: FIXED** (count reconciliation). The notification view is nevertheless unusable for most of the time because of REG-002.

---

## 3. REG-002 — Notification Center Infinite Refresh Loop / Stuck Skeleton (P1): **REGRESSION**

### Observed behavior

Opening **Notifications** on any viewport triggers repeated state flips between:

1. six skeleton rows with `loading=true`, and
2. the loaded list (`26 rows / 6 unread rows` on All; `6 grouped rows` on Unread),

followed immediately by another reset/refetch. The list can settle permanently on **six skeleton rows** with pending `POST /rest/v1/rpc/list_notifications` and `HEAD /rest/v1/notifications?...` requests. Screenshots captured the actual stuck-skeleton state; tight DOM sampling proves the data rows existed only briefly.

| Viewport | Sampling window | Loaded rows observed | Total loaded time | Final state | Request evidence |
|---|---:|---|---:|---|---|
| Desktop 1440x900 | 5.0 s | All: 26 rows / 6 unread / chip `8 new`; then Unread transiently | Briefly visible between skeleton resets | Stuck skeleton, `loading=true`, 6 skeletons | **28 RPC + 12 HEAD in 5 s**; pending POST/HEAD observed when stuck |
| Mobile 390x844 | All 4.5 s; Unread 3.5 s | All: 26 / 6 unread; Unread: 6 / 6 unread | All **94 ms / 4500 ms** (~2.1%); Unread **31 ms / 3500 ms** (~0.9%) | Stuck 6-row skeleton on both tabs | **28 RPC + 12 HEAD in the 4.5 s All sample**; pending POST/HEAD present |
| Tablet 768x1024 | All 4.5 s; Unread 3.5 s | All: 26 / 6 unread; Unread: 6 / 6 unread | All **45 ms / 4500 ms** (~1.0%); Unread **26 ms / 3500 ms** (~0.7%) | Stuck 6-row skeleton on both tabs | **28 RPC + 12 HEAD in the 4.5 s All sample**; pending POST/HEAD present |

Additional observations:

- A later mobile/tablet cumulative network-buffer inspection showed **345+ requests (buffer truncated)** dominated by HTTP `200` notification RPC/HEAD calls, with pending notification POST/HEAD requests. This confirms the loop continues while the tab remains on Notifications.
- Desktop initial cycle timestamps showed a full `skeleton -> 26 rows -> skeleton` cycle roughly every ~1 second.
- Notification-center requests themselves completed with HTTP `200`; the loop is not an RPC error. Browser console showed **0 uncaught JavaScript exceptions** on all viewports.
- Safe non-All/non-Unread filters remain stable: `Following` (1 row, chip `All caught up`), `Mentions` (1 row, `All caught up`), `Messages` (3 rows, `1 new`), `Communities` (8 rows, `All caught up`), and `Events` (3 rows, `All caught up`). They do not invoke the parent badge callback on initial fetch.

### Source correlation (not sole evidence)

The live loop matches the Pass 2 frontend change chain:

- `src/App.tsx`: inline `const flash = (message) => ...` is recreated on every App render and passed to `<NotificationCenter notify={flash} />`; `onCountsChanged={() => setBellRefetch(n => n + 1)}` increments App state.
- `src/components/NotificationCenter.tsx`: `fetchPage` is a `useCallback` that depends on `notify`; the mount/filter effect depends on `fetchPage`; after a successful replace on `'all'` or `'unread'`, `fetchPage` calls `onCountsChangedRef.current()`.
- Result: fetch succeeds -> `setBellRefetch` -> App rerenders -> new `flash` identity -> new `fetchPage` identity -> effect clears rows/items and fetches again -> infinite loop. The reset happens before the parent state update completes, so the UI alternates quickly between skeleton and content.
- Pass 1 evidence showed stable 26-row rendering; this behavior is new after the Pass 2 changes.

### Impact and recommendation

**Impact:** Notification Center's primary **All** and **Unread** views are effectively unusable: data is visible for only a few tens of milliseconds at a time, tabs can become stuck on skeleton, and each open tab continuously generates production RPC/HEAD traffic. This is release-blocking, so **P1 / REGRESSION**.

**Recommended fix direction (not applied by QA):** stabilize `notify` with `useCallback`/ref (or remove it from `fetchPage` dependencies), avoid calling the parent `onCountsChanged` from an effect-driven initial fetch (limit it to explicit refresh/mark-read flows or guard against repeated calls), and ensure the filter-loading effect does not reset rows when only parent identity changes. Add a regression test for bounded request count and stable rows/chip when opening All/Unread.

**Evidence:** `01_desktop_1440x900_notifications_all_stuck_skeleton.png`, `07_mobile_390x844_notifications_unread_stuck_skeleton.png`, `10_tablet_768x1024_notifications_unread_stuck_skeleton.png`, `11_desktop_1440x900_notifications_unread_stuck_skeleton.png`.

---

## 4. QA-001 — Notification Center Original Defect (P1): **FIXED** (original defect)

### Verified live behavior

- **False empty state removed:** no `Quiet so far` or false `All caught up` empty state was observed while unread notifications existed. The original empty-state/no-rows defect is fixed in the live UI.
- **Desktop rendered state:** All tab rendered **26 rows / 6 unread display rows**, chip `8 new`, sidebar/bell badge `8`; Unread rendered **6 grouped unread rows** with chip `8 new`.
- **Mobile rendered state:** All tab briefly rendered **26 rows / 6 unread / chip `8 new`**; Unread briefly rendered **6 rows / 6 unread / chip `8 new`**; badge `8` throughout. Final state was skeleton due to REG-002.
- **Tablet rendered state:** All briefly rendered **26 rows / 6 unread / chip `8 new`**; Unread briefly rendered **6 rows / 6 unread / chip `8 new`**; badge `8`. Final state was skeleton due to REG-002.
- **Row integrity in rendered states:** 0 blank rows. The 26 rows contained **22 unique full-text strings**; repeated titles are legitimate grouped/distinct activity (e.g., four distinct `chat_reply` records and multiple likes on different posts), not blank or duplicated rendering.
- **Refresh/navigation:** Fresh reload retained sidebar badge `8`; opening Notifications produced `8 new` (not `0 new` / `All caught up`) when data rendered. No stale zero count was observed. REG-002 prevents a sustained stable view and is tracked separately.

### Thumbnail / `<SignedImage>` check

- Across the 36 `list_notifications('all')` items and 8 unread items, **`metadata.thumb` is `null` for all items** (`0` non-null thumbnails).
- Consequently the rendered rows contain **0 `.nc-row-thumb` elements**, **0 loaded thumbnails**, and **0 broken thumbnail images**; no notification thumbnail signing requests were triggered.
- The `<SignedImage>` thumbnail code path therefore was not exercised by the current production notification data. There were no blank rows or broken thumbnail elements, but this is a data-coverage limitation to re-check when thumb-bearing notifications exist.

### Safe filter matrix (desktop, settled)

| Filter | Rows | Unread rows | Chip | Result |
|---|---:|---:|---|---|
| Following | 1 | 0 | `All caught up` | Stable, no error |
| Mentions | 1 | 0 | `All caught up` | Stable, no error |
| Messages | 3 | 1 | `1 new` | Stable, no error |
| Communities | 8 | 0 | `All caught up` | Stable, no error |
| Events | 3 | 0 | `All caught up` | Stable, no error |

**Classification: FIXED** for the original QA-001 P1 defect. Notification Center as a whole is **not release-ready** because Pass 2 introduced REG-002.

---

## 5. QA-002 — Media Signing / Discover Reels / Retry Storm (P2): **PARTIALLY FIXED**

### Frontend cooldown: verified effective

- Fresh desktop reload at 1440x900 produced exactly **4** `POST /storage/v1/object/sign/media/...` resource entries total:
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp` at ~797 ms
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg` at ~798 ms
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` at ~2061 ms
  - `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` at ~2062 ms
- Count stayed **4** after an additional 7 seconds, and stayed **4** after navigating Home -> Discover at ~24.5 seconds after reload (within the 60-second cooldown). No retry storm occurred.
- Mobile 390x844 and tablet 768x1024 fresh reloads also produced **4** signing entries; navigating to Notifications added **0** (`signAfter = 4`).
- After the cooldown expires, bounded re-attempts can occur on remount/unseen assets (e.g., a 5th unique marketplace image path in later browsing; mobile Discover later reached 6 total), rather than continuous request loops.
- Browser network showed the signing POSTs completed as **HTTP 400**; console recorded `Failed to load resource: the server responded with a status of 400 ()` for them. No uncaught JavaScript exception occurred.

### Backend signing: still failing

Direct `supabase.storage.from('media').createSignedUrl(path, 60)` probes in the existing authorized session returned:

| Storage path | `can_view_media_object` RPC | Direct SDK `createSignedUrl` | Browser network |
|---|---:|---|---|
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp` | `200 true` | **`StorageApiError` status `503`**, `The database schema is invalid or incompatible.` | `POST .../object/sign/media/...` **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg` | `200 true` | **`503`** same error | `POST ...` **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` | `200 true` | **`503`** same error | `POST ...` **400** |
| `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` | `200 true` | **`503`** same error | `POST ...` **400** |
| `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` | `200 false` | **`503`** same error | `POST ...` **400** (5th path observed in later desktop network buffer) |

Read-only direct selects against the ATS tables continued to fail with **HTTP `500`, code `42P17`**, `infinite recursion detected in policy for relation "opportunity_applications"` on:

`opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, and `opportunity_application_messages`.

Migration source inspection (`supabase/migrations/0121_advanced_recruitment_ats.sql`) confirms the mutual policy references at lines 849-870 (`opportunity_applications` -> `opportunity_interviews`) and 914-924 (`opportunity_interviews` -> `opportunity_applications`), and the `storage.objects` policy `career_resumes_select_authorized` at lines 1058-1090 references `opportunity_applications`. This matches the live `42P17` -> Storage `DatabaseInvalidObjectDefinition` (503 mapped to browser 400) chain documented in `docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md`. The proposed SQL fix is review-only and has **not** been applied; QA did not execute it.

### UI/media surface observations

- **Home feed desktop 1440x900:** initial feed loaded normally; after scrolling through the feed, **9/9 images** (avatars and reel poster) were loaded, **0 broken images**, and the feed contained **1 `<video class="reel-video">`** element with **0 unavailable/missing placeholders**. No additional signing requests were triggered by the scroll (`4 -> 4`). No horizontal overflow (`1425 = 1425`).
- **Discover desktop 1440x900:** 3 slides.
  - Slide 0 (public Backblaze reel `Test 3` / `Just testing purpose`) rendered `<video>` with `readyState = 4`, `videoWidth = 402`, `videoHeight = 720`; poster loaded. Screenshot `02`.
  - Slide 1 (`test1 bot — Cute cat found nearby` / private `media` reel): `This reel is unavailable right now.` via `.reel-video-missing`, no `<video>`.
  - Slide 2 (`Campus Admin — Process of campus backend` / private `media` reel): `This reel is unavailable right now.`, no `<video>`.
  - Page had no horizontal overflow (`clientWidth = scrollWidth = 1425` including scrollbar).
- **Discover mobile 390x844:** 3 slides; 2 `.reel-video-missing` fallbacks (slides 1 and 2), one `<video>` element on slide 0 (not playing when offscreen), no horizontal overflow. Screenshot `08`.
- **Profile desktop 1440x900:** own profile shows initials **`SB`**; read-only `profiles` query confirms `student_b_test.avatar_url = null`, so this is expected fallback, not a broken image. No new signing request occurred on profile navigation.
- **Marketplace desktop 1440x900:** 7 listings visible including test fixtures. `Desk lamp with photo (updated)` is `status=active`, `audience=college` (IIT Bombay), owner `@student_b_test`, and its `images` array has length 1; its detail view still shows **`No photo uploaded`**, renders **0 `<img>` elements**, and made no new signing request on detail navigation. Screenshot `14`.
- **Marketplace listing list:** screenshot `16`.

**Classification: PARTIALLY FIXED.** Frontend cooldown/one-shot behavior is fixed and verified; backend signing remains broken for all tested media paths, so Discover/media remains degraded. Backend fix requires an approved additive SQL/Storage policy migration outside QA read-only scope.

---

## 6. QA-003 — Scaffolded `Clubs` Navigation (P2): **FIXED**

- **Desktop 1440x900 sidebar:** visible labels are `Home, Discover, Search, Campus Pulse, Campus Games, Communities, Events, Leaderboard, Opportunities, Marketplace, Advertising, Org Studio, Chats, Notifications, Bookmarks, My College, Safety Centre` — **no `Clubs`**.
- **Desktop Communities:** loads real page (`Create community`, categories, `Campus Test Circle`, `Campus Test Vault`, `IIT Test Hub`, etc.); clicking `Campus Test Circle` opens detail with **six tabs**: `Feed, Chat, Resources, Events, Members, About`; Back returns to Communities.
- **Mobile 390x844:** drawer labels include `Home, Discover, Campus Pulse, Campus Games, Communities, Events, Leaderboard, Opportunities, Marketplace, Chats, Notifications, Bookmarks, Search, My College, Safety Centre, Brand Studio, Org Studio` — **no `Clubs`**. Drawer -> Communities -> `Campus Test Circle` detail -> Back all work; no page-level horizontal overflow (`390 = 390`). Screenshots `04`, `05`, `06`.
- **Tablet 768x1024:** navigation has no `Clubs`; Communities loads, six-tab community detail opens, Back restores Communities; no horizontal overflow (`clientWidth = scrollWidth = 753`). Screenshot `09`.
- No scaffolded/`coming soon` placeholder or dead `Clubs` destination was found in the tested views. Desktop screenshots `12`, `13` capture Communities and detail.

**Classification: FIXED.**

---

## 7. QA-004 — Production Test-Data Cleanup (P2): **NOT FIXED** (V2 Review-Only)

### Inventory verification (read-only)

`docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md` exists, is clearly marked read-only, documents the refreshed inventory and dependency/owner considerations, and records zero mutations. Independent read-only checks under the existing Student B session confirmed the production test data is **still present**:

- **Profiles:** **17** rows returned, including `@campus`, `@harrystyles`, `@student_b_test`, `@test1`, `@test2`, `@test3`, and named QA/probe accounts.
- **Communities:** `list_clubs` returned **4** communities: `Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`, `IIT Test Hub`.
- **Marketplace listings:** **7** rows returned: `Ncert physics set free`, `Badminton racket for headphones`, `Looking for engineering maths textbook`, `Casio FX-991ES Plus calculator` (sold), `Desk lamp with photo (updated)`, `Admin test gaming mouse`, and `Draft bicycle listing`.
- **Posts/reels:** `list_public_posts` returned **32** rows under Student B (the V2 document reports 35 under `@test1`'s scope; scope-dependent counts should be reconciled before cleanup).
- **UI visibility:** test clubs remain in Communities (desktop/mobile/tablet), marketplace test listings remain visible, `Desk lamp with photo (updated)` remains visible with missing photo, and test reels still appear in Discover (unavailable slides). Screenshots `05`, `06`, `09`, `12`, `14`, `16`.

### Documentation accuracy notes

- V2 describes `Draft bicycle listing` as `draft/owner-only`, but live row data shows **`status=active`**, **`audience=college`**, IIT Bombay college scope, owner `@student_b_test`. It is hidden from the COEP `@test1` view by college RLS, not because it is a draft. This should be corrected in the cleanup plan.
- V2 lists `Admin college notes set` among the COEP scope listings; it is not in Student B's 7-row IIT Bombay result (expected due college scope).
- `@test1`-scoped and `@student_b_test`-scoped counts (e.g., `list_public_posts` 35 vs 32) should be explicitly labeled in the inventory so the cleanup owner does not delete/retain the wrong set.

**Classification: NOT FIXED.** The V2 document is useful review evidence, but a read-only inventory is not production cleanup. All test data remains live and visible. **Execution of QA-004 cleanup is BLOCKED from QA** by read-only safety and requires data-owner approval and an approved maintenance window.

---

## 8. Regression / Cross-Viewport Sweep

| Viewport | Areas exercised (read-only) | Page-level horizontal overflow | Console / network notes |
|---|---|---|---|
| **Desktop 1440x900** | Home, Discover (public play + unavailable slides), Notifications All/Unread + all safe filters, Communities list/detail/Back, Marketplace + lamp detail, Profile | None (`scrollWidth = clientWidth = 1425`; 15px scrollbar) | Signing `POST` = `400` ×5, console resource 400 errors; RPC/HEAD = `200`; 0 uncaught app exceptions. REG-002 loop on Notifications All/Unread. |
| **Mobile 390x844** | Home, drawer/nav, Communities list/detail/Back, Discover slides, Profile, Notifications All/Unread | None (`390 = 390`) | Cooldown held at 4 signing entries until bounded later retries; no app exceptions; REG-002 loop/stuck skeleton. Cumulative notification network buffer exceeded 345 requests (truncated) with pending POST/HEAD. |
| **Tablet 768x1024** | Home, Communities list/detail/Back, Discover, Marketplace, Events, Profile, Notifications All/Unread | None (`753 = 753`) | Cooldown 4 -> 4; console contained HTTP 400/404 resource messages plus harness BFCache WebSocket messages, 0 uncaught app exceptions; REG-002 loop/stuck skeleton. |

- No overflow or layout break was observed at any tested viewport.
- No uncaught JavaScript application exception was observed. Console noise consisted of media signing HTTP 400 resource errors, legacy 404 resource errors (e.g., favicon/static), and harness/BFCache WebSocket messages; none masked the classifications above.
- **REG-002 (P1)** is the new Pass 2 regression. **REG-001 (P3)** count mismatch is fixed. No other new regression was observed beyond QA-002/QA-004's still-open conditions.
- Deferred P3 items (`QA-005`..`QA-008`) were outside this Pass 2 verification scope.

---

## 9. Blocked / Safety-Limited Checks

| Check | Status | Reason |
|---|---|---|
| Click an unread notification, mark-one-read, or `Mark all read` | **BLOCKED** | Would write `read_at` in production notifications. None was clicked/triggered. |
| Logout and fresh re-login | **BLOCKED** | Credentials unavailable and credentials must not be requested/captured; existing authorized QA session was used. |
| Execute QA-004 cleanup/archive/delete or storage blob removal | **BLOCKED** | Production mutation prohibited for QA; requires approved owner/admin maintenance window. |
| Payments/checkout/orders/refunds, staff moderation, account/role changes, native Android/APK flows | **BLOCKED / OUT OF SCOPE** | Read-only production safety and browser QA scope. |
| Read-only direct signing and SQL/API probes | Allowed and performed | No data mutation; failures reproduced via existing session. |

No insert, update, delete, mark-read, mark-all-read, listing/community/event/post edit, payment, refund, or cleanup was performed against production by QA.

---

## 10. Evidence Integrity

- Temporary viewport harness `docs/POST_PASS2_INDEPENDENT_QA_SCREENSHOTS/_harness.html` was **deleted before final delivery**.
- **16 final screenshots** were saved in `docs/POST_PASS2_INDEPENDENT_QA_SCREENSHOTS/`, all verified as valid PNGs at the target dimensions:
  - `01_desktop_1440x900_notifications_all_stuck_skeleton.png`
  - `02_desktop_1440x900_discover_public_reel_playing.png`
  - `03_desktop_1440x900_discover_reel_unavailable.png`
  - `04_mobile_390x844_drawer_no_clubs.png`
  - `05_mobile_390x844_communities.png`
  - `06_mobile_390x844_community_detail.png`
  - `07_mobile_390x844_notifications_unread_stuck_skeleton.png`
  - `08_mobile_390x844_discover_reel_unavailable.png`
  - `09_tablet_768x1024_communities.png`
  - `10_tablet_768x1024_notifications_unread_stuck_skeleton.png`
  - `11_desktop_1440x900_notifications_unread_stuck_skeleton.png`
  - `12_desktop_1440x900_communities.png`
  - `13_desktop_1440x900_community_detail.png`
  - `14_desktop_1440x900_marketplace_lamp_no_photo.png`
  - `15_desktop_1440x900_profile_initials.png`
  - `16_desktop_1440x900_marketplace_listings.png`
- This Pass 2 work added only `docs/POST_PASS2_INDEPENDENT_QA.md`, `docs/POST_PASS2_INDEPENDENT_BUGS.md`, and the 16 PNGs in `docs/POST_PASS2_INDEPENDENT_QA_SCREENSHOTS/`; pre-existing working-tree modifications were not touched.
- No source, test, configuration, `.env`, migration, Edge Function, storage policy, secrets, deployment, or production data was modified.

---

## 11. Readiness for Another Pass / Release Decision

**Decision: NO-GO.**

Closure requires:

1. **Fix REG-002 (P1, release blocker):** remove the Notification Center refresh loop, keep All/Unread rows stable without skeleton flicker or pending request accumulation, and preserve the `8 new` chip/shell badge synchronization. Re-verify on desktop, mobile, and tablet with a fresh session and bounded network count.
2. **Resolve QA-002 backend:** deploy an approved additive SQL/Storage policy fix (not executed by QA) to break the `42P17` RLS recursion and authorize Marketplace photo media; then re-verify authenticated `createSignedUrl` `200` for the five paths, `42P17` disappearance, Discover slides 1/2 rendering, Marketplace lamp photo rendering, and continued frontend cooldown.
3. **Execute QA-004 cleanup:** refresh/correct the V2 inventory labels and scope counts, obtain owner approval for human/admin/fixture distinctions, perform approved cleanup in a controlled window, then re-run read-only production inventory and UI spot checks. QA remains blocked from performing the cleanup.
4. **Re-check QA-001/REG-001 after REG-002 fix:** confirm stable 26-row All / 6-row Unread rendering, chip `8 new`, badge `8`, no blank rows, and thumbnail behavior when thumb data exists; QA-003 can remain closed unless regressed.
