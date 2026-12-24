# CAMPUS Localhost → Production Backend QA — Bug Report

**Run date:** 2026-12-23  
**Frontend under test:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend:** production Supabase project ref `ggjdhqokzdidmucvxrgz` (not staging)  
**QA identity:** dedicated QA member account “Student B” (`@student_b_test`, role `member`, IIT Bombay, moderator of test community `Campus Test Circle`), plus guest/read-only mode and read-only API/Edge probes  
**Bug policy:** QA made no source changes and no production mutations; all findings below are reported for manual fixing/cleanup by the owning team.

## Severity definitions

| Severity | Definition | Count |
|---|---|---:|
| **P0** | Catastrophic: data loss, security breach, payment/account compromise, app unusable for all users | 0 |
| **P1** | Critical workflow broken with no practical workaround; release blocker | 1 |
| **P2** | Major feature broken or significant production-readiness issue; workaround exists or scope is limited | 3 |
| **P3** | Minor functional, accessibility, polish, or console-noise issue | 4 |
| **Total** | | **8** |

**P0:** None observed in tested scope. This is not proof that no P0 issue exists, because writes, payments, moderation, native Android flows, and penetration testing were not exercised.

---

## P1 — Critical

### QA-001 — Notification Center shows “Quiet so far” / “All caught up” although 8 unread notifications exist

| Field | Detail |
|---|---|
| **ID** | QA-001 |
| **Severity** | P1 |
| **Module** | Notifications (shell unread badge + Notification Center) |
| **Role / account** | Student B (`@student_b_test`), dedicated QA member |
| **Viewports** | 1440×900, 390×844, also 1112×626 desktop tab |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/11_desktop_1440x900_notifications.png`, `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/34_mobile_390x844_notifications.png` |
| **Reproducibility** | Always (100%; repeated on fresh loads and multiple viewports) |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Sign in as Student B (dedicated QA member account with existing unread notifications).
2. Observe the top-bar bell badge (`8` in red) and the desktop sidebar “Notifications” item showing badge `8`.
3. Open **Notifications**.
4. Observe the header chip **“All caught up”**, zero notification rows, and the empty state **“Quiet so far”** (“Likes, comments, mentions, messages and events will land here as they happen.”).

**Expected**
- Notification Center lists the account’s in-app-visible notifications, including unread rows, and the unread count is consistent with the shell badge (`8`).

**Actual**
- Notification Center renders the empty state and `0` notification rows while the shell badge shows `8` unread. “Mark all read” is offered even though the list is empty.
- The empty state and the badge contradict each other, and unread notifications are inaccessible from the UI.

**Read-only evidence**
- Screenshots: desktop `11_desktop_1440x900_notifications.png`; mobile `34_mobile_390x844_notifications.png` (bell badge red and “8” visible, page says “All caught up / Quiet so far”).
- Console: no application exception surfaced; `Failed to load resource` entries were limited to unrelated media/favicon items.
- Network (observed in browser diagnostics):
  - `POST /rest/v1/rpc/list_notifications` → **HTTP 200** (called twice on opening Notification Center).
  - `HEAD /rest/v1/notifications?select=id&read_at=is.null&inapp_visible=eq.true` → **HTTP 200**.
- Follow-up read-only SDK probes against the same signed-in production session (no rows exposed, counts only):
  - `notifications` unread head count (`read_at is null`, `inapp_visible = true`) → **8**.
  - `rpc('list_notifications', { p_filter: 'unread', p_limit: 30, p_offset: 0 })` → **8 rows**.
  - `rpc('list_notifications', { p_filter: 'all', p_limit: 30, p_offset: 0 })` → **30 rows** (`2` unread in the returned page at probe time).
  - `db.fetchNotifications('all', 30, 0)` → **30 items** returned to the client.
  - Rendered DOM count of `.nc-row` after opening Notification Center → **0**.

**Suspected cause (static reading only; not changed by QA)**
- In `src/components/NotificationCenter.tsx`, `fetchPage()` sets `itemsRef.current = keep` before calling `setRows(decorate(keep))`. If `decorate()` / `rowText()` throws while formatting one of the returned notification shapes, the `.catch()` path only sets visible `error` when `itemsRef.current.length === 0`; because `itemsRef` is already populated with 30 rows, the error is swallowed and the UI remains at its initial empty `rows` state, producing “Quiet so far” without an error state. The exact throwing notification row was not isolated.

**Impact**
- Unread notifications (includes follows/likes/comments/messages/community/event/opportunity types) cannot be viewed or opened from the Notification Center. This is a release blocker for the notifications feature.

---

## P2 — Major

### QA-002 — Production media/reel assets return HTTP 400; Discover reels show “This reel is unavailable right now.” and profile avatar falls back

| Field | Detail |
|---|---|
| **ID** | QA-002 |
| **Severity** | P2 |
| **Module** | Home feed / Discover reels / Profile media (Supabase Storage signing) |
| **Role / account** | Student B (member); media requests originate from the production-backed app |
| **Viewports** | 1440×900, 1366×768, 768×1024, 390×844, 1112×626 |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/58_desktop_1440x900_discover_reel_unavailable.png`, `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/56_desktop_1440x900_discover_reels.png`, `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/16_desktop_1440x900_profile.png` |
| **Reproducibility** | Always on load/reload |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Load Home, then open **Discover**.
2. Observe DevTools console/network during load.
3. Scroll the Discover reels until the second slide (“test1 bot — Cute cat found nearby”).
4. Open **Profile** and observe the avatar area.

**Expected**
- Signed media/storage URLs resolve (HTTP 200) or fall back gracefully; reels either play or show a useful non-broken fallback; profile avatar loads when an avatar URL exists.

**Actual**
- Repeated **HTTP 400** responses from production Supabase Storage signing for 4 media assets and 1 profile avatar; Discover renders **“This reel is unavailable right now.”** for two reels; profile shows initials fallback (`SB`).
- Observed failing storage paths (repeated across page loads, IDs shown truncated for readability):
  - `POST /storage/v1/object/sign/media/d41591cc-…/1795897165972.webp` → **400**
  - `POST /storage/v1/object/sign/media/d41591cc-…/1795897083702.jpg` → **400**
  - `POST /storage/v1/object/sign/media/d41591cc-…/1793187795698.mp4` → **400**
  - `POST /storage/v1/object/sign/media/519a0307-…/1795858313681.mp4` → **400**
  - `POST /storage/v1/object/sign/media/1b345602-…/1792352936964.png` (profile avatar) → **400**

**Console / network evidence (sanitized)**
- Console (repeated, one per reload):
  - `Failed to load resource: the server responded with a status of 400 ()` at `https://ggjdhqokzdidmucvxrgz.supabase.co/storage/v1/object/sign/media/...`
- Network summary from browser diagnostics (last 100 requests): the four media `POST .../sign/media/...` entries each appeared multiple times with status `400`.
- No auth/session failure preceded these calls; the app remained signed in and other Supabase REST/RPC calls returned 200.

**Suspected cause**
- Persisted media references point to missing/deleted objects or paths rejected by the storage signing endpoint; the client’s “reel unavailable” state does not recover or hide broken assets. Needs storage object verification and/or data repair by the backend owner.

**Impact**
- Broken reels, broken images and a degraded profile avatar are directly visible to users; repeated 400s add noisy failed requests on every load.

---

### QA-003 — Primary navigation “Clubs” opens a scaffolded “Coming soon” placeholder

| Field | Detail |
|---|---|
| **ID** | QA-003 |
| **Severity** | P2 |
| **Module** | Clubs (primary navigation) |
| **Role / account** | Student B (member) |
| **Viewport** | 1440×900 (also discovered during 1366×768/768×1024 navigation discovery) |
| **Screenshot** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/57_desktop_1440x900_clubs_scaffolded.png` |
| **Reproducibility** | Always |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Sign in and click **Clubs** in the main sidebar (`CAMPUS` group).
2. Observe page content and toast.

**Expected**
- A working clubs/societies experience (browse, open, join/follow, etc.) or the item hidden/disabled if intentionally unreleased.

**Actual**
- Page renders heading “Clubs & societies”, three static rows (`01 Robotics Club`, `02 Cultural Committee`, `03 Developer Student Community`) that are non-functional for QA, an inline notice **“This screen is scaffolded. Coming soon..”**, and a toast **“Clubs is coming soon.”**
- DOM text confirms the placeholder: `CAMPUS / CLUBS … This screen is scaffolded. Coming soon..`; no console errors.

**Suspected cause**
- Placeholder route/shell component shipped in the production bundle without feature flagging or removal.

**Impact**
- A primary navigation destination is a dead end; looks unfinished to real users and visitors.

---

### QA-004 — Production contains leftover QA/test content visible to members and guests

| Field | Detail |
|---|---|
| **ID** | QA-004 |
| **Severity** | P2 |
| **Module** | Data hygiene across Home, Communities, Discover, Events, Marketplace, Chats, Search, right rail |
| **Role / account** | Student B (member) and guest (read-only) |
| **Viewports** | 1440×900, 1366×768, 768×1024, 390×844, 360×800 |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/01_desktop_1440x900_home.png`, `02_desktop_1440x900_communities.png`, `05_desktop_1440x900_marketplace.png`, `55_desktop_1366x768_events_past_list.png`, `56_desktop_1440x900_discover_reels.png`, `60_desktop_1112x626_search_query_campus_test.png` |
| **Reproducibility** | Always |
| **Status** | Open — manual cleanup required; QA did **not** delete or modify any production data |

**Steps to reproduce**
1. Load the production-backed app signed in as Student B, or in guest mode from a clean origin (`http://localhost:5173`).
2. Visit Home, Communities, Discover, Events, Marketplace, Chats, Search (“Campus Test”), and the right-rail “Popular communities”.

**Expected**
- Production contains only real user/business content; test fixtures, internal QA labels and test accounts are isolated in staging or removed before launch.

**Actual (pre-existing test-like artifacts, not created by this QA run)**
- **Communities:** `Campus Test Circle` (5 members), `Campus Test Ghost` (hidden, 2 members), `Campus Test Vault` (private, 1 member), `IIT Test Hub` (1 member). Guests could see `Campus Test Circle` and `Campus Test Vault` in Discover; `Campus Test Ghost` did not appear to guests.
- **Profiles/identities visible:** `Campus Admin` (`@campus`), `Test 3` (`@test3`), `test1 bot` (`@test1`), `Audit Receiver2` (`@audit_rx02`), `Probe MyCollege` (`@probe_mc26`), `pass2.visitor.17974654…`, plus `Student B` (dedicated QA) and `Notif Probe` (dedicated QA) in community members/right rail/notifications suggestions. A real owner-role account was also visible as a member of `Campus Test Circle` — not touched or modified.
- **Posts/reels:** anonymous confession “Polls and confessions QA — no real drama behind this one.”; reel by `Test 3` “Just testing purpose”; `test1 bot` cat reel; `Campus Admin` posts (“First real post in Campus Test Circle…”, “Second attempt at the community composer post…”, “Process of campus backend…”); `Student B` member-side post.
- **Events:** `Live-test meetup` (Campus Test Circle, Oct 19 2026, past) and `DM 2.0 Acceptance Meetup` (Oct 27 2026, past), both under Events → Past.
- **Marketplace:** `Draft bicycle listing` (₹900, Student B, IIT Bombay) and `Admin test gaming mouse` (₹600, all colleges, Campus Admin).
- **Chats:** test threads/messages including “DM2.0 club regression ping @campus”, “Test 3 · @test3 heloo”, and system/moderation notices (“Moderator removed 4 messages”, “You unsent 18 messages”).
- **Search:** query `Campus Test` returns the test communities above.

**Suspected cause**
- Earlier implementation/verification passes wrote “live-test” fixtures directly into the production backend without removing them or segregating staging data.

**Impact**
- Real users/visitors immediately see internal test artifacts and QA language; undermines trust and launch credibility. Cleanup must be performed manually by the data owner in an approved change window, not by QA.

---

## P3 — Minor

### QA-005 — Several mobile touch targets are below recommended minimum size (e.g., Notifications “Not now” 59×18 CSS px)

| Field | Detail |
|---|---|
| **ID** | QA-005 |
| **Severity** | P3 |
| **Module** | Mobile Notifications push prompt; mobile community cards |
| **Role / account** | Student B (member) |
| **Viewports** | 390×844, 360×800 |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/34_mobile_390x844_notifications.png`, `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/38_mobile_360x800_communities.png` |
| **Reproducibility** | Always |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Open the app at mobile width (390×844).
2. Navigate to **Notifications** and measure the push-prompt **“Not now”** button.
3. At 360×800 open **Communities** and measure the community card title buttons.

**Expected**
- Touch controls meet Apple HIG 44×44 pt or at minimum WCAG 2.5.8 AA 24×24 CSS px targets with adequate spacing.

**Actual**
- “Not now” in the push prompt measures **59×18 CSS px** (`button.linklike`).
- With the same iframe harness at 360×800, community card title buttons (e.g., `Campus Test Circle`) measure **137×19 CSS px**; small hashtag/action buttons are similarly ~22–23 px high. (Some inline/text-link exemptions may apply, but the tap-area risk is visible on touch screens.)

**Suspected cause**
- Text-style buttons (`linklike`, card-title buttons, inline chip buttons) lack `min-height`/padding targets on mobile CSS.

**Impact**
- Increased mis-tap risk and accessibility audit failure on small screens.

---

### QA-006 — Missing favicon causes `GET /favicon.ico` 404 console error on every load

| Field | Detail |
|---|---|
| **ID** | QA-006 |
| **Severity** | P3 |
| **Module** | Global document shell / favicon |
| **Role / account** | Guest and member sessions |
| **Viewports** | 1440×900, 1366×768, 768×1024, 390×844, 360×800, 1112×626 |
| **Evidence** | Console error at `http://127.0.0.1:5173/favicon.ico` (`404 Not Found`) on repeated loads; `index.html` has no favicon `<link>` and `public/` contains no `favicon` asset |
| **Reproducibility** | Always |
| **Status** | Open — not fixed by QA |

**Expected**
- App serves a favicon (and/or declares one) with no console 404.

**Actual**
- Browser requests `/favicon.ico`; server responds 404; `Failed to load resource: the server responded with a status of 404 (Not Found)` appears in console each load.

**Suspected cause**
- No favicon file/link was added to the project.

**Impact**
- Console noise and missing tab branding in production.

---

### QA-007 — Navigation/page naming inconsistencies: “Advertising” vs “Brand Studio”; “Notifications” badge concatenated text

| Field | Detail |
|---|---|
| **ID** | QA-007 |
| **Severity** | P3 |
| **Module** | Global shell navigation / Brand Studio / Notifications |
| **Role / account** | Student B (member) |
| **Viewports** | 1440×900, 1366×768, 768×1024, 390×844, 360×800 |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/01_desktop_1440x900_home.png`, `14_desktop_1440x900_brand_studio.png`, `11_desktop_1440x900_notifications.png` |
| **Reproducibility** | Always |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Click sidebar **Advertising**.
2. Observe page heading/eyebrow and mobile page title.

**Expected**
- One consistent product name and consistent accessible label for navigation items and badges.

**Actual**
- Sidebar/nav label is **“Advertising”**, while the page title/hero is **“Brand Studio”** with eyebrow **“CAMPUS Ads Manager”**; `<title>`/mobile nav expose “Advertising” for the same destination.
- The desktop nav text content for Notifications includes the badge count directly: `Notifications8` (visible label “Notifications” plus red badge `8`), which is read without separator in DOM/text extraction and flagged for screen readers unless the badge is `aria-hidden`/separated.
- Other hint: header chat icon tooltip says “Messages” while nav item says “Chats” (minor).

**Suspected cause**
- Legacy label names retained in shell navigation and badge markup not excluded from accessible text.

**Impact**
- Confusing findability/naming for users and assistive tech; cosmetic/minor.

---

### QA-008 — Mobile sub-navigation strips show native horizontal scrollbars and clip trailing labels

| Field | Detail |
|---|---|
| **ID** | QA-008 |
| **Severity** | P3 |
| **Module** | Mobile Opportunities tabs, Marketplace tabs, Communities category chips, Games/Pulse tabs |
| **Role / account** | Student B (member) |
| **Viewports** | 390×844, 360×800 |
| **Screenshots** | `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/25_mobile_390x844_communities.png`, `27_mobile_390x844_opportunities.png`, `28_mobile_390x844_marketplace.png`, `29_mobile_390x844_games.png`, `30_mobile_390x844_campus_pulse.png`, `38_mobile_360x800_communities.png`, `39_mobile_360x800_opportunities.png` |
| **Reproducibility** | Always in tested browser-engine mobile emulation |
| **Status** | Open — not fixed by QA |

**Steps to reproduce**
1. Open the app at 390×844 (and 360×800) using the exact-viewport harness.
2. Visit **Opportunities**; observe the tab strip (`Explore`, `Internships`, `My College`, `Remote`, `Sav…`). A visible horizontal scrollbar appears beneath the tabs and trailing labels are clipped.
3. Repeat on **Communities** category chips (`… Campus Life`), **Marketplace** filters, **Campus Games** and **Campus Pulse** top tabs.

**Expected**
- Horizontal sub-navigation clearly signals scrollability without an unstyled desktop scrollbar; trailing labels remain reachable and reasonably legible.

**Actual**
- Native scrollbar track/thumb is visible on mobile emulation, labels are clipped at the right edge with no fade/arrow affordance (partial chip/label visible). No page-level overflow occurs (`documentElement.scrollWidth === clientWidth`), so this is confined to scrollable strips.

**Suspected cause**
- Horizontal overflow containers (`overflow-x: auto`) do not hide/style scrollbars on Chromium mobile emulation and rely on clipping for affordance.

**Impact**
- Minor visual polish/affordance issue; content remains reachable by horizontal scroll.

---

## Blocked / not tested — explicitly not counted as bugs

| Item | Status | Rationale |
|---|---|---|
| Razorpay test-vs-live mode confirmation | **BLOCKED** | Frontend `.env` exposes only public `VITE_*` Supabase/VAPID keys; Razorpay keys are server-side Edge Function secrets (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`) and their mode cannot be confirmed without creating/inspecting a real order. Test mode is not positively confirmed, so no checkout/order/payment was attempted. |
| Payment checkout UI end-to-end / refunds / webhook payment capture | **BLOCKED** | No payment order exists for QA accounts (`payment_orders` visible count = 0); creating orders/payments is a production write and potentially real charge. `PaymentCheckoutSheet.tsx` was reviewed statically only; no real payment or live keys used. |
| Staff Console live moderation/verification/review workflows | **BLOCKED** | Both dedicated QA accounts are role `member` (not `admin`/`super_admin`). A real owner/super-admin account exists but was not used. No dedicated staff QA account was provided. Only role gating/nav hiding and member RLS probes were verified. |
| Android native lock-screen notifications / background push / system tray behavior | **NOT TESTED / BLOCKED** | Browser and scaled viewport emulation cannot validate native Android notifications, permission prompts, background delivery, or lock-screen content. Only the web push prompt UI was observed. |
| All data-mutating workflows (post/comment/like/follow, create community/join/request/leave, send chat, reports, create/edit/cancel/delete event, RSVP/ticketing, job application, create org/brand, profile edit, settings changes, uploads, payment order) | **NOT TESTED** | Production safety: QA was instructed not to modify production data, create accounts/records, or message users. UI read-only validation (e.g., empty-title validation in Create Event step 1) was tested only without submission. |
| Native Android calling/APK features | **NOT TESTED** | Out of browser scope; unrelated pre-existing working-tree files were not modified. |
| Full penetration test / rate limiting / password reset abuse / email enumeration / deep-link tampering | **NOT TESTED** | Outside safe browser QA scope; no destructive or auth-abuse probes attempted. |
