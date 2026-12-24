# Post-QA Remediation Pass 7 Report

**Date:** 2026-12-24  
**Scope:** Independent Pass 6 findings remediation (`P6-01` through `P6-09` from `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md`).  
**Environment State:** Local source, migration candidate `0123`, Edge Functions, and tests updated locally. **Zero SQL executed, zero remote Supabase access, zero deployments, zero commits/pushes.**

---

## 1. Files Created or Modified

| File | Purpose |
|---|---|
| `supabase/functions/_shared/imageValidation.ts` | Server-side binary image validator (`inspectMarketplaceImageBytes`, `readCappedBytes`) enforcing JPEG/PNG/WebP/GIF magic bytes, structural dimensions, markup rejection (`<svg`/`<?xml`/`<!doctype`/`<html`/`<script`), extension parity, and <= 5 MiB size. |
| `supabase/functions/marketplace-media-verify/index.ts` | Edge Function entrypoint for `marketplace-media-verify`. |
| `supabase/functions/marketplace-media-verify/handler.ts` | Server-authoritative Edge verification handler: `multipart/form-data` ImageKit proxy (`global`-only, raw-byte check, Basic auth upload, RPC registration + rollback delete) and `verify_supabase` (`post_media_gate` check, capped Storage download + raw-byte inspection, `service_role` RPC registration). |
| `supabase/functions/get-imagekit-auth/handler.ts` | Removed `'marketplace'` direct token minting (`400 marketplace_requires_verified_upload`). |
| `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` | Hardened legacy `0121` ATS `p_user` helpers (`P6-05`), removed client asset registration & listing auto-upsert (`P6-02`/`P6-04`), added `admin_register_verified_marketplace_asset` (`service_role` only), verified MIME/byte/`eTag` columns (`P6-03`), clamped `max_image_bytes` to 5 MiB & granted `configure_marketplace_media_origin` to `service_role` (`P6-06`), refreshed stale canonical URLs & returned JSONB diagnostics in backfill (`P6-07`/`P6-01`), restricted `college` listings from public ImageKit (`P6-08`), and preserved non-recursive `can_view_media_object`. |
| `src/services/mediaUploadService.ts` | Exported `prepareImageFile`, enforced 5 MiB ceiling for `'marketplace'`, and blocked direct client ImageKit uploads for `'marketplace'`. |
| `src/lib/marketplaceMediaAuth.ts` | Added `college` audience rejection for ImageKit URLs and verified MIME/byte bounds on `SimMarketplaceAsset`. |
| `src/lib/marketplace.ts` | Routed `uploadListingImage` through `marketplace-media-verify` (ImageKit proxy for hybrid+`global`, Supabase `'media'` + `verify_supabase` for `'college'` or legacy), failing closed on any verification error or missing session/token. |
| `src/components/CreateListingWizard.tsx` | Passed `{ audience: input.audience }` to `mk.uploadListingImage`. |
| `supabase/tests/phase7_marketplace_media_security.test.ts` | Executable binary magic-byte & `marketplace-media-verify` HTTP handler tests (`P6-02`/`P6-03`/`P6-08`). |
| `supabase/tests/phase5_marketplace_media_handler.test.ts` | Verified `get-imagekit-auth` rejects `purpose: 'marketplace'` (`400`). |
| `supabase/tests/phase3_hybrid_media.test.ts` | Added executable `clearSignedMediaSession()` in-flight concurrency test (`P6-09`). |
| `src/lib/postQaRemediation.test.ts` | Updated `0123` contracts (`P6-01`..`P6-08`) and client `uploadListingImage`/`createListing`/`updateListing` fail-closed tests. |
| `docs/QA002_PASS7_SECURITY_HARDENING.md` | Finding-by-finding remediation matrix, evidence, and limitations. |
| `docs/PASS7_STAGING_VERIFICATION_CHECKLIST.md` | Isolated staging verification checklist (`SV-01` through `SV-12`). |
| `docs/POST_QA_REMEDIATION_PASS7.md` | This Pass 7 summary report. |

---

## 2. Exact Validation Commands & Results (Run After Final Code Edit)

| Check | Exact Command | Exact Observed Result |
|---|---|---|
| Focused security, handler, Phase 2/3 media & ATS suites | `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase7_marketplace_media_security.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/lib/careers.pass5.test.ts` | **52 / 52 passed**, **0 failed**, **0 skipped** (`928.84ms`) |
| Full Repository Test Suite (`42` `*.test.ts` files) | `npx tsx --test @($tests)` | **338 / 338 passed**, **0 failed**, **0 skipped** (`4731.64ms`) |
| TypeScript Check | `npx tsc -b` | **PASS** (`exit 0`) |
| Production Bundle | `npm run build` | **PASS** (`vite v6.4.4`, built in `18.49s`) |
| Diff Hygiene | `git diff --check` | **PASS** (`exit 0`; LF/CRLF warnings only) |
| Knowledge Graph | `graphify update .` | **PASS** (`6422` nodes, `17731` edges, `222` communities) |

---

## 3. Mandatory Staging Rollout Order & Remaining Gates

Because `uploadListingImage` now fails closed unless `marketplace-media-verify` + `0123` are live, any future **isolated staging** rollout MUST follow this order:
1. Apply `0123_qa002_storage_signing_and_ats_rls_fix.sql` after `0122`.
2. Execute `select public.configure_marketplace_media_origin('<staging-supabase-origin>', '<staging-imagekit-endpoint-or-null>');` and inspect returned JSONB diagnostics (`visible_media_storage_objects > 0` when `media` objects exist).
3. Deploy Edge Functions `marketplace-media-verify` and `get-imagekit-auth` with `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `IMAGEKIT_URL_ENDPOINT`, and `IMAGEKIT_PRIVATE_KEY` secrets.
4. Execute every item in `docs/PASS7_STAGING_VERIFICATION_CHECKLIST.md` before any production authorization.
