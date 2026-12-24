# Pass 7 Isolated Staging Verification Checklist

**Prerequisite:** Execute ONLY against an isolated staging Supabase project (`CAMPUS_STAGING_PROJECT_REF`), never against production (`ggjdhqokzdidmucvxrgz`). Confirm staging isolation using `npm` / `supabase/tests/staging_guard.test.ts` rules before running any step.

**Why local tests cannot replace this checklist:** Local checks (`338/338`) mock PostgREST, `storage.objects`, and upstream ImageKit HTTP calls. Only a live PostgreSQL 17 / Supabase Storage / Edge runtime proves database role ownership, `rolbypassrls`, RLS recursion freedom, real Storage `eTag`/`metadata`, and live ImageKit management API behavior.

---

## A. Migration, `SECURITY DEFINER` Ownership & `rolbypassrls` (P6-01 — Staging-Only)

- [ ] **SV-01 Role & Owner Inspection:** After applying `0123`, inspect `pg_proc.proowner`, `pg_class.relowner`, `pg_roles.rolsuper`, `pg_roles.rolbypassrls`, and `proconfig` (`search_path=''`) for:
  - `storage.objects`, `public.marketplace_media_config`, `public.marketplace_media_assets`, `public.marketplace_media_asset_links`
  - `can_view_media_object`, `can_view_career_resume_object`, `assert_marketplace_image_owned`, `admin_register_verified_marketplace_asset`, `sync_listing_media_assets`, `backfill_marketplace_media_assets`, `configure_marketplace_media_origin`, and all ATS helpers.
  - **Pass criteria:** Intended privileged owner role exists, `search_path=''` is active on every `SECURITY DEFINER` function, and no client role (`anon`, `authenticated`) owns or can bypass RLS.
- [ ] **SV-02 Idempotent Migration Apply:** Apply `0123` after `0122` on a disposable staging DB; verify single `id = 1` row in `marketplace_media_config` with `NULL` default origins, zero duplicate function overloads, and zero errors.

## B. Backfill & Origin/Tenant Configuration (P6-01, P6-06, P6-07 — Staging-Only)

- [ ] **SV-03 Fail-Closed Before Configuration:** While `marketplace_media_config` origins remain `NULL`, confirm authenticated `create_listing` / `admin_register_verified_marketplace_asset` / `parse_marketplace_media_ref` fail closed.
- [ ] **SV-04 Configuration Cap & Permissions:** Attempt `select public.marketplace_media_config` and `configure_marketplace_media_origin(...)` as `anon` and `authenticated` -> **must deny permission**. Call `configure_marketplace_media_origin(..., p_max_image_bytes => 10485760)` as `service_role` -> **must reject > 5242880**. Configure valid staging Supabase origin (`<= 5242880`).
- [ ] **SV-05 Backfill Visibility Diagnostics (`P6-01`):** Seed staging fixtures containing:
  1. Valid owner `'media'` image + active listing,
  2. Cross-owner `'media'` image in listing,
  3. Object claimed by `post_media_gate`,
  4. Valid `global` ImageKit image vs invalid `college` ImageKit image,
  5. Malformed / > 5 MB / disallowed MIME object.
  - Call `configure_marketplace_media_origin(...)` and inspect returned JSONB: **`visible_media_storage_objects` MUST be non-zero** (`0` when fixtures exist indicates `P6-01` `storage.objects` visibility failure -> **FAIL**), and ONLY valid eligible assets/links are inserted.
- [ ] **SV-06 Canonical Refresh on Config Change (`P6-07`):** Rotate staging `allowed_supabase_origin` / `allowed_imagekit_endpoint` and re-run `configure_marketplace_media_origin`; verify existing `marketplace_media_assets.canonical_url` and linked `marketplace_listings.images` refresh deterministically.

## C. Storage RLS, Server Verification Edge Functions & Cross-User Isolation (P6-02, P6-03, P6-04, P6-08 — Staging-Only)

- [ ] **SV-07 Storage & Marketplace Read Matrix (`N-01` / `F-01`):** Call real Supabase Storage `createSignedUrl` / object fetch across:
  - Owner on `draft` and `active` listing -> **ALLOW**
  - Same-college viewer on `active`/`clean`/`college` listing -> **ALLOW**
  - Different-college viewer on `active`/`clean`/`college` listing -> **DENY**
  - Any authenticated viewer on `global`/`active`/`clean` listing -> **ALLOW**
  - Anonymous (`anon`) on any Marketplace image -> **DENY**
  - Deleted storage object / removed listing link / `post_media_gate` object -> **DENY**, **zero `42P17` errors**.
- [ ] **SV-08 Server-Verified Supabase Upload & Tampering (`P6-03`):**
  - Upload valid JPEG (`<= 5 MiB`), call `marketplace-media-verify` (`verify_supabase`) -> **200**, registers row with `verification_method = 'edge_storage_inspect'` and `verified_object_etag`.
  - Direct-upload SVG or HTML disguised with `Content-Type: image/jpeg` under `.jpg` key -> `marketplace-media-verify` **415 rejects** before DB write.
  - Direct-upload `> 5 MiB` file -> **413 rejects**.
  - Overwrite verified object in Storage `'media'` (`eTag`/size change) -> subsequent `create_listing` / `update_listing` **rejects** until re-verified.
- [ ] **SV-09 ImageKit Proxy Enforcement & `college` Privacy (`P6-02`, `P6-08`):**
  - Call `get-imagekit-auth` with `purpose: 'marketplace'` -> **400 `marketplace_requires_verified_upload`**.
  - Post `multipart/form-data` to `marketplace-media-verify` with `audience: 'college'` -> **400 `imagekit_requires_global_audience`**.
  - Post spoofed SVG or `> 5 MiB` file with `audience: 'global'` -> **415 / 413 rejects** cleanly without ImageKit upload.
  - Post real PNG with `audience: 'global'` -> **200**, confirm file exists in isolated ImageKit `/campus/public/marketplace/<uid>/...` and row created in `marketplace_media_assets`.
  - Confirm `IMAGEKIT_PRIVATE_KEY` never appears in any response/error/client bundle.
- [ ] **SV-10 No Auto-Upsert & Client Isolation (`P6-04`):**
  - Attempt direct PostgREST `rpc/admin_register_verified_marketplace_asset` as `authenticated` -> **permission denied**.
  - Attempt direct `rpc/create_listing` with unregistered own `'media'` URL or unregistered own ImageKit URL -> **rejected** (`Listing images must be verified through CAMPUS before attaching`).
  - Attempt `rpc/create_listing` with `audience = 'college'` + verified ImageKit URL -> **rejected** (`College-only listings must use private CAMPUS storage images`).

## D. `get-media-url`, ATS `p_user` Oracle & Session Concurrency (P6-05, F-02, P6-09 — Staging-Only)

- [ ] **SV-11 Cross-User Signing Isolation (`F-02`):** Confirm live `authorize_media_access(text, uuid)` body matches `0119` (zero Marketplace references). Call real `get-media-url` with another user's restricted ImageKit post/thumb and private B2 video -> **404**, while legitimate visible post media signs **200**.
- [ ] **SV-12 ATS RLS & Legacy Oracle Verification (`P6-05`):**
  - Execute full ATS/resume query matrix (applicant, recruiter, reviewer, interviewer, placement cell, unrelated student, anon) across `opportunity_applications`, `opportunity_interviews`, assessments, feedback, messages, and `career-resumes` bucket -> **zero `42P17`**, withdrawn resumes denied to org staff.
  - Call `POST /rest/v1/rpc/can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application` directly with User A's JWT and `p_user = <User B UUID>` -> **all return `false`** (no cross-user boolean oracle).
- [ ] **SV-13 Browser Two-Account Switching:** Trigger signed-media loads as User A, sign out / switch to User B mid-flight, verify zero stale User A signed URLs persist in memory or native/browser caches.
