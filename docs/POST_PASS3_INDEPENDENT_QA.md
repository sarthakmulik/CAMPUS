# Post-QA Remediation Pass 3 — Independent QA Report (`REG-002`)

**Date:** 2026-12-23  
**Frontend under test:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend:** live production Supabase `ggjdhqokzdidmucvxrgz` (not staging)  
**QA identity:** existing authorized QA member session **Student B** (`@student_b_test`, IIT Bombay, moderator of `Campus Test Circle`)  
**Scope:** independent live-browser verification of Pass 3 remediation in `docs/POST_QA_REMEDIATION_PASS3.md` for **REG-002**, plus preservation checks for **REG-001**, **QA-001**, **QA-002** frontend cooldown, **QA-003**, viewport/layout behavior, and new regressions.  
**QA safety:** QA-only, read-only against production. No source, test, configuration, `.env`, SQL/migration, RLS/Storage policy, Edge Function, account/role, secret, deployment, or production data/object mutation was performed. No unread row, mark-read, mark-all-read, follow, like, comment, post, listing, community, event, payment, refund, archive, delete, cleanup, logout, or re-login action was triggered. No credentials, cookies, tokens, or API keys were requested, printed, or captured.

## 1. Final Classifications

| Item | Severity | Pass 3 expected change | Independent classification | Summary |
|---|---:|---|---|---|
| **REG-002** | P1 | Fix Notification Center infinite refetch/loading loop | **FIXED** | Real-browser 10s observations on All and Unread are stable on desktop, mobile, and tablet: 0 RPC and 0 HEAD inside the All/Unread 10s windows, 0 skeleton return time, 0 state transitions after load, 0 pending requests, stable rows/chip/badge. |
| **REG-001** | P3 | Unread tab chip reconciles to server/shell unread count | **FIXED** | Preserved: Unread shows 6 grouped rows with chip `8 new`; All shows 26 rows / 6 unread display rows with chip `8 new`; unread badge/dot stays consistent on every viewport. |
| **QA-001** | P1 | Original false-empty / missing-row defect remains fixed | **FIXED** (original defect) | Preserved: no false `Quiet so far`/empty state, 0 blank rows, 26 All rows from 36 unique source records, 6 Unread rows from 8 unique unread records, 0 broken avatar images. Thumbnail caveat unchanged: current data has 0 non-empty `metadata.thumb` values, so `<SignedImage>` thumbnails remain unexercised by data. |
| **QA-002** | P2 | Keep frontend signing cooldown; diagnose backend | **PARTIALLY FIXED** | Frontend cooldown preserved: exactly 4 signing POSTs on each fresh reload and 4 at session end (~51–54s), 0 new signing requests during notification/Communities navigation. Browser signing still returns HTTP 400; Pass 2 backend proof (`503` SDK / `42P17` RLS recursion) remains unresolved and unchanged. |
| **QA-003** | P2 | Scaffolded `Clubs` navigation stays removed | **FIXED** | Preserved: no `Clubs` nav item on desktop/mobile/tablet; Communities list, six-tab community detail, and `Back to communities` all work. |
| **QA-004** | P2 | Carried from Pass 2; outside Pass 3 scope | **NOT FIXED** | Unchanged: production QA fixtures remain live; cleanup remains **BLOCKED** from QA execution (owner approval / read-only safety). |

**Open counts after Pass 3:** P0 = 0, **P1 = 0 open** (`REG-002` resolved), P2 = 2 (`QA-002`, `QA-004`), P3 = 0. No new regression was found in Pass 3.

**Pass 3 scope verdict:** the `REG-002` fix is independently **verified FIXED** in the live UI on all three viewports.  
**Overall release verdict: NO-GO.** The earlier P1 release blocker is cleared, but the carried P2 release conditions remain open: **QA-002 backend media signing** (approved migration and re-verification) and **QA-004 production QA-data cleanup** (owner-approved execution). The notification experience itself is usable and stable.

---

## 2. Method and Evidence Integrity

- **Real browser UI:** verification used the live local app at `http://127.0.0.1:5173/` in the existing logged-in Student B browser session through OpenCode browser automation — not source inspection alone.
- **Exact viewports:** same-origin temporary viewport harness sized the app frame to **Desktop 1440×900**, **Mobile 390×844**, and **Tablet 768×1024**. The temporary harness file `docs/POST_PASS3_INDEPENDENT_QA_SCREENSHOTS/_harness.html` was deleted after capture; only final PNG evidence remains.
- **Raw screenshots:** each was cropped/scaled from the real browser capture to exact CSS viewport dimensions and verified at 1440×900, 390×844, or 768×1024.
- **Sanitized telemetry:** a non-invasive `frameWin.fetch` wrapper recorded only method, path, timestamp, phase, HTTP status, completion/pending state, and aggregate `list_notifications` response metadata (item count, unique IDs, group-key count, presence of `metadata.thumb`, `metadata` key counts). No request/response content, credentials, cookies, tokens, headers, or authorization data was captured or printed.
- **Continuous DOM sampling:** 50ms polling for 10.1s (All, Unread, and return-to-All) recorded row count, skeleton count, unread display rows, chip, badge/bell, active filter, transitions, and skeleton-return time.
- **Safety boundary:** no unread row, mark-read, mark-all-read, or write action was clicked. All UI interactions were navigation, filter-tab, refresh, and Back only.

---

## 3. REG-002 — Notification Center Loop: **FIXED**

### 3.1 Initial load and 10s stability per viewport

| Viewport | Phase | Click → first page shell | Click → stable rows | Initial RPC | Initial HEAD | 10s sample duration / samples | Rows visible during sample | Skeleton visible during sample | Skeleton after loaded | DOM state transitions in sample | RPC / HEAD inside sample | Pending at end | Final rows |
|---|---|---:|---:|---:|---:|---|---:|---:|---|---:|---|---:|---|
| **Desktop 1440×900** | All | 52 ms | **272 ms** | 2 POST (200) | 0 | 10,115 ms / 165 | 10,114 ms | 0 ms | false | 0 | **0 / 0** | 0 | 26 rows, 6 unread |
| Desktop 1440×900 | Unread | 54 ms | **218 ms** | 1 POST (200) | 0 | 10,104 ms / 162 | 10,103 ms | 0 ms | false | 0 | **0 / 0** | 0 | 6 rows, 6 unread |
| Desktop 1440×900 | Return to All | 52 ms | **165 ms** | 2 POST (200) | 0 | 10,110 ms / 163 | 10,109 ms | 0 ms | false | 0 | **0 / 1** † | 0 | 26 rows, 6 unread |
| **Mobile 390×844** | All | 55 ms | **272 ms** | 2 POST (200) | 0 | 10,116 ms / 166 | 10,115 ms | 0 ms | false | 0 | **0 / 0** | 0 | 26 rows, 6 unread |
| Mobile 390×844 | Unread | 53 ms | **208 ms** | 1 POST (200) | 0 | 10,105 ms / 162 | 10,104 ms | 0 ms | false | 0 | **0 / 0** | 0 | 6 rows, 6 unread |
| Mobile 390×844 | Return to All | 55 ms | **210 ms** | 2 POST (200) | 0 | 10,101 ms / 163 | 10,100 ms | 0 ms | false | 0 | **0 / 1** † | 0 | 26 rows, 6 unread |
| **Tablet 768×1024** | All | 52 ms | **269 ms** | 2 POST (200) | 0 | 10,103 ms / 165 | 10,102 ms | 0 ms | false | 0 | **0 / 0** | 0 | 26 rows, 6 unread |
| Tablet 768×1024 | Unread | 59 ms | **275 ms** | 1 POST (200) | 0 | 10,103 ms / 162 | 10,102 ms | 0 ms | false | 0 | **0 / 0** | 0 | 6 rows, 6 unread |
| Tablet 768×1024 | Return to All | 61 ms | **176 ms** | 2 POST (200) | 0 | 3,015 ms / 49 | 3,014 ms | 0 ms | false | 0 | **0 / 1** † | 0 | 26 rows, 6 unread |

† The single HEAD is the app shell's intentional **30-second unread-badge timer** (`HEAD /rest/v1/notifications`, HTTP 200) firing at page age **30.25s / 30.20s / 30.27s** respectively. It occurred once per session, did not change the badge count (`8` stayed `8`), did not trigger an RPC, and produced no skeleton/row transition. It is not a defect loop.

Additional live checks per viewport:

| Check | Desktop 1440×900 | Mobile 390×844 | Tablet 768×1024 |
|---|---|---|---|
| All rendered after 10s (rows / unread display rows / chip / badge) | 26 / 6 / `8 new` / sidebar `8`, bell `8` | 26 / 6 / `8 new` / bell dot active | 26 / 6 / `8 new` / bell `8` |
| Unread rendered after 10s (rows / unread display rows / chip) | 6 / 6 / `8 new` | 6 / 6 / `8 new` | 6 / 6 / `8 new` |
| Rapid safe filter sequence Unread → Messages → Unread | 3 RPC (200), settles in 598 ms, 1s sample 0 transitions / 0 RPC | 3 RPC (200), settles in 270 ms, 1s sample 0 transitions / 0 RPC | 3 RPC (200), settles in 215 ms, 1s sample 0 transitions / 0 RPC |
| Navigate away Home, then return to Notifications | Home shows no Notification Center; reopen: 220 ms to rows, 2 RPC, 10.1s sample 0 RPC/0 HEAD/0 transitions | Same flow via drawer: Home clean; reopen 161 ms, 2 RPC, 10.1s sample 0 RPC/0 HEAD/0 transitions | Same flow via rail: Home clean; reopen 159 ms, 2 RPC, 10.1s sample 0 RPC/0 HEAD/0 transitions |
| Uncaught JS exceptions / rejected fetches | 0 / 0 | 0 / 0 | 0 / 0 |
| Pending notification requests at end | 0 | 0 | 0 |

### 3.2 Exact notification network ledger (all three viewports matched)

Calls below are from the sanitized fetch wrapper; every call completed with HTTP 200 unless noted. All three viewports produced the same call pattern.

| Phase / user action | `POST /rest/v1/rpc/list_notifications` | `HEAD /rest/v1/notifications` | Notes |
|---|---:|---:|---|
| Fresh reload baseline (Home) | 0 | 1 | Initial shell unread count; HTTP 200 |
| Open Notifications → **All** initial | 2 | 0 | By design: primary `all` query + `unread` companion query. Response bodies: 36 All items and 8 Unread items; distinct requests, not a duplicate loop. |
| Open **All** → 10.1s observation | 0 | 0 | Stable; no requests at all inside the window |
| Switch **All → Unread** initial | 1 | 0 | Primary `unread` query; 8 items |
| **Unread** → 10.1s observation | 0 | 0 | Stable; no requests at all inside the window |
| Switch **Unread → All** return | 2 | 0 | Primary `all` + `unread` companion again; 36 + 8 items |
| Return-to-All observation window | 0 | 1 † | 30s shell badge timer (desktop, mobile; tablet 3s window) |
| Rapid Unread → Messages → Unread | 3 | 0 | One RPC per distinct filter; Messages body 7 items; final Unread 8 items |
| Navigate Home / Communities list, detail, Back | 0 | 0 | Notification Center unmounted; no notification traffic |
| Reopen Notifications | 2 | 0 | Fresh mount All primary + unread companion; 36 + 8 items |
| Reopen 10.1s observation | 0 | 0 | Stable |
| **Session total after wrapper install** | **10 RPC** | **1 periodic HEAD** | Plus 1 baseline HEAD before wrapper = **12 notification requests in ~51–54s**, all intentional/user-action or 30s timer |

**Comparison to Pass 2 regression baseline:** Pass 2 produced **28 RPC + 12 HEAD in 5 seconds** with pending requests and stuck skeleton. Pass 3 produced **0 RPC + 0 HEAD in each All/Unread 10.1s window**, **0 pending**, and only **10 RPC + 1 periodic HEAD** across the entire ~51–54s multi-action session.

### 3.3 Response-body / duplicate audit

- `list_notifications` response bodies were captured only as aggregate counts. Unique-ID instrumentation ran on the mobile session; desktop aggregate body counts matched (36 All / 8 Unread items) and all three viewports shared the same account/data:
  - **All** query: **36 items**, **36 unique IDs**, 0 missing IDs, 11 unique grouping keys.
  - **Unread** companion / Unread tab: **8 items**, **8 unique IDs**, 0 missing IDs, 6 unique grouping keys.
  - **Messages** rapid-switch filter: **7 items**, 7 unique IDs, 3 unique grouping keys.
- Every notification RPC returned HTTP **200**.
- The two initial All RPCs are confirmed distinct data sets (36-row All page and 8-row Unread companion), matching `fetchPage` design rather than duplicate requests from parent re-renders.
- No same-filter duplicate request burst was observed; no request remained pending.

**Classification: `FIXED`.** The loop, skeleton flicker, pending accumulation, and rerender-triggered duplicate fetches are gone. All and Unread are usable and stable on desktop, mobile, and tablet.

---

## 4. Preservation Checks

### 4.1 REG-001 — Unread chip / badge reconciliation: **FIXED** (preserved)

| Viewport | All tab rendered | Unread tab rendered | Shell unread indicator | Stability |
|---|---|---|---|---|
| Desktop 1440×900 | 26 rows, 6 unread display rows, chip `8 new` | 6 grouped unread rows, chip `8 new` | Sidebar badge `8`, header bell `8` | Unchanged through 10s samples |
| Mobile 390×844 | 26 rows, 6 unread display rows, chip `8 new` | 6 grouped unread rows, chip `8 new` | Header bell unread dot active | Unchanged through 10s samples |
| Tablet 768×1024 | 26 rows, 6 unread display rows, chip `8 new` | 6 grouped unread rows, chip `8 new` | Header bell `8` | Unchanged through 10s samples |

- Raw unread source records = **8**, matching the `8 new` chip and unread badge/dot; rendered Unread rows = **6** because of intentional grouping.
- Grouping hints visible: `2 messages from Campus Admin` with **`+1`**, `4 messages from Notif Probe` with **`+3`**, `Notif Probe and others liked your comment` with **`+1`**, and `Notif Probe and others commented on your post` with **`+2`**.
- No `6 new`, `0 new`, or false `All caught up` was observed while unread records existed; chip stayed `8 new` on All and Unread through all samples.

### 4.2 QA-001 — Original false-empty / row-integrity defect: **FIXED** (original defect preserved)

- **No false empty state:** `Quiet so far` / false empty-state text was not present on any viewport while unread records existed (`bodyHasFalseEmpty: false` in All and Unread on desktop/mobile/tablet).
- **No blank rows:** 0 blank rows across 26 All rows and 6 Unread rows on all viewports.
- **No duplicate rendering:** raw responses contained 36 unique All IDs (36 items) and 8 unique Unread IDs (8 items), 0 missing IDs (unique-ID audit run on mobile; desktop aggregate counts matched and all viewports share the same data). Repeated visible titles correspond to distinct source records/grouping keys:
  - two distinct `Campus Admin liked your post / Oct 26` rows (separate `post_like` group keys, hence different post/entity IDs; each unread);
  - four `Campus Admin replied to your message in a community chat / Oct 20` rows (`chat_reply` is intentionally not grouped by conversation; only `chat_message` is).
- **Avatars/images:** All rendered 18 `<img>` elements (all complete, natural width 512, 0 broken); Unread rendered 5 images (all loaded, 0 broken).
- **Thumbnail caveat (data-limited, no regression):** across every `list_notifications` response, `metadata.thumb` key was present on 15/36 All items and 7/8 Unread items, but **all values were null/empty** (`thumbTruthy = 0`). Consequently rendered rows contain **0 `.nc-row-thumb` elements** and **0 loaded/broken thumbnails**. The `<SignedImage>` notification thumbnail path remains unexercised until thumb-bearing notification data exists; avatars/initials render correctly as fallback.

### 4.3 QA-002 — Media signing cooldown and backend state: **PARTIALLY FIXED**

| Viewport | Fresh reload signing POSTs | End-of-session signing POSTs | New signing requests during Notifications / Communities | Browser result |
|---|---:|---:|---:|---|
| Desktop 1440×900 | 4 | **4** (session age ~53.7s) | **0** | All 4 baseline requests returned HTTP 400 |
| Mobile 390×844 | 4 | **4** (session age ~54.0s) | **0** | All 4 baseline requests returned HTTP 400 |
| Tablet 768×1024 | 4 | **4** (session age ~50.9s) | **0** | All 4 baseline requests returned HTTP 400 |

- The paths were the same four private media paths as Pass 2 (`.../1795897165972.webp`, `.../1795897083702.jpg`, `.../1793187795698.mp4`, `.../1795858313681.mp4`).
- Count stayed `4 → 4` through opening Notifications, 10s All/Unread observations, filter switching, Home/Communities navigation, and Notifications return — no retry storm inside the 60s cooldown.
- Browser console recorded `Failed to load resource: ... 400` for the 4 signing requests. No uncaught JavaScript exception occurred.
- **Backend remains unresolved:** Pass 3 did not apply any backend/SQL/Storage policy change (QA read-only boundary). The browser-observed signing failure is consistent with the Pass 2 direct probe proof: `createSignedUrl` returned `StorageApiError` **503** (`The database schema is invalid or incompatible`) and read-only ATS/storage probes exposed `42P17` policy recursion, documented in `docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md`. Direct SDK/SQL probes were not repeated in Pass 3; backend fix still requires an approved additive migration and re-verification.

### 4.4 QA-003 — `Clubs` navigation removal / Communities flow: **FIXED** (preserved)

- **No `Clubs` navigation item** on desktop sidebar, mobile drawer, or tablet rail; `Communities` entry present.
- **Communities list:** rendered real list including `Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`, and `Create community` on desktop, mobile, and tablet.
- **Community detail:** opening `Campus Test Circle` loaded the real detail view with all six tabs (`Feed`, `Chat`, `Resources`, `Events`, `Members`, `About`).
- **Back:** `Back to communities` button (`aria-label="Back to communities"`) returned to the Communities list on desktop, mobile, and tablet.
- No horizontal overflow on any tested view:
  - Desktop: `scrollWidth = clientWidth = 1425`
  - Mobile: `scrollWidth = clientWidth = 390`
  - Tablet list: `753 = 753`; tablet community detail: `768 = 768` (no overflow)

### 4.5 Console / JavaScript health

- **0 uncaught JavaScript exceptions** and **0 unhandled promise rejections** captured on desktop, mobile, and tablet.
- Console error-level entries consisted only of resource failures already explained:
  - 4 × HTTP 400 signing POST resource errors (QA-002 backend,
 known);
  - 1 × `/favicon.ico` HTTP 404 (minor static asset noise).
- Desktop console additionally contained 2 Vite dev-server informational notices (`[vite] server connection lost. Polling for restart...`); these are not application exceptions and did not affect request/content verification.
- No notification RPC error (all HTTP 200) and no failed `HEAD /rest/v1/notifications` (HTTP 200).

---

## 5. Screenshot Evidence

All PNGs are under `docs/POST_PASS3_INDEPENDENT_QA_SCREENSHOTS/` and were verified at exact viewport dimensions.

| File | Content | Dimensions |
|---|---|---|
| `01_desktop_1440x900_notifications_all_loaded.png` | Desktop — Notifications **All** after initial load (26 rows, `8 new`, sidebar badge `8`) | 1440×900 |
| `02_desktop_1440x900_notifications_all_after_10s.png` | Desktop — All after 10s continuous observation (unchanged, no skeleton) | 1440×900 |
| `03_desktop_1440x900_notifications_unread_loaded.png` | Desktop — Notifications **Unread** after load (6 rows, `8 new`) | 1440×900 |
| `04_desktop_1440x900_notifications_unread_after_10s.png` | Desktop — Unread after 10s (byte-identical to 03) | 1440×900 |
| `05_mobile_390x844_notifications_all_loaded.png` | Mobile — All after load | 390×844 |
| `06_mobile_390x844_notifications_all_after_10s.png` | Mobile — All after 10s (byte-identical to 05) | 390×844 |
| `07_mobile_390x844_notifications_unread_loaded.png` | Mobile — Unread after load | 390×844 |
| `08_mobile_390x844_notifications_unread_after_10s.png` | Mobile — Unread after 10s (byte-identical to 07) | 390×844 |
| `09_tablet_768x1024_notifications_all_loaded.png` | Tablet — All after load | 768×1024 |
| `10_tablet_768x1024_notifications_all_after_10s.png` | Tablet — All after 10s | 768×1024 |
| `11_tablet_768x1024_notifications_unread_loaded.png` | Tablet — Unread after load | 768×1024 |
| `12_tablet_768x1024_notifications_unread_after_10s.png` | Tablet — Unread after 10s (byte-identical to 11) | 768×1024 |
| `13_tablet_768x1024_communities_list.png` | Tablet — Communities list preservation check (QA-003) | 768×1024 |
| `14_tablet_768x1024_communities_detail.png` | Tablet — Campus Test Circle detail preservation check (QA-003) | 768×1024 |

---

## 6. Viewport Summary

| Viewport | REG-002 result | 10s All/Unread stability | Key network evidence | Layout / errors |
|---|---|---|---|---|
| **Desktop 1440×900** | **FIXED** | All 10,115ms & Unread 10,104ms: 0 skeleton time, 0 transitions; return-to-All 10,110ms: 0 transitions | 2 RPC All init, 1 RPC Unread, 2 RPC All return, 3 RPC rapid, 2 RPC reopen = 10 RPC (200); 1 periodic HEAD (200); 0 pending | No horizontal overflow (`1425 = 1425`); 0 uncaught JS exceptions; 4 signing 400 + favicon 404 resource errors; 2 Vite info notices |
| **Mobile 390×844** | **FIXED** | All 10,116ms & Unread 10,105ms: 0 skeleton time, 0 transitions; return-to-All 10,101ms: 0 transitions | Same 10 RPC (200) breakdown; 1 periodic HEAD (200); 0 pending | No horizontal overflow (`390 = 390`); 0 uncaught JS exceptions; 4 signing 400 + favicon 404 resource errors |
| **Tablet 768×1024** | **FIXED** | All 10,103ms & Unread 10,103ms: 0 skeleton time, 0 transitions; return-to-All 3,015ms: 0 transitions; reopen 10,110ms: 0 transitions | Same 10 RPC (200) breakdown; 1 periodic HEAD (200); 0 pending | No horizontal overflow (`753 = 753`, detail `768 = 768`); 0 uncaught JS exceptions; 4 signing 400 + favicon 404 resource errors |

---

## 7. Blocked / Not Performed (Safety Limits)

- Marking one/all notifications read, clicking unread rows, or any unread-count write: **BLOCKED** (production data mutation).
- Logout / re-login with new credentials: **BLOCKED** (existing session only; credentials not collected).
- QA-004 cleanup, archive, delete, or storage object cleanup: **BLOCKED** (owner approval and read-only QA policy).
- Applying QA-002 backend SQL/RLS/storage migration: **BLOCKED / OUT OF SCOPE** (QA-only, no backend edits).
- Payments/refunds/orders, staff moderation, account/role changes, native Android, and production deployment: **BLOCKED / OUT OF SCOPE**.
- True thumbnail signing/render path for notifications: **NOT EXERCISED BY DATA** (all current notification `metadata.thumb` values are null/empty).

---

## 8. Release Recommendation

**NO-GO overall**, with the Pass 3 `REG-002` remediation independently cleared:

1. **Pass 3 — REG-002 (`P1`): FIXED — verified in live browser.** All/Unread remain stable for 10s on desktop/mobile/tablet with no loop, no skeleton flicker, no pending accumulation, and correct `8 new` chip/badge counts. Preserve this behavior in any follow-up change.
2. **Before release — QA-002 (`P2`) backend:** deploy an approved additive SQL/Storage policy fix (after staging verification) to resolve the `503` signing failure / `42P17` RLS recursion and restore media signing; then re-verify authenticated signing `200` while confirming the frontend 60s cooldown remains (`4 → 4`, no retry storm).
3. **Before release — QA-004 (`P2`) cleanup:** obtain data-owner approval and execute the reviewed production QA-fixture cleanup plan; QA execution remains blocked.
4. **Post-fix regression check:** when thumb-bearing notification data exists, verify `<SignedImage>` notification thumbnails render with no blank rows while keeping the stable 26 All / 6 Unread rows and chip/badge `8` behavior.
