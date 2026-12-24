# Post-QA Remediation Pass 3 — Independent Bug / Regression Report

**Date:** 2026-12-23  
**Frontend under test:** `http://127.0.0.1:5173/` (local Vite dev server)  
**Backend:** live production Supabase `ggjdhqokzdidmucvxrgz` (not staging)  
**QA account:** existing authorized Student B (`@student_b_test`, IIT Bombay, moderator of `Campus Test Circle`)  
**Scope:** independent verification of `docs/POST_QA_REMEDIATION_PASS3.md`; real-browser Pass 3 retest of `REG-002` plus preservation checks for `REG-001`, `QA-001`, `QA-002`, `QA-003`, and cross-viewport regressions.  
**Safety:** Read-only QA. No source, test, config, `.env`, SQL/migration, RLS/Storage policy, Edge Function, secret, account/role, deployment, or production data/object mutation was performed. No unread row, mark-read, mark-all-read, follow, like, comment, post, listing, community, event, payment, refund, archive, delete, cleanup, logout, or re-login was triggered. No credentials, cookies, tokens, or API keys were captured or printed.

## 1. Severity Definitions & Counts

| Severity | Definition | Open issues after Pass 3 |
|---|---|---:|
| **P0** | Catastrophic: data loss, security breach, payment/account compromise, app unusable for all users | 0 |
| **P1** | Critical workflow broken with no practical workaround; release blocker | **0** (`REG-002` resolved) |
| **P2** | Major feature broken or significant production-readiness issue; workaround exists or scope is limited | 2 (`QA-002`, `QA-004`) |
| **P3** | Minor functional, accessibility, polish, or console-noise issue | 0 |
| **Total open** | | **2** |

*P0 count is not proof no P0 exists: writes, payments, moderation, native Android, and penetration testing remain out of scope/blocked.*

**Pass 3 result:** `REG-002` (P1, **REGRESSION** in Pass 2) is now **FIXED** by live-browser verification on Desktop 1440×900, Mobile 390×844, and Tablet 768×1024. `REG-001`, `QA-001` (original defect), and `QA-003` remain **FIXED**. `QA-002` remains **PARTIALLY FIXED** (frontend cooldown verified, backend unresolved). `QA-004` remains **NOT FIXED** / cleanup **BLOCKED**. **No new Pass 3 regression was observed.**

**Release verdict: NO-GO overall.** The `REG-002` release blocker is cleared, but the carried P2 release conditions (`QA-002` backend signing and `QA-004` production QA-data cleanup) remain open. The notification experience itself passed independent Pass 3 verification.

---

## 2. Active Findings (Carried Open)

### QA-002 — Authenticated Storage signing still fails (P2, PARTIALLY FIXED)

| Field | Detail |
|---|---|
| **ID** | QA-002 |
| **Severity** | **P2** |
| **Status** | **PARTIALLY FIXED** (frontend cooldown preserved; backend unresolved) |
| **Module** | Media signing / Discover reels / Marketplace photo / Supabase Storage + ATS RLS |
| **Viewports verified** | Desktop 1440×900, mobile 390×844, tablet 768×1024 |
| **Evidence** | `docs/POST_PASS3_INDEPENDENT_QA.md` Section 4.3; Pass 2 baseline evidence in `docs/POST_PASS2_INDEPENDENT_QA.md` Section 5 and `docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md` |

**What remains fixed (frontend):**
- Fresh reload produced exactly **4** signing POST entries on desktop, mobile, and tablet.
- Count remained **4 → 4** at the end of each Pass 3 session (~51–54s after reload, within the 60s cooldown) across opening Notifications, 10s All/Unread observation, filter switching, Communities navigation, and returning to Notifications.
- **0 new signing requests** were triggered by Notification Center or Communities navigation; no retry storm occurred.
- Console recorded the 4 baseline signing failures as resource HTTP `400`; **0 uncaught JavaScript exceptions** occurred.

**What remains broken (backend):**
- All 4 browser signing requests to `/storage/v1/object/sign/media/...` returned **HTTP 400**.
- Pass 3 made no backend/SQL/Storage-policy mutation (QA read-only scope). The Pass 2 direct proof remains applicable: `createSignedUrl` returned `StorageApiError` **503** (`The database schema is invalid or incompatible`) and read-only ATS/storage probes returned **`42P17`** policy recursion, documented in `docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md`. Direct SDK/SQL probes were not repeated in Pass 3.

**Needed closure:** approved additive production migration (after staging verification) to break the `42P17` recursion and extend Marketplace media authorization; then re-verify authenticated signing returns `200` for the tested paths/UI while confirming the frontend cooldown stays effective.

---

### QA-004 — Production QA/test data remains live; cleanup blocked from QA execution (P2, NOT FIXED)

| Field | Detail |
|---|---|
| **ID** | QA-004 |
| **Severity** | **P2** |
| **Status** | **NOT FIXED** (cleanup **BLOCKED** from QA execution) |
| **Module** | Production data hygiene (profiles, communities, marketplace, posts/reels, events) |
| **Pass 3 observation** | Outside Pass 3 remediation scope; no cleanup performed. Communities preservation check again showed live QA communities (`Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`) on all viewports. |
| **Evidence** | `docs/POST_PASS2_INDEPENDENT_BUGS.md` Section QA-004; Pass 3 Communities captures `13_tablet_768x1024_communities_list.png`, `14_tablet_768x1024_communities_detail.png` |

**Status:** the read-only V2 cleanup inventory exists, but zero production cleanup has occurred. QA-004 cleanup requires data-owner approval and an approved maintenance window; it is blocked from QA execution by read-only safety.

---

## 3. Verified Fixed / Closed in Pass 3

### REG-002 — Notification Center infinite refetch/loading loop (P1, Pass 2 REGRESSION → **FIXED**)

| Field | Detail |
|---|---|
| **ID** | REG-002 |
| **Severity** | **P1** (resolved) |
| **Status** | **FIXED** — verified in live browser on desktop, mobile, tablet |
| **Evidence** | `docs/POST_PASS3_INDEPENDENT_QA.md` Sections 3, 6; screenshots `01`–`12` under `docs/POST_PASS3_INDEPENDENT_QA_SCREENSHOTS/` |

**Verified live behavior:**
- Opening Notifications and switching **All → Unread → All** produced stable rows on every viewport with no skeleton return after rows rendered.
- Continuous 10.1s observations:
  - Desktop: All 10,115 ms / 165 samples, Unread 10,104 ms / 162 samples, return All 10,110 ms / 163 samples — **0 ms skeleton**, **0 DOM transitions**, **0 RPC** inside All/Unread windows, **0 pending**.
  - Mobile: All 10,116 ms / 166 samples, Unread 10,105 ms / 162 samples, return All 10,101 ms / 163 samples — **0 ms skeleton**, **0 transitions**, **0 RPC**, **0 pending**.
  - Tablet: All 10,103 ms / 165 samples, Unread 10,103 ms / 162 samples, return All 3,015 ms / 49 samples, reopen 10,110 ms / 164 samples — **0 ms skeleton**, **0 transitions**, **0 RPC**, **0 pending**.
- Initial loading to stable rows: **159–275 ms** after click across opens (All/Unread/return/reopen), with 6 skeleton rows only during initial loading.
- Network ledger per session (all viewports identical): **2 RPC** on All mount (intentional All primary + Unread companion), **1 RPC** on Unread switch, **2 RPC** on All return, **3 RPC** across rapid Unread → Messages → Unread filter clicks, **2 RPC** on reopen after navigating away, **0 RPC** during Communities navigation = **10 notification RPC total, all HTTP 200**. The only notification HEAD inside observation windows was **1 intentional 30-second shell badge HEAD** (HTTP 200, page age ~30.2s), which did not change badge/chip or trigger refetch.
- **0 uncaught JS exceptions**, **0 unhandled rejections**, **0 pending requests** at every phase/session end.
- Raw response audit: 36 unique All IDs, 8 unique Unread IDs, 0 missing IDs; no duplicate request loop or duplicate rendering.

### REG-001 — Unread chip / badge count mismatch (P3): **FIXED** (preserved)

- All viewports render **26 All rows / 6 unread display rows** with chip **`8 new`**; Unread renders **6 grouped unread rows** with chip **`8 new`**.
- Shell unread indicator matches: desktop sidebar badge `8` + bell `8`; mobile bell dot active; tablet bell `8`.
- Grouping hints visible (`+1`, `+3`, `+1`, `+2`); count stayed stable through all 10s samples.

### QA-001 — Original Notification Center false-empty / missing-row defect (P1): **FIXED** (original defect preserved)

- No false `Quiet so far` / empty state observed while 8 unread records existed; 0 blank rows in All (26 rows) and Unread (6 rows) on all viewports.
- All 36 raw All IDs and 8 raw Unread IDs are unique; repeating visible titles correspond to distinct records/grouping keys (e.g., distinct post likes on Oct 26 and four separate `chat_reply` records), not duplicate rendering.
- All 18 All / 5 Unread avatar images loaded (natural width 512, **0 broken**).
- **Thumbnail caveat:** 0 non-empty `metadata.thumb` values across returned items (`15` All items and `7` Unread items have a `thumb` key with empty/falsy value), so there are **0 `.nc-row-thumb` elements** and **0 loaded/broken thumbnails**; `<SignedImage>` notification thumbnail rendering remains data-unexercised, not a regression.

### QA-003 — Scaffolded `Clubs` navigation removal (P2): **FIXED** (preserved)

- No `Clubs` item in desktop sidebar, mobile drawer, or tablet rail; `Communities` present.
- Communities list loads real communities (`Campus Test Circle`, `Campus Test Ghost`, `Campus Test Vault`) with `Create community`.
- Community detail for `Campus Test Circle` loads all six tabs (`Feed`, `Chat`, `Resources`, `Events`, `Members`, `About`); `Back to communities` returns to the list.
- No horizontal overflow: desktop `1425 = 1425`, mobile `390 = 390`, tablet list `753 = 753`, detail `768 = 768`.

---

## 4. New Regressions

**None observed in Pass 3.** No new P0/P1/P2/P3 regression was introduced by the Pass 3 changes in the tested surfaces. Console/network only showed the known QA-002 signing HTTP 400 resource errors, a `/favicon.ico` 404, and (desktop only) 2 Vite dev-server informational notices; there were no uncaught JavaScript exceptions.

---

## 5. Blocked / Safety-Limited

- Clicking unread rows, mark-one-read, mark-all-read, or any notification write: **BLOCKED** (production data mutation; safety).
- Logout/re-login or collecting credentials: **BLOCKED** (existing session only).
- QA-004 cleanup/archive/delete/storage blob deletion: **BLOCKED** (owner approval + read-only QA).
- Applying QA-002 backend SQL/RLS/Storage policy migration: **BLOCKED / OUT OF SCOPE** (QA-only).
- Payments/refunds/orders, staff moderation, account/role changes, native Android, deployment: **BLOCKED / OUT OF SCOPE**.
- Notification thumbnail rendering with real `metadata.thumb` values: **NOT EXERCISED** (no current data).

---

## 6. Evidence / Safety Confirmation

- Real-browser evidence and measurement tables: `docs/POST_PASS3_INDEPENDENT_QA.md`.
- Exact-viewport screenshots: `docs/POST_PASS3_INDEPENDENT_QA_SCREENSHOTS/01...14` (1440×900, 390×844, 768×1024 verified).
- Temporary harness `_harness.html` deleted after capture; only final PNG evidence remains.
- Confirmed zero source/test/config/backend/data mutations from Pass 3 QA; only documentation and QA screenshots were added, with temporary harness/helper files removed or kept outside the repository.
- All notification RPC/HEAD calls completed HTTP 200; the 4 baseline signing calls completed HTTP 400 consistent with the carried QA-002 backend defect. No credentials, cookies, tokens, or API keys were captured, printed, or stored.
