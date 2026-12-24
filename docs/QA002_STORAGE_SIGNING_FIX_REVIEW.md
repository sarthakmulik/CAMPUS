# QA-002 Storage Signing & ATS RLS Fix — Migration Review (`0123`)

**Date:** 2026-12-23  
**Candidate Migration:** [supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql)  
**Target:** Forward-only remediation candidate (NOT applied to production `ggjdhqokzdidmucvxrgz`; no historical migrations `0001`–`0122` modified).

---

## 1. Root-Cause Chain Validated Against Schema (`0119`–`0121`)

1. **`42P17` Mutual RLS Recursion in `0121_advanced_recruitment_ats.sql`**:
   - `"opp_applications_select_policy"` (`public.opportunity_applications`, lines 849–870) evaluates `EXISTS (SELECT 1 FROM public.opportunity_interviews iv ...)`.
   - `"opp_interviews_select_authorized"` (`public.opportunity_interviews`, lines 914–925) evaluates `EXISTS (SELECT 1 FROM public.opportunity_applications a ...)`.
   - Dependent policies `"opp_app_history_select_authorized"`, `"opp_assessments_select_authorized"`, `"opp_assess_subs_select_authorized"`, `"opp_app_msgs_select_authorized"`, and `"career_resumes_select_authorized"` (on `storage.objects`, lines 1058–1090) also expand `public.opportunity_applications` RLS under the calling `authenticated` role.
   - Because `"career_resumes_select_authorized"` is a permissive `FOR SELECT TO authenticated` policy on `storage.objects`, PostgreSQL expands it for every authenticated `storage.objects` `SELECT`, `LIST`, or `createSignedUrl` request across all buckets (`media`, `avatars`, `resources`, `org-verification-docs`, `career-resumes`), immediately hitting `42P17` (`infinite recursion detected in policy for relation "opportunity_applications"`), which Supabase Storage wraps as HTTP `400` / `503 DatabaseInvalidObjectDefinition`.
2. **Marketplace Image Authorization Gap (`0119` + `0019`)**:
   - `public.can_view_media_object(p_name text)` (`0119_hybrid_events_and_orgs.sql` lines 529–597) checks `post_media_gate`, `clubs` (`logo_url`, `cover_image_url`), and `events` (`cover_url`), omitting `public.marketplace_listings.images`.
   - Under `0019_marketplace.sql` (`mediaUploadService.ts:286`), Marketplace listing photos are uploaded to the private `media` bucket (`.../storage/v1/object/public/media/<uid>/<file>`), causing `can_view_media_object` to return `false` (`200 false`) for Marketplace images such as `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png`.

---

## 2. Exact Changes in Candidate Migration `0123`

1. **Four narrow `auth.uid()`-bound `SECURITY DEFINER` boolean helpers (`set search_path = ''`, schema-qualified):**
   - `public.is_application_applicant(p_application_id uuid)`
   - `public.has_applied_to_opportunity(p_opportunity_id uuid)`
   - `public.has_interview_access_for_application(p_application_id uuid)`
   - `public.can_view_career_resume_object(p_object_name text)`
   - **Security hardening improvement over `0121`:** Unlike `can_access_application(id, p_user)` / `can_access_interview(id, p_user)`, none of the four new helpers accept a caller-supplied `p_user` parameter—they bind strictly to `auth.uid()` internally, eliminating identity-oracle probing via direct RPC calls. All four revoke execute from `public, anon` and grant execute exclusively to `authenticated`.
2. **Policy replacements breaking `42P17` without relaxing checks:**
   - `"opp_applications_select_policy"` keeps `applicant_id = auth.uid()`, `can_access_application(id, auth.uid())`, consented `placement_drives` (verified: `placement_drives_select_scoped` in `0121` lines 288–308 references `profiles`, `organizations`, `can_review_org_applications`, and `is_org_member` only—no cycle), and swaps the inline `opportunity_interviews` query for `public.has_interview_access_for_application(id)`.
   - `"opp_interviews_select_authorized"`, `"opp_app_history_select_authorized"`, `"opp_assessments_select_authorized"`, `"opp_assess_subs_select_authorized"`, and `"opp_app_msgs_select_authorized"` swap inline `opportunity_applications` reads for `is_application_applicant(...)` / `has_applied_to_opportunity(...)` while keeping all `action not in ('note_added', 'interview_feedback', 'assigned')` and `is_org_member` restrictions intact.
   - `"career_resumes_select_authorized"` (`storage.objects`) becomes `bucket_id = 'career-resumes' and public.can_view_career_resume_object(storage.objects.name)`, keeping exact folder-owner, non-withdrawn, reviewer, panelist, and consented placement-cell isolation.
3. **Scoped Marketplace branch in `public.can_view_media_object(p_name)` & `public.authorize_media_access(p_canonical_url, p_post_id)`:**
   - Preserves every existing `0119` branch (`post_media_gate` + `posts`, `clubs`, `events`, `ad_campaigns`).
   - Adds `public.marketplace_listings l` branch mirroring `"marketplace listings readable by scope"` (`0019_marketplace.sql` lines 87–105):
     - Strictly requires `auth.uid() is not null` (anonymous callers never gain Marketplace media access, preserving `0019` anti-scraping guarantees).
     - Matches `l.images` elements via exact canonical `/storage/v1/object/(public|authenticated)/media/<p_name>` or exact `img_url = p_name` (`coalesce(p_name, '') <> ''`).
     - Grants access only to: moderation staff (`has_op('moderation.read')`), listing owner (`l.owner_id = auth.uid()`), or signed-in viewers matching `l.status = 'active'`, `l.moderation_status = 'clean'`, and `(l.audience = 'global' or (l.audience = 'college' and l.college_id = viewer_profile.college_id))`.

---

## 3. Authorization Matrix

| Actor / Scenario | Own Resume / Application | Org Applicant Resume (active) | Withdrawn App Resume | Panelist Interview / Resume | Unrelated / Cross-Org Resume | Global / Same-College Active Listing Photo | Other-College / Draft / Removed Listing Photo | Anonymous Caller (`anon`) | Public Bucket / `public = false` Invariant |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **Applicant (student)** | ALLOW | — | ALLOW own folder `<uid>/...` | Interview ALLOW (when active) | DENY | ALLOW (auth) | DENY (own draft ALLOW) | — | Private buckets stay `public = false` |
| **Assigned Org Recruiter / Reviewer** | — | ALLOW | **DENY** (`status <> 'withdrawn'`) | — | DENY | ALLOW (if eligible) | DENY | — | Verified |
| **Assigned Interview Panelist** | — | — | **DENY** | ALLOW (when interview active) | DENY | ALLOW (if eligible) | DENY | — | Verified |
| **Verified Placement Cell (with consent)** | — | ALLOW (same college + consent) | **DENY** | — | **DENY** (no consent or diff college) | ALLOW (if eligible) | DENY | — | Verified |
| **Unauthenticated Visitor (`anon`)** | DENY | DENY | DENY | DENY | DENY | **DENY** (`auth.uid() is not null`) | **DENY** | Public posts/clubs/events ALLOW via existing `0119` rules | Verified |

---

## 4. Compatibility & Unchanged Behavior

- Private buckets (`media`, `resources`, `chat-media`, `org-verification-docs`, `career-resumes`) remain `public = false`.
- `chat-media` view-once policies (`0078`) and `communities` resource policies (`0113`) are untouched.
- Collateral read-only note from Pass 2 remains separate and out of scope for `0123`: direct PostgREST `SELECT` on `public.opportunities` / `public.placement_outcomes` (`is_opportunity_visible_to` `42501`) and `public.events` (`is_event_visible_to` `42501`) did not participate in `42P17` and were not altered here to preserve strict scope boundaries.

---

## 5. Pre-Deployment Checklist (Isolated Staging First)

1. Provision/link an isolated Supabase staging project (`docs/STAGING_SETUP_GUIDE.md`; verify `.env.staging` + `node scripts/staging-guard.mjs` confirm ref != `ggjdhqokzdidmucvxrgz`).
2. Apply `0123_qa002_storage_signing_and_ats_rls_fix.sql` on **staging**.
3. Test live on staging:
   - `GET /rest/v1/opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, `opportunity_application_messages` return HTTP `200` (zero `42P17`).
   - `createSignedUrl` succeeds (`200`) for authorized post/reel objects, active marketplace listing photos (same-college & global), and authorized resumes; returns `400`/`403` for withdrawn/cross-org resumes, cross-college listings, draft listings (non-owner), and anonymous listing requests.
   - Obtain explicit owner sign-off before scheduling production deployment on `ggjdhqokzdidmucvxrgz`.
