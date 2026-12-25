# CAMPUS — Organization Verification Production Release Guide

**Date:** 2026-12-25  
**Target Supabase Project:** `ggjdhqokzdidmucvxrgz` (Production)  
**Git Base Preserved:** `main` @ `a1cd825` (including pilot commit `df86daf`)  
**Verdict:** **READY FOR CONTROLLED PRODUCTION EXECUTION** *(subject to sequential staging check / SQL Editor execution & post-deploy smoke verification below)*

---

## Clear Separation: Existing Bug Fix vs New Features

### A. Fixes Existing Production Bug (`View Private Doc` → `"The database schema is invalid or incompatible."`)
* **Root Cause:** Migration `0121` introduced a mutual RLS recursion cycle (`42P17`) between `public.opportunity_applications` and `public.opportunity_interviews` plus `"career_resumes_select_authorized"` on `storage.objects`. Any authenticated `supabase.storage.from('org-verification-docs').createSignedUrl(...)` call triggers all permissive `SELECT` policies on `storage.objects` and fails with Storage HTTP `400` (`503 DatabaseInvalidObjectDefinition`: `"The database schema is invalid or incompatible."`).
* **Bug-Fix Migration:** [0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql) breaks `42P17` via fixed-`search_path` `SECURITY DEFINER` helpers (`can_access_application`, `can_access_interview`, `is_application_applicant`, `has_interview_access_for_application`, `can_view_career_resume_object`) while preserving private bucket isolation and closing `p_user` authorization oracles.
* **Client Error Clarity:** [src/lib/db.ts](file:///c:/CAMPUS/src/lib/db.ts) adds clear user/admin guidance for `42P17` / `DatabaseInvalidObjectDefinition`.

### B. Adds New Verification Notifications, Two-Way Clarification Queries & Stage Guides
* **Feature Migration:** [0124_org_verification_notifications_and_queries.sql](file:///c:/CAMPUS/supabase/migrations/0124_org_verification_notifications_and_queries.sql) adds `public.organization_verification_messages`, wires `'account'`-category in-app + FCM/Web push notifications across every stage transition (`submitted`, `under_review`, `info_requested`, `approved`, `rejected`, `suspended`, plus two-way staff/applicant queries), resolves `entity_type = 'organization'` in `list_notifications()`, and preserves all existing `0118` signatures.
* **Frontend & Android Deep Linking:** [organizations.ts](file:///c:/CAMPUS/src/lib/organizations.ts), [OrgVerificationPanel.tsx](file:///c:/CAMPUS/src/components/organizations/OrgVerificationPanel.tsx), [StaffOrgVerificationTab.tsx](file:///c:/CAMPUS/src/components/organizations/StaffOrgVerificationTab.tsx), [NotificationCenter.tsx](file:///c:/CAMPUS/src/components/NotificationCenter.tsx), [OrgStudio.tsx](file:///c:/CAMPUS/src/components/organizations/OrgStudio.tsx), [StaffConsole.tsx](file:///c:/CAMPUS/src/components/StaffConsole.tsx), [nativeNavigation.ts](file:///c:/CAMPUS/src/platform/nativeNavigation.ts), and [App.tsx](file:///c:/CAMPUS/src/App.tsx).

---

## 1. Exact Migration Order

1. **`0123_qa002_storage_signing_and_ats_rls_fix.sql`** *(First — fixes `42P17` / private Storage signing and provisions Marketplace media registry).*
2. **`0124_org_verification_notifications_and_queries.sql`** *(Second — adds verification notifications, Q&A thread table/RPCs, and organization entity resolution in `list_notifications()`).*

> **Critical:** **NEVER** re-run historical migrations `0001`–`0122` on production.

---

## 2. Preconditions Before Execution

1. Confirm a recent Supabase point-in-time recovery (PITR) / logical backup exists for `ggjdhqokzdidmucvxrgz`.
2. Confirm migrations `0116`–`0122` are already present in `supabase_migrations.schema_migrations` (`public.organizations`, `public.organization_verification_requests`, `public.create_notification`, `public.log_staff_action`, `public.notifications`, `public.opportunity_applications` must all exist).
3. If Marketplace verified photo uploads will stay paused initially (`VITE_MARKETPLACE_MEDIA_ENABLED=false`), keep `marketplace_media_config` default (`allow_localhost_origin = false`) and set real origins via `configure_marketplace_media_origin(...)` when activating Marketplace photos later (or deploy `marketplace-media-verify` first).
4. Confirm isolated staging validation (`SV-01`–`SV-13`) has passed on a non-production project ref before touching `ggjdhqokzdidmucvxrgz`.

---

## 3. Production Impact

* **Zero Destructive Operations:** Neither `0123` nor `0124` drops user tables or deletes rows. Existing `organization_verification_requests`, `organization_verification_history`, `organizations`, and `notifications` remain intact.
* **Lock Profile:** `CREATE OR REPLACE FUNCTION` and additive `CREATE TABLE` (`organization_verification_messages`, Marketplace media tables) plus `DROP POLICY` / `CREATE POLICY` run cleanly inside single transactions (`begin; ... commit;`). Brief metadata locks on `opportunity_applications`, `opportunity_interviews`, `storage.objects`, and notification RPCs during commit.
* **Immediate Fix Effect:** `View Private Doc`, `OrgVerificationPanel` `View`, `career-resumes` signing, and private `media`/`avatars` signing recover immediately once `0123` commits.

---

## 4. Backup & Rollback Considerations

* **Before SQL Execution:** Record current definitions (`pg_get_functiondef` / `pg_policies`) for `opportunity_applications`, `opportunity_interviews`, `storage.objects`, `list_notifications`, and the six `0118` verification RPCs, or ensure Supabase PITR timestamp is noted.
* **SQL Rollback (`0124`):** Non-destructive rollback restores `0118` RPC bodies for `submit_org_verification`, `mark_org_verification_under_review`, `request_org_verification_information`, `approve_org_verification`, `reject_org_verification`, `suspend_verified_organization`, `get_org_verification_status`, `get_org_verification_review_details`, and `0033` `list_notifications`, and revokes `send_org_verification_message`. Existing rows in `organization_verification_messages` may remain safely or be left untouched.
* **Frontend Rollback:** Keep `VITE_PAYMENTS_ENABLED=false` and `VITE_MARKETPLACE_MEDIA_ENABLED=false`; if needed, redeploy previous `a1cd825` commit (`v1.0.49`) or follow [PRODUCTION_ROLLBACK_PLAN.md](file:///c:/CAMPUS/docs/PRODUCTION_ROLLBACK_PLAN.md).

---

## 5. Exact SQL Execution Instructions (Manual Supabase SQL Editor)

1. Open Supabase Dashboard → Project **`ggjdhqokzdidmucvxrgz`** → **SQL Editor**.
2. Paste the **entire contents** of [0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql) and execute once. Verify zero errors and `commit` succeeds.
3. Paste the **entire contents** of [0124_org_verification_notifications_and_queries.sql](file:///c:/CAMPUS/supabase/migrations/0124_org_verification_notifications_and_queries.sql) and execute once. Verify zero errors and `commit` succeeds.
4. *(Optional sanity check, read-only):*
   ```sql
   select policyname, cmd from pg_policies
   where schemaname = 'storage' and tablename = 'objects'
     and policyname in ('career_resumes_select_authorized', 'org_verif_docs_select_authorized');

   select proname from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname in (
       'can_access_application', 'can_view_career_resume_object',
       'notify_org_verification_event', 'notify_org_verification_staff',
       'send_org_verification_message'
     );
   ```
5. Record applied versions in `supabase_migrations.schema_migrations` only after confirming both scripts committed cleanly (`supabase migration repair` if CLI history tracks them).

---

## 6. Required Edge Function Deployment List

* **Required immediately for private `View Private Doc` & notifications?**
  * **None required for `View Private Doc`** — private `org-verification-docs` signing works directly via PostgreSQL RLS fixed in `0123`, and notification enqueueing uses existing `notifications` + `push_queue` (`push-deliver` Edge Function).
  * Confirm `push-deliver` is already deployed and has `VAPID_*` + `FCM_SERVICE_ACCOUNT` secrets active so notifications deliver to Android push in addition to Notification Center.
* **Required if activating Marketplace verified photos & updated payment/media hardening:**
  * Deploy `get-media-url`, `payment-checkout` (with `PAYMENTS_ENABLED` unset/`false`), and `marketplace-media-verify` (only after `0123` + `configure_marketplace_media_origin(...)`).

---

## 7. Frontend Release Requirements

1. Ensure pilot environment flags remain:
   * `VITE_PAYMENTS_ENABLED=false` (or unset)
   * `VITE_MARKETPLACE_MEDIA_ENABLED=false` (or unset until `marketplace-media-verify` staging + prod config finish)
2. Commit and push the reviewed verification changes (`0124` + 10 frontend/test files) cleanly on `main`.
3. Build & deploy web bundle (`npm run build` → Cloudflare Worker `campus` via authenticated `wrangler deploy` or connected Git deploy).
4. Package & publish silent Android OTA (`v1.0.50`, `bundleCode 51`, `minNativeVersionCode: 48` since zero native Java/manifest files changed) via `scripts/package-ota-bundle.mjs` + `scripts/write-android-version.mjs` + GitHub Release so Android users receive the Verification UI, Q&A thread, and Notification deep links silently.

---

## 8. Post-Deployment Verification Test Cases

1. **Private Document Access (`Bug Fix Proof`):**
   * Sign in as Staff Admin (`@campus`) → Staff Console → Organization Verification → Inspect `CAMPUS TESTING` → click **`View Private Doc`** → verify PDF/JPEG opens cleanly in a new tab with HTTP `200` (no `"The database schema is invalid or incompatible."`).
   * Sign in as Organization Owner (`@test3`) → Org Studio → Verification → click **`View`** on attached document → opens cleanly; verify non-member outsider gets denied.
2. **Stage Transition & Notification Proof:**
   * Staff Admin clicks **Mark Under Review** (with note) → applicant `@test3` receives `org_verification_under_review` in Notification Center + Android push.
   * Staff Admin enters instructions and clicks **Request Info** → `@test3` receives `org_verification_info_requested` showing exact instructions, and **Level 3** banner + edit controls unlock.
   * Applicant asks a question in **Questions & Reviewer Clarification** → active staff reviewers receive `org_verification_user_query`.
   * Staff Admin replies in **Applicant Clarification & Queries** → applicant receives `org_verification_message`.
   * Applicant updates details/documents and resubmits → receives `org_verification_submitted` (processing confirmation) and staff receives `org_verification_staff_queue`.
   * Staff Admin tests **Approve** (`org_verification_approved`) and (on a disposable org) **Reject** (`org_verification_rejected` with reason) + **Suspend** (`org_verification_suspended`).
3. **Deep-Link Verification (Web + Android):**
   * Tap applicant notification in Notification Center and via Android push (`#org-verif/<orgId>` / `campus://org-verif/<orgId>`) → lands directly in **Org Studio → Verification** for that org.
   * Tap staff notification (`#staff-verif/<requestId>`) → lands directly in **Staff Console → Organization Verification** with that request open.

---

## 9. Recovery Steps If Private Storage Access Still Fails

1. Inspect browser Network tab on `POST /storage/v1/object/sign/org-verification-docs/...` to confirm whether status is `400 DatabaseInvalidObjectDefinition` (`42P17`) or `403` / `404`.
2. If still `42P17`, run read-only catalog inspection on production:
   ```sql
   select policyname, qual, with_check
   from pg_policies
   where schemaname = 'storage' and tablename = 'objects' and cmd in ('SELECT', 'ALL');
   ```
   Verify `"career_resumes_select_authorized"` references `public.can_view_career_resume_object(storage.objects.name)` and NOT direct queries on `opportunity_applications` / `opportunity_interviews`.
3. Reload PostgREST / Storage schema cache (`notify pgrst, 'reload schema';`) if function definitions were just replaced and stale caches persist.
4. Check `pg_proc` for duplicate overloaded functions in `public` (`proname in ('can_access_application', 'can_access_interview', 'can_review_org_verification')`).
