# Post-Remediation Independent QA Report

**Date:** 2026-12-23  
**Frontend under test:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend:** live production Supabase `ggjdhqokzdidmucvxrgz` (not staging)  
**QA identity:** existing authorized QA member session “Student B” (`@student_b_test`, role `member`, IIT Bombay, moderator of `Campus Test Circle`); separate pre-existing guest tab at `http://localhost:5173/` was inspected read-only.  
**Scope:** independent verification of the Pass 1 remediation claims in `docs/POST_QA_REMEDIATION_PASS1.md` for `QA-001`..`QA-004` against the live localhost UI and read-only production probes.  
**Safety:** QA-only, read-only. No source, test, config, `.env`, SQL/migration, Edge Function, storage policy, account/role, secret, deployment, or production data/storage mutation was performed. No unread notification row, “Mark all read”, follow, like, comment, post, submit, payment, or logout was clicked. No credentials, tokens, cookies, or API keys were requested, printed, or captured.

## 1. Final Classifications

| Item | Severity | Pass 1 claim | Independent classification |
|---|---:|---|---|
| **QA-001** Notification Center empty state / missing rows | P1 | FIXED | **FIXED** (original P1 defect; one new P3 regression logged as REG-001) |
| **QA-002** Media signing HTTP 400 / reels unavailable / retry storm | P2 | PARTIALLY FIXED | **PARTIALLY FIXED** |
| **QA-003** Primary nav “Clubs” scaffolded placeholder | P2 | FIXED | **FIXED** |
| **QA-004** Leftover QA/test content in production | P2 | FIXED (Review Complete, Zero Deletions) | **NOT FIXED** |
| **REG-001** Unread filter chip “6 new” vs shell badge `8` | P3 | New independent finding | **REGRESSION** |

**Counts for the four Pass 1 remediation claims:** **2 FIXED / 1 PARTIALLY FIXED / 1 NOT FIXED / 0 BLOCKED as the overall claim status**, plus **1 new REGRESSION (P3)**.  
**Release readiness:** **Not ready for release sign-off.** QA-001 and QA-003 pass verification. QA-002 still requires an approved backend SQL/storage-policy fix, and QA-004 still requires approved production data cleanup by the data owner. The Pass 2 verification pass is warranted after those actions; the remaining P3 regression is minor but should be tracked.

> `QA-005`..`QA-008` (P3) were explicitly deferred outside Pass 1 P1/P2 scope. They were not re-audited as remediation items and are not included in the counts above.

## 2. QA-001 — Notification Center (P1): **FIXED**

### Verified current behavior

- **Desktop 1440×900, Notifications (All tab):**
  - Rendered **26 `.nc-row`** rows, **6 unread display rows**, **0 blank rows**, chip **`8 new`**, sidebar badge **`8`**, bell badge **`8`**.
  - No **“Quiet so far”**, no **“All caught up”** empty state, no error state. “Mark all read” remains offered because unread notifications exist.
  - **18 row thumbnail images** all completed with `naturalWidth = 512`; **0 broken thumbnails**, **0 video thumbnails**.
- **Persistence after full reload:** Notifications again rendered **26 rows / 6 unread rows / chip `8 new`**.
- **Mobile 390×844 and tablet 768×1024:** same **26 rows / 6 unread display rows / chip `8 new`**; no page-level horizontal overflow (`scrollWidth === clientWidth`).
- **Unread tab:** rendered **6 unread display rows** and chip **`6 new`** at desktop and mobile; see REG-001 for the count inconsistency.
- **Safe filter tabs** (read-only):
  - `Following`: 1 row, 0 unread, chip `All caught up`.
  - `Mentions`: 1 row, 0 unread, chip `All caught up`.
  - `Messages`: 3 rows, chip `1 new`.
  - `Communities`: 8 rows, 0 unread, chip `All caught up`.
  - `Events`: 3 rows, 0 unread, chip `All caught up`.
  - No error state, no false empty state with data, no uncaught JS exception.

### Read-only backend reconciliation

- `notifications` total rows: **38**; in-app-visible unread (`read_at is null`, `inapp_visible = true`): **8**.
- `rpc('list_notifications', { p_filter: 'all', p_limit: 50, p_offset: 0 })`: **36 in-app-visible rows** returned/reconciled.
- `rpc('list_notifications', { p_filter: 'unread', p_limit: 50, p_offset: 0 })`: **8 unread items** returned.
- The UI collapses grouped engagement/chat rows by design:
  - 36 visible items → **26 display rows** (six grouped activity keys account for the reduction).
  - 8 unread items → **6 display rows** (one `post_like` group of 3 + five single unread rows).
- The two unread `chat_message` rows invisible in-app (`inapp_visible = false`) are correctly absent from the UI/list RPC result.

### Duplicate row text check

The 26 display rows contain **22 unique full text strings**. The duplicates are legitimate distinct notifications/entities rather than blank or duplicated rendering:

- Four distinct `chat_reply` records (different chat entity IDs) from `Campus Admin`, all dated Oct 20, correctly share the same title `Campus Admin replied to your message in a community chat`.
- Distinct `post_like` records on different posts from `Campus Admin` on the same local date share `Campus Admin liked your post`.
- Grouped rows intentionally collapse multiple likes/comments/messages on the same post or conversation.

### Read-row navigation and write-safety check

- Clicked one **read** row: `Notif Probe started following you` (Oct 23).
- Navigation opened Profile `@notifprobe1campustest`; the network showed notification reads only (`HEAD /rest/v1/notifications` / read RPCs), **no mark-read/write request**.
- Unread-row click, “Mark all read”, and any mark-one-read interaction were **BLOCKED** from testing because they would mutate production notifications.

### New minor regression found

**REG-001 (P3, REGRESSION): Unread filter shows `6 new` while the shell/sidebar badge and server unread count are `8`.**  
On the Unread tab, the chip counts grouped unread display rows (6) rather than the 8 underlying unread notifications. The All tab reconciles to `8 new` via `serverUnreadCount`, so the original P1 symptom is fixed, but the Unread tab now presents a count inconsistent with the shell badge. Details are in `docs/POST_REMEDIATION_INDEPENDENT_BUGS.md`.

**Independent classification for QA-001: FIXED** (original empty-state/accessibility defect), with REG-001 logged separately as a new P3 regression.

**Evidence:** `01_desktop_1440x900_notifications_all.png`, `02_desktop_1440x900_notifications_unread.png`, `03_desktop_1440x900_notification_read_row_profile.png`, `13_mobile_390x844_notifications_all.png`, `14_mobile_390x844_notifications_unread.png`, `22_tablet_768x1024_notifications_all.png`.

## 3. QA-002 — Media Signing / Discover Reels / Retry Storm (P2): **PARTIALLY FIXED**

### Frontend retry cooldown: verified effective

- Fresh reload at desktop 1440×900 on Home produced exactly **4 `POST /storage/v1/object/sign/media/` requests**, one per unique failing asset:
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp` at ~351 ms
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg` at ~351 ms
  - `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` at ~2549 ms
  - `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` at ~2551 ms
- After waiting an additional 9 seconds, the performance resource count remained **4** (no retry storm).
- Navigating from Home to **Discover** within the 60-second cooldown added **0** signing requests (total stayed **4**), while Discover rendered normally.
- In a long-lived session, after the 60-second cooldown expired, remounting Discover re-fired only one retry per stale asset (2 observed POSTs). This is bounded cooldown retry behavior, not a continuous request storm.
- Browser network observed the four media signing `POST`s as **HTTP 400**; the `OPTIONS` preflight for one asset returned 200.
- No auth/session failure preceded these errors; authenticated REST/RPC calls remained HTTP 200.

### Backend signing still fails

Read-only direct SDK probe `supabase.storage.from('media').createSignedUrl(path, 60)` under the existing session:

| Storage path | `can_view_media_object` RPC | Direct SDK `createSignedUrl` | Browser network |
|---|---:|---|---|
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp` | `200 true` | **503** `StorageApiError`: `The database schema is invalid or incompatible.` (`DatabaseInvalidObjectDefinition`) | `POST …/sign/media/…` **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg` | `200 true` | **503** same error | `POST …/sign/media/…` **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` | `200 true` | **503** same error | `POST …/sign/media/…` **400** |
| `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` | `200 true` | **503** same error | `POST …/sign/media/…` **400** |
| `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` | `200 false` | **503** same error | Not re-requested on fresh Home/Discover; listing media path checked via SDK/Marketplace UI |

> Note: `docs/POST_QA_REMEDIATION_PASS1.md` stated `can_view_media_object` returned `false` for `519a0307-…/1795858313681.mp4`; this independent `@student_b_test` probe returned `200 true` for that path while `createSignedUrl` still failed with 503. The backend signing failure is therefore not limited to the policy-boolean explanation.

### UI/media surface observations

- **Discover desktop 1440×900 and mobile 390×844:** 3 slides.
  - Slide 0 (public reel path `4c2ad7a5-c26c-4120-bf62-73766e3fe4be.mp4`) rendered a `<video>` with `readyState = 4`, loaded poster (`naturalWidth = 402`), and video visual; playback was observed while visible.
  - Slide 1 (`test1 bot — Cute cat found nearby`) → **“This reel is unavailable right now.”** with no `<video>` mounted.
  - Slide 2 (`Campus Admin — Process of campus backend`) → **“This reel is unavailable right now.”** with no `<video>` mounted (poster loaded but fallback shown).
- **Tablet 768×1024 Discover:** 2 `.reel-video-missing` fallbacks, no overflow.
- **Profile 1440×900:** own profile shows initials `SB`; read-only `profiles` query confirms `student_b_test.avatar_url` is `null`, so this fallback is expected from absent avatar data, not a broken image load. No new signing request was made during profile navigation.
- **Marketplace 1440×900:** test listings still visible. Opening `Desk lamp with photo (updated)` shows **“No photo uploaded”** and no `<img>`, although the listing row reports 1 item in `images`; no new sign attempts occurred on the detail view. This is consistent with the unresolved media/policy issue.

### Console / network

- Media signing failures produce repeated `Failed to load resource: the server responded with a status of 400 ()` console entries when a fresh load/reopen triggers signing. No uncaught JavaScript exception was observed.
- The frontend code-side cooldown and graceful unavailable state work as described; the backend signing failure and user-visible unavailable reels/media remain.

**Independent classification for QA-002: PARTIALLY FIXED.** The retry storm is fixed; backend signing still fails (`503` direct / `400` browser) for all tested paths and Discover/media presentation remains degraded. This requires an approved backend SQL/Storage policy inspection and migration; QA cannot remediate it under read-only scope.

**Evidence:** `05_desktop_1440x900_discover_reels_unavailable.png`, `15_desktop_1440x900_discover_reel_playback.png`, `16_desktop_1440x900_discover_reel_unavailable.png`, `17_desktop_1440x900_profile.png`, `18_desktop_1440x900_marketplace_test_listings.png`, `19_desktop_1440x900_marketplace_lamp_detail.png`, `27_mobile_390x844_discover_reel_unavailable.png`, `28_mobile_390x844_marketplace_test_listings.png`.

## 4. QA-003 — Scaffolded “Clubs” Navigation (P2): **FIXED**

### Verified current behavior

- **Desktop 1440×900 sidebar labels:** `Home, Discover, Search, Campus Pulse, Campus Games, Communities, Events, Leaderboard, Opportunities, Marketplace, Advertising, Org Studio, Chats, Notifications 8, Bookmarks, My College, Safety Centre` — **no `Clubs`**.
- **Desktop Communities:** loads the real Communities page (`Create community`, categories, `Campus Test Circle`, `Campus Test Vault`, etc.), with no scaffold or “coming soon” text. Clicking `Campus Test Circle` opens community detail with tabs `Feed / Chat / Resources / Events / Members / About`; browser Back restores Communities.
- **Mobile 390×844:** drawer labels contain no `Clubs`; Communities loads via drawer, `Campus Test Circle` detail opens with all six tabs, Back restores Communities; no page-level horizontal overflow.
- **Tablet 768×1024:** no `Clubs` in navigation; Communities loads, community detail opens with all six tabs, Back restores Communities; page fits without horizontal overflow.
- No reachable scaffolded `SectionPage`/“This screen is scaffolded” placeholder was found on any tested viewport.

**Independent classification for QA-003: FIXED.** The dead `Clubs` entry is hidden/consolidated and the real Communities experience is reachable and functional on desktop, mobile, and tablet.

**Evidence:** `04_desktop_1440x900_communities.png`, `10_mobile_390x844_drawer_no_clubs.png`, `11_mobile_390x844_communities.png`, `12_mobile_390x844_community_detail.png`, `21_tablet_768x1024_communities.png`, `24_desktop_1440x900_community_detail.png`.

## 5. QA-004 — Production Test-Data Cleanup (P2): **NOT FIXED**

The remediation produced `docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md` (a read-only review/proposal) and performed **zero deletions or other production changes**. The production test content is still present and visible. Independent read-only checks on 2026-12-23 confirmed:

- **Profiles:** `profiles` count **17**; test/QA/probe accounts are still present, including `test2`, `audit_rx01`, `campus` (`super_admin`), `notifprobe1campustest`, `qavoice1792516665680`, `rlsprobe1`, `lbprobe1`, `test1`, `test3`, `student_b_test`, plus `harrystyles` / other human-role accounts.
- **Communities (`clubs`):** **4 rows, all unarchived:** `Campus Test Circle` (public), `Campus Test Vault` (private), `Campus Test Ghost` (hidden), `IIT Test Hub` (public).
- **Marketplace listings:** **7 rows** currently returned, including `Admin test gaming mouse`, `Draft bicycle listing`, `Desk lamp with photo (updated)`, plus real-looking seed listings `Ncert physics set free`, `Badminton racket for headphones`, `Looking for engineering maths textbook`, and sold `Casio FX-991ES Plus calculator`.
- **UI visibility:**
  - Home shows the anonymous confession “Polls and confessions QA — no real drama behind this one.” and `Test 3` reel (`Just testing purpose`).
  - Right-rail Popular Communities shows `Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`, `IIT Test Hub`.
  - Search/Explore page shows `Notif Probe`, `Test 3`, `Audit Receiver`, `qa-voice-…`, and the test communities/recommendations.
  - Events → Past shows **`DM 2.0 Acceptance Meetup`** and **`Live-test meetup`** at desktop; the mobile Past tab shows the same two test events.
  - Marketplace shows `Admin test gaming mouse` and `Draft bicycle listing` (and the Desk lamp listing).
  - The separate guest tab shows the guest sign-in shell (`Join CAMPUS — Sign in or create account`) while test fixtures remain visible around it.
- **Review document caveats:** `docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md` is useful as planning guidance and contains safety warnings, but its listing inventory is already out of sync with current production: it lists 4 listings and omits `Draft bicycle listing` (explicitly a QA-004 fixture), `Ncert physics set free`, `Looking for engineering maths textbook`, and `Casio FX-991ES Plus calculator`; it also lists `Admin college notes set`, which was not returned by the current 7-row query. Its `@test1`-based access assumptions and stock inventory should be refreshed before an approved cleanup window.
- **Safety:** no cleanup, archive, delete, storage removal, or account modification was performed by QA either.

**Independent classification for QA-004: NOT FIXED.** A review document is not the expected remediation outcome (production should contain only real content / test fixtures removed or isolated). Data-owner cleanup remains pending and is **BLOCKED from QA execution** by the read-only safety policy.

**Evidence:** `20_desktop_1440x900_home.png`, `04_desktop_1440x900_communities.png`, `18_desktop_1440x900_marketplace_test_listings.png`, `23_desktop_1440x900_events_past_test_events.png`, `29_desktop_1440x900_search_test_fixtures.png`, `25_guest_browser_1112x626_guest_shell_test_content.png`.

## 6. Regression / Cross-Viewport Sweep

| Viewport | Pages exercised read-only | Page-level overflow | Console / network notes |
|---|---|---|---|
| Desktop 1440×900 | Home, Discover, Notifications All/Unread + filters, read-row navigation, Communities/detail, Marketplace/lamp detail, Events/Past, Search, Profile | None (`scrollWidth = clientWidth`) | Media signing 400s; favicon/other 404s; no uncaught app exceptions; harness BFCache WebSocket messages only |
| Mobile 390×844 | Home, drawer/nav, Discover + unavailable slide, Communities/detail, Notifications All/Unread, Marketplace, Events/Past, Profile | None (`scrollWidth = clientWidth`) | No app exceptions; same media fallback; harness BFCache/reload WebSocket messages |
| Tablet 768×1024 | Home, Communities/detail, Notifications, Discover, Marketplace, Events, Profile | None on page (`scrollWidth = clientWidth`; scrollbar-width differences only) | Media signing 400s; 404s; no uncaught app exceptions; harness WebSocket messages |

- **No new regression** was observed in navigation labels, Communities/detail, page overflow, console exception cleanliness, or read-row navigation.
- **REG-001 (P3)** is the only new regression identified: Unread tab chip `6 new` vs shell badge/server 8.
- Existing/deferred P3 items (`QA-005` touch targets, `QA-006` favicon 404, `QA-007` naming/badge text, `QA-008` mobile sub-nav strips) were not reclassified as Pass 1 failures. Favicon 404s were still visible in console/resource evidence, and clipped/sub-nav scrolling behavior was visible incidentally on mobile, consistent with their deferred status.
- **Documentation discrepancy (non-code):** Pass 1 report claims `can_view_media_object` false for `519a0307-…/1795858313681.mp4`; independent probe returned true while signing still returns 503. This does not change the QA-002 classification (still partially fixed), but should be corrected when backend remediation resumes.

## 7. Blocked / Safety-Limited Checks

| Check | Status | Reason |
|---|---|---|
| Click unread notification row / mark one read / mark all read | **BLOCKED** | Would write `read_at` in production notifications |
| Logout and fresh re-login | **BLOCKED** | Credentials unavailable for re-authentication; existing session and separate guest tab used |
| Execute QA-004 production cleanup/archive/delete | **BLOCKED** | Production mutation prohibited for QA; requires approved data-owner cleanup window |
| Payment/checkout/order/refund, staff moderation, native Android push/APK flows | **BLOCKED / OUT OF SCOPE** | Read-only production safety and browser-only scope, consistent with original QA report |

## 8. Evidence Integrity

- Temporary QA viewport harness `docs/POST_REMEDIATION_INDEPENDENT_QA_SCREENSHOTS/_harness.html` was **deleted before delivery**.
- **24 final screenshots** remain under `docs/POST_REMEDIATION_INDEPENDENT_QA_SCREENSHOTS/`.
- QA performed no edits to source, tests, configuration, `.env`, migrations, Edge Functions, storage policies, or production data/accounts. No notification write RPC or HTTP mutation was triggered by QA navigation or read-row click.

## 9. Readiness for Another Pass

- **Ready now for closure without another Pass:** QA-001 (original P1) and QA-003.
- **Requires remediation before re-verification:**
  1. **QA-002 backend owner:** inspect live `storage.objects` `pg_policies` and `can_view_media_object()`/`marketplace_listings` media visibility in an approved migration; fix `DatabaseInvalidObjectDefinition` / HTTP 400 signing failures; verify all five paths resolve or present intended graceful fallback. Re-run a fresh-load signing count and Discover/Marketplace checks in Pass 2.
  2. **QA-004 data owner:** execute an approved, dependency-checked cleanup/archive plan after refreshing the inventory; then re-run read-only production queries and UI spot checks. Do not treat the review document alone as closure.
  3. **REG-001 (P3):** make the Unread filter chip reconcile to the server unread count (`8`) or otherwise label grouped-row semantics consistently with the shell badge.
- **Conclusion:** Pass 1 remediation is **not fully verified**. A further Pass 2 verification is **warranted and required** for QA-002 and QA-004 closure; release sign-off should wait until those are fixed and independently re-checked.
