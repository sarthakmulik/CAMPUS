# Production QA Data Cleanup Review (`QA-004`)

**Status:** Proposal & dependency review ONLY — **ZERO production rows, media objects, or accounts were modified or deleted.**  
**Target Supabase project:** `ggjdhqokzdidmucvxrgz` (`CAMPUS` production)  
**Verification basis:** Read-only PostgREST / RPC queries under `@test1` (`d41591cc-859f-4c8a-b892-020531f2a1c6`) plus read-only facts already established in `docs/LOCALHOST_PRODUCTION_QA_REPORT.md` (§11).

---

## 1. Executive Summary & Safety Principles

Production `CAMPUS` contains a mix of **known automated-probe / QA test records** and **records tied to ambiguous or human/admin accounts** (such as `@campus`, `@harrystyles`, `@pranavsalunkhe162`, `@hun`, `@hunbun`). Because production has live foreign-key relationships (`clubs` → `club_members`, `posts`, `conversations`, `community_resources`, `events`, `marketplace_listings`, `notifications`, `storage.objects`), ad-hoc `DELETE` statements risk breaking real users' conversations, removing founder/staff accounts, or leaving dangling storage objects.

Therefore:
1. **Do NOT bulk-delete** any record whose owner/participants include unconfirmed human accounts (`@harrystyles`, `@pranavsalunkhe162`, `@hun`, `@hunbun`) or system super-admin (`@campus` / `Campus Admin`).
2. **Archive rather than hard-delete** any public community (`clubs`) that has mixed membership or historical content, using `archive_club()` only after confirming with the community owner (`@campus` or `@student_b_test`).
3. **Never delete `storage.objects` directly via SQL** (`storage.protect_delete` / Supabase Storage API must remove blobs cleanly before or via Storage Admin API).

---

## 2. Inventory & Classification

### A. Profiles (`public.profiles`, 17 observed rows)

| Classification | Username / Handle | Display Name | Profile UUID | Role | Notes / Dependencies |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Safe-to-retire QA / probe** | `@qavoice1792516665680` | `qa-voice-1792516665680` | `8fe07c73-9e7c-4a69-b8b7-3b911978b391` | `member` | Ephemeral timestamped voice-call QA probe; no college set. |
| **Safe-to-retire QA / probe** | `@rlsprobe1` | `RLS Probe` | `4e5f43c7-6ac4-47d2-9d20-1f7fe5e3cdfd` | `member` | RLS verification probe; no college set. |
| **Safe-to-retire QA / probe** | `@lbprobe1` | `lb-probe-1` | `cd2635ed-2bef-476c-8d72-2944fbd44422` | `member` | Leaderboard probe; no college set. |
| **Safe-to-retire QA / probe** | `@notifprobe1campustest` | `Notif Probe` | `f9500db1-a0e6-405d-8781-457c9bad5d1d` | `member` | Notification verification probe (`college_id: 1fba2225-...`). |
| **Safe-to-retire QA / probe** | `@probe_mcl26` | `Probe MyCollege` | `eda34c76-ce17-4170-9ece-712e57d5d206` | `member` | My College M-probe account. |
| **Safe-to-retire QA / probe** | `@audit_rx01` | `Audit Receiver` | `c1516c62-035c-4ef1-a415-3198ca54901f` | `member` | Notification/audit receiver test account. |
| **Safe-to-retire QA / probe** | `@audit_rx02` | `Audit Receiver2` | `b6590b1f-224a-4e6f-93e5-3b3450d605f9` | `member` | Notification/audit receiver test account. |
| **Safe-to-retire QA / probe** | `@pass2visitor1797465449914` | `pass2.visitor.1797465449914` | `8d12de6b-f6aa-4d90-8f2e-37b648f4deb7` | `member` | Timestamped Pass 2 onboarding probe; no college set. |
| **Retain for ongoing QA** | `@test1` | `test1 bot` | `d41591cc-859f-4c8a-b892-020531f2a1c6` | `member` | Active primary QA account; owns public posts/reel (`649d0f4c-02d3-4cfe-8d35-f701d7f13f5a`) and membership in `Campus Test Circle`. |
| **Retain / review before delete** | `@test2` | `Test 2` | `645b9259-b745-4c8b-bf6c-d9d2dd382f0d` | `member` | Test member; verify no needed fixtures rely on it. |
| **Retain / review before delete** | `@test3` | `Test 3` | `16f99ca1-1568-4492-92a9-0067f74600cc` | `member` | Active member in `Campus Test Circle`; has avatar in `avatars` bucket and notification interactions (`post_like`, `post_comment`). |
| **Retain for ongoing QA** | `@student_b_test` | `Student B` | `1b345602-eca0-48b5-87cf-99eecf1fd024` | `member` | Moderator in `Campus Test Circle`, owner of `IIT Test Hub`, owner of Marketplace listings (`939abd16-...`, `9d641672-...`). |
| **DO NOT DELETE (Admin)** | `@campus` | `Campus Admin` | `519a0307-d20e-44a8-a5d7-7af000dc9c47` | `super_admin` | Platform super-admin; owns `Campus Test Circle`, official posts/reels, and `Admin*` listings. |
| **DO NOT DELETE (Human / Unknown)** | `@harrystyles` | `Sarthak Mulik` | `0c7e8ec9-4427-4969-93b9-c6cd89a30749` | `member` | Real founder/user name; member of `Campus Test Circle`. |
| **DO NOT DELETE (Human / Unknown)** | `@pranavsalunkhe162` | `Aarav Kulkarni` | `924dbb96-cdf0-49aa-a77a-245ed6175f56` | `member` | Real human/founder test profile. |
| **UNCERTAIN (Confirm first)** | `@hun` | `H .` | `bc528487-7449-43e3-9b4e-97230a5bb233` | `member` | Minimal profile (`college_id: 3ec5a237-...`); unclear if organic tester or real friend account. |
| **UNCERTAIN (Confirm first)** | `@hunbun` | `hun bun` | `d95967d3-bae3-4e45-a10f-ee83e83de046` | `member` | Unclear if organic tester or real friend account. |

---

### B. Communities (`public.clubs`)

| Community Name | ID / Slug | Scope / Privacy | Member Count | Observed Ownership & Members | Cleanup Recommendation |
| :--- | :--- | :--- | :---: | :--- | :--- |
| **Campus Test Circle** | `666c3286-ec58-4c63-b51f-0eec7de6d13d` (`campus-test-circle`) | `global` / `public` | 5 | Owner: `@campus` (`super_admin`). Mod: `@student_b_test`. Members: **`@harrystyles` (human/founder)**, `@test1`, `@test3`. Has community posts, club chat messages (`DM2.0`), and notifications. | **Hold / Archive with owner consent only.** Because `@harrystyles` is an active member and multiple fixtures depend on it, archive via `archive_club` rather than deleting if retiring it. |
| **Campus Test Vault** | `151dc62a-f273-4e5e-8485-6e39818a030c` (`campus-test-vault`) | `global` / `private` | 1 | Private; member list hidden from non-member `@test1`. Likely owned by `@campus` or `@student_b_test`. | Verify owner in SQL (`SELECT role, user_id FROM club_members WHERE club_id = '151dc62a-...'`) before archiving/deleting. |
| **IIT Test Hub** | `80756c7d-f853-4912-83e4-ed7682ec94ff` (`iit-test-hub`) | `college` (`IIT Bombay`) / `public` | 1 | Sole active member & owner: `@student_b_test`. Appears to every user scoped to IIT Bombay. | **Candidate for archival/removal** once Phase 6/8 community QA is done, since its `"Test"` title shows publicly in discovery. |
| **Campus Test Ghost** *(from QA inventory)* | Not visible to `@test1` via `list_clubs` | Likely `hidden` or `archived` | Unknown | Likely hidden/archived test fixture (`privacy = 'hidden'` or `archived_at IS NOT NULL`). | Inspect with service-role read-only query (`SELECT id, slug, privacy, archived_at FROM public.clubs WHERE name ILIKE '%test%'`) before any cleanup. |

---

### C. Marketplace Listings (`public.marketplace_listings`)

| Title | ID / Slug | Owner | Status | Media / Dependencies | Recommendation |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `Admin college notes set` | `fcfc0cfd-a18c-4930-b54b-aaeeb56b0827` (`admin-college-notes-set-fc7055b1`) | `@campus` (`519a0307...`) | `active` | No images | Mark `sold`/`removed` or archive via owner session (`@campus`) when retiring test listings. |
| `Admin test gaming mouse` | `9e2fee22-85d6-42e6-8c77-3f0cf45b4835` (`admin-test-gaming-mouse-ef36bdf4`) | `@campus` (`519a0307...`) | `active` | ₹600, no images | Same as above — visible `"test"` title in public Marketplace browse. |
| `Badminton racket for headphones` | `939abd16-fdc5-47fb-b115-aa2e0185b918` (`badminton-racket-for-headphones-b708b259`) | `@student_b_test` (`1b345602...`) | `active` | No images | Keep if Marketplace demo seed is desired; otherwise retire via `@student_b_test`. |
| `Desk lamp with photo (updated)` *(from QA audit)* | `9d641672-...` | `@student_b_test` | Unknown (`draft`/non-active or filtered from `@test1` browse) | References `media/1b345602-.../1792352936964.png` (70-byte test PNG returning 400 in signing) | Good candidate to delete (along with its 70-byte Storage object via Storage API) once QA-002 DB signing policy fix is verified. |

---

### D. Events & Posts/Reels

1. **Test events inventoried in QA report (§11):** `Live-test meetup`, `DM 2.0 Acceptance Meetup` (past events). Note: `list_events` (`upcoming` / `past`) returned `[]` for `@test1`, indicating those rows are either soft-hidden, past/college-restricted, or inaccessible because direct `events` `SELECT` currently returns `permission denied for function is_event_visible_to` for `@test1`. **Must inspect via `postgres` / service role** (`SELECT id, slug, title, created_by, starts_at FROM public.events WHERE title ILIKE '%test%' OR title ILIKE '%DM 2.0%'`) to verify RSVPs and organizer ownership before any cleanup.
2. **Test posts/reels observed in QA:**
   - Post `d765d2f0-bb9c-4c60-8616-d2cd29d7d0d2` (has comment `056bf578-f25a-4869-b485-9e187f43d860` by `@test3` `"helloo"`).
   - Reel `649d0f4c-02d3-4cfe-8d35-f701d7f13f5a` by `@test1` (`"Cute cat found nearby \n#cat #cuteness"`, references `media/d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4`, liked by `@test3`).
   - Posts `385cf826...` (`1795897165972.webp`), `7fda13f4...` (`1795897083702.jpg`), reel `d8ba43ce...` (`1795858313681.mp4`) from QA-002 audit. **Do not remove** while QA-002 backend storage signing remediation is still pending verification.

---

## 3. Recommended Safe Manual Cleanup Order (When Approved in a Future Maintenance Window)

1. **Step 1 — Read-only dependency verification in SQL Editor** (check `organization_members`, `clubs`, `events`, `event_rsvps`, `posts`, `marketplace_listings`, `messages`, `payment_orders` referencing any candidate UUID before touching anything).
2. **Step 2 — Cleanly retire clearly disposable UI fixtures first** (via official app actions/RPCs rather than raw SQL):
   - Archive `IIT Test Hub` (`archive_club`) via `@student_b_test`.
   - Remove/close `Admin test gaming mouse` and `Admin college notes set` via `@campus`.
   - Archive `Campus Test Vault` after confirming membership.
3. **Step 3 — Defer probe account deletion to Auth Admin API**:
   - Only remove timestamped/single-use probe auth users (`@qavoice1792516665680`, `@rlsprobe1`, `@lbprobe1`, `@notifprobe1campustest`, `@probe_mcl26`, `@audit_rx01`, `@audit_rx02`, `@pass2visitor1797465449914`) via `supabase.auth.admin.deleteUser(uid)` **after** confirming zero orphaned FKs remain and verifying whether any audit logs require retaining user stubs.
4. **Step 4 — Keep permanent QA fixtures (`@test1`, `@student_b_test`, `@campus`, `@harrystyles`) untouched** until dedicated staging (`ggjdhq...` vs staging project in `docs/STAGING_SETUP_GUIDE.md`) replaces production QA testing.
