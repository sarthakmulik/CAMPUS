# CAMPUS — PASS 4: Careers, Jobs, Internships & Applications

## Overview

Pass 4 integrates a complete campus hiring, internship discovery, and Applicant Tracking System (ATS) workflow into the CAMPUS application without disrupting Passes 1–3 (`0116`–`0119`), student onboarding (`college_id` requirement), `profiles.role`, `staff_accounts`, `clubs`, or `BrandStudio`.

## Database & Storage Architecture (`supabase/migrations/0120_campus_careers_system.sql`)

### 1. Evolving `public.opportunities` in Place
Instead of creating a competing table, Pass 4 extends `public.opportunities` with structured hiring columns:
- Slug & Organization attribution (`slug`, `organization_id` -> `public.organizations`)
- Job content (`summary`, `responsibilities`, `qualifications`, `skills`, `eligibility_notes`)
- Structured attributes (`opportunity_type`, `work_mode`, `location`, `experience_level`, `compensation_text`, `compensation_min`, `compensation_max`, `openings_count`)
- Apply flow & lifecycle (`apply_mode` `'campus' | 'external'`, `application_url`, `audience`, `publication_status` `'draft' | 'published' | 'paused' | 'closed' | 'archived'`, `published_at`, `published_by`, `featured`, `allow_resubmission`, `external_clicks_count`)
- Trigger `enforce_opportunity_integrity()` keeps `organization` synchronized with `public.organizations`, enforces valid `http://` / `https://` URLs, and blocks live publishing by unverified, suspended, or inactive organizations.

### 2. Application & ATS Tables
- `public.saved_opportunities`: Student bookmarks (`(opportunity_id, user_id)` primary key, caller-owned RLS).
- `public.opportunity_applications`: Unique `(opportunity_id, applicant_id)` record tracking status (`submitted`, `under_review`, `shortlisted`, `interview`, `selected`, `rejected`, `withdrawn`), resume metadata, cover note, portfolio/GitHub/LinkedIn links, `interview_at`, `interview_notes`, and `status_reason`.
- `public.opportunity_application_notes`: Strictly internal hiring-team notes visible only via `can_review_org_applications(organization_id, auth.uid())`. Never exposed to applicants.
- `public.opportunity_application_history`: Append-only timeline enforced by `prevent_opp_app_history_mutation()`. Applicants can view status milestones while `'note_added'` entries remain filtered out by RLS.

### 3. Role Extension & Security Boundaries
- Extends `organization_members.role` and `organization_invitations.role` check constraints to include `'reviewer'`.
- `can_manage_org_careers(org_id, user_id)`: `owner | admin | recruiter` (active membership & active non-suspended workspace).
- `can_review_org_applications(org_id, user_id)`: `owner | admin | recruiter | reviewer`.
- `event_manager`, `editor`, `viewer`, revoked members, suspended members, and unrelated users have zero access to job creation, candidate pipelines, resumes, or private notes.
- Overly permissive `"opportunities readable" using (true)` policy dropped; replaced by `is_opportunity_visible_to(id, auth.uid())`. Direct client `INSERT`/`UPDATE`/`DELETE` revoked on `opportunities`, `opportunity_applications`, `opportunity_application_notes`, and `opportunity_application_history`.

### 4. Private Resume Storage Bucket (`career-resumes`)
- Private bucket (`public = false`), 10 MB size ceiling, restricted to `application/pdf`, `application/msword`, and `application/vnd.openxmlformats-officedocument.wordprocessingml.document`.
- Files stored strictly under `${applicant_uid}/${opportunity_id}/${timestamp}-${safe_filename}`.
- Authorized reviewers view resumes strictly via short-lived signed URLs (`createSignedUrl(..., 180)`) and only while the application is non-withdrawn.

## Frontend Integration
- **`src/lib/careers.ts`**: Typed RPC wrappers, scoped cache invalidation, URL & file validation, and formula-safe CSV candidate summary export (`buildApplicationsCsv`).
- **`src/lib/organizations.ts` & `src/components/organizations/OrgStudio.tsx`**: Added `'reviewer'` role support and wired **Careers** tab to `OrgCareersPanel`.
- **`src/components/organizations/OrgCareersPanel.tsx`**: Organization posting manager (draft/publish/pause/close/archive lifecycle) and split-pane ATS candidate dossier workspace with interview scheduler, signed resume opener, internal notes, and audit history.
- **`src/components/Opportunities.tsx`**: Student Careers hub (`Explore`, `Internships`, `My College`, `Remote`, `Saved`, `My Applications`), verified organization badge gating, in-app CAMPUS Apply form with resume upload, safe external portal transition tracking, and application withdrawal/timeline tracking.
- **`src/App.tsx`, `src/lib/navHistory.ts`, `src/components/NotificationCenter.tsx`, `src/styles.organizations.css`**: Replaced the `Opportunities` scaffold stub, added `#o/<slugOrId>` deep links and Back history stack integration, wired career notifications (`opportunity_application_received`, `opportunity_new_applicant`, `opportunity_status_updated`), and added responsive styling.

## Intentionally Excluded Scope
No employer billing/subscriptions, promoted jobs, AI candidate ranking, automated hiring rules, or standalone recruiter onboarding without student college preservation were built in Pass 4.
