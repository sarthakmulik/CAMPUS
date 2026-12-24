# Post-Remediation Independent Bug & Regression Report

**Date:** 2026-12-23  
**Audit type:** Independent read-only verification of `docs/POST_QA_REMEDIATION_PASS1.md` against `http://127.0.0.1:5173/` backed by production Supabase `ggjdhqokzdidmucvxrgz`.  
**Account:** existing authorized QA session `@student_b_test` (Student B, member) plus pre-existing guest tab inspection at `http://localhost:5173/`.  
**Safety:** zero production mutations, zero source/config/schema changes, zero logout/re-login, zero payment/account/storage changes, zero mark-read/“Mark all read”/unread-row clicks.

## 1. Defect Status Summary

| ID | Priority | Module | Status | Summary |
|---|---:|---|---|---|
| **QA-001** | P1 | Notification Center | **FIXED** | Empty state / missing notification rows / initial `All caught up` defect no longer reproduces; 26 rows, 6 unread display rows, `8 new` chip and sidebar badge `8`. Minor new issue tracked as REG-001. |
| **QA-002** | P2 | Storage media signing / Discover reels / media presentation | **PARTIALLY FIXED** | Frontend 60-second negative-cache cooldown stops the HTTP 400 retry storm; backend signing still fails (browser 400 / direct SDK 503 `DatabaseInvalidObjectDefinition`) and 2 of 3 Discover reels remain unavailable. |
| **QA-003** | P2 | Primary navigation / Clubs placeholder | **FIXED** | No `Clubs` in desktop, mobile, or tablet navigation; real Communities list/detail works and Back restores list; no scaffold/“coming soon” page reachable. |
| **QA-004** | P2 | Production test data hygiene | **NOT FIXED** | Review document exists, but test communities, profiles, listings, posts/reels, and past events are still present and visible; zero cleanup was performed. Data-owner cleanup is required. |
| **REG-001** | P3 | Notification Center Unread tab | **REGRESSION** | Unread filter chip shows `6 new` while shell/sidebar badge and backend unread count are `8`. |

**Remediation claim totals:** **2 FIXED (QA-001, QA-003)**, **1 PARTIALLY FIXED (QA-002)**, **1 NOT FIXED (QA-004)**, **0 BLOCKED as overall claim status**, **1 new REGRESSION (REG-001, P3)**.  
`QA-005`..`QA-008` remain deferred out of Pass 1 scope and are not reclassified here.

---

## 2. Remaining / Open Findings

### QA-002 (P2, **PARTIALLY FIXED**) — Backend media signing still fails; reels and media surfaces remain degraded

**Still failing**

- Direct authenticated `supabase.storage.from('media').createSignedUrl(path, 60)` for all five tested paths returns **`StorageApiError` status 503** with message **“The database schema is invalid or incompatible.”** (`DatabaseInvalidObjectDefinition`).
- Browser `POST /storage/v1/object/sign/media/…` requests return **HTTP 400**.
- `can_view_media_object` returns `200 true` for four paths and `200 false` for the marketplace image path:

| Path | `can_view_media_object` | Direct SDK sign | Browser sign |
|---|---:|---|---|
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897165972.webp` | `true` | **503** | **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1795897083702.jpg` | `true` | **503** | **400** |
| `d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` | `true` | **503** | **400** |
| `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` | `true` | **503** | **400** |
| `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` | `false` | **503** | Not re-requested on fresh Home/Discover; Marketplace detail still shows “No photo uploaded” |

**Verified fixed portion**

- Fresh desktop Home reload: exactly **4** signing `POST`s (one each for the two `d41591cc` images, `d41591cc` mp4, and `519a0307` mp4), all at ~351–2551 ms; total remained **4** after an additional 9 seconds.
- Navigating to Discover within the 60-second cooldown added **0** signing requests (total remained **4**).
- After cooldown expiry in a long-lived session, only one retry per stale asset was observed on remount, consistent with bounded cooldown behavior rather than a storm.

**User-visible impact**

- Desktop 1440×900 and mobile 390×844 Discover: 3 slides; slide 0 public reel mounts `<video>` (`readyState = 4`, loaded poster 402 px); slides 1 (`test1 bot — Cute cat found nearby`) and 2 (`Campus Admin — Process of campus backend`) both display **“This reel is unavailable right now.”** with no `<video>`.
- Tablet Discover shows 2 `.reel-video-missing` fallbacks.
- Marketplace `Desk lamp with photo (updated)` has `images` length 1 in the listing row, yet detail displays **“No photo uploaded”** and no `<img>`.
- Own Profile shows initials `SB`; `student_b_test.avatar_url` is `null`, so that fallback is expected from missing avatar data rather than a failed image request.
- No uncaught JavaScript exception observed; browser console records HTTP 400 resource failures when signing is attempted.

**Remediation needed (backend owner, approved migration only)**

1. Inspect live `storage.objects` policies (`pg_policies`) and authenticated signing RPC/policy definitions to eliminate `DatabaseInvalidObjectDefinition`.
2. Extend `can_view_media_object()`/equivalent for active `marketplace_listings.images` (or otherwise repair the intended policy) so the listing image path is authorized and signable.
3. Re-run direct read-only signing probes for all five paths and confirm UI Discover/Marketplace behavior after deployment.

**Note on remediation report accuracy:** Pass 1 stated `can_view_media_object` returned `false` for `519a0307-…/1795858313681.mp4`; the independent `@student_b_test` probe returned **`200 true`** while signing still returned **503**. This should be reconciled during backend inspection.

**Screenshots:** `05_desktop_1440x900_discover_reels_unavailable.png`, `15_desktop_1440x900_discover_reel_playback.png`, `16_desktop_1440x900_discover_reel_unavailable.png`, `17_desktop_1440x900_profile.png`, `18_desktop_1440x900_marketplace_test_listings.png`, `19_desktop_1440x900_marketplace_lamp_detail.png`, `27_mobile_390x844_discover_reel_unavailable.png`, `28_mobile_390x844_marketplace_test_listings.png`.

---

### QA-004 (P2, **NOT FIXED**) — Leftover production QA/test data is still present and visible

**Expected:** production contains only real user/business content; internal QA/test fixtures are removed or isolated to staging before launch.  
**Actual:** the Pass 1 response was a read-only review document (`docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md`) with zero deletions/archives/changes. Current production still contains and displays test artifacts.

**Current read-only inventory confirmed**

- **Profiles:** 17 rows; still includes QA/probe/test accounts such as `test2`, `audit_rx01`, `notifprobe1campustest`, `qavoice1792516665680`, `rlsprobe1`, `lbprobe1`, `test1`, `test3`, `student_b_test`, `campus` (`super_admin`), and other seed/human accounts.
- **Communities (`clubs`):** 4 unarchived rows: `Campus Test Circle` (public), `Campus Test Vault` (private), `Campus Test Ghost` (hidden), `IIT Test Hub` (public).
- **Marketplace listings:** 7 returned rows: `Ncert physics set free`, `Badminton racket for headphones`, `Looking for engineering maths textbook`, `Casio FX-991ES Plus calculator` (sold), `Desk lamp with photo (updated)`, `Admin test gaming mouse`, `Draft bicycle listing`.
- **Visible UI surfaces:**
  - Home: anonymous “Polls and confessions QA — no real drama behind this one.”; `Test 3` reel “Just testing purpose”.
  - Search/Explore: `Notif Probe`, `Test 3`, `Audit Receiver`, `qa-voice-…`; test community recommendations.
  - Events → Past (desktop and mobile): `DM 2.0 Acceptance Meetup`, `Live-test meetup`.
  - Marketplace: `Admin test gaming mouse`, `Draft bicycle listing`, and other fixture listings.
  - Right rail / Communities / guest shell: test communities and QA suggested accounts remain visible.
- **Review document gaps:** the cleanup review lists 4 marketplace listings and omits `Draft bicycle listing` (explicitly called out in original QA-004), `Ncert physics set free`, `Looking for engineering maths textbook`, and `Casio FX-991ES Plus calculator`; it lists `Admin college notes set`, which was not returned by current production query. The inventory needs refresh before any approved cleanup window.

**Impact:** internal QA language and test identities remain visible to members and guests, directly contradicting the QA-004 expected production state.

**Remediation needed:** data owner performs an approved, dependency-checked cleanup/archive plan in a maintenance window; QA must not and did not mutate production data.

**Screenshots:** `20_desktop_1440x900_home.png`, `04_desktop_1440x900_communities.png`, `18_desktop_1440x900_marketplace_test_listings.png`, `23_desktop_1440x900_events_past_test_events.png`, `29_desktop_1440x900_search_test_fixtures.png`, `25_guest_browser_1112x626_guest_shell_test_content.png`.

---

### REG-001 (P3, **REGRESSION**) — Unread filter chip shows `6 new` while shell/sidebar badge and server unread count are `8`

**Introduced by:** Pass 1 Notification Center reconciliation/grouping behavior (`computeNotificationUnreadChipCount` only substitutes the server unread count for the `all` filter; the `unread` filter returns the local grouped unread-row count).

**Steps to reproduce (read-only)**

1. Sign in as Student B with existing 8 unread in-app-visible notifications.
2. Open **Notifications**. Observe All tab: chip **`8 new`**, sidebar/bell badge **`8`**; 6 unread display rows collapsed from 8 source unread items.
3. Click the **Unread** tab.
4. Observe chip **`6 new`** and 6 rows, while the shell/sidebar badge still shows **`8`**.

**Expected:** unread count shown in the Notification Center remains consistent with the shell badge and the 8 underlying unread notifications (or clearly explains grouped count).  
**Actual:** Unread tab shows **`6 new`**; All tab and shell badge show **`8`**; `rpc('list_notifications','unread')` returns **8 items** (one `post_like` group of 3 + five singles → 6 display rows).

**Evidence**

- Desktop 1440×900 and mobile 390×844: All tab `8 new`, rows 26, unread display rows 6; Unread tab `6 new`, rows 6.
- Backend read-only RPC: unread = 8 items; grouped display rows = 6.
- Screenshots: `01_desktop_1440x900_notifications_all.png`, `02_desktop_1440x900_notifications_unread.png`, `13_mobile_390x844_notifications_all.png`, `14_mobile_390x844_notifications_unread.png`.

**Impact:** Minor P3 trust/consistency regression; notifications remain viewable and readable, and no write/data loss is involved. No unread-row clicks were made.

**Suggested follow-up:** pass the server unread count into the chip calculation for the `unread` filter as well (or label grouped-row counts explicitly) so `6 new` vs `8` cannot diverge from the shell badge.

---

## 3. Verified-Fixed Items (Independent Evidence)

### QA-001 (P1, **FIXED**) — Notification Center no longer shows empty state while notifications exist

- Desktop, mobile, and tablet All tab: **26 `.nc-row`**, **6 unread display rows**, **0 blank rows**, chip **`8 new`**, sidebar badge **`8`**; no “Quiet so far” or “All caught up” empty state; no error state.
- Backend reconciliation: 38 notification rows total, 8 in-app-visible unread; `list_notifications('all', 50, 0)` = 36 items; `list_notifications('unread', 50, 0)` = 8 items; UI grouping yields 26 all rows / 6 unread rows by design.
- 18 thumbnail images loaded (`naturalWidth = 512`), 0 broken, 0 video thumbs.
- Safe filters (`Following`, `Mentions`, `Messages`, `Communities`, `Events`) render rows/empty-unread chips without error.
- Read-row click (`Notif Probe started following you`) opened `@notifprobe1campustest` Profile with **no notification write request**.
- Duplicate-looking row strings (`Campus Admin replied to your message in a community chat` ×4; `Campus Admin liked your post` ×2) correspond to distinct chat entity IDs / post like records, not duplicated or blank rows.
- The only new inconsistency is REG-001 (Unread tab chip 6 vs badge 8).

### QA-003 (P2, **FIXED**) — Clubs placeholder removed/consolidated into Communities

- No `Clubs` label in desktop sidebar, mobile drawer, or tablet navigation.
- Real Communities page loads on all three viewports; `Campus Test Circle` detail opens with `Feed / Chat / Resources / Events / Members / About`; browser Back restores Communities.
- No “This screen is scaffolded / Coming soon” placeholder or scaffold toast reached; no horizontal page overflow.
- Screenshots: `04_desktop_1440x900_communities.png`, `10_mobile_390x844_drawer_no_clubs.png`, `11_mobile_390x844_communities.png`, `12_mobile_390x844_community_detail.png`, `21_tablet_768x1024_communities.png`, `24_desktop_1440x900_community_detail.png`.

---

## 4. Blocked / Safety-Limited Checks

| Item | Status | Reason |
|---|---|---|
| Unread notification row click / mark-one-read / “Mark all read” | **BLOCKED** | Would mutate `notifications.read_at` in production |
| Logout + fresh login | **BLOCKED** | Credentials unavailable to re-authenticate; existing session and separate guest tab used |
| QA-004 cleanup/archive/delete execution | **BLOCKED** | Production mutation forbidden for QA; requires approved data-owner change window |
| Payment/checkout/refund/order, staff moderation, native Android flows | **BLOCKED / OUT OF SCOPE** | Production safety and browser-only scope, consistent with original QA report |

## 5. Final QA-002 / QA-004 Decision Notes

- **Does QA-002 backend signing still fail?** **Yes.** Authenticated browser signing POSTs return HTTP 400; direct `createSignedUrl` returns `StorageApiError` **503** “The database schema is invalid or incompatible.” for all five paths; Discover still shows two unavailable reels; listing image remains unrendered.
- **Is QA-003 nav fixed?** **Yes.** No `Clubs` in any tested viewport; Communities/detail work normally.
- **Was QA-004 review-only with zero mutations?** **Yes.** A cleanup review exists, but **no production cleanup occurred** and visible test fixtures remain; classification is **NOT FIXED**, not fixed-by-review.
- **Any new regressions?** **Yes, one P3:** REG-001 unread tab chip `6 new` vs shell/server `8`.
- **Readiness:** ready to close QA-001/QA-003; **not ready for release sign-off**. Another verification pass is required after approved backend signing/policy remediation and data-owner cleanup; REG-001 should be fixed in the same cycle.

**Evidence integrity:** `docs/POST_REMEDIATION_INDEPENDENT_QA_SCREENSHOTS/_harness.html` was deleted before delivery; 24 final screenshots remain. QA made no source, test, config, migration, storage, account, or production data changes.
