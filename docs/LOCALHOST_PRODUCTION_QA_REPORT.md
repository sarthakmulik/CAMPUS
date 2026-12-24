# CAMPUS Localhost → Production Backend QA Report

**Run date:** 2026-12-23  
**Frontend under test:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend under test:** production Supabase project ref `ggjdhqokzdidmucvxrgz` (`https://ggjdhqokzdidmucvxrgz.supabase.co`)  
**QA identities:** dedicated QA member “Student B” (`@student_b_test`, role `member`, IIT Bombay, moderator of pre-existing test community `Campus Test Circle`) and guest/read-only mode; a second dedicated account “Notif Probe” (`@notifprobe1campustest`, role `member`) was present in data but not separately exercised.  
**QA constraint:** read-only QA run — no source changes, commits, pushes, deploys, SQL, migrations, Edge Function deploys, settings changes, or production data mutations by QA.

---

## 1. Executive verdict

**Status: FAIL / NOT READY FOR PRODUCTION — NO-GO within tested scope.**

The application is broadly navigable and responsive across all five target viewports, with working auth/free-guest gates, community detail tabs, Events detail/ticketing shell, Opportunities/ATS shell, Org Studio/Brand Studio shells, Games catalog, and negative auth checks on the payment Edge Functions. However, the QA run found **one P1 release blocker**, **three P2 major issues**, and **four P3 minor issues** (8 findings total; no P0 observed in tested scope).

The most serious verified functional failures are:

1. **Notification Center is unusable despite live unread data (P1, QA-001):** the shell shows an unread badge of `8` (backed by production data and a `list_notifications` RPC returning rows), but the page renders **“All caught up” / “Quiet so far”** and zero rows.
2. **Production media signing is broken for multiple assets (P2, QA-002):** repeated HTTP 400 responses for four media objects and one avatar; Discover reels display **“This reel is unavailable right now.”**
3. **A primary nav destination is a dead end (P2, QA-003):** **Clubs** opens a scaffolded **“Coming soon..”** screen.
4. **Production contains leftover QA/test fixtures (P2, QA-004):** test communities, profiles, posts/reels, events, marketplace listings, and chat messages are visible to members and guests. QA did not create or delete any of these.

In addition, two critical verification gates remain **BLOCKED**, not passed:

- **Payment test mode is not positively confirmed.** Razorpay keys are server-side Edge Function secrets; no checkout/order/payment was attempted, and end-to-end payments are **BLOCKED**.
- **Staff Console live workflows are BLOCKED** because both dedicated QA accounts have global role `member`; no dedicated staff/super-admin QA account was provided. Only role gating and member-scoped RLS probes were verified.

**Release recommendation:** Do not launch on this evidence. Fix QA-001, resolve the production media errors, remove or gate the Clubs placeholder, and clean/segregate test data. Separately complete payment test-mode verification in a controlled non-live environment and provide dedicated staff QA accounts for an authorized verification pass.

---

## 2. Test matrix summary

Full row-level results: [`docs/LOCALHOST_PRODUCTION_QA_TEST_MATRIX.md`](LOCALHOST_PRODUCTION_QA_TEST_MATRIX.md) (145 rows).

| Status | Rows |
|---|---:|
| PASS | 70 |
| PASS WITH ISSUES | 24 |
| FAIL | 3 |
| BLOCKED | 13 |
| NOT TESTED | 35 |
| **Total** | **145** |

The high number of **NOT TESTED / BLOCKED** rows is intentional: production-safety rules prohibited creating or mutating production records, so write-heavy workflows (posts, joins, RSVPs, applications, org/brand creation, reports, ticket tiers, payments, settings changes) were limited to read-only inspection and safe validation checks.

---

## 3. Environment validation and QA safety

| Check | Result | Evidence / notes |
|---|---|---|
| Local frontend reachable | **PASS** | Vite dev server served `http://127.0.0.1:5173/`; browser tabs loaded normally. |
| Backend target | **PASS** | Frontend `.env` contains only `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_VAPID_PUBLIC_KEY`; Supabase URL points to production project `ggjdhqokzdidmucvxrgz`. |
| Dedicated QA access | **PASS** | Dedicated QA member account “Student B” was usable without changing accounts or touching real-user identities; a second dedicated account was present in data but not separately exercised. |
| No secrets in artifacts | **PASS** | No API keys, tokens, passwords, service-role keys, webhook secrets, or Razorpay secrets are reproduced in reports/screenshots. |
| No source/deploy changes by QA | **PASS** | No tracked source file was edited by QA; pre-existing working-tree changes were left untouched. Only QA documentation/screenshots were added. |
| No production mutations by QA | **PASS** | No posts, comments, communities, events, jobs, orgs, brands, chats, reports, payments, uploads, account changes, or SQL were created/changed/deleted. |
| Cleanup | **PASS** | Temporary same-origin screenshot harness (`_harness.html`) removed; only final PNG artifacts and Markdown reports remain. |

---

## 4. Scope and method

### 4.1 Viewports and tooling

Exact CSS viewports were exercised through a temporary scaled same-origin iframe harness attached to the local dev server, preserving auth state on `127.0.0.1`:

- **1440×900** desktop
- **1366×768** desktop
- **768×1024** tablet
- **390×844** mobile
- **360×800** small mobile

The harness reported exact target viewport widths and checked `documentElement.scrollWidth === clientWidth` for page-level overflow. Screenshots were cropped to the rendered stage and saved at their target or native viewport dimensions. Guest/visitor testing used the separate origin `http://localhost:5173` to obtain a clean logged-out/guest shell.

### 4.2 Browser / network / static checks

- Screens: Home, Discover, Search, Campus Pulse, Campus Games, Communities + all 6 community detail tabs, Events + Event Detail + Create Event modal, Opportunities (Careers/ATS), Placement/Opportunities entry points, Marketplace, Leaderboard, My College, Chats, Notifications, Bookmarks, Safety Centre, Profile, Brand Studio (nav label “Advertising”), Org Studio, plus guest login/read-only/auth-gate states.
- **60 screenshots** captured under `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/`.
- Console and network logs reviewed across loads/navigation; sensitive values redacted.
- Read-only Supabase SDK/REST/RPC probes and `curl.exe` Edge Function negative probes.
- Static reading of routing/gating code for role and payment flows (no edits).

### 4.3 Workflows deliberately not mutated

To protect production data and users, QA did not submit writes for: posts/reels/comments/likes/follows, community create/join/request/leave/manage/edit, chat send/unsend, reports/block/unblock, event create/submit/edit/cancel/delete/RSVP/ticket tier/CSV export, job application/career profile/resume upload, organization/brand creation, notification settings/mark-read, profile/settings edits, payment orders/checkout capture/refunds, game sessions, or staff moderation/verification/approval workflows.

---

## 5. Results by phase

| Phase | Scope tested | Status | Key observations |
|---|---|---|---|
| **Phase 0** | Environment, backend target, QA identities, safety, Edge reachability/auth gates | **PASS WITH ISSUES** | Local frontend + production backend confirmed; Edge auth gates return expected 401/400; payment test-vs-live mode **BLOCKED** (not confirmed). |
| **Phase 1** | Full app discovery, desktop shell, guest discovery, route/role gates | **PASS WITH ISSUES** | All discovered surfaces render; no page-level overflow; Clubs is scaffolded (QA-003), naming inconsistencies (QA-007), test fixtures visible (QA-004). |
| **Phase 2** | Student experience — Home, Discover, Search, Profile, Chats, Notifications, My College, Campus Pulse, Leaderboard, Marketplace, Safety Centre, Auth, Guest | **FAIL** | Notification Center empty-state bug (QA-001, P1); Discover media/reel 400s (QA-002, P2); test content (QA-004). Auth/gates and other pages pass. |
| **Phase 3** | Communities discovery, detail tabs (Feed/Chat/Resources/Events/Members/About), role-gated controls, guest preview | **PASS WITH ISSUES** | All tabs render desktop + mobile; Student B moderator controls match role; hidden community not shown to guests; pre-existing test communities dominate (QA-004); mobile touches/scroll strips (QA-005/008). |
| **Phase 4** | Events shell/tabs, Past/Registered/Following/Saved, Event Detail, organizer tools, Create Event modal + step-1 validation | **PASS WITH ISSUES** | Upcoming empty is honest given dataset; Past list + EventDetail render; organizer tools visible for community moderator as expected; Create Event step-1 validation passes; write flows not tested. |
| **Phase 5** | Opportunities/Careers/ATS page shell, tabs, filters, empty state | **PASS WITH ISSUES** | Shell renders with no jobs currently available; mobile tab strip clipping/scrollbar (QA-008); ATS write flows not tested. |
| **Phase 6** | Placement cell access/workflows | **BLOCKED** | No placement-cell/org workspace or role available to QA member without creating production data. |
| **Phase 7** | Org Studio shell, empty state, workspace switcher | **PASS WITH ISSUES** | “No organization workspaces yet” renders; only personal workspace exists; creating org/workspace flows not tested/blocked. |
| **Phase 8** | Brand Studio shell/responsive, guest lock, payment Edge Function security probes | **PASS WITH ISSUES / PAYMENTS BLOCKED** | Brand form renders and guest sees sign-in lock; unauthenticated Edge calls rejected 401 and invalid action 400; checkout/Razorpay end-to-end **BLOCKED** — test mode not positively confirmed. |
| **Phase 9** | Campus Games shell/catalog, responsive layout, tabs | **PASS WITH ISSUES** | 7 titles listed, featured Real-World Manhunt visible; mobile tab strip issue (QA-008); launching games/multiplayer/native maps not tested. |
| **Phase 10** | Staff Console visibility/gating/RLS | **BLOCKED** | Staff Console hidden for member role; member RLS probes show 0 org/suspended/payment-order rows. Live Staff Console workflows **BLOCKED** — no staff QA account. |
| **Phase 11** | Responsive/mobile matrix at 1440×900, 1366×768, 768×1024, 390×844, 360×800; mobile nav/drawer/bottom nav | **PASS WITH ISSUES** | No page-level horizontal overflow at any target width; responsive layouts render; issues QA-001/004/005/008; native real-device behaviors not tested. |
| **Phase 12** | Security negative checks, guest write gates, console/network reliability, local timing, cleanup audit | **PASS WITH ISSUES** | Safe auth/gate/Edge negative checks pass; storage 400 + favicon 404 console noise; no JS crashes observed across repeated loads; deep offensive security/offline/soak tests **NOT TESTED**. |

---

## 6. Mobile and responsive results

**Verdict: PASS WITH ISSUES** for layout/responsiveness; **FAIL** for touch-target audit. No page-level horizontal overflow was observed at 1440, 1366, 768, 390, or 360 CSS px in tested screens (`documentElement.scrollWidth === documentElement.clientWidth`).

### 390×844 mobile
- Bottom navigation renders: **Home, Discover, centered Create `+`, Chats, Profile**; menu button opens drawer navigation.
- Verified screens: Home, Communities, Events, Opportunities, Marketplace, Games, Campus Pulse, Brand Studio, Org Studio, Profile, Notifications, Community Feed/Chat/Resources/Events/Members/About.
- Notifications page shows red badge `8` in the header while page content says **“All caught up” / “Quiet so far”** (QA-001 visible on mobile too).
- Push prompt **“Not now”** button measures **59×18 CSS px** (QA-005).
- Several horizontal sub-nav strips show visible native horizontal scrollbars and clipped trailing labels (Opportunities, Marketplace, Communities categories, Games, Campus Pulse) (QA-008).

### 360×800 small mobile
- No page-level overflow; Home, Communities, Opportunities, Brand Studio render and navigate via drawer/bottom nav.
- Community card title buttons measure about **137×19 CSS px**; several chip/action buttons ~22–23 px high (QA-005).

### 768×1024 tablet
- Compact desktop shell renders icon-only left rail (~78 px in-frame), no right rail, main content ~673–688 px; no page-level overflow across Home, Communities, Events, Opportunities, Brand Studio, Org Studio, Profile.
- Ergonomic touch sizing for the icon rail was not exhaustively measured.

### 1440×900 and 1366×768 desktop
- 3-column shell fits with sidebar, main column, right rail (right rail adapts at 1366).
- All captured desktop pages fit without page-level horizontal overflow.

### Native limitations
- Scaled Chromium viewport emulation does **not** validate real-device safe areas/notches, virtual-keyboard resize, real touch gestures, or Android native push/lock-screen/background notification behavior. **Native Android lock-screen/notification behavior remains NOT TESTED / BLOCKED** and must be validated on a real build/device.

---

## 7. Production integration, RLS, and payment status

### 7.1 Edge Functions and auth gates (verified)

| Probe | Result |
|---|---|
| `OPTIONS payment-checkout` | HTTP 200 |
| `POST payment-checkout` unauthenticated (no auth header) | HTTP **401** `{"error":"unauthorized"}` |
| `POST payment-checkout` with public apikey only | HTTP **401** `{"error":"unauthorized"}` |
| Authenticated `payment-checkout` with invalid/unsupported action | HTTP **400** `{"error":"unsupported_action"}` (no order created) |
| `POST payment-webhook` without valid signature | HTTP **401** `{"error":"invalid_webhook_signature","result":{"reason":"invalid_signature","applied":false}}` |

### 7.2 Read-only Supabase/RLS probes as QA member

| Probe | Result |
|---|---|
| `profiles?account_status=suspended` head count | **0** |
| `organizations` head count | **0** |
| `payment_orders` head count | **0** |
| `reports` head count | **2** — count only, not printed; treated as member-visible/own-scoped data, not asserted as a leak |
| Notifications unread head count (`read_at is null`, `inapp_visible = true`) | **8** |
| `rpc('list_notifications', { p_filter:'unread', p_limit:30, p_offset:0 })` | HTTP 200, **8 rows** |
| `rpc('list_notifications', { p_filter:'all', p_limit:30, p_offset:0 })` | HTTP 200, **30 rows** |
| `db.fetchNotifications('all', 30, 0)` | returned **30 items** to client |
| Notification Center rendered `.nc-row` elements | **0** (QA-001) |

### 7.3 Payment status — **BLOCKED**

- **Test mode positively confirmed?** **No / BLOCKED.** Frontend env has no Razorpay keys; server-side `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` values are not readable in the repo or browser. Whether the server key is a `rzp_test_` key could not be established without creating/inspecting a real order, which was prohibited.
- **No payment order exists for QA accounts** (`payment_orders` visible count 0), and no QA-created order was made.
- **No Razorpay checkout/script execution, capture, verification, refund, payout, or live credential use was attempted.**
- `PaymentCheckoutSheet.tsx` and the payment-checkout handler were reviewed **statically only**.
- **Consequence:** end-to-end Brand Studio payments, checkout launch, payment capture, webhook processing of real valid signatures, ticketing checkout, refunds, and payouts are **BLOCKED**, not passed. JavaScript bundle scan found no service-role or Razorpay secret values in `src`, but this does not prove absence from build/runtime or git history.

### 7.4 Staff Console — **BLOCKED for live workflows**

- Both dedicated QA accounts have global role `member`.
- Shell hides Staff Console navigation for non-staff; code gates the view on `isStaff` (`admin` / `super_admin`) with a generic member fallback.
- Member-scoped probes returned no suspended profiles, organizations, or payment orders.
- Live staff dashboards, moderation/report handling, organization verification review, ad review, payment/refund approvals, and staff analytics were **not tested**. A real owner/super-admin account existed in the dataset but was **not** used as a QA account.

---

## 8. Bugs and findings summary

Full details, reproduction steps, expected/actual, console/network evidence, reproducibility, and suspected causes: [`docs/LOCALHOST_PRODUCTION_QA_BUGS.md`](LOCALHOST_PRODUCTION_QA_BUGS.md).

| ID | Severity | Module | Status | Summary | Key screenshots |
|---|---|---|---|---|---|
| **QA-001** | **P1** | Notifications | Open | Notification Center shows “All caught up” / “Quiet so far” and 0 rows while 8 unread notifications exist and `list_notifications` returns rows. | `11_desktop_1440x900_notifications.png`, `34_mobile_390x844_notifications.png` |
| **QA-002** | **P2** | Media / Discover / Profile | Open | Production storage signing returns HTTP 400 for 4 media assets + 1 profile avatar; Discover shows “This reel is unavailable right now.” | `58_desktop_1440x900_discover_reel_unavailable.png`, `56_desktop_1440x900_discover_reels.png`, `16_desktop_1440x900_profile.png` |
| **QA-003** | **P2** | Clubs nav | Open | Primary sidebar “Clubs” opens scaffolded “Coming soon..” placeholder. | `57_desktop_1440x900_clubs_scaffolded.png` |
| **QA-004** | **P2** | Data hygiene (cross-module) | Open — manual cleanup | Production contains pre-existing QA/test communities, profiles, posts/reels, events, listings, and chats visible to members/guests. QA made no changes. | `01`, `02`, `05`, `55`, `56`, `60` |
| **QA-005** | **P3** | Mobile touch targets | Open | Touch controls below minimum target size (e.g., “Not now” 59×18 CSS px; community title buttons ~19 px high at 360). | `34_mobile_390x844_notifications.png`, `38_mobile_360x800_communities.png` |
| **QA-006** | **P3** | Global favicon | Open | `GET /favicon.ico` 404 on every load; no favicon link/asset. | Console evidence |
| **QA-007** | **P3** | Nav / naming / a11y | Open | Nav says “Advertising” while page is “Brand Studio”; `Notifications8` concatenated badge text in DOM. | `01`, `14`, `11` |
| **QA-008** | **P3** | Mobile sub-navigation | Open | Horizontal tab/chip strips display native scrollbars and clip trailing labels without clear scroll affordance. | `25`, `27`, `28`, `29`, `30`, `38`, `39` |

**Severity totals:** P0 = 0, P1 = 1, P2 = 3, P3 = 4 (Total 8). P0 = none observed is **not** proof of absence, because write flows, payments, staff moderation, native Android, and penetration testing were not exercised.

---

## 9. Release blockers

### Hard blockers requiring fix/decision before release

1. **QA-001 (P1) — Notifications inaccessible / contradictory state.** Verified production data has 8 unread items and RPC returns them, yet UI shows empty state. Needs a code fix plus regression test against returned row shapes; root cause suspected in `NotificationCenter.tsx` row decoration/error handling (static reading only, exact throwing row not isolated).
2. **QA-002 (P2) — Broken production media assets.** Repeated storage signing 400s produce broken reels/avatars. Requires storage object/data audit and repair by the backend/data owner, plus safer fallback/error handling.
3. **QA-003 (P2) — Clubs placeholder in primary navigation.** Implement, feature-flag, or remove before presenting as production navigation.
4. **QA-004 (P2) — Test data in production.** Pre-existing test communities/accounts/content are visible to users and guests. Must be removed or isolated through an approved data-cleanup change window; QA did not alter them.

### Verification gates that are BLOCKED (cannot be signed off)

5. **Payment provider test-mode proof and end-to-end checkout/capture/refund verification.** Test mode is not positively confirmed. Complete with dedicated staging/test Razorpay credentials or an approved sandbox; do not use live keys. Until then, monetization payment flows are **BLOCKED**.
6. **Staff Console live workflow verification.** Provide a dedicated staff QA account in an appropriate environment; current member QA accounts cannot access Staff Console.
7. **Native Android lock-screen/background notification and device testing.** Browser emulation is insufficient; validate on a real Android build/device.

---

## 10. Recommended fixes (priority order)

1. **Fix Notification Center (QA-001):** make row decoration defensive per notification type/shape; do not let one malformed row abort rendering; surface an error state instead of an “All caught up” empty state when fetch/pagination fails; add unit/regression tests with the real `list_notifications` payload shapes; reconcile shell badge and list unread counts from one verified source.
2. **Repair media storage and client fallback (QA-002):** audit the four referenced storage objects and the avatar object (missing vs rejected path/signing policy); repair or remove dangling rows; ensure broken media doesn’t repeatedly retry 400s; add a clean placeholder/retry if signing fails.
3. **Resolve Clubs placeholder (QA-003):** either ship the real Clubs experience, mark it Coming Soon with a non-broken informational page, or hide the nav item until implemented.
4. **Clean production test fixtures (QA-004):** inventory and remove/quarantine pre-existing test communities, QA/test profiles, test posts/reels, events, listings, chats and notifications through an approved owner-led backup/cleanup plan; add environment guards so acceptance-test fixtures cannot write to production.
5. **Raise mobile tap targets (QA-005):** give text-style buttons (`linklike`, card title buttons, inline chips) a minimum 44×44 px touch area (or at least 24×24 CSS px with spacing where inline-link exceptions do not apply).
6. **Add favicon (QA-006):** provide `public/favicon.ico` or linked SVG/PNG icon in `index.html` to eliminate 404 console noise.
7. **Normalize naming/accessibility (QA-007):** pick one product name (“Brand Studio” vs “Advertising”), align titles/nav/mobile labels; mark numeric badges `aria-hidden` or use a separated visually-hidden accessible label so screen readers read “Notifications, 8 unread” rather than “Notifications8”.
8. **Polish mobile horizontal strips (QA-008):** hide scrollbars visually (while keeping keyboard/touch accessibility), add edge fade/peek affordance, and avoid clipping active/trailing tabs; consider wrapping or scroll-snap where appropriate.
9. **Unblock gates:** confirm Razorpay test-mode configuration with non-live credentials on staging; supply dedicated staff QA accounts for Staff Console verification; run an on-device Android notification/lock-screen QA cycle.

---

## 11. Cleanup inventory (manual owner review — QA made no data changes)

**QA-created production records:** **none observed / none created.** Read-only head counts for `organizations` and `payment_orders` were 0; no `QA_TEST_` content was submitted. QA did not create any posts, comments, communities, events, jobs, orgs, brands, chats, reports, uploads, payments, or Edge Functions. No deletion/reset/SQL was performed.

**Pre-existing test-like artifacts observed in production (for owner review/cleanup):**

| Area | Observed pre-existing artifacts (not created by QA) |
|---|---|
| Communities | `Campus Test Circle` (5 members), `Campus Test Ghost` (hidden/2 members), `Campus Test Vault` (private/1 member), `IIT Test Hub` (1 member). Guests saw `Campus Test Circle` and `Campus Test Vault`; hidden `Campus Test Ghost` was not exposed to guests. |
| Profiles / identities | `Campus Admin` (`@campus`), `Test 3` (`@test3`), `test1 bot` (`@test1`), `Audit Receiver2` (`@audit_rx02`), `Probe MyCollege` (`@probe_mc26`), `pass2.visitor.17974654…`, plus dedicated QA accounts `Student B` and `Notif Probe` visible in community lists/right rail/suggestions. A real owner-role account was also visible as a member of `Campus Test Circle`; it was not modified. |
| Posts / reels / confessions | Anonymous confession “Polls and confessions QA — no real drama behind this one.”; reel `Test 3` “Just testing purpose”; `test1 bot` cat reel; `Campus Admin` posts (“First real post in Campus Test Circle…”, “Second attempt at the community composer post…”, “Process of campus backend…”); `Student B` member-side post. |
| Events | Past events `Live-test meetup` (Campus Test Circle, Oct 19 2026) and `DM 2.0 Acceptance Meetup` (Oct 27 2026). |
| Marketplace | `Draft bicycle listing` (₹900, Student B, IIT Bombay) and `Admin test gaming mouse` (₹600, all colleges, Campus Admin). |
| Chats | Test threads/messages such as “DM2.0 club regression ping @campus”, “Test 3 · @test3 heloo”, and system/moderation notices (“Moderator removed 4 messages”, “You unsent 18 messages”). |
| Notifications | QA member has 8 unread and 30 total in-app-visible notifications at probe time; content not printed. |

No cleanup was performed; removal should follow an approved backup + data-owner change window and must respect audit/retention rules. Verify the real owner-role account’s membership is intentional before removing related fixtures.

---

## 12. Limitations and honest evidence gaps

- **No write-path coverage:** production protection prevented creating or mutating data. CMS/composer, joins/requests, RSVP/ticketing, job application, org/brand creation, uploads, reporting, messaging, and settings flows are **NOT TESTED**.
- **Payments:** only gating/negative auth probes were verified; checkout, capture, valid webhook signature processing, refunds, and payouts are **BLOCKED** because test mode was not positively confirmed.
- **Staff Console/Placement Cell/ATS recruiter flows:** **BLOCKED** without dedicated staff/org/placement QA accounts and due to production-write restrictions.
- **Native Android:** lock-screen/background push, system tray behavior, native calling, GPS/3D games, and device-specific layout are **NOT TESTED**; browser emulation cannot validate them.
- **Security scope:** safe auth gates, guest gates, Edge 401/400 checks, RLS read probes, and bundle secret scan only — **not** a penetration test. XSS/CSRF/IDOR write attempts, rate limiting, password reset abuse, and deep-link tampering were **NOT TESTED**.
- **Performance:** local Vite timings (DOMContentLoaded ~298 ms, load ~302 ms at one sample; notifications RPC ~730–768 ms; other HEAD ~133–185 ms) are indicative dev-server observations only, not production CDN/network benchmarks. No offline throttling or soak testing was performed.
- **Notification bug root cause:** the exact throwing row/field inside `NotificationCenter.tsx` was not isolated by code instrumentation because QA made no source edits; the suspected cause is a static-reading hypothesis.

---

## 13. Artifacts

- Main report: [`docs/LOCALHOST_PRODUCTION_QA_REPORT.md`](LOCALHOST_PRODUCTION_QA_REPORT.md)
- Bug report: [`docs/LOCALHOST_PRODUCTION_QA_BUGS.md`](LOCALHOST_PRODUCTION_QA_BUGS.md)
- Test matrix: [`docs/LOCALHOST_PRODUCTION_QA_TEST_MATRIX.md`](LOCALHOST_PRODUCTION_QA_TEST_MATRIX.md)
- Screenshots (60 PNGs): [`docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/`](LOCALHOST_PRODUCTION_QA_SCREENSHOTS/)
  - `01`–`23`: desktop 1440×900 discovery/flows
  - `24`–`36`: mobile 390×844
  - `37`–`40`: small mobile 360×800
  - `41`–`47`: tablet 768×1024
  - `48`–`55`: desktop 1366×768 (including Event Detail and Events Past list)
  - `56`–`60`: Discover reel fallback, Clubs scaffolded, workspace switch toast, and Search `Campus Test` query

**QA sign-off:** Read-only verification completed on 2026-12-23. Production readiness is **NO-GO** pending resolution of P1/P2 findings and completion of the blocked payment, staff, and native Android verification gates.
