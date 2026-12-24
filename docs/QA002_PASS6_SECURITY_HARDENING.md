# QA-002 Pass 6 Security Hardening Report

**Date:** 2026-12-24  
**Status:** Local implementation & verification complete; migration `0123_qa002_storage_signing_and_ats_rls_fix.sql` has **not** been executed against staging or production.  
**Addresses:** Every actionable condition (`N-01` through `N-05`) from `docs/POST_PASS5_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS5_INDEPENDENT_SECURITY_FINDINGS.md`.

---

## 1. Condition Disposition Summary

| ID | Pass 5 Severity | Condition Summary | Pass 6 Disposition |
|---|---|---|---|
| **N-01** | **P2** | `SECURITY DEFINER` `can_view_media_object` queried `storage.objects` inside `storage.objects` RLS context; role/owner `BYPASSRLS` unverified | **Code hazard eliminated; staging proof still required.** Removed `join storage.objects` from `can_view_media_object` so `"media visible via campaign post"` never triggers `storage.objects` self-recursion (`42P17`) or empty nested RLS results. Staging role/owner execution remains mandatory before prod rollout. |
| **N-02** | **P2** | Loose host/tenant validation accepted any `*.supabase.co` host and any `ik.imagekit.io/<tenant>` path | **Remediated in SQL & TypeScript (fail-closed).** Added `public.marketplace_media_config`, `public.configure_marketplace_media_origin(...)`, fail-closed origin/tenant pinning in `parse_marketplace_media_ref` and `src/lib/marketplaceMediaAuth.ts`, `%` and `@` rejection, and reconstructed canonical URLs from pinned origins. |
| **N-03** | **P3** | `supabase/tests/phase3_hybrid_media.test.ts` lines 399 & 404 failed due to stale count expectations after QA-002 60s cooldown | **Remediated with deterministic clock.** Added `setSignedMediaClockForTest` in `src/lib/signedMedia.ts`; updated `phase3_hybrid_media.test.ts` to assert cooldown suppression (`6`), retry after advancing past 60s (`7`), and post-clear re-signing (`8`). |
| **N-04** | **P3** | 5 MB / MIME limits enforced mainly on client and 15 MB ImageKit default | **Remediated across Postgres metadata & ImageKit auth.** Added server-side `storage.objects.metadata` `mimetype` & `size <= max_image_bytes` (`5242880`) checks in `assert_marketplace_image_owned` and `backfill_marketplace_media_assets`, plus `purpose: 'marketplace'` in `get-imagekit-auth` (public-only, JPEG/PNG/WebP/GIF, strict 5 MB cap, `/campus/public/marketplace/<uid>`). |
| **N-05** | **P3** | `get-media-url` handler tests mocked `lookupPost` and did not cover `defaultPostLookup` or `PGRST202` REST fallback | **Remediated for Edge Handler + client RPC fallback; live Postgres pending staging.** Added executable `defaultPostLookup` HTTP fetch tests in `supabase/tests/phase5_marketplace_media_handler.test.ts` and fail-closed `register_marketplace_media_asset` RPC tests (including removing the `PGRST202` client ignore) in `src/lib/marketplace.ts` & `src/lib/postQaRemediation.test.ts`. |

---

## 2. Detailed Security Design Changes

### 2.1 Origin, Tenant & Ambiguous Reference Pinning (`N-02`)
1. **Database Configuration Table (`public.marketplace_media_config`)**:
   - Single-row configuration table (`id = 1`) holding `allowed_supabase_origin`, `allowed_imagekit_endpoint`, `max_image_bytes` (default `5242880`), and `allow_localhost_origin` (default `false`).
   - RLS enabled with `revoke all on table public.marketplace_media_config from public, anon, authenticated`.
   - Seeded with `NULL` origins (`on conflict (id) do nothing`) so **no** environment ref is hardcoded across staging/production, and unconfigured deployments **fail closed** instead of trusting arbitrary `*.supabase.co` or `ik.imagekit.io` tenants.
   - Added internal helper `public.configure_marketplace_media_origin(...)` (`SECURITY DEFINER`, `set search_path = ''`, revoked from `public, anon, authenticated`) to set the environment's pinned origin/endpoint and atomically invoke `public.backfill_marketplace_media_assets()`.
2. **Parser & Canonical Reconstruction (`parse_marketplace_media_ref`, `marketplaceMediaAuth.ts`)**:
   - Rejects `@` (userinfo), `%` (percent-encoded `%2e`/`%2f`/`%5c`/double encoding), `?`, `#`, `\`, `..`, whitespace, non-default HTTPS ports, `/campus/restricted/`, and `backblazeb2.com`.
   - Rejects `localhost` / `127.0.0.1` unless explicitly allowed (`allow_localhost_origin = true` in DB or `allowLocalhost = true` in TS config).
   - Validates exact Supabase origin equality (`allowed_supabase_origin`) and exact ImageKit endpoint prefix equality (`allowed_imagekit_endpoint`), and reconstructs `canonical_url` strictly from the pinned origin/endpoint rather than keeping caller-supplied host strings.

### 2.2 Server-Side MIME & Size Enforcement (`N-04`)
1. **Supabase Storage `'media'` (`assert_marketplace_image_owned`, `backfill_marketplace_media_assets`)**:
   - Extracted shared `SECURITY DEFINER` validator `public.assert_marketplace_image_owned(p_owner_id, p_url)` (`revoked` from `public, anon, authenticated`) called by both `verify_and_upsert_marketplace_asset` and `assert_listing_payload`.
   - Reads `storage.objects.metadata ->> 'mimetype'` and `storage.objects.metadata ->> 'size'` for `bucket_id = 'media'` inside `(storage.foldername(so.name))[1] = p_owner_id::text`.
   - Enforces declared `mimetype` in `('image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif')` and `size` strictly between `1` and `max_image_bytes` (`5242880`), in addition to filename extension regex and `post_media_gate` exclusion.
2. **Hybrid ImageKit (`supabase/functions/get-imagekit-auth/handler.ts`, `src/services/mediaUploadService.ts`)**:
   - Added `purpose: 'marketplace'` (`ImagePurpose`).
   - Enforces `audience === 'public'` (`400 invalid_audience_for_marketplace` if `'college'`), `ALLOWED_IMAGE_MIMES`, and strict ceiling `Math.min(IMAGEKIT_MAX_UPLOAD_BYTES, 5 * 1024 * 1024)` (`413 file_too_large` above 5 MB), minting HS256 Upload API v2 JWTs locked to `/campus/public/marketplace/<caller.id>` with `isPrivateFile = false`.

### 2.3 Client RPC Fail-Closed Behavior (`src/lib/marketplace.ts`)
- Removed the Pass 5 `PGRST202` ignore in `uploadListingImage()`: any error on `register_marketplace_media_asset` (including `PGRST202` / unavailable RPC) or non-UUID return value now **fails closed** by throwing an error.
- Verified authenticated session (`client.auth.getUser()`) matches caller `userId` before upload, and fails closed in `prepareListingImages()` when `images.length > 0` without a verified session or valid pinned `originConfig`.
- Passed explicit `deps` parameter (`MarketplaceClientDeps`) on `uploadListingImage`, `createListing`, and `updateListing` for deterministic executable failure-path unit testing while keeping existing call sites unchanged.

### 2.4 Non-Recursive `can_view_media_object` (`N-01`)
- Removed `join storage.objects so` from `public.can_view_media_object(p_name)` in `0123`.
- Because `can_view_media_object` is evaluated inside `"media visible via campaign post"` on `storage.objects`, Postgres already matches only existing `storage.objects` rows; removing the inner query eliminates `42P17` self-recursion or empty nested RLS filtering when `postgres` lacks `BYPASSRLS` on `supabase_storage_admin`-owned `storage.objects`.

---

## 3. Remaining Unverified / Staging-Only Requirements & Residual Risks

1. **Staging Database Execution Required (not run locally)**:
   - Applying `0123`, checking `pg_proc.proowner` / `pg_roles.rolbypassrls` / `storage.objects` ownership, executing `select public.configure_marketplace_media_origin('<staging-supabase-origin>', ...)` and verifying live `backfill_marketplace_media_assets()`, `can_view_media_object`, `register_marketplace_media_asset`, `create_listing`, `update_listing`, and ATS/resume `42P17` resolution under real user JWTs and Storage `createSignedUrl` calls.
2. **Residual ImageKit Byte/Origin Operational Limits (documented honestly)**:
   - Postgres SQL (`assert_marketplace_image_owned`) does not issue outbound HTTP calls to ImageKit's API to independently confirm whether an already-uploaded ImageKit object still exists or inspect raw binary magic bytes after upload; for ImageKit, size/MIME/folder guarantees rely on `get-imagekit-auth` signing an Upload v2 JWT pinned to `/campus/public/marketplace/<uid>` (`isPrivateFile = false`, `<= 5 MB`) plus `marketplace_media_config.allowed_imagekit_endpoint` remaining `NULL` unless hybrid ImageKit is intentionally configured.
   - Similarly, Postgres `storage.objects.metadata ->> 'mimetype'` reflects Supabase Storage upload `Content-Type` metadata and file size (`metadata ->> 'size'`) tracked by Supabase Storage, not server-side image transcoding/magic-byte decoding of file contents.
3. **Deployment Ordering Requirement**:
   - Because `uploadListingImage` now fails closed on `PGRST202`, migration `0123` (plus `configure_marketplace_media_origin(...)` on that environment) **must** be deployed and verified before shipping this frontend build, and any hybrid deployment must also deploy the updated `get-imagekit-auth` Edge Function with `VITE_IMAGEKIT_URL_ENDPOINT` configured identically in DB and frontend env.
