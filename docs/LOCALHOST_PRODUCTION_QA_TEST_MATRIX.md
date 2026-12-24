# CAMPUS Localhost → Production Backend QA — Test Matrix

**Run date:** 2026-12-23  
**Frontend:** local Vite dev server `http://127.0.0.1:5173/`  
**Backend:** production Supabase `ggjdhqokzdidmucvxrgz` (read-only verification and browser traffic only)  
**QA identities:** dedicated QA member “Student B” (`@student_b_test`, role `member`, IIT Bombay, moderator of test community `Campus Test Circle`), guest/read-only mode; Edge Function and Supabase RPC/REST probes were read-only or invalid-action probes only.  
**Status vocabulary:** `PASS`, `PASS WITH ISSUES`, `FAIL`, `BLOCKED`, `NOT TESTED`.

> Notes on evidence: screenshots are under `docs/LOCALHOST_PRODUCTION_QA_SCREENSHOTS/`. The scaled same-origin iframe harness used to obtain exact 1440×900, 1366×768, 768×1024, 390×844 and 360×800 renders was temporary and was removed after capture. No secrets/tokens/passwords are reproduced here.

## Summary counts (rows in this matrix)

| Status | Rows |
|---|---:|
| PASS | 70 |
| PASS WITH ISSUES | 24 |
| FAIL | 3 |
| BLOCKED | 13 |
| NOT TESTED | 35 |
| **Total** | **145** |

---

## Phase 0 — Environment validation & safety

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P0-01 | Local frontend reachable at `http://127.0.0.1:5173/`; Vite v6.4.4 dev server | System | PASS | Vite ready output; browser tabs loaded; listener present on 127.0.0.1:5173 |
| P0-02 | Backend target is production Supabase, not staging | System | PASS | `.env` points to `https://ggjdhqokzdidmucvxrgz.supabase.co`; project ref `ggjdhqokzdidmucvxrgz`; required production-Supabase QA target |
| P0-03 | Dedicated QA member accounts usable without touching real users | Student B / Notif Probe | PASS | Pre-existing dedicated QA accounts verified signed in; role `member`, college IIT Bombay; no account creation performed |
| P0-04 | No secrets exposed in artifacts/output | System | PASS | Only `VITE_*` public keys exist in frontend `.env`; Razorpay secrets/secret keys are referenced by name only; no API keys/tokens/passwords printed; console excerpts sanitized |
| P0-05 | No source edits, commits, deploys, migrations, SQL, or production mutations by QA | System | PASS | QA changed no tracked files; working-tree modifications were pre-existing and left untouched; only QA docs/screenshots added |
| P0-06 | Edge Function reachability & auth gate (`payment-checkout`) | Anonymous / test probe | PASS | `OPTIONS` 200; `POST` with no auth → `401 {"error":"unauthorized"}`; with public apikey only → `401 {"error":"unauthorized"}`; authenticated invalid action probe → `400 {"error":"unsupported_action"}` |
| P0-07 | Edge Function webhook auth gate (`payment-webhook`) | Anonymous / test probe | PASS | `POST` without signature → `401 {"error":"invalid_webhook_signature","result":{"reason":"invalid_signature","applied":false}}` |
| P0-08 | Read-only member probes for staff/payment data visibility | Student B (member) | PASS | `profiles` suspended count = 0; `organizations` count = 0; `payment_orders` count = 0. (`reports` head returned count 2, scoped to the authenticated member session; treated as member-visible own scope, not a staff console test.) |
| P0-09 | Payment provider test-vs-live mode positively confirmed | System | **BLOCKED** | Mode depends on server-side `RAZORPAY_KEY_ID`; not readable without calling order creation; not confirmed as `rzp_test_`; no checkout attempted |
| P0-10 | Database schema discovery probes (read-only, no data changes) | System | PASS | REST table-name probes confirmed `communities`/`job_postings` names were wrong guesses (404) and `events` title filter column mismatch; no row-level data modified; later UI/API paths provided real read evidence |

---

## Phase 1 — Full app discovery

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P1-01 | Full navigation discovery: Home, Discover, Search, Campus Pulse, Campus Games, Communities, Events, Clubs, Leaderboard, Opportunities, Marketplace, My College, Chats, Notifications, Bookmarks, Safety Centre, Profile, Brand Studio (nav “Advertising”), Org Studio | Student B / 1440×900 | PASS WITH ISSUES | All 20 surfaces rendered; issues: Clubs placeholder (QA-003), Notifications empty (QA-001), broken media (QA-002), naming mismatch (QA-007), test data (QA-004). Screenshots `01`–`16` |
| P1-02 | No page-level horizontal overflow at 1440×900 on discovered surfaces | Student B / 1440×900 | PASS | `documentElement.scrollWidth === clientWidth`; main `.main-column` scrollWidth equal to clientWidth on sampled modules |
| P1-03 | Desktop shell layout: left sidebar, main column, right rail | Student B / 1366×768 and 1440×900 | PASS | 3-column desktop layout renders; right rail hides/adapts at narrower desktop/tablet widths; screenshots `48`–`55` |
| P1-04 | Guest discovery: login screen first, then “Continue as guest” read-only shell | Guest / 1112×626 | PASS WITH ISSUES | Login screen first; guest shell loads read-only banner and Join CTAs; guest sees test-like `Campus Test Circle` / `Campus Test Vault` content (QA-004) |
| P1-05 | Staff Console reachability for member account | Student B / member | PASS | Staff Console nav hidden for non-staff (`isStaff` false); code path renders member fallback `SectionPage`, not `StaffConsole` (static verification); no live workflows possible (see Phase 10) |
| P1-06 | Static route/feature gate inspection (read-only source review, no edits) | QA read-only | PASS | `App.tsx` gates Staff Console on `isStaff`; Org Studio/BrandStudio/Events/Payments entry points inspected for test planning |
| P1-07 | Existing working-tree changes preserved | System | PASS | `git status` before/after QA shows only pre-existing modified/untracked source files plus new QA artifacts; no QA modifications to source |

---

## Phase 2 — Student experience

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P2-01 | Home feed loads shell, composer, tabs, feed items | Student B / 1440×900, 1366×768, 768×1024, 390×844, 360×800 | PASS WITH ISSUES | Renders feed, composer, trending/right rail, bottom nav on mobile; broken reel/image media (QA-002) and test feed content (QA-004). Screenshots `01`, `24`, `37`, `41`, `48` |
| P2-02 | Discover reels load | Student B / 1440×900, 390×844 | **FAIL** | Shows “This reel is unavailable right now.” for two reels; repeated storage 400 errors; screenshots `56`, `58`; QA-002 |
| P2-03 | Search landing page (explore categories, suggested people, trending searches) | Student B / 1440×900 | PASS | Screenshot `12`; sections People/Posts/Colleges/Communities, trending searches, suggested people render |
| P2-04 | Top-bar search overlay query `Campus Test` returns live suggestions | Student B / 1112×626 | PASS | Suggestions returned communities (Campus Test Ghost/Circle/Vault) with “See all results for ‘Campus Test’”; screenshot `60` |
| P2-05 | Search full results page (“See all results”) | Student B | **NOT TESTED** | Suggestion overlay verified; full results page not opened to limit scope/time |
| P2-06 | Profile page renders identity, stats, tabs, empty posts state | Student B / 1440×900, 390×844, 768×1024 | PASS WITH ISSUES | Profile header, stats (1 post/0 reels/1 follower/1 following at capture), Edit/Share profile, Posts/Reels, “No posts yet” empty state render; avatar request 400 and falls back to initials (QA-002); screenshots `16`, `33`, `47` |
| P2-07 | Chats list renders threads | Student B / 1440×900 | PASS WITH ISSUES | Chat list and thread previews render; includes many pre-existing test messages/system notices (QA-004); no message sent |
| P2-08 | Notifications shell badge shows unread count | Student B / 1440×900, 390×844 | PASS | Bell/sidebar badge shows `8`; screenshots `11`, `34` |
| P2-09 | Notification Center lists notifications / unread state | Student B / 1440×900, 390×844 | **FAIL** | Shows “All caught up” + “Quiet so far” with 0 rows while 8 unread exist in production data; screenshots `11`, `34`; QA-001 |
| P2-10 | Notification push prompt UI and “Not now” control | Student B / 390×844 | PASS WITH ISSUES | Prompt visible (`Get push notifications? Not now Enable`); “Not now” target is 59×18 CSS px (QA-005); browser permission prompt not triggered in QA |
| P2-11 | Notification center settings sheet / category prefs | Student B | **NOT TESTED** | Not opened; mutating settings avoided |
| P2-12 | Bookmarks page empty state | Student B / 1440×900 | PASS | Empty state renders; no saved-item flows tested |
| P2-13 | Safety Centre informational content | Student B / 1440×900 | PASS | Community guidelines, Privacy, Blocked accounts, Reports you sent sections render; screenshot `13` |
| P2-14 | Safety Centre actions (report/block/unblock submit) | Student B | **NOT TESTED** | Mutations avoided; no reports sent |
| P2-15 | My College page (college header, tabs, stats, people/community links) | Student B / 1440×900 | PASS WITH ISSUES | Renders college info and tabs; contains test-like content/profiles (QA-004); screenshot `07` |
| P2-16 | Campus Pulse page (active poll/quizzes, hot takes) | Student B / 1440×900, 390×844 | PASS WITH ISSUES | Renders “No poll is scheduled right now”, 3 quizzes, hot takes feed; includes test content (QA-004); quiz start/vote NOT TESTED (points side effects) |
| P2-17 | Leaderboard page renders | Student B / 1440×900 | PASS | Leaderboard list/empty placement state renders; screenshot `06` |
| P2-18 | Marketplace grid renders listings and filters | Student B / 1440×900, 390×844, 360×800 | PASS WITH ISSUES | Grid renders listings (including pre-existing test listings QA-004); mobile tab strip scrollbar/clipping QA-008; screenshots `05`, `28` |
| P2-19 | Marketplace item detail / search / sell flow | Student B | **NOT TESTED** | Detail actions/search/sell flow would mutate or need further UI path; avoided |
| P2-20 | Auth login screen & empty-submit validation | Guest / 1112×626 | PASS | Empty submit shows inline `Enter a valid email address.`; password visibility toggle and Forgot password/Sign up links render |
| P2-21 | Guest post gate (“Join CAMPUS to create posts, polls and confessions”) | Guest / 1112×626 | PASS | Clicking `Create post` opens gated modal with explicit read-only explanation and Join links; no post form shown |
| P2-22 | Guest read-only surfaces: Home, Communities, Opportunities, Advertising lock | Guest / 1112×626 | PASS | Guest sees read-only banner; Advertising shows “Sign in to open Brand Studio”; Communities/Opportunities render read-only |
| P2-23 | Sign out / re-login flow through UI | Student B | **NOT TESTED** | Separate clean origin used for guest state; sign-out button not clicked in QA session to avoid disturbing session/state |
| P2-24 | Profile edit / follow / like / comment / bookmark writes | Student B | **NOT TESTED** | All mutate production data; prohibited by QA safety rules |
| P2-25 | Settings/account preferences changes | Student B | **NOT TESTED** | Mutating preferences avoided |

---

## Phase 3 — Communities

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P3-01 | Communities Discover list/cards/categories render | Student B / 1440×900, 768×1024, 390×844, 360×800 | PASS WITH ISSUES | Cards render with member/join/request actions; pre-existing test communities dominate list (QA-004); mobile category strip clipped/scrollbar QA-008; screenshots `02`, `25`, `38`, `42`, `49` |
| P3-02 | Open Campus Test Circle community detail | Student B / 1440×900, 390×844 | PASS | Card title link opened detail; header shows name, Moderator badge, 5 members, tabs |
| P3-03 | Community Feed tab (read posts/composer) | Student B / 1440×900, 390×844 | PASS | Posts load with author/time/actions; composer visible; screenshots `17`, `35` |
| P3-04 | Community Chat tab (read messages) | Student B / 1440×900, 390×844 | PASS | Chat history and “Load earlier messages” render; no messages sent; no page-level overflow; screenshots `18`, `36` |
| P3-05 | Community Resources tab | Student B / 1440×900, 390×844 | PASS | Resource list (`CAMPUS communities test link`) and empty/add controls render; screenshot `19` |
| P3-06 | Community Events tab | Student B / 1440×900, 390×844 | PASS | Past event `Live-test meetup`, RSVP states/counts render inline; screenshots `20`, `36` related capture |
| P3-07 | Community Members tab | Student B / 390×844 | PASS | Member list shows roles: Campus Admin (Owner), Student B (Moderator), other test accounts; no membership writes made; screenshot `21` (desktop equivalent) |
| P3-08 | Community About tab | Student B / 390×844 | PASS | Description/rules render; moderator management panel (`Leave`, `Manage Community`, `Edit Community`, `Moderation Reports`) shown for Student B as moderator; screenshot `22` (desktop equivalent) |
| P3-09 | Guest preview of Communities (hidden/private behavior) | Guest / 1112×626 | PASS WITH ISSUES | Guest sees public `Campus Test Circle` and private `Campus Test Vault` request cards; hidden `Campus Test Ghost` not shown to guest. Test fixtures themselves remain a QA-004 issue |
| P3-10 | Role-gated community management controls (member vs moderator vs guest) | Student B (moderator) / Guest | PASS | Moderator controls shown to Student B (consistent with Member list); guest gets Join/Request prompts; no mutation triggered |
| P3-11 | Create community flow | Student B | **NOT TESTED** | Mutation (production write) avoided; only UI button observed |
| P3-12 | Join / Request / Leave / Manage / Edit community flows | Student B / Guest | **NOT TESTED** | Mutations avoided; request buttons not submitted |
| P3-13 | Community post/comment/reaction/like writes, chat send | Student B | **NOT TESTED** | Mutations avoided |
| P3-14 | Community event schedule/edit/delete forms | Student B (moderator) | **NOT TESTED** | Would create/modify production events; avoided |

---

## Phase 4 — Events

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P4-01 | Events page shell, header, tabs, filters render | Student B / 1440×900, 1366×768, 768×1024, 390×844 | PASS WITH ISSUES | Renders hero, search, tabs (Discover/For You/My College/Following/Upcoming/Past/Registered/My Tickets/Saved/My Events), category chips, filters; mobile tab scrollbar/edge clipping QA-008; screenshots `03`, `26`, `43`, `50` |
| P4-02 | Events default/For You/Discover state | Student B / all viewports | PASS | Shows honest empty state “No events found” for upcoming/For You because only past events exist in this production dataset; not counted as a failure |
| P4-03 | Events → Past tab lists completed events | Student B / 1366×768 | PASS | `DM 2.0 Acceptance Meetup` and `Live-test meetup` render with date/venue/category; screenshot `55` |
| P4-04 | Events → Registered / Saved / Following tabs | Student B / 1366×768 | PASS | Registered shows Live-test meetup; Saved shows DM 2.0 Acceptance Meetup; Following shows Live-test meetup |
| P4-05 | Event card → Event Detail navigation | Student B / 1366×768 | PASS | Clicking `Live-test meetup` title opens EventDetail with date/time/timezone, venue, community, organizer, completed banner, attendee summary, organizer ticketing and tools panel; screenshot `54` |
| P4-06 | Moderator/organizer tools visibility on event detail | Student B (moderator of community) | PASS | Organizer tools (`Add Ticket Tier`, `Edit event`, `Cancel event…`) shown to Student B; Member list confirms Student B is moderator of `Campus Test Circle`, so this is consistent with role, not flagged as privilege issue |
| P4-07 | Create Event modal opens from Events page | Student B / 1440×900 | PASS WITH ISSUES | Wizard modal opens over Events; step 1/2 renders; screenshot `23` |
| P4-08 | Create Event step-1 negative validation (empty title → Next) | Student B / 1440×900 | PASS | Inline alert `Give the event a title (3+ characters).` displayed; no event created |
| P4-09 | Create Event submission / publish | Student B | **NOT TESTED** | Would mutate production data; not submitted |
| P4-10 | Event RSVP (Going/Interested), Save, Report, Share | Student B / Guest | **NOT TESTED** | All are writes/messages to production; not clicked |
| P4-11 | Event edit / cancel / delete lifecycle | Student B (moderator) | **NOT TESTED** | Mutating controls observed only (`Edit event`, `Cancel event…`, `Delete`) |
| P4-12 | Event ticketing (Add Ticket Tier, issued tickets, payouts) | Student B (moderator) | **NOT TESTED** | Would create/modify production ticketing records and payment flows |
| P4-13 | Attendee CSV export | Student B (moderator) | **NOT TESTED** | Download not triggered; potential personal data export |
| P4-14 | Calendar view toggle | Student B | **NOT TESTED** | Toggle present (`Calendar day` button); list view verified only |
| P4-15 | Global event search query/filter application | Student B | **NOT TESTED** | Filters/search controls render; no query applied |

---

## Phase 5 — Careers / ATS (Opportunities)

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P5-01 | Opportunities page shell renders (“CAMPUS CAREERS / Jobs, Internships & Campus Hiring”) | Student B / 1440×900, 1366×768, 768×1024, 390×844, 360×800 | PASS WITH ISSUES | Header, Refresh, tabs (Explore/Internships/My College/Remote/Saved/My Applications/Career Profile), search, type/mode/level/sort selects, empty state render; mobile tab strip scrollbar/clipping QA-008; screenshots `04`, `27`, `39`, `44`, `51` |
| P5-02 | Opportunities empty state and non-broken rendering | Student B / all target viewports | PASS | Shows “No matching opportunities found. Try clearing a filter.” / no matching opportunities; no uncaught errors |
| P5-03 | Opportunities tab navigation | Student B | **NOT TESTED** | Tabs rendered but not clicked beyond default Explore; content reads as empty for Explore |
| P5-04 | Job search / type / mode / level / sort filter interactions | Student B | **NOT TESTED** | Controls rendered only; no filter combinations applied/verified |
| P5-05 | Job detail view | Student B | **NOT TESTED** | No visible job cards to open in default state; avoid creating/publishing data |
| P5-06 | Apply to opportunity / save / withdraw application | Student B | **NOT TESTED** | Mutations avoided; no QA job postings created |
| P5-07 | Candidate Career Profile editor / resume upload | Student B | **NOT TESTED** | Tab present; upload/editor not opened; mutation/upload not tested |
| P5-08 | ATS candidate, application, interview, assessment pages (recruiter side) | Org/recruiter role | **BLOCKED** | QA member has no organization workspace or recruiter permissions; creating org is a prohibited production write |

---

## Phase 6 — Placement cell

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P6-01 | Placement cell/recruiter access from QA member account | Student B (member) | **BLOCKED** | No org workspace (`Org Studio`: “No organization workspaces yet”); no placement-cell role/workspace available without creating one |
| P6-02 | Placement cell job publishing / applicant review / interview scheduling | Placement cell / org staff | **BLOCKED** | Requires authorized organization/placement-cell QA account and production writes; not available |
| P6-03 | Placement cues visible in Opportunities UI | Student B | PASS | “My College”, “Post a Job” CTA labels/sections visible in Opportunity header; no placement workflow executed |

---

## Phase 7 — Organization workspace

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P7-01 | Org Studio page renders empty state | Student B / 1440×900, 768×1024, 390×844 | PASS | Screenshot `15` (desktop), `46` (tablet), `32` (mobile); typography/subtitle and Create Organization CTA render; no horizontal overflow |
| P7-02 | Org Studio copy: “No organization workspaces yet” | Student B / all | PASS | Empty state and creation guidance render |
| P7-03 | Org workspace switcher: only personal workspace available | Student B / 1440×900 | PASS | Workspace menu shows only `Student B — Personal profile` (active); selecting it flashes `Switched to personal Student workspace.`; no org workspace exists to switch to |
| P7-04 | Create Organization flow | Student B | **NOT TESTED / BLOCKED** | Would mutate production data; not opened/submitted |
| P7-05 | Org dashboard, member management, verification request, placement/ATS panels, org billing | Org role | **BLOCKED** | No org workspace/membership on QA member; creating one would be a production write |
| P7-06 | Org invitation acceptance / workspace role changes | Org role | **NOT TESTED** | No invites/workspaces available; mutations avoided |

---

## Phase 8 — Brand Studio / monetization / Razorpay

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P8-01 | Brand Studio page renders from sidebar `Advertising` | Student B / 1440×900, 1366×768, 768×1024, 390×844, 360×800 | PASS WITH ISSUES | Hero step card, Create Brand ID form fields (brand name, handle, category, tagline, bio, website, Instagram, contact, verification checkbox) render; naming mismatch Advertising vs Brand Studio QA-007; screenshots `14`, `31`, `40`, `45`, `52` |
| P8-02 | Brand Studio mobile layout / no overflow | Student B / 390×844, 360×800 | PASS | Form stacks cleanly; no horizontal overflow; screenshots `31`, `40` |
| P8-03 | Brand ID creation form validation/submission | Student B | **NOT TESTED** | Would create brand record in production; not submitted |
| P8-04 | Guest Advertising lock state | Guest / 1112×626 | PASS | Locked hero with “Sign in to open Brand Studio”; no brand form shown |
| P8-05 | Razorpay key mode (test vs live) confirmation | System | **BLOCKED** | Frontend has no Razorpay keys; server-side `RAZORPAY_KEY_ID` mode unknown; creating an order to discover `checkoutKeyId` is a production write/payment risk and was not attempted |
| P8-06 | Payment checkout sheet UI / Razorpay checkout launch | Student B | **BLOCKED** | No test-mode confirmation and no QA payment order (`payment_orders` visible count 0); static inspection of `PaymentCheckoutSheet.tsx` only: would call `createProviderCheckoutSession(orderId)`, load `checkout.razorpay.com/v1/checkout.js`, then verify signature. Not executed |
| P8-07 | Create payment order / capture / verify / refund flows | Student B | **BLOCKED / NOT TESTED** | Real money/provider risk; no live Razorpay credentials used; webhook signature auth denial verified only |
| P8-08 | payment-checkout Edge Function unauthenticated access | Anonymous probe | PASS | `401 {"error":"unauthorized"}` with no auth and with public apikey only |
| P8-09 | payment-checkout Edge Function authenticated invalid action | Student B / QA probe | PASS | `400 {"error":"unsupported_action"}`; no order created |
| P8-10 | payment-webhook invalid signature rejection | Anonymous probe | PASS | `401 {"error":"invalid_webhook_signature","result":{"reason":"invalid_signature","applied":false}}` |
| P8-11 | Payment orders / billing data visible to member | Student B | PASS | Read-only head count for `payment_orders` = 0; no billing leakage observed |
| P8-12 | Brand campaigns, QR pass, ad review/admin analytics, event ticketing checkout | Student B / Admin | **NOT TESTED / BLOCKED** | Requires brand/org/admin data & writes; Ads Admin is staff-only; not exercised |

---

## Phase 9 — Campus Games

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P9-01 | Campus Games shell renders and lists titles | Student B / 1440×900, 390×844 | PASS | Header/XP/level, Games/Leaderboard/Play Areas tabs, featured `Real-World Manhunt`, “All Games 7 titles”, PLAYABLE/Coming Soon badges render; screenshots `09`, `29` |
| P9-02 | Mobile games layout | Student B / 390×844 | PASS WITH ISSUES | Cards/featured panel stack; top tab strip horizontal scrollbar/clipping QA-008; no page-level overflow |
| P9-03 | Enter Real-World Manhunt / Join Code / launch game | Student B | **NOT TESTED** | Would create live game sessions/multiplayer state; native GPS/3D map out of scope |
| P9-04 | Games Leaderboard / Play Areas / Stats & History tabs | Student B | **NOT TESTED** | Tabs rendered only; inner views not exercised |
| P9-05 | Truth or Dare / other game titles | Student B | **NOT TESTED** | Listed with PLAYABLE/Coming Soon status; not launched |
| P9-06 | Game invites / multiplayer / native maps | Student B | **NOT TESTED** | Requires live participants/rooms and native verification; avoided in production |

---

## Phase 10 — Staff Console

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P10-01 | Staff Console hidden from member navigation | Student B (member) / all | PASS | No Staff Console item shown in sidebar/mobile menu; `isStaff` false for role `member` |
| P10-02 | Staff Console route guard fallback for members | Student B / static | PASS | `App.tsx`: `isStaff ? <StaffConsole/> : <SectionPage name="Staff Console" …/>`; member cannot render StaffConsole through shell state |
| P10-03 | Member RLS probes against Staff Console-style counts | Student B (member) | PASS | `profiles` suspended count = 0, `organizations` count = 0; no elevated data returned |
| P10-04 | Live Staff Console workflows (dashboard, reports/moderation, organization verification review, payments/refunds, ads review) | Staff role | **BLOCKED** | Both dedicated QA accounts are `member`; no dedicated staff/super-admin QA account provided; real owner account was not used |
| P10-05 | Staff console on mobile/desktop | Staff role | **NOT TESTED** | Inaccessible without staff QA account |

---

## Phase 11 — Mobile & responsive matrix

| ID | Workflow / check | Role / viewport | Status | Evidence / notes |
|---|---|---|---|---|
| P11-01 | 1440×900 desktop layout across 23 screens/flows | Student B | PASS WITH ISSUES | Desktop 3-column layout; no page-level horizontal overflow; issues QA-001/002/003/004/007. Screenshots `01`–`23`, `56`–`59` |
| P11-02 | 1366×768 desktop layout | Student B | PASS | Sidebar/right rail/main fit; doc client width 1351 = scrollWidth 1351; event detail/past list render; screenshots `48`–`55` |
| P11-03 | 768×1024 tablet layout | Student B | PASS | Compact icon-only left rail (78px in-frame), top search/workspace, main content fits (client width 768 / main 688); no horizontal overflow; screenshots `41`–`47` |
| P11-04 | 768×1024 Communities, Events, Opportunities, Brand Studio, Org Studio, Profile | Student B | PASS WITH ISSUES | All render without overflow; mobile-style horizontal strips begin to clip; test data present; screenshots `42`–`47` |
| P11-05 | 390×844 mobile layout across 11 screens + community detail tabs | Student B | PASS WITH ISSUES | Bottom nav (Home/Discover/Create/Chats/Profile), top bar, stacked content; doc scrollWidth 390 = clientWidth 390 across Home, Communities, Events, Opportunities, Marketplace, Games, Pulse, Brand Studio, Org Studio, Profile, Notifications, community Feed/Chat/Resources/Events/Members/About; issues QA-001/004/005/008; screenshots `24`–`36` |
| P11-06 | 360×800 small mobile layout | Student B | PASS WITH ISSUES | No page-level overflow (360=360); Home/Communities/Opportunities/Brand Studio render; compact touch targets (~19–23px high text buttons) QA-005; screenshots `37`–`40` |
| P11-07 | Mobile navigation drawer open/close and navigation | Student B / 390×844, 360×800 | PASS | Hamburger opens drawer; items navigate to Communities/Opportunities/Brand Studio/Org Studio/Profile; drawer closes after selection; no overflow |
| P11-08 | Mobile bottom navigation bar | Student B / 390×844, 360×800 | PASS | Home/Discover/Create/Chats/Profile; Home/Communities/Events/Opportunities wired via bottom nav/drawer; create button centered |
| P11-09 | Mobile community detail tabs (Feed, Chat, Resources, Events, Members, About) | Student B / 390×844 | PASS | Each tab renders in-frame with `documentElement.scrollWidth === clientWidth === 390`; Chat/Resources/Events/Members/About observed; internal vertical scroll contained |
| P11-10 | Mobile touch target audit | Student B / 390×844, 360×800 | **FAIL** | “Not now” 59×18 CSS px; community title buttons 19px high at 360; multiple chip/action buttons 22–23px high (QA-005) |
| P11-11 | Exact viewport capture via scaled same-origin iframe harness | QA tooling | PASS | Verified `window.__qa` reports 1440/1366/768/390/360 widths with scale to fit browser viewport; 60 screenshots produced at exact target dimensions |
| P11-12 | Safe-area/notch, real touch gestures, orientation change, virtual keyboard | Real mobile browser/device | **NOT TESTED** | Desktop Chromium emulation via scaled iframe cannot faithfully validate hardware safe areas/keyboards/gestures |
| P11-13 | Native Android lock-screen / background push / notification permission lifecycle | Android device | **NOT TESTED / BLOCKED** | Browser emulation cannot verify; must be validated on Android build with dedicated test users |

---

## Phase 12 — Security / negative testing & performance / reliability

| ID | Workflow / check | Role / environment | Status | Evidence / notes |
|---|---|---|---|---|
| P12-01 | Empty-credential login validation | Guest / 1112×626 | PASS | Clicking Log in with empty fields yields inline alert `Enter a valid email address.`; no bypass |
| P12-02 | Guest write-gate (`Create post`) | Guest | PASS | Gated informational modal shown; no composer; no post created |
| P12-03 | Guest Brand Studio gate | Guest | PASS | Locked hero with sign-in CTA; form not rendered |
| P12-04 | Edge Function unauthenticated/anon-only call rejection | Anonymous | PASS | `payment-checkout` returns 401 unauthorized for missing/anon-only auth |
| P12-05 | Edge Function malformed/unsupported action handling | Student B | PASS | `400 {"error":"unsupported_action"}`; no state change |
| P12-06 | Webhook signature verification rejection | Anonymous | PASS | `payment-webhook` returns 401 invalid_webhook_signature/applied false |
| P12-07 | Member access to staff-scoped organization/payment data | Student B (member) | PASS | Read-only counts: `organizations` 0, `payment_orders` 0, suspended `profiles` 0; own-scoped session only |
| P12-08 | Hidden/private community exposure to guest | Guest | PASS WITH ISSUES | Hidden `Campus Test Ghost` absent from guest Discover; private `Campus Test Vault` appears with Request CTA (expected discovery of private community, but content is test fixture QA-004) |
| P12-09 | Client bundle secret scan (static, read-only) | QA read-only | PASS | No service-role key or Razorpay secret values found in `src`; only public `VITE_*` config and server key names in code/tests |
| P12-10 | Password reset / login enumeration / auth brute-force | Security test | **NOT TESTED** | Out of safe browser QA scope; would touch real auth/email infrastructure |
| P12-11 | XSS / injection / CSRF / deep-link tampering / IDOR write attempts | Security test | **NOT TESTED** | No offensive mutation/payload testing beyond safe access gates; not a penetration test |
| P12-12 | Console runtime errors across tested navigation | Student B / Guest | PASS WITH ISSUES | No uncaught JS exceptions surfaced in tested screens; console only resource 400/404 errors (QA-002, QA-006) and navigation/BFCache websocket closures from harness navigation |
| P12-13 | Network failure inventory | Student B | PASS WITH ISSUES | Storage signed media 400s; favicon 404; one backblaze playback `ERR_CONTENT_LENGTH_MISMATCH` observed during concurrent page navigation (likely aborted stream, not reproduced as a functional blocker); Supabase REST/RPC and Edge auth probes returned expected 200/400/401 |
| P12-14 | Local page timing & asset counts (indicative only) | Student B / desktop | PASS | Navigation Timing on main tab: DOMContentLoaded ~298 ms, load ~302 ms; 212 resource entries (~33 KB transferred due to local/cached dev assets). Not a production network benchmark |
| P12-15 | API response timing stability | Student B | PASS WITH ISSUES | Notifications RPC ~730–768 ms during initial open; other REST HEAD ~133–185 ms; no timeouts observed; media 400s persist; performance budget not defined |
| P12-16 | Repeated reload/navigation reliability | QA run | PASS | 20+ page loads/navigations across 3 browser tabs and 5 viewports without blank screens/crashes; only transient browser-evaluate “target navigated” automation hiccups tied to navigation/reload timing |
| P12-17 | Offline / slow-network / timeout recovery | QA | **NOT TESTED** | No throttling/offline simulation or error-boundary testing performed |
| P12-18 | Long-running session / memory leak / soak | QA | **NOT TESTED** | Short QA session only |
| P12-19 | Production data mutation audit | QA | PASS | No QA-created records: no posts, comments, communities, events, jobs, orgs, brands, chats, reports, payments, uploads, or Edge function changes; QA-prefixed content count observed 0 for `posts`/`organizations`/`payment_orders`; no cleanup needed for QA-created rows |
| P12-20 | Cleanup inventory prepared for pre-existing leftovers | QA | PASS | Existing test-like production records catalogued in report for manual review; no deletes performed |
| P12-21 | Payment performance / checkout load / webhook load | QA | **NOT TESTED / BLOCKED** | Payment flows blocked by mode confirmation |
