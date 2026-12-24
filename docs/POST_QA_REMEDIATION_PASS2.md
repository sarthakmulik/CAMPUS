# CAMPUS — Post-QA Remediation Pass 2 Report

**Date:** 2026-12-23  
**Scope:** Remediate **REG-001** (Unread tab chip mismatch), perform a deep read-only root-cause diagnosis of **QA-002** (`DatabaseInvalidObjectDefinition` / 503 Storage signing failure), and refresh the read-only **QA-004** production test-data inventory.

**Production Safety Confirmation:** Zero changes were made to the production database, SQL migrations, RLS policies, Storage policies, bucket visibility, Edge Functions, secrets, accounts, or production data rows/objects. Zero deployments, commits, or pushes were performed.

---

## 1. REG-001 — Unread Tab Chip Mismatch (`P3`): **FIXED (Frontend Implementation + Unit Tests)**

### Root Cause
In Pass 1, [src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts) (`computeNotificationUnreadChipCount`) reconciled `serverUnreadCount` only when `filter === 'all'`. On `filter === 'unread'`, it counted `rows.filter(r => r.unread).length` (the collapsed *display rows*, e.g. `6`, instead of the `8` underlying unread notification records collapsed into those rows). In addition, `App.tsx` passed raw `unreadNotifs` (initialized to `0` before the initial unread-count query resolved) without tracking loaded state.

### Implemented Frontend Fix
- **[src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts)**:
  - Added `unreadCount: number` to `NotificationDisplayRow`, counting the exact number of unread source items collapsed into each grouped display row (`decorateNotificationRows`).
  - Updated `computeNotificationUnreadChipCount` to sum `row.unreadCount` for local records and reconcile against `serverUnreadCount` for **both** `'all'` and `'unread'` filters whenever `!markedAllLocally`, while preserving category-scoped counts for subset filters (`'follow'`, `'mention'`, `'message'`, `'community'`, `'event'`).
- **[src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx)**:
  - Updated `applyRead` and `markAll` to zero `unreadCount` on marked rows; only sets `markedAllLocally = true` when `markAll` is triggered on `'all'` or `'unread'`.
  - Refreshes the parent shell badge (`onCountsChangedRef.current()`) when `'all'` or `'unread'` replaces/reloads so sidebar and header chip remain synchronized after refreshes.
- **[src/App.tsx](file:///c:/CAMPUS/src/App.tsx)**:
  - Added `unreadNotifsLoaded` state so `<NotificationCenter />` receives `unreadCount={unreadNotifsLoaded ? unreadNotifs : undefined}` (using accurate grouped source-record sums until the server count resolves, then exact `unreadNotifs` in lockstep with the sidebar and bell badges).
  - Grouping, filtering, pagination, and notification row rendering remain untouched.

### Regression Tests Added & Verification Results
Added comprehensive unit/regression tests in [src/lib/postQaRemediation.test.ts](file:///c:/CAMPUS/src/lib/postQaRemediation.test.ts):
- **8 unread records grouped into 6 display rows** (`post_like` ×3 unread + 5 singles = 6 rows): returns `8` for both `'unread'` and `'all'` (with `serverUnreadCount = 8` and `undefined`), while `'message'` stays scoped (`1`).
- **All unread records represented alongside read rows** (`mixedItems`): reports `2` matching sidebar badge.
- **Zero unread records**: returns `0` across `'all'` and `'unread'`.
- **Changes in unread count after refresh**: verifies lockstep updates (`8 -> 5 -> 0` and `0 -> 3`), plus local `markAll` override.

Verified after final code edits:
- Targeted suite (`npx tsx --test src/lib/postQaRemediation.test.ts`): **8/8 passed**.
- Full repository unit/regression suite (`npx tsx --test` across all `*.test.ts`): **270/270 passed** (0 failed, 0 skipped).
- `npx tsc -b` + `npm run build`: **passed** (`exit 0`, 2,629 modules built).
- `git diff --check`: **clean** (`exit 0`).
- `graphify update .`: **passed** (`6,315` nodes, `17,451` edges).
- QA-001 & QA-003 source checks (`if (!userId)`, no `clientCache` reads/writes, `subscribeNotifications` `'subscribed'` guard, `'Clubs'` removal/remap to `'Communities'`) remain verified and intact.

---

## 2. QA-002 — Storage Signing Failure Diagnosis (`P2`): **ROOT CAUSE PROVEN (Backend Fix Pending Approved Migration)**

*Note: Frontend cooldown remediation from Pass 1 remains effective; **QA-002 backend signing itself is NOT fixed in Pass 2** due to strict read-only DB constraints.*

Full diagnosis report: [docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md](file:///c:/CAMPUS/docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md).

### Summary of Proven Root Cause
1. **Mutual RLS recursion (`42P17`) in migration `0121_advanced_recruitment_ats.sql`**:
   - `"opp_applications_select_policy"` on `public.opportunity_applications` checks `EXISTS (SELECT 1 FROM public.opportunity_interviews iv ...)`.
   - `"opp_interviews_select_authorized"` on `public.opportunity_interviews` checks `EXISTS (SELECT 1 FROM public.opportunity_applications a ...)`.
   - Direct authenticated PostgREST probes on `opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, and `opportunity_application_messages` all fail with HTTP `500`: `{"code":"42P17","message":"infinite recursion detected in policy for relation \"opportunity_applications\""}`.
2. **Global impact on authenticated `storage.objects` (`503 DatabaseInvalidObjectDefinition`)**:
   - Policy `"career_resumes_select_authorized"` (`0121` line 1058, `FOR SELECT TO authenticated` on `storage.objects`) contains an inline `EXISTS (... FROM public.opportunity_applications a ...)`.
   - Whenever **any** authenticated call runs `SELECT` on `storage.objects` (`createSignedUrl`, `list`, private `GET /authenticated/...`) across **any** bucket (`media`, `avatars`, `resources`, `org-verification-docs`, `career-resumes`), PostgreSQL expands all `to authenticated` SELECT policies, enters `"career_resumes_select_authorized"`, expands `"opp_applications_select_policy"`, and aborts with `42P17`, which Supabase Storage maps to HTTP `400` / `503 DatabaseInvalidObjectDefinition`.
   - Anonymous (`anon`) calls skip `to authenticated` policies and succeed (`200 OK` on `sign/avatars`, `sign/media`, `list/avatars`).
3. **Pass 1 discrepancy corrected**: Direct RPC `can_view_media_object` returns `200 true` for all four post/reel paths (`1795897165972.webp`, `1795897083702.jpg`, `1793187795698.mp4`, and `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4`), matching OpenCode QA's finding. Only `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` returns `false` because `can_view_media_object()` (`0119`) does not cover `public.marketplace_listings.images`.

### Proposed Backend Correction (For Separate Approved Migration)
Detailed review-only SQL is included in [QA002_STORAGE_SIGNING_ROOT_CAUSE.md §7](file:///c:/CAMPUS/docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md):
1. Break the `42P17` recursion across `opportunity_applications`, `opportunity_interviews`, `opportunity_assessments`, `opportunity_assessment_submissions`, `opportunity_application_history`, `opportunity_application_messages`, and `storage.objects` (`"career_resumes_select_authorized"`) using targeted `SECURITY DEFINER` boolean helpers (`set search_path = ''`).
2. Add an `EXISTS` branch to `public.can_view_media_object(p_name)` authorizing visible `public.marketplace_listings.images` matching `0019_marketplace.sql` scoping rules.

---

## 3. QA-004 — Refreshed Production Test-Data Inventory (`P2`): **INVENTORY UPDATED (Zero Mutations)**

Created [docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md):
- Explains why V1 saw only 3 COEP-visible marketplace rows while `@student_b_test` (IIT Bombay + draft owner) sees 7 (`Draft bicycle listing`, `Desk lamp with photo (updated)`, `Admin test gaming mouse`, `Ncert physics set free`, `Looking for engineering maths textbook`, `Casio FX-991ES Plus calculator`, `Badminton racket for headphones`) alongside `Admin college notes set` (COEP-scoped).
- Updates profiles (17 accounts with uncertain human/founder protections for `@harrystyles`, `@pranavsalunkhe162`, `@hun`, `@hunbun`), clubs (all 4: `Campus Test Circle`, `Campus Test Vault`, `IIT Test Hub`, `Campus Test Ghost`), past events (`DM 2.0 Acceptance Meetup`, `Live-test meetup`), and the 35 `list_public_posts` feed/reel fixtures (`@probe_mcl26`, `@notifprobe1campustest`, QA confessions/polls, test media reels).
- Requires manual admin SQL verification + maintenance cleanup window (`QA-004` remains open).

---

## 4. Files Changed & Created in Pass 2

| Action | File | Category |
| :--- | :--- | :--- |
| Modified | [src/lib/notificationHelpers.ts](file:///c:/CAMPUS/src/lib/notificationHelpers.ts) | Frontend fix (REG-001) |
| Modified | [src/components/NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx) | Frontend fix (REG-001) |
| Modified | [src/App.tsx](file:///c:/CAMPUS/src/App.tsx) | Frontend fix (REG-001) |
| Modified | [src/lib/postQaRemediation.test.ts](file:///c:/CAMPUS/src/lib/postQaRemediation.test.ts) | Regression tests (REG-001) |
| Created | [docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md](file:///c:/CAMPUS/docs/QA002_STORAGE_SIGNING_ROOT_CAUSE.md) | Backend diagnosis deliverable (QA-002) |
| Created | [docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md](file:///c:/CAMPUS/docs/PRODUCTION_QA_DATA_CLEANUP_REVIEW_V2.md) | Refreshed cleanup inventory (QA-004) |
| Created | [docs/POST_QA_REMEDIATION_PASS2.md](file:///c:/CAMPUS/docs/POST_QA_REMEDIATION_PASS2.md) | Pass 2 final report |

---

## 5. Exact Scope for OpenCode Independent Retest

1. **Immediate frontend retest (without waiting on SQL deploy) — REG-001 & Pass 1 regression guard:**
   - Desktop (`1440×900`) and Mobile (`390×844`) under `@student_b_test`:
     - Verify Notification Center **All** tab still displays **26 rows** (`6` unread display rows) and header chip **`8 new`**, matching sidebar/bell **`8`**.
     - Click the **Unread** tab and confirm it still renders **6 grouped display rows** while the header chip now displays **`8 new`** (consistent with sidebar badge `8`), with **0 JS console errors**.
     - Confirm QA-001 (no empty state, no broken thumbs), QA-002 frontend cooldown (4 signing POSTs on fresh Home reload, 0 added on Discover nav within 60s), and QA-003 (no `Clubs` nav item; live Communities intact) remain green.
2. **Post-backend-migration retest (after approved staging/production SQL fix for `0121` + `0119`):**
   - Authenticated `POST /storage/v1/object/sign/media/...` returns `200` for all 5 tested paths, Discover slides 1 & 2 (`649d0f4c...` and `d8ba43ce...`) render/play `<video>`, `Desk lamp with photo (updated)` renders its image on Marketplace detail, and direct `opportunity_applications` / `opportunity_interviews` selects no longer throw `42P17`.
3. **Post-cleanup retest (after approved admin QA-004 cleanup window):**
   - Re-verify removal/archival of approved QA accounts, test clubs, test marketplace listings (including `Draft bicycle listing` & `Admin test gaming mouse`), past QA meetups, and `@probe_mcl26` feed fixtures.
