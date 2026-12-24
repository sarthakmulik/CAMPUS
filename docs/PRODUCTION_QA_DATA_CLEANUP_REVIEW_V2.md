# Production QA Data Cleanup Review — V2 (`QA-004`)

**Date:** 2026-12-23  
**Status:** Read-only refreshed inventory & dependency review ONLY — **ZERO production records, storage blobs, accounts, or statuses were modified, hidden, archived, or deleted.**  
**Supersedes:** [PRODUCTION_QA_DATA_CLEANUP_REVIEW.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW.md) (which had an outdated Marketplace snapshot from `@test1`'s COEP scope only).

---

## 1. Key Refresh Findings

Why V1 differed from OpenCode QA's production snapshot:
1. Marketplace RLS/RPC scoping (`0019_marketplace.sql`) filters listings by `(owner_id = auth.uid() OR (status = 'active' AND (audience = 'global' OR audience = 'college' matching viewer's college_id)))`. Under `@test1` (`college_id: COEP`), `Draft bicycle listing` (owned by `@student_b_test`, draft status) and IIT Bombay college-scoped/owner listings were hidden by RLS, whereas `@student_b_test` (`college_id: IIT Bombay`) sees **all 7 rows**.
2. Public feed/clubs queries also show **`Campus Test Ghost`** (hidden community, observed by `@student_b_test`/search) and **`35`** posts/reels returned to `@test1` via `list_public_posts`, including numerous `@probe_mcl26`, `@notifprobe1campustest`, `@student_b_test`, `@test1`, `@test3`, and `@campus` test fixtures.
3. **Zero cleanup has occurred yet**, so **QA-004 remains open (`NOT FIXED`)** until an approved data-owner maintenance window executes the cleanup safely.

---

## 2. Profiles (`public.profiles`, 17 Observed Accounts)

| Account | Display Name | Profile UUID | Role / College | Review Classification & Dependencies |
| :--- | :--- | :--- | :--- | :--- |
| `@campus` | `Campus Admin` | `519a0307-d20e-44a8-a5d7-7af000dc9c47` | `super_admin` / none | **Admin / DO NOT DELETE.** Owns `Campus Test Circle`, `Campus Test Vault`, `Admin*` listings, events (`DM 2.0 Acceptance Meetup`, `Live-test meetup`), and multiple posts/reels. |
| `@harrystyles` | `Sarthak Mulik` | `0c7e8ec9-4427-4969-93b9-c6cd89a30749` | `member` / COEP | **DO NOT DELETE (Founder/Real user).** Member of `Campus Test Circle`. |
| `@pranavsalunkhe162` | `Aarav Kulkarni` | `924dbb96-cdf0-49aa-a77a-245ed6175f56` | `member` / COEP | **DO NOT DELETE without human confirmation.** Real human name profile. |
| `@hun` | `H .` | `bc528487-7449-43e3-9b4e-97230a5bb233` | `member` / COEP | **Needs Admin Review.** Minimal profile; confirm whether real user or internal tester before touching. |
| `@hunbun` | `hun bun` | `d95967d3-bae3-4e45-a10f-ee83e83de046` | `member` / `2255be12-...` | **Needs Admin Review.** Confirm whether real user or internal tester before touching. |
| `@test1` | `test1 bot` | `d41591cc-859f-4c8a-b892-020531f2a1c6` | `member` / COEP | **Active QA Account.** Member of `Campus Test Circle`; owns reel `649d0f4c-...` (`Cute cat`), posts `385cf826...`, `7fda13f4...`, etc. Retain or archive posts only when retiring QA fixtures. |
| `@student_b_test` | `Student B` | `1b345602-eca0-48b5-87cf-99eecf1fd024` | `member` / IIT Bombay | **Active QA Account.** Mod in `Campus Test Circle`, owner of `IIT Test Hub`, owns `Draft bicycle listing`, `Desk lamp with photo (updated)`, `Badminton racket for headphones`, polls, and 38 notifications. |
| `@test2` | `Test 2` | `645b9259-b745-4c8b-bf6c-d9d2dd382f0d` | `member` / `f887ed6a-...` | **Needs Admin Dependency Check.** Inspect posts/messages/follows before retiring. |
| `@test3` | `Test 3` | `16f99ca1-1568-4492-92a9-0067f74600cc` | `member` / `2255be12-...` | **Needs Admin Dependency Check.** Member of `Campus Test Circle`; owns `Just testing purpose` reel (`e2c5d649-...`, B2 storage) & `Gg` (`c20b8139-...`, ImageKit), comments/likes, and avatar file. |
| `@qavoice1792516665680` | `qa-voice-1792516665680` | `8fe07c73-9e7c-4a69-b8b7-3b911978b391` | `member` / none | **Admin Review (Automated probe).** Appears in Search/Who-to-follow. Check `call_sessions` FKs before deleting. |
| `@rlsprobe1` | `RLS Probe` | `4e5f43c7-6ac4-47d2-9d20-1f7fe5e3cdfd` | `member` / none | **Admin Review (Automated probe).** Appears in Who-to-follow. |
| `@lbprobe1` | `lb-probe-1` | `cd2635ed-2bef-476c-8d72-2944fbd44422` | `member` / none | **Admin Review (Automated probe).** Appears in Who-to-follow / notifications suggestions; check `leaderboard` ledger FKs. |
| `@notifprobe1campustest` | `Notif Probe` | `f9500db1-a0e6-405d-8781-457c9bad5d1d` | `member` / IIT Bombay | **Admin Review (Automated probe).** Authored public mention post `aea7fb33-...` and follow notification to `@student_b_test`. |
| `@probe_mcl26` | `Probe MyCollege` | `eda34c76-ce17-4170-9ece-712e57d5d206` | `member` / COEP | **Admin Review (Automated probe).** Authored >= 12 visible test posts/polls (`Probe M18...`, `MODPROBE...`, `MEDIA-AUDIT-FIXTURE...`) and `media` objects. |
| `@audit_rx01` | `Audit Receiver` | `c1516c62-035c-4ef1-a415-3198ca54901f` | `member` / `8b563070-...` | **Admin Review (Audit probe).** Appears in Search. |
| `@audit_rx02` | `Audit Receiver2` | `b6590b1f-224a-4e6f-93e5-3b3450d605f9` | `member` / `8b563070-...` | **Admin Review (Audit probe).** Appears in Who-to-follow. |
| `@pass2visitor1797465449914` | `pass2.visitor.1797465449914` | `8d12de6b-f6aa-4d90-8f2e-37b648f4deb7` | `member` / none | **Admin Review (Pass 2 onboarding probe).** Check minimal dependencies before removal. |

---

## 3. Communities (`public.clubs`, 4 Active Unarchived Rows)

| Name | UUID / Slug | Visibility / Scope | Creator / Members Observed | Dependencies & Admin Action Needed |
| :--- | :--- | :--- | :--- | :--- |
| **Campus Test Circle** | `666c3286-ec58-4c63-b51f-0eec7de6d13d` (`campus-test-circle`) | `public` / `global` | Owner: `@campus`. Mod: `@student_b_test`. Members: **`@harrystyles` (human)**, `@test1`, `@test3`. | Visible in Popular Communities & Search. Holds community posts, DM2.0 club chat history, and linked event `Live-test meetup`. **Requires owner/founder sign-off; prefer `archive_club` over hard delete.** |
| **Campus Test Vault** | `151dc62a-f273-4e5e-8485-6e39818a030c` (`campus-test-vault`) | `private` / `global` | `created_by`: `@campus` (`519a0307...`), 1 member. | Visible in Popular Communities & discovery. **Owner `@campus` review before `archive_club` / removal.** |
| **IIT Test Hub** | `80756c7d-f853-4912-83e4-ed7682ec94ff` (`iit-test-hub`) | `public` / `college` (IIT Bombay) | `created_by` & owner: `@student_b_test`, 1 member. | Visible in IIT Bombay discovery & Popular Communities. **Owner `@student_b_test` / admin review to archive.** |
| **Campus Test Ghost** | Observed via `@student_b_test` / Popular Communities | `hidden` | Not returned in `@test1` `list_clubs` / `clubs` table SELECT. | Visible inside Popular Communities rail (`docs/POST_REMEDIATION_INDEPENDENT_QA.md` §5). **Requires `postgres`/service-role inspection of `public.clubs` to confirm `id`, `created_by`, and dependencies before archival.** |

---

## 4. Marketplace Listings (`public.marketplace_listings`)

Observed combined set across `@test1` (`list_listings`, COEP scope) and `@student_b_test` (IIT Bombay + self-owned drafts, reported in independent QA):

| Title | UUID / Slug *(if verified)* | Owner / Scope / Status | Notes & Admin Action Needed |
| :--- | :--- | :--- | :--- |
| **`Admin college notes set`** | `fcfc0cfd-a18c-4930-b54b-aaeeb56b0827` (`admin-college-notes-set-fc7055b1`) | `@campus`, `audience: college` (COEP), `status: active`, free, `images: []` | Visible to COEP users (`@test1`), hidden from IIT Bombay (`@student_b_test`). Owner `@campus` review to retire/delete. |
| **`Admin test gaming mouse`** | `9e2fee22-85d6-42e6-8c77-3f0cf45b4835` (`admin-test-gaming-mouse-ef36bdf4`) | `@campus`, `audience: global`, `status: active`, ₹600, `images: []` | Explicitly test-titled (`"Admin test..."`), globally visible. Owner `@campus` review to retire/delete. |
| **`Draft bicycle listing`** | Observed in `@student_b_test` Marketplace UI *(draft/owner-only, hidden from `@test1`)* | `@student_b_test` *(inferred from draft RLS visibility; verify `owner_id` in SQL)* | Explicitly flagged in QA-004 (`"Draft bicycle listing"`). **Must verify `owner_id` and `images` via service-role SQL before deletion via official `delete_listing` / owner session.** |
| **`Desk lamp with photo (updated)`** | `9d641672-...` *(owner `@student_b_test` in QA screenshots)* | `@student_b_test`, `status: active`, ₹275, `images: [1b345602-.../1792352936964.png]` | Tied to QA-002 media-signing test; photo currently shows `"No photo uploaded"`. Retire only after QA-002 backend verification completes. |
| **`Badminton racket for headphones`** | `939abd16-fdc5-47fb-b115-aa2e0185b918` (`badminton-racket-for-headphones-b708b259`) | `@student_b_test`, `audience: global`, `status: active`, swap, `images: []` | Seed/fixture swap listing; admin review whether to keep as sample or retire. |
| **`Ncert physics set free`** | Observed in `@student_b_test` UI *(hidden from COEP `@test1`)* | Likely IIT Bombay `college`-scoped active seed listing | **Needs SQL verification (`SELECT id, owner_id, audience, college_id, status FROM public.marketplace_listings`)** to confirm whether intentional seed vs test data. |
| **`Looking for engineering maths textbook`** | Observed in `@student_b_test` UI *(hidden from COEP `@test1`)* | Likely IIT Bombay `college`-scoped active seed listing | Same as above — verify owner & intended retention before removing. |
| **`Casio FX-991ES Plus calculator`** | Observed in `@student_b_test` UI (`sold`) | Likely IIT Bombay `sold` seed/test listing | Same as above — verify owner & dependencies (`saved_listings`, chats) before removing. |

---

## 5. Events (`public.events`)

| Title | ID / Slug | Owner / Link | Status / Date | Notes |
| :--- | :--- | :--- | :--- | :--- |
| **`DM 2.0 Acceptance Meetup`** | `f2d80522-0acd-42ea-8f23-d3b0e8c25f33` (`dm-2-0-acceptance-meetup-2ec525`) | Organizer: `@campus` (`519a0307...`) | Published past event (`2026-10-27`), `going_count: 1`, no club link | Visible in Events → Past (Desktop & Mobile). Has 1 RSVP; review `event_rsvps` & shared chat messages referencing `f2d80522...` before removal. |
| **`Live-test meetup`** | `4565491c-e51b-447a-b8a9-3788f6b268dd` (`live-test-meetup-872973`) | Organizer: `@campus` (`519a0307...`), Club: `Campus Test Circle` (`666c3286...`) | Published past event (`2026-10-19`), `interested_count: 1`, `audience: community` | Visible in Events → Past for members of `Campus Test Circle`. Clean up via club/event RPC when retiring `Campus Test Circle` fixtures. |

---

## 6. Visible Test Posts, Polls, Confessions & Reels (`public.posts`)

`list_public_posts` returned **35** visible records to `@test1`. Notable test/probe subsets requiring owner/admin review:

1. **Test posts with Storage media objects (keep until QA-002 SQL fix is verified if still needed for re-testing):**
   - `649d0f4c-02d3-4cfe-8d35-f701d7f13f5a` (`@test1` reel `"Cute cat found nearby"`, `media/d41591cc-.../1793187795698.mp4`)
   - `d8ba43ce-23e6-45b7-86bb-ed3496ac41b2` (`@campus` reel `"Process of campus backend"`, `media/519a0307-.../1795858313681.mp4`)
   - `385cf826-aa49-47b3-afd3-57eada3d7ac2` (`@test1` post `"check"`, `media/d41591cc-.../1795897165972.webp`)
   - `7fda13f4-9a06-48ff-aaee-5bf2b273362a` (`@test1` post `"testing db"`, `media/d41591cc-.../1795897083702.jpg`)
   - `e2c5d649-c008-489b-b329-0dc432f71b74` (`@test3` reel `"Just testing purpose"`, Backblaze B2 video)
   - `7f177fd6-f49c-41a1-bd43-175e80e9f7ba` (`@test1` reel `"Testt"`, COEP-scoped Backblaze B2 video)
   - `8d2e6e32-eb07-4ee2-b284-8bb54fd15ca4` (`@test1` post `"college only"`, `media/.../1793130474577.png`)
   - `c20b8139-9a42-4fac-8914-7fb3040efc2d` (`@test3` post `"Gg"`, ImageKit public webp)

2. **Explicit automated probe posts/polls (`@probe_mcl26`):**
   - `Probe M18...` regression posts (`8a0d3ebc...`, `9317ba68...`, `a2c7767a...`, `866e8ec3...`, `cd371435...`, `f789823a...`, etc.), `Probe M18 poll...` (`a0c2ed8e...`, `74263c93...`), `MODPROBE college-scan...` (`8502adc7...`, `eeaf6072...`), and `MEDIA-AUDIT-FIXTURE anon-mint case` (`af475922...`).
   - All carry comment/like/poll-vote/media dependencies; clean via `postgres` admin review alongside associated `storage.objects` (`media`) blobs.

3. **Explicit QA confessions, mentions & polls:**
   - Anonymous confessions: `355f559d-...` (`"Anonymous QA: @notifprobe1campustest..."`), `cec7496b-...` (`"Page test: confessions..."`), `eb7cea09-...` (`"Polls and confessions QA — no real drama behind this one."`), `d765d2f0-...` (`"helloo"`, has comment `056bf578...` by `@test3`). Because confessions have `author_id = NULL`, removal requires privileged SQL/moderation review.
   - Mention QA post `aea7fb33-...` (`@notifprobe1campustest`) and QA polls `8ee95393...`, `e21a262c...`, `fb38540d...` (`@student_b_test`).
   - Ambiguous `@campus` poll `48b78804-...` and announcement posts (`601e0fd4-...` `"✨ CAMPUS — More than just an app!"`, `110baabd-...`) — **DO NOT remove without explicit `@campus` owner review**.

---

## 7. Next Action Required Outside Read-Only QA Scope

1. Run a **read-only privileged SQL check** (as database owner / Supabase Dashboard SQL Editor) across `clubs`, `marketplace_listings`, `events`, `posts`, `notifications`, `storage.objects`, `chat_messages`, and `payment_orders` to confirm hidden rows (`Campus Test Ghost`, `Draft bicycle listing`, `Ncert physics set free`, anonymous confession authors if audited, and any org/career records).
2. Schedule a **data-owner maintenance window** to:
   - Archive/delete approved test clubs (`IIT Test Hub`, `Campus Test Vault`, `Campus Test Ghost`, and `Campus Test Circle` only with `@campus` & `@harrystyles` awareness),
   - Remove test/draft marketplace listings (`Admin test gaming mouse`, `Draft bicycle listing`, `Admin college notes set`, etc.) via owner RPCs + Storage API blob cleanup,
   - Delete confirmed probe posts/events (`@probe_mcl26`, `@notifprobe1campustest`, past QA meetups) and retire disposable probe accounts via Auth Admin API **only after** switching QA runs onto a dedicated staging project (`docs/STAGING_SETUP_GUIDE.md`).
