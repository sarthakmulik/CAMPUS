# QA-002 Pass 7 Security Hardening Report

**Date:** 2026-12-24  
**Addresses:** All findings **P6-01** through **P6-09** from `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md`.  
**Environment Boundary:** Local implementation and local executable/static validation only. Candidate migration `0123` was **not** executed, no remote Supabase/ImageKit/Storage instance was touched, and no deployments occurred.

---

## Finding-by-Finding Remediation Record

### 1. P6-01 (P2) — Runtime `SECURITY DEFINER` Ownership, `rolbypassrls`, and Storage Visibility Unproven
- **Root Cause:** Static SQL analysis cannot prove whether deployed migration function owners (`postgres` vs `supabase_storage_admin`) possess effective `BYPASSRLS` or table privileges across `storage.objects` and `public` ATS/Marketplace tables, nor whether `backfill_marketplace_media_assets()` can see rows in `storage.objects` rather than silently returning `0`.
- **Exact Implementation Change:**
  - Preserved the non-recursive `can_view_media_object(text)` design (no `storage.objects` query inside the Storage-RLS-invoked function) in `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`.
  - Updated `public.backfill_marketplace_media_assets()` to return `jsonb` diagnostics (`assets_refreshed`, `listings_refreshed`, `assets_upserted`, `links_inserted`, `visible_media_storage_objects`) so an operator or staging test immediately distinguishes "0 eligible legacy listings" from "0 `storage.objects` rows visible to function owner".
  - Created `docs/PASS7_STAGING_VERIFICATION_CHECKLIST.md` detailing exact isolated-staging SQL/PostgREST proofs.
- **Tests & Evidence:** `postQaRemediation.test.ts` static check verifies `can_view_media_object` never queries `storage.objects` and `backfill_marketplace_media_assets()` returns `jsonb` diagnostics (`visible_media_storage_objects`).
- **Remaining Limitations:** Live PostgreSQL role ownership (`pg_proc.proowner`, `pg_roles.rolbypassrls`), live `storage.objects` visibility, and zero `42P17` verification require isolated staging execution.
- **Staging Verification Required:** **Yes (Mandatory release gate).**

---

### 2. P6-02 (P2) — ImageKit Marketplace Upload Enforcement
- **Root Cause:** ImageKit Upload API v2 JWTs minted by `get-imagekit-auth` bind only `fileName`, `folder`, `isPrivateFile`, `useUniqueFileName`, `iat`, and `exp`—never `contentType` or `fileSize`—and Pass 6 SQL `assert_marketplace_image_owned` did not verify ImageKit object existence, size, or binary content before accepting shape-valid URLs.
- **Exact Implementation Change:**
  - Disabled `purpose: 'marketplace'` in `supabase/functions/get-imagekit-auth/handler.ts` (now explicitly rejects `400 { error: 'marketplace_requires_verified_upload' }`) and blocked direct ImageKit uploads for `purpose: 'marketplace'` inside `src/services/mediaUploadService.ts`.
  - Created `supabase/functions/marketplace-media-verify/` (`index.ts`, `handler.ts`) and `supabase/functions/_shared/imageValidation.ts`:
    - For hybrid `global` ImageKit uploads, client sends `multipart/form-data` directly to `marketplace-media-verify`, which enforces JWT auth (`verifySupabaseCaller`), rejects `audience !== 'global'` (`400 imagekit_requires_global_audience`), reads a hard-capped `<= 5 MiB` stream (`readCappedBytes`), verifies binary magic bytes & structural image dimensions (`inspectMarketplaceImageBytes`), uploads server-side to ImageKit (`upload.imagekit.io/api/v1/files/upload`) using server secret `IMAGEKIT_PRIVATE_KEY` (`Basic` auth) with server-controlled path `/campus/public/marketplace/<caller.id>/marketplace-<uuid>.<ext>` (`isPrivateFile = false`), validates ImageKit's returned `filePath`, `fileType`, and `size`, and registers the asset via `service_role`-only RPC `public.admin_register_verified_marketplace_asset(...)`. If DB registration fails, the uploaded ImageKit file is deleted best-effort (`DELETE https://api.imagekit.io/v1/files/<fileId>`).
  - Updated `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` to store `verified_mime`, `verified_bytes`, `verification_method`, and `external_file_id`, drop client-callable `register_marketplace_media_asset(text)`, grant `admin_register_verified_marketplace_asset` exclusively to `service_role`, and require existing verified rows on listing create/update.
- **Tests & Evidence:**
  - `supabase/tests/phase7_marketplace_media_security.test.ts` executes real HTTP `Request` payloads against `createMarketplaceMediaVerifyHandler`: confirms `401` unauthenticated, `400 imagekit_requires_global_audience` for `'college'`, `415` rejection of SVG disguised with `image/jpeg` BEFORE calling ImageKit, `200` proxy upload + `service_role` registration + zero secret leakage, and rollback `DELETE` on DB RPC error.
  - `supabase/tests/phase5_marketplace_media_handler.test.ts` verifies `get-imagekit-auth` rejects `purpose: 'marketplace'` (`400`).
  - `src/lib/postQaRemediation.test.ts` verifies client `uploadListingImage` routes hybrid `global` uploads to `marketplace-media-verify` and fails closed on non-200/missing `assetId`.
- **Remaining Limitations:** Does not execute full raster pixel re-encoding (no native image codec library in lightweight Deno Edge runtime); binary verification validates magic bytes, rejects markup/PDF headers, and parses structural PNG/GIF/WebP/JPEG-SOF dimensions. Real upstream ImageKit upload behavior must be confirmed in staging (`SV-06`).
- **Staging Verification Required:** **Yes.**

---

### 3. P6-03 (P3) — Supabase Raw-Content Validation
- **Root Cause:** Direct Storage uploads set `storage.objects.metadata.mimetype` from uploader-supplied `Content-Type`, so database checks on `metadata.mimetype` alone could pass spoofed bytes uploaded with `Content-Type: image/jpeg`.
- **Exact Implementation Change:**
  - Added JSON mode `action: 'verify_supabase'` in `supabase/functions/marketplace-media-verify/handler.ts`:
    - Parses URL strictly against server `SUPABASE_URL`, confirms `<folder_uid> === caller.id`, rejects `post_media_gate` matches (`409`), downloads actual stored object bytes from private Storage `'media'` using `SUPABASE_SERVICE_ROLE_KEY` via `readCappedBytes` (`<= 5 MiB`, rejecting larger objects `413`), runs `inspectMarketplaceImageBytes(bytes, fileExt)` (verifying PNG/GIF/WebP/JPEG magic signatures + structural dimensions + rejecting SVG/XML/HTML/PDF + rejecting format/extension mismatch), and calls `service_role`-only `admin_register_verified_marketplace_asset(...)`.
  - In `0123`, `admin_register_verified_marketplace_asset` captures `storage.objects.metadata ->> 'eTag'` (`verified_object_etag`) and `assert_marketplace_image_owned` verifies `eTag` and exact `verified_bytes` on listing attachment to detect post-verification overwrites.
  - Updated `uploadListingImage` in `src/lib/marketplace.ts` to call `marketplace-media-verify` (`verify_supabase`) and fail closed on any rejection.
- **Tests & Evidence:**
  - `supabase/tests/phase7_marketplace_media_security.test.ts` proves `inspectMarketplaceImageBytes` rejects `<svg>`, `<?xml>`, `<!DOCTYPE html>`, `%PDF-1.7`, zero-dimension headers, truncated JPEG without SOF, extension-spoofed PNG-as-`.jpg`, empty files, and `> 5 MiB` payloads, and proves `marketplace-media-verify` rejects stored `<svg>` bytes at a `.png` key (`415`) while registering real stored PNG bytes (`200`).
- **Remaining Limitations:** As with ImageKit, Edge inspection validates binary signatures and structural dimension headers rather than decoding/transcoding full pixel bitmaps. Post-verification `storage.objects` `UPDATE` tampering detection via `metadata.eTag` assumes Supabase Storage updates `eTag`/`size` on overwrite and must be confirmed in staging. Historical backfill (`backfill_marketplace_media_assets`) still relies on `storage.objects.metadata` unless historical objects are re-inspected.
- **Staging Verification Required:** **Yes.**

---

### 4. P6-04 (P3) — Auto-Upsert on Listing Create/Update
- **Root Cause:** Previously `sync_listing_media_assets` called `verify_and_upsert_marketplace_asset`, auto-registering previously unregistered own URLs during direct `create_listing`/`update_listing` PostgREST calls.
- **Exact Implementation Change:**
  - Removed `public.register_marketplace_media_asset(text)` and `public.verify_and_upsert_marketplace_asset(uuid, text)` in `0123`.
  - Updated `assert_marketplace_image_owned` and `sync_listing_media_assets` so `create_listing` and `update_listing` strictly require an existing pre-verified row in `public.marketplace_media_assets` matching `owner_id = auth.uid()` and valid `verified_mime`/`verified_bytes` (no `INSERT` into `marketplace_media_assets`).
- **Tests & Evidence:** Static contract check in `src/lib/postQaRemediation.test.ts` verifies `register_marketplace_media_asset` and `verify_and_upsert_marketplace_asset` are dropped, `sync_listing_media_assets` never upserts `marketplace_media_assets`, and `admin_register_verified_marketplace_asset` is `service_role`-only.
- **Remaining Limitations:** Existing legacy listings require running `configure_marketplace_media_origin` (which executes `backfill_marketplace_media_assets()`) before their owners edit them, otherwise pre-existing images lack registry rows.
- **Staging Verification Required:** **Yes.**

---

### 5. P6-05 (P3) — Legacy `0121` ATS `p_user` Authorization Oracle
- **Root Cause:** Four `SECURITY DEFINER` functions from `0121_advanced_recruitment_ats.sql` (`can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application`) remained executable by `authenticated` with caller-supplied `p_user`, exposing a boolean org-membership / application-access oracle.
- **Exact Implementation Change:**
  - Replaced all four functions in `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` preserving their exact signatures (so all `0121` RLS policies and RPCs remain unbroken), while requiring `auth.uid() is not null and p_user is not null and p_user = auth.uid()` and binding every internal `organization_members`, `account_can_write`, `assignments`, and `panelists` check strictly to `auth.uid()`. Any direct PostgREST call supplying `p_user <> auth.uid()` immediately evaluates to `false` without probing data.
- **Tests & Evidence:** `src/lib/postQaRemediation.test.ts` verifies all four functions in `0123` enforce `p_user = auth.uid()` and `set search_path = ''`; `src/lib/careers.pass5.test.ts` passes (`4/4`) preserving recruiter, interviewer, and placement-cell role behavior.
- **Remaining Limitations:** Live PostgREST execution of `0121` policies and direct `rpc/can_access_application` probing with foreign `p_user` requires staging execution (`SV-11`). Note: `can_manage_org_careers(p_org_id, p_user)` in `0120`/`0121` was not listed in `P6-05` and was not modified in this pass; verify whether it also accepts `p_user` in a future Careers pass.
- **Staging Verification Required:** **Yes.**

---

### 6. P6-06 (P3) — Config Cap Inconsistency & `configure_marketplace_media_origin` Execution Permissions
- **Root Cause:** `marketplace_media_config.max_image_bytes` allowed up to `10485760` (10 MiB) despite the 5 MiB product policy, and `configure_marketplace_media_origin` lacked an explicit `service_role` grant.
- **Exact Implementation Change:** Tightened `marketplace_media_config.max_image_bytes` `CHECK` to `between 1024 and 5242880`, enforced `p_max_image_bytes between 1024 and 5242880` inside `configure_marketplace_media_origin`, and granted `execute` on `configure_marketplace_media_origin` and `backfill_marketplace_media_assets` exclusively to `service_role` (`revoked` from `public, anon, authenticated`).
- **Tests & Evidence:** Static assertions in `src/lib/postQaRemediation.test.ts`.
- **Remaining Limitations:** Live role-grant confirmation requires staging (`SV-04`).
- **Staging Verification Required:** **Yes.**

---

### 7. P6-07 (P3) — Stale Canonical URLs After Origin/Endpoint Configuration Changes
- **Root Cause:** `backfill_marketplace_media_assets()` previously used `on conflict do nothing` and did not update existing `marketplace_media_assets.canonical_url` or `marketplace_listings.images` when `allowed_supabase_origin` or `allowed_imagekit_endpoint` changed.
- **Exact Implementation Change:** Updated `backfill_marketplace_media_assets()` in `0123` to recompute `canonical_url` on existing `marketplace_media_assets` from live `marketplace_media_config`, update linked `marketplace_listings.images` entries while preserving order, and return JSONB diagnostics including `assets_refreshed` and `listings_refreshed`.
- **Tests & Evidence:** Static SQL inspection & assertions in `src/lib/postQaRemediation.test.ts`.
- **Remaining Limitations:** Needs staging test across origin/endpoint change (`SV-09`).
- **Staging Verification Required:** **Yes.**

---

### 8. P6-08 (P3) — Public ImageKit CDN Exposure on `college`-Audience Listings
- **Root Cause:** ImageKit Marketplace uploads use `/campus/public/marketplace/...` (`isPrivateFile = false`), allowing unauthenticated CDN fetches by URL regardless of listing `college` scope.
- **Exact Implementation Change:** Enforced private Supabase `'media'` storage strictly for all `audience = 'college'` listings across:
  1. SQL `assert_listing_payload` (`if p_audience = 'college' and v_provider = 'imagekit' then raise exception ...`),
  2. SQL `backfill_marketplace_media_assets()` (`r.storage_provider = 'imagekit' and l.audience = 'global'`),
  3. Edge `marketplace-media-verify` (`imagekit_requires_global_audience` when multipart `audience !== 'global'`),
  4. TypeScript `assertMarketplaceImagesForOwner` & `uploadListingImage` (forcing Supabase `'media'` upload + `verify_supabase` whenever `audience === 'college'`, even when `hybridEnabled` is true).
- **Tests & Evidence:** Executable tests in `src/lib/postQaRemediation.test.ts` and `supabase/tests/phase7_marketplace_media_security.test.ts` confirm `college` listings reject ImageKit URLs and force Supabase `'media'` verification, while `global` listings may use verified ImageKit proxy uploads.
- **Remaining Limitations:** Public ImageKit URLs attached to `global` listings remain public CDN URLs by design (intended cross-campus public reach); private listing imagery uses Supabase `'media'` (`can_view_media_object`).
- **Staging Verification Required:** **Yes (`SV-06`, `SV-07`).**

---

### 9. P6-09 (P3) — Mocked/Static Coverage & Concurrency Regression
- **Root Cause:** Local tests lacked real binary image byte fixtures, server-proxy verification execution, and concurrent session-clear tests for `signedMedia`.
- **Exact Implementation Change:**
  - Added executable binary magic-byte/dimension & `marketplace-media-verify` Edge Handler tests in `supabase/tests/phase7_marketplace_media_security.test.ts`.
  - Added executable in-flight `clearSignedMediaSession()` concurrency test in `supabase/tests/phase3_hybrid_media.test.ts`.
  - Re-aligned client unit tests in `src/lib/postQaRemediation.test.ts` to test `uploadListingImage` -> `marketplace-media-verify` HTTP error/success handling directly.
- **Tests & Evidence:** All `338 / 338` local tests across `42` test files pass after final code edits.
- **Remaining Limitations:** Local Node/Edge handler tests still use mocked `fetch` for upstream Postgres/ImageKit network calls; full live Postgres RLS, Storage `storage.objects`, and live ImageKit upload verification remain **staging-only** (`docs/PASS7_STAGING_VERIFICATION_CHECKLIST.md`).
- **Staging Verification Required:** **Yes.**
