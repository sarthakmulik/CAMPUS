# QA-002 Root-Cause Diagnosis — Authenticated Supabase Storage Signing Failure

**Date:** 2026-12-23  
**Project:** CAMPUS (`ggjdhqokzdidmucvxrgz`)  
**Methodology:** Strict read-only live API/SDK/PostgREST probes + full migration audit (`0001`–`0122`). Zero production SQL, policies, buckets, functions, or data were modified.

---

## 1. Exact Failing Operation

Any authenticated Supabase Storage operation that executes RLS `SELECT` against `storage.objects`:
- `supabase.storage.from('media').createSignedUrl(path, ...)` (`POST /storage/v1/object/sign/media/<path>`)
- `supabase.storage.from('avatars').createSignedUrl(path, ...)` (`POST /storage/v1/object/sign/avatars/<path>`)
- `supabase.storage.from('avatars').list(...)` / `.from('media').list(...)` (`POST /storage/v1/object/list/<bucket>`)
- `GET /storage/v1/object/authenticated/media/<path>` and `GET /storage/v1/object/authenticated/resources/<path>`

By contrast, **anonymous (`anon`)** calls to `POST /storage/v1/object/sign/avatars/...`, `POST /storage/v1/object/sign/media/...`, and `POST /storage/v1/object/list/avatars` **succeed with HTTP `200`** (or `404 NoSuchKey` when a key does not exist).

---

## 2. Exact Underlying Database Error

When authenticated:
- **HTTP response from Storage:** Browser sees HTTP **`400`** with JSON payload:
  ```json
  {
    "statusCode": "503",
    "error": "DatabaseInvalidObjectDefinition",
    "message": "The database schema is invalid or incompatible.",
    "code": "DatabaseInvalidObjectDefinition"
  }
  ```
- **Exact underlying PostgreSQL error (reproduced directly via PostgREST under `@test1` on the linked ATS tables):**
  ```json
  {
    "code": "42P17",
    "message": "infinite recursion detected in policy for relation \"opportunity_applications\""
  }
  ```
  PostgreSQL SQLSTATE **`42P17`** (`invalid_object_definition`) maps inside Supabase Storage to **`DatabaseInvalidObjectDefinition`** (`503`).

---

## 3. Identified Database Objects & Policies

The failure is caused by a **two-table RLS recursion cycle** introduced in **`supabase/migrations/0121_advanced_recruitment_ats.sql`** combined with **`career_resumes_select_authorized`** on `storage.objects`:

1. **`"opp_applications_select_policy"`** on `public.opportunity_applications` (`0121_advanced_recruitment_ats.sql` lines 849–870):
   ```sql
   or exists (
     select 1 from public.opportunity_interviews iv
     where iv.application_id = opportunity_applications.id
       and public.can_access_interview(iv.id, auth.uid())
   )
   ```
   Evaluating `SELECT` on `public.opportunity_applications` invokes RLS on `public.opportunity_interviews`.

2. **`"opp_interviews_select_authorized"`** on `public.opportunity_interviews` (`0121_advanced_recruitment_ats.sql` lines 914–925):
   ```sql
   or exists (
     select 1 from public.opportunity_applications a
     where a.id = opportunity_interviews.application_id and a.applicant_id = auth.uid()
   )
   ```
   Evaluating `SELECT` on `public.opportunity_interviews` invokes RLS back on `public.opportunity_applications` → **infinite RLS recursion (`42P17`)**.

3. **`"career_resumes_select_authorized"`** on `storage.objects` (`0121_advanced_recruitment_ats.sql` lines 1058–1085):
   ```sql
   create policy "career_resumes_select_authorized"
     on storage.objects
     for select
     to authenticated
     using (
       bucket_id = 'career-resumes'
       and (
         (storage.foldername(storage.objects.name))[1] = auth.uid()::text
         or exists (
           select 1
           from public.opportunity_applications a
           ...
   ```
   Because `"career_resumes_select_authorized"` is a permissive `FOR SELECT TO authenticated` policy on `storage.objects`, PostgreSQL expands its `EXISTS (... FROM public.opportunity_applications ...)` subquery under the caller's `authenticated` role whenever **any** authenticated `SELECT` (`createSignedUrl`, `list`, private `GET`) touches `storage.objects`—regardless of target bucket (`media`, `avatars`, `resources`, `org-verification-docs`, or `career-resumes`).

### Secondary Content-Authorization Gap (Marketplace Photos)
Separately from the `42P17` failure, **`public.can_view_media_object(p_name text)`** (`0119_hybrid_events_and_orgs.sql` lines 529–597) checks `post_media_gate`, `clubs` (`logo_url`, `cover_image_url`), and `events` (`cover_url`), but **does not check `public.marketplace_listings.images`**. As a result, listing photo `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` returns `can_view_media_object(...) = false` for non-owners (and will remain invisible to other buyers on Marketplace even after `42P17` is fixed unless `can_view_media_object` includes visible `marketplace_listings` images).

---

## 4. Supporting Empirical Evidence (Read-Only Live Probes on `ggjdhqokzdidmucvxrgz`)

| Probe | Caller | HTTP Status | Observed Response |
| :--- | :--- | :---: | :--- |
| `POST /storage/v1/object/sign/media/d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` | `anon` | **`200`** | Signed URL returned |
| `POST /storage/v1/object/sign/media/d41591cc-859f-4c8a-b892-020531f2a1c6/1793187795698.mp4` | `@test1` (`authenticated`) | **`400 / 503`** | `DatabaseInvalidObjectDefinition` |
| `POST /storage/v1/object/sign/avatars/16f99ca1-...webp` & `POST /storage/v1/object/list/avatars` | `anon` | **`200`** | Signed URL / file list returned |
| `POST /storage/v1/object/sign/avatars/16f99ca1-...webp` & `POST /storage/v1/object/list/avatars` | `@test1` (`authenticated`) | **`400 / 503`** | `DatabaseInvalidObjectDefinition` (even on public `avatars` bucket) |
| `POST /storage/v1/object/sign/resources/...`, `org-verification-docs/...`, `career-resumes/...` | `@test1` (`authenticated`) | **`400 / 503`** | `DatabaseInvalidObjectDefinition` |
| `GET /rest/v1/opportunity_applications?limit=0` | `@test1` (`authenticated`) | **`500`** | `{"code":"42P17","message":"infinite recursion detected in policy for relation \"opportunity_applications\""}` |
| `GET /rest/v1/opportunity_interviews?limit=0` | `@test1` (`authenticated`) | **`500`** | `{"code":"42P17","message":"infinite recursion detected in policy for relation \"opportunity_applications\""}` |
| `GET /rest/v1/opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, `opportunity_application_messages` | `@test1` (`authenticated`) | **`500`** | Same `42P17` infinite recursion on `opportunity_applications` |
| `POST /rest/v1/rpc/can_view_media_object` | `@test1` / `@student_b_test` | **`200`** | `true` for the 4 post/reel objects (`1795897165972.webp`, `1795897083702.jpg`, `1793187795698.mp4`, `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4`); `false` for `1b345602-eca0-48b5-87cf-99eecf1fd024/1792352936964.png` |
| All `storage.objects` helper RPCs (`can_read_chat_media_object`, `is_admin`, `can_access_application`, `can_access_interview`, `can_placement_cell_view_application`, `can_review_org_verification`, `is_org_admin`, `is_club_active_member`) | `@test1` (`authenticated`) | **`200`** | All returned `false` with no schema error |

**Correction to Pass 1 Note:** An earlier Pass 1 probe mistakenly passed a non-matching UUID prefix (`519a0307-2065-43f7-8583-0bd85b4c2d81/...`) instead of `@campus`'s actual UUID `519a0307-d20e-44a8-a5d7-7af000dc9c47`, causing `can_view_media_object` to return `false` in that probe. Re-checking with `@campus`'s real path confirms `519a0307-d20e-44a8-a5d7-7af000dc9c47/1795858313681.mp4` returns **`true`**, matching OpenCode QA's finding.

*(Collateral observation noted read-only: direct PostgREST `SELECT` on `public.events` returned `42501 permission denied for function is_event_visible_to` and `public.opportunities` / `public.placement_outcomes` returned `42501 permission denied for function is_opportunity_visible_to`; existing `SECURITY DEFINER` list RPCs like `list_events` are unaffected, and neither function is referenced by `storage.objects` policies.)*

---

## 5. Why Existing Media Permission Checks Do Not Explain the Error

`public.can_view_media_object(p_name)` executes cleanly (`200 true`/`false`) when invoked directly via RPC and does not reference `opportunity_applications` or `storage.objects`. The error occurs before bucket-specific `can_view_media_object()` predicates matter: PostgreSQL's planner binds all permissive `FOR SELECT TO authenticated` policies on `storage.objects` together (`media`, `avatars`, `resources`, `chat-media`, `ad-media`, `org-verification-docs`, `career-resumes`), hits `"career_resumes_select_authorized"`, expands RLS on `public.opportunity_applications`, and aborts immediately on the `42P17` mutual recursion between `opportunity_applications` and `opportunity_interviews`.

---

## 6. Affected Media Categories & Surfaces

- **All authenticated `createSignedUrl` / `list` calls across all Storage buckets** (`media`, `avatars`, `resources`, `chat-media`, `org-verification-docs`, `career-resumes`):
  - Legacy Supabase `media` posts and reels (`385cf826...`, `7fda13f4...`, `649d0f4c...` cat reel, `d8ba43ce...` backend reel).
  - Marketplace photos uploaded to `media` (e.g., `Desk lamp with photo (updated)` `1b345602-.../1792352936964.png`, which also lacks a `can_view_media_object` Marketplace branch).
  - Signed `resources` downloads in Communities, private `chat-media` attachments, `org-verification-docs` previews, and `career-resumes` downloads.
  - Public Backblaze B2 (`e2c5d649...`) and public ImageKit (`c20b8139...`) assets bypass `storage.objects` and remain unaffected.

---

## 7. Proposed Minimal Backend Correction (Review-Only — NOT Executed)

Do **not** modify historical migration `0121`. Create a future additive migration after approval:

1. **Break the `42P17` cycle with narrow `SECURITY DEFINER` predicates (`set search_path = ''`)**:
   - Add `public.has_interview_access_for_application(p_application_id uuid, p_user uuid default auth.uid())` (`SECURITY DEFINER`) checking `opportunity_interviews` + `can_access_interview(...)`, and use it in `"opp_applications_select_policy"` instead of an inline invoker `EXISTS (... FROM public.opportunity_interviews ...)`.
   - Add `public.can_view_career_resume_object(p_object_name text, p_user uuid default auth.uid())` (`SECURITY DEFINER`) encapsulating the exact authorization rules of `"career_resumes_select_authorized"` (applicant folder owner OR active non-withdrawn application accessible via `can_access_application`, `can_access_interview`, or consented `can_placement_cell_view_application`), and replace the inline `public.opportunity_applications` subquery in `"career_resumes_select_authorized"` with `public.can_view_career_resume_object(storage.objects.name, auth.uid())`.
   - Replace inline `from public.opportunity_applications a where a.id = ... and a.applicant_id = auth.uid()` in `"opp_interviews_select_authorized"`, `"opp_app_history_select_authorized"`, `"opp_assessments_select_authorized"`, `"opp_assess_subs_select_authorized"`, and `"opp_app_msgs_select_authorized"` with `public.is_application_applicant(application_id, auth.uid())` / `public.has_applied_to_opportunity(opportunity_id, auth.uid())` (`SECURITY DEFINER`, `set search_path = ''`) so none of those tables trigger cross-table RLS recursion.

```sql
-- REVIEW-ONLY DRAFT SQL — DO NOT RUN UNAPPROVED
create or replace function public.is_application_applicant(
  p_application_id uuid,
  p_user           uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null
    and exists (
      select 1
      from public.opportunity_applications a
      where a.id = p_application_id
        and a.applicant_id = p_user
    );
$$;

create or replace function public.has_applied_to_opportunity(
  p_opportunity_id uuid,
  p_user           uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null
    and exists (
      select 1
      from public.opportunity_applications a
      where a.opportunity_id = p_opportunity_id
        and a.applicant_id = p_user
    );
$$;

create or replace function public.has_interview_access_for_application(
  p_application_id uuid,
  p_user           uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null
    and exists (
      select 1
      from public.opportunity_interviews iv
      where iv.application_id = p_application_id
        and public.can_access_interview(iv.id, p_user)
    );
$$;

create or replace function public.can_view_career_resume_object(
  p_object_name text,
  p_user        uuid default auth.uid()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_user is not null
    and (
      (storage.foldername(p_object_name))[1] = p_user::text
      or exists (
        select 1
        from public.opportunity_applications a
        where a.resume_path = p_object_name
          and a.status <> 'withdrawn'
          and (
            public.can_access_application(a.id, p_user)
            or exists (
              select 1 from public.opportunity_interviews iv
              where iv.application_id = a.id
                and public.can_access_interview(iv.id, p_user)
            )
            or (
              a.placement_consent_granted = true
              and a.placement_drive_id is not null
              and exists (
                select 1 from public.placement_drives d
                where d.id = a.placement_drive_id
                  and public.can_placement_cell_view_application(d.organization_id, a.id, p_user)
              )
            )
          )
      )
    );
$$;
```

2. **Authorize Marketplace listing photos in `public.can_view_media_object(p_name text)`**:
   Extend `public.can_view_media_object(p_name text)` (preserving all `0119` branches for `post_media_gate`, `clubs`, and `events`) with an `or exists` branch matching `public.marketplace_listings l` where `l.images` contains the `/media/<p_name>` path and `(public.has_op('moderation.read') or l.owner_id = auth.uid() or (auth.uid() is not null and l.status in ('active', 'reserved', 'sold') and l.moderation_status = 'clean' and (l.audience = 'global' or (l.audience = 'college' and l.college_id = (select college_id from public.profiles where id = auth.uid())))))`.

---

## 8. Security & RLS Implications

- **`SECURITY DEFINER` safety:** Every proposed helper uses `set search_path = ''`, explicit schema-qualified object names, returns strictly `boolean`, exposes no row payloads, and keeps identical ownership/role/status predicates (`p_user is not null`, `account_can_write(p_user)` via `can_access_*`, `status <> 'withdrawn'`, `moderation_status = 'clean'`).
- **Grants:** Revoke `execute` from `public, anon` on ATS/career resume helpers and grant only to `authenticated`.
- **Marketplace privacy:** Matches `0019_marketplace.sql` SELECT RLS rules (`authenticated` only, respects `audience = 'college'` vs `'global'`, excludes `removed`/`draft` listings from non-owners).

---

## 9. Safe Staging Verification Plan

1. Deploy the new additive migration (e.g. `0123_storage_ats_rls_recursion_and_marketplace_media.sql`) to **staging** only (`docs/STAGING_SETUP_GUIDE.md`).
2. Verify authenticated HTTP status `200` on `GET /rest/v1/opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, and `opportunity_application_messages`.
3. Verify `supabase.storage.from('media').createSignedUrl(...)` succeeds (`200`) for all 5 QA-002 objects for authorized viewers, while remaining denied for unauthorized/withdrawn callers and cross-college restricted marketplace listings.
4. Run `career-resumes` multi-account RLS checks (applicant reads own resume; assigned recruiter/interviewer reads active resume; unrelated student denied; withdrawn applicant resume denied to recruiter).

---

## 10. Production Deployment & Rollback Considerations

- **Deployment:** After staging sign-off, apply the additive migration directly to `ggjdhqokzdidmucvxrgz` (following `docs/STAGING_SETUP_GUIDE.md` / project runbooks, never `supabase db push` with legacy `0100` conflicts). Reload PostgREST schema (`NOTIFY pgrst, 'reload schema'`).
- **Rollback:** Safe forward rollback restores the previous `0121` policies and `0119` `can_view_media_object` body if needed, though restoring `0121` policies verbatim would reintroduce `42P17` — rollback should therefore only fix forward. No table columns or user data are altered, so the migration carries minimal operational risk.
