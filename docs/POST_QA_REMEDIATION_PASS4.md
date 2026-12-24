# CAMPUS — Post-QA Remediation Pass 4 Report (`QA-002` Backend Storage Signing)

**Date:** 2026-12-23  
**Scope:** Prepare and validate a forward-only SQL migration candidate (`0123`) resolving the remaining **QA-002** private storage signing `42P17` / `503` failure and Marketplace photo authorization gap without touching production.

**Strict Production Safety Confirmation:** No SQL migration or query was executed against production (`ggjdhqokzdidmucvxrgz`). No RLS or Storage policy, bucket setting, Edge Function, secret, account, or production data record was altered, and no deployment, commit, push, or QA-004 cleanup was performed.

---

## 1. Exact Root Cause & Confirmed Evidence

1. **Mutual RLS recursion (`SQLSTATE 42P17`) in `supabase/migrations/0121_advanced_recruitment_ats.sql`**:
   - `"opp_applications_select_policy"` (`public.opportunity_applications`, lines 849–870) evaluates an inline `EXISTS (SELECT 1 FROM public.opportunity_interviews iv ...)`.
   - `"opp_interviews_select_authorized"` (`public.opportunity_interviews`, lines 914–925) evaluates an inline `EXISTS (SELECT 1 FROM public.opportunity_applications a ...)`.
   - Live read-only PostgREST checks confirmed `opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, and `opportunity_application_messages` all fail for `authenticated` with HTTP `500`: `{"code":"42P17","message":"infinite recursion detected in policy for relation \"opportunity_applications\""}`.
2. **Global authenticated `storage.objects` failure (`503 DatabaseInvalidObjectDefinition` / browser `400`)**:
   - Policy `"career_resumes_select_authorized"` (`0121` lines 1058–1090, `FOR SELECT TO authenticated` on `storage.objects`) reads `public.opportunity_applications` directly inside its `USING` expression.
   - PostgreSQL binds all permissive `FOR SELECT TO authenticated` policies on `storage.objects` whenever any authenticated `createSignedUrl`, `list`, or private `GET` executes—across `media`, `avatars`, `resources`, `org-verification-docs`, and `career-resumes`—triggering `42P17`, which Supabase Storage maps to `503 DatabaseInvalidObjectDefinition` (browser HTTP `400`).
3. **Marketplace listing media gap (`0119` + `0019`)**:
   - Marketplace photos uploaded to the private `media` bucket (`supabase.storage.from('media').getPublicUrl(path)` in `src/services/mediaUploadService.ts`) are absent from `public.can_view_media_object(text)` (`0119`), so `can_view_media_object` returned `false` for `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png`.

---

## 2. Migration Candidate & Complete Change Summary

- **Candidate Migration File:** [supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql) (**NOT executed remotely**; historical migrations `0001`–`0122` remain untouched).
- **Security & Policy Review:** [docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md](file:///c:/CAMPUS/docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md).

Summary of `0123` changes:
1. Added four narrow `SECURITY DEFINER` boolean helpers (`language sql stable security definer set search_path = ''`, fully schema-qualified `public.`/`storage.` references, zero caller-supplied `p_user` parameters, revoked from `public, anon`, granted strictly to `authenticated`):
   - `public.is_application_applicant(p_application_id uuid)`
   - `public.has_applied_to_opportunity(p_opportunity_id uuid)`
   - `public.has_interview_access_for_application(p_application_id uuid)`
   - `public.can_view_career_resume_object(p_object_name text)`
2. Replaced `"opp_applications_select_policy"`, `"opp_interviews_select_authorized"`, `"opp_app_history_select_authorized"`, `"opp_assessments_select_authorized"`, `"opp_assess_subs_select_authorized"`, `"opp_app_msgs_select_authorized"`, and `"career_resumes_select_authorized"` (`storage.objects`) so zero inline cross-table RLS recursion occurs while all role, applicant, panelist, withdrawn-application, consent, and feedback boundaries remain identical.
3. Extended `public.can_view_media_object(p_name text)` and `public.authorize_media_access(p_canonical_url text, p_post_id uuid)` (keeping existing `posts`, `clubs`, `events`, `ad_campaigns` rules unchanged) to authorize `public.marketplace_listings.images` only when `auth.uid() is not null` and the viewer is `has_op('moderation.read')`, `l.owner_id = auth.uid()`, or an authenticated user matching `l.status = 'active'`, `l.moderation_status = 'clean'`, and `l.audience = 'global'` or same `college_id`. Private buckets stay `public = false`.

---

## 3. Security Implications & Authorization Matrix

- **No privilege escalation:** Replacing `EXISTS (... FROM public.opportunity_applications ...)` inside `"career_resumes_select_authorized"` with `can_view_career_resume_object(storage.objects.name)` preserves exact `0121` predicates (`(storage.foldername(p_object_name))[1] = auth.uid()::text`, `a.status <> 'withdrawn'`, `can_access_application`, `can_access_interview`, `placement_consent_granted = true` + `can_placement_cell_view_application`). Binding strictly to `auth.uid()` removes any `p_user` spoofing surface.
- **No anonymous Marketplace leakage:** `marketplace_listings` authorization explicitly requires `auth.uid() is not null`, preserving `0019_marketplace.sql` anti-scraping guarantees. Draft/archived/removed/reserved listings remain hidden from non-owners, and `college` listings remain isolated by viewer `profiles.college_id`.
- See full matrix in [QA002_STORAGE_SIGNING_FIX_REVIEW.md §3](file:///c:/CAMPUS/docs/QA002_STORAGE_SIGNING_FIX_REVIEW.md).

---

## 4. Tests Added & Verification Results (After Final Edits)

Extended [src/lib/postQaRemediation.test.ts](file:///c:/CAMPUS/src/lib/postQaRemediation.test.ts) with Pass 4 static security/policy validation tests covering:
- `SECURITY DEFINER`, `set search_path = ''`, `auth.uid()`-only binding (no `p_user`), and explicit `revoke`/`grant` boundaries on all 4 new ATS/resume helpers.
- Absence of `42P17` mutual inline references across `"opp_applications_select_policy"`, `"opp_interviews_select_authorized"`, `"opp_app_history_select_authorized"`, `"opp_assessments_select_authorized"`, `"opp_assess_subs_select_authorized"`, `"opp_app_msgs_select_authorized"`, and `"career_resumes_select_authorized"`.
- Resume privacy guards (`foldername = auth.uid()`, `status <> 'withdrawn'`, `placement_consent_granted = true`).
- `can_view_media_object` & `authorize_media_access` preserving post/club/event isolation while scoping Marketplace images (`auth.uid() is not null`, `status = 'active'`, `moderation_status = 'clean'`, `audience`/`college_id`, owner/moderation) and keeping private buckets private.
- Existing QA-001, REG-001, REG-002, QA-002 frontend cooldown, and QA-003 tests.

Results after final edit:
- **Targeted suite (`npx tsx --test src/lib/postQaRemediation.test.ts`)**: **12/12 passed** (`0` failed).
- **Full repository suite (`npx tsx --test` across `src/**/*.test.ts`)**: **274/274 passed** (`0` failed, `0` skipped).
- **TypeScript & Vite build (`npx tsc -b` + `npm run build`)**: **passed** (`exit 0`, 2,629 modules transformed, built in `14.60s`).
- **Diff & graph checks**: `git diff --check` **passed** (`exit 0`); `graphify update .` **passed** (6,324 nodes, 17,486 edges).

---

## 5. What Remains Unverified Without Isolated Staging

1. **No isolated staging project is configured locally** (only `.env.staging.example` exists; no `.env.staging` is provisioned). Per project safety rules, remote execution was skipped completely.
2. **PostgreSQL runtime execution of `0123` is unverified live:**
   - Live PostgreSQL execution of `0123` without `42P17` on real `storage.objects` `createSignedUrl` / `list` and ATS table `SELECT`s.
   - Live multi-account runtime authorization tests (`applicant`, `recruiter`, `interviewer`, `placement_cell`, `unrelated_student`, `withdrawn_applicant`, `same_college_buyer`, `other_college_buyer`, `anon`).
   - Live Discover playback recovery for the previously failing `media/` reels (`649d0f4c...` and `d8ba43ce...`) and `Desk lamp with photo (updated)` image rendering on Marketplace detail.
3. **Production cleanup (`QA-004`)**: Intentionally untouched.

---

## 6. Explicit Safety Confirmation & Next Step

- **Confirmed:** Zero SQL statements, migrations, RLS/Storage policy changes, bucket edits, Edge Function edits/deployments, test-account creations, data mutations, QA-004 cleanups, or frontend deploys were executed remotely.
- **Next step:** Owner approval to provision/link staging (`docs/STAGING_SETUP_GUIDE.md`), execute `0123_qa002_storage_signing_and_ats_rls_fix.sql` on staging first, verify `200` Storage signing + ATS queries across roles, and then schedule controlled production deployment.
