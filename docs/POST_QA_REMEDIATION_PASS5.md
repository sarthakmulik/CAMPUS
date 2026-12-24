# Post-QA Remediation Pass 5 Report

**Date:** 2026-12-24  
**Scope:** Local remediation of OpenCode FAIL findings **F-01 (P1)**, **F-02 (P1)**, and **F-03 (P2)** in candidate migration `0123` and Marketplace upload/listing flows.  
**Production / Staging Database State:** **Unchanged** — migration `0123` was updated locally and has not been applied to staging or production.

---

## 1. Files Created or Modified

| File | Purpose |
|---|---|
| `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` | Preserves Sections 1 & 2 (ATS `42P17` fix); replaces Section 3 with `marketplace_media_assets`, `marketplace_media_asset_links`, strict upload/write verification RPCs, safe two-statement backfill, trusted `can_view_media_object(text)`, and removes `authorize_media_access` modification |
| `src/lib/marketplaceMediaAuth.ts` | Shared pure image MIME/size validator, strict Marketplace URL parser/owner asserter, and stateful policy evaluators for executable tests |
| `src/lib/marketplace.ts` | Added `uploadListingImage(userId, file)` calling `register_marketplace_media_asset` + pre-RPC image ownership checks in `createListing` / `updateListing` |
| `src/components/CreateListingWizard.tsx` | Switched listing photo uploads from `db.uploadMedia` to `mk.validateMarketplaceImageFile` and `mk.uploadListingImage` |
| `src/lib/postQaRemediation.test.ts` | Added executable F-01/F-02/ATS/client-validation security tests alongside static `0123` migration-shape checks |
| `supabase/tests/phase5_marketplace_media_handler.test.ts` | Added executable HTTP `Request` test against real `createGetMediaUrlHandler` proving restricted ImageKit and private B2 URLs cannot be signed via Marketplace |
| `docs/QA002_MARKETPLACE_MEDIA_SECURITY_FIX.md` | Detailed Marketplace media security architecture and verification boundaries |

All historical migrations `0001`–`0122` remain untouched.

---

## 2. Verification Results (Latest Runs After Final Edit)

| Check | Command | Observed Result |
|---|---|---|
| Focused Pass 5 + HTTP Edge Handler tests | `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts` | **17 / 17 passed** (`0` failed, `0` skipped) |
| Full repository test suite (`41` files) | `npx tsx --test <all 41 *.test.ts>` | **331 / 332 passed**, **1 failed** (`supabase/tests/phase3_hybrid_media.test.ts:399` expecting `7` signing calls instead of `6` because Pass 2's negative-cache cooldown stops an immediate retry after `refreshSignedMedia` returns `null`) |
| TypeScript check | `npx tsc -b` | **PASS** (exit code `0`) |
| Production bundle build | `npm run build` | **PASS** (`vite v6.4.4`, built in `18.69s`) |
| Diff hygiene | `git diff --check` | **PASS** (exit code `0`) |
| Knowledge graph update | `graphify update .` | **PASS** (`6367` nodes, `17575` edges, `209` communities) |

---

## 3. Security & Regression Checklist

- [x] `public.can_view_media_object(text)` never reads raw `marketplace_listings.images` arrays (F-01 eliminated)
- [x] `public.authorize_media_access(text, uuid)` left intact at migration `0119` (`posts`, `ad_campaigns`, `events` only; F-02 eliminated)
- [x] Direct client DML on `marketplace_media_assets` and `marketplace_media_asset_links` revoked/unpermitted
- [x] `assert_listing_payload`, `create_listing`, `update_listing`, and `register_marketplace_media_asset` enforce `auth.uid()` folder ownership, `storage.objects` `'media'` existence, and non-overlap with `post_media_gate`
- [x] Client `CreateListingWizard` and `marketplace.ts` reject unsupported MIME types (`svg`, `heic`), > 5 MB files, `/campus/restricted/`, Backblaze B2 URLs, and cross-user URLs
- [x] Private storage buckets remain `public = false`
- [x] Pass 4 ATS `42P17` recursion fix (`0123` Sections 1 & 2) preserved intact
- [ ] Live PostgreSQL / RLS execution of `0123` in an isolated staging database (not executed — awaiting explicit deployment authorization)
