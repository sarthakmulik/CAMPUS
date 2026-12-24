# CAMPUS — Post-QA Remediation Pass 8 Report

**Objective:** Remediate every finding (`P7-01` through `P7-08`) identified by OpenCode's Pass 7 independent security review (`docs/POST_PASS7_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md`).

**Safety & Deployment Boundary:**
- Candidate migration `0123_qa002_storage_signing_and_ats_rls_fix.sql` was **not** executed against any remote or local database.
- No production or staging data was accessed or modified.
- No live ImageKit requests were issued, and no Edge Functions or frontend builds were deployed.
- Historical migrations `0001`–`0122` remain untouched.

---

## Summary of Implemented Changes

### 1. Real Raster Pixel Decoding (`P7-03`)
- **Packages installed (`devDependencies` in `package.json` / `package-lock.json`):** `@cf-wasm/photon@0.4.2` and `modern-gif@2.1.0`.
- **Shared validator (`supabase/functions/_shared/imageValidation.ts`):** Converted `inspectMarketplaceImageBytes` to async real raster validation:
  - Enforces `<= 5 MiB` pre-decode limit, `<= 4096 px` per axis, `<= 16,777,216` max pixels, `<= 60` GIF frames, and `<= 32,000,000` total GIF pixels **before** raster decode.
  - Enforces PNG chunk CRC32 & `IEND` EOF equality, JPEG `EOI` (`FF D9`) EOF equality, WebP `RIFF` length & chunk bounds equality, and GIF block/trailer (`0x3b`) EOF equality — blocking trailing `<svg>`/HTML polyglot payloads even when decoders ignore trailing bytes.
  - Decodes PNG/JPEG/WebP pixels via `PhotonImage.new_from_byteslice` and GIF frames via `decodeFrames`, failing closed with `decoder_unavailable` (`503`) when no decoder is wired.
- **Deno Edge entrypoint (`supabase/functions/marketplace-media-verify/index.ts`):** Loads `npm:@cf-wasm/photon@0.4.2/others` + `npm:@cf-wasm/photon@0.4.2/photon.wasm` and `npm:modern-gif@2.1.0`, injecting `denoRasterDecoder`.
- **Node test decoder (`supabase/functions/_shared/nodeImageDecoder.ts`):** Wires the same `@cf-wasm/photon` + `modern-gif` APIs cleanly for Node 22 `tsx --test` execution.

### 2. Bounded Request Parsing, Timeouts & Distributed Rate Limiting (`P7-04`)
- **Bounded parser library (`supabase/functions/_shared/boundedRequest.ts`):**
  - Replaced all `req.formData()` and `req.json()` calls in `marketplace-media-verify/handler.ts` with byte-capped `readCappedStreamBytes` / `parseBoundedMultipart` (`5 MiB + 32 KiB`, `<= 4` parts, `<= 128 B` text fields, rejects unexpected/duplicate fields and malformed boundaries) and `parseBoundedJson` (`<= 16 KiB`, rejects `__proto__` / `constructor` / `prototype` keys).
  - Updated `supabase/functions/_shared/mediaSecurity.ts:parseJsonBody` to delegate to `parseBoundedJson` (`16 KiB` cap).
  - Enforced `AbortController` deadlines on body reads (`408 request_timeout`) and upstream fetches (`fetchWithTimeout` -> `504 upstream_timeout`).
- **PostgreSQL rate limit (`0123` `consume_marketplace_rate_limit`):** Added fixed-window atomic DB counter checked by `marketplace-media-verify` (fail-closed `503` on RPC error, `429` with `Retry-After: 60` when exhausted) alongside the fast isolate `RateLimiter`.

### 3. Safe Verified Backfill & Legacy `'backfill_metadata'` Removal (`P7-01`)
- **Migration `0123`:**
  - Removed `'backfill_metadata'` completely from `marketplace_media_assets` CHECK constraints and `assert_marketplace_image_owned`; replaced with `'edge_backfill_verified'`.
  - Scoped `backfill_marketplace_media_assets()` strictly to refreshing canonical URLs of **already-verified** assets and their linked listings, returning `unverified_candidates` without ever inserting unverified rows.
  - Added `marketplace_backfill_audit` table and `service_role`-only RPCs: `admin_list_unverified_marketplace_backfill_candidates`, `admin_record_marketplace_backfill_outcome`, `admin_link_verified_backfill_asset`.
- **Edge Function (`action: 'backfill_verify'`):** Restricted strictly to `Bearer <SUPABASE_SERVICE_ROLE_KEY>` (`403` for user JWTs); downloads raw bytes with `redirect: 'error'` and `<= 5 MiB` cap, runs full raster decoding, records explicit per-item dispositions (`verified_and_registered`, `intentionally_skipped`, `missing_object`, `invalid_content`, `ownership_mismatch`, `provider_verification_failure`), registers/links only verified assets, and returns HTTP `207` (`ok: false`) whenever any failure disposition occurred.

### 4. Single-Use Upload Intents & Object Reuse Blocking (`P7-02`)
- Added `public.marketplace_upload_intents` (`5`-minute TTL, random `<owner_id>/marketplace/<uuid>.<ext>` key, single-use `consumed_at`), DB constraint `marketplace_media_assets_new_supabase_intent_chk`, and `public.is_marketplace_object_conflicting()` rejecting objects referenced by `post_media_gate`, `clubs` (`logo_url`, `cover_image_url`), or `events` (`cover_url`).
- Updated `src/services/mediaUploadService.ts` (`objectPath` option with `upsert: false`) and `src/lib/marketplace.ts` (`uploadListingImage`) to acquire `init_supabase_upload` intents before uploading to Storage `media` and submit `intentId` to `verify_supabase`.
- Updated `src/lib/marketplaceMediaAuth.ts` and `parse_marketplace_media_ref` to validate both historical `<uid>/<file>` verified objects and new `<uid>/marketplace/<uuid>.<ext>` objects.

### 5. ImageKit Strict Field Verification, Durable Orphan Queue & CDN Scope (`P7-05`, `P7-07`)
- Validated `fileId` (`^[A-Za-z0-9._-]{4,128}$`), exact `filePath === expectedObjectKey`, exact integer `size === uploadedBytes`, and `fileType.toLowerCase() === 'image'`.
- Added `public.marketplace_orphan_cleanup_queue` + `admin_record_marketplace_orphan_cleanup` to persist failed rollback `DELETE` attempts scoped to `fileId` without granting asset access.
- Confirmed and documented (`docs/QA002_PASS8_SECURITY_HARDENING.md`) that ImageKit public CDN paths are restricted strictly to `audience = 'global'` listings (`college` create/update or `global -> college` transitions with ImageKit images are rejected).

### 6. Fail-Closed `eTag`/`size` & Residual `0120` ATS Oracle Closure (`P7-06`, `P7-08`)
- Hardened `admin_register_verified_marketplace_asset` and `assert_marketplace_image_owned` to fail closed whenever Storage `metadata.size` is invalid or `metadata.eTag` / `verified_object_etag` is missing/empty/mismatched.
- Hardened `0120` helpers `public.can_manage_org_careers(uuid, uuid default auth.uid())` and `public.can_review_org_applications(uuid, uuid default auth.uid())` in `0123` to reject `p_user <> auth.uid()` and bind all internal joins strictly to `auth.uid()`.

---

## Files Created or Updated in Pass 8
- `package.json`, `package-lock.json`
- `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
- `supabase/functions/_shared/boundedRequest.ts`
- `supabase/functions/_shared/imageValidation.ts`
- `supabase/functions/_shared/nodeImageDecoder.ts`
- `supabase/functions/_shared/mediaSecurity.ts`
- `supabase/functions/marketplace-media-verify/index.ts`
- `supabase/functions/marketplace-media-verify/handler.ts`
- `src/services/mediaUploadService.ts`
- `src/lib/marketplace.ts`
- `src/lib/marketplaceMediaAuth.ts`
- `supabase/tests/phase7_marketplace_media_security.test.ts`
- `src/lib/postQaRemediation.test.ts`
- `src/lib/careers.pass5.test.ts`
- `docs/QA002_PASS8_SECURITY_HARDENING.md`
- `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`
- `docs/POST_QA_REMEDIATION_PASS8.md`

---

## Verification Results (Local Offline)
- Focused security & regression suites (`phase7_marketplace_media_security.test.ts` + `postQaRemediation.test.ts` + `careers.pass5.test.ts` + `phase5_marketplace_media_handler.test.ts` + `phase2_media_functions.test.ts` + `supabase/tests/phase3_hybrid_media.test.ts` — corrected from initial `45/45` when `src/services/` was mistakenly substituted for `supabase/tests/`): **55/55 PASS** (0 failed, 0 skipped; expanded to **58/58 PASS** across all 7 files in Pass 9).
- Full repository unit/integration suite (`npx tsx --test` across all `*.test.ts` files in `src/` and `supabase/tests/`): **341/341 PASS** (0 failed, 0 skipped).
- TypeScript check (`npx tsc -b`): **PASS** (exit 0).
- Production Vite bundle (`npm run build`): **PASS** (built in 14.11s).
- Diff hygiene (`git diff --check`): **PASS** (exit 0).
- Codebase knowledge graph (`graphify update .`): **PASS** (6,479 nodes, 18,272 edges, 202 communities).
- Live database/Storage/Deno Edge/ImageKit checks (`SV-01`–`SV-13`): **PENDING** isolated staging execution per `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`.
