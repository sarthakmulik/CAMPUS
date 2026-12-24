# CAMPUS — Post-QA Remediation Pass 9 Report

**Date:** 2026-12-24  
**Scope:** Local remediation of all 12 findings (`P8-01` through `P8-12`) from OpenCode's Pass 8 independent security review (`docs/POST_PASS8_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS8_INDEPENDENT_SECURITY_FINDINGS.md`).  
**Companion matrix:** `docs/PASS9_SECURITY_VERIFICATION_MATRIX.md`

**Strict Environment Boundary:**
- Candidate migration `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` remains **local and unexecuted** (prepared locally alongside untouched historical migrations `0001`–`0122`).
- Zero SQL or migrations were executed against remote or local Supabase.
- Zero deployments, commits, payments, cleanup actions, or live requests to Supabase, Storage, ImageKit, or Backblaze B2 occurred.
- Deno (`deno --version`) is unavailable in this Windows local environment; real Deno Edge WASM loading (`npm:@cf-wasm/photon@0.4.2`), live PostgreSQL 17 RLS/ownership, and live Storage/ImageKit API behavior remain **staging-only prerequisites** (`docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` `SV-01`–`SV-13`). Production release approval is **not** claimed.

---

## 1. Summary of Findings Remediated (`P8-01` – `P8-12`)

### P8-01 — JPEG Trailing-Polyglot Rejection (`P2`, Fixed Locally)
- **Root Cause:** `probeJpegContainer` (`supabase/functions/_shared/imageValidation.ts`) terminated its marker loop upon reaching `SOS` (`0xda`) and checked only whether the final two bytes of the buffer were `FF D9`. Appending `<svg>` / HTML / extra bytes + a trailing fake `FF D9` after a real JPEG's entropy-coded stream satisfied both container probing and Photon decoding.
- **Remediation:** Replaced the post-SOS break with a full ITU-T T.81 entropy-coded segment (ECS) scanner inside `probeJpegContainer`. After each `SOS` segment header, bytes are scanned through `FF 00` byte-stuffing and `FF D0`..`D7` restart markers until the true scan-terminating marker; nested `SOI` (`FF D8`) is rejected; multiple valid progressive scans cleanly re-enter the marker loop; and the **first** `EOI` (`FF D9`) MUST coincide with exact `bytes.length`, rejecting concatenated JPEGs and any trailing bytes/markup before a fake trailing `FF D9`.
- **Files/Functions Changed:** `supabase/functions/_shared/imageValidation.ts` (`probeJpegContainer`).
- **Tests:** `Pass 9 / P8-01 ...` in `supabase/tests/phase7_marketplace_media_security.test.ts` testing real Photon JPEG + SVG + fake `FF D9`, HTML + fake `FF D9`, single-byte + fake `FF D9`, concatenated JPEGs, and valid intact JPEGs.

### P8-02 — Post-Verification Storage Mutation & Registration TOCTOU (`P2`, Fixed at Code & Migration Level; Live Staging `SV-01`/`SV-07`/`SV-10` Pending)
- **Root Cause:** (1) `admin_register_verified_marketplace_asset` read live `storage.objects` `eTag`/`size` *after* Edge download/decode without pinning the pre-decode `eTag`, creating a same-size TOCTOU window. (2) Pre-existing policy `"members manage own campus media"` (`0002_real_feed.sql`) permitted owners to overwrite/upsert objects in `media/<uid>/...`, while `"members delete own campus media"` + `"members upload campus media"` allowed `DELETE` + `INSERT` substitution, and `can_view_media_object` intentionally avoids querying `storage.objects` internally (`42P17` prevention).
- **Remediation:**
  1. Added `public.admin_get_marketplace_storage_object_meta` (`service_role` only) in candidate `0123`; both `verify_supabase` and `'supabase'` `backfill_verify` capture `expectedEtag` **before** downloading bytes and pass `p_expected_etag` into `admin_register_verified_marketplace_asset`, which acquires a `FOR UPDATE` row lock on `storage.objects`, enforces `eTag === p_expected_etag`, byte size equality, and normalized MIME parity (`image/jpg` -> `image/jpeg`).
  2. Tightened `"members upload campus media"`, `"members manage own campus media"`, and `"members delete own campus media"` on `storage.objects` in candidate `0123` using non-recursive helpers `public.is_verified_marketplace_storage_key(text)` and `public.has_active_marketplace_upload_intent(uuid, text)` (querying only `marketplace_*` tables, zero `storage.objects` recursion). Verified Marketplace keys are immutable against owner `UPDATE`, `x-upsert`, `DELETE`, and re-`INSERT`, while `<uid>/marketplace/...` inserts require an active unconsumed intent. Non-Marketplace uploads (posts, clubs, events, avatars) remain unchanged.
  3. Updated client error mapping in `src/lib/marketplace.ts` (`storage_object_mutated`) and executable security model in `src/lib/marketplaceMediaAuth.ts` (`verifiedObjectEtag`).
- **Files/Functions Changed:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (`is_verified_marketplace_storage_key`, `has_active_marketplace_upload_intent`, Storage `objects` policies, `admin_get_marketplace_storage_object_meta`, `admin_register_verified_marketplace_asset`), `supabase/functions/marketplace-media-verify/handler.ts` (`fetchStorageObjectMeta`, `verify_supabase`, `backfill_verify`), `src/lib/marketplace.ts`, `src/lib/marketplaceMediaAuth.ts`.
- **Tests:** `phase7_marketplace_media_security.test.ts` (simulated same-size eTag change -> `409 storage_object_mutated`, static/policy verification of `storage.objects` policies & `FOR UPDATE`). **Live PostgreSQL `storage.objects` RLS enforcement remains staging-gated (`SV-01`, `SV-07`, `SV-10`).**

### P8-03 — `fetchWithTimeout` Unbounded Response Body Reads (`P2`, Fixed Locally)
- **Root Cause:** `fetchWithTimeout` (`supabase/functions/_shared/boundedRequest.ts`) cleared its `AbortController` timer in `finally` immediately after `fetch(...)` resolved headers, leaving `.text()`, `.json()`, and body reads un-timed and uncapped.
- **Remediation:** Refactored `fetchWithTimeout` to keep its deadline timer armed across BOTH header receipt AND full body consumption (via a guarded `Proxy` covering `.body`, `.bytes()`, `.arrayBuffer()`, `.text()`, and `.json()`), aborting the request and cancelling the underlying stream reader whenever `timeoutMs` or `maxResponseBytes` is exceeded (`UpstreamTimeoutError` / `UpstreamPayloadTooLargeError`). Added `fetchBoundedBytes` helper and updated all upstream RPC, Storage download, and ImageKit API calls in `handler.ts` to use `fetchBoundedBytes` or explicit body-cancel cleanup on `204`/non-body responses, preserving `redirect: 'error'`.
- **Files/Functions Changed:** `supabase/functions/_shared/boundedRequest.ts` (`fetchWithTimeout`, `fetchBoundedBytes`, `UpstreamPayloadTooLargeError`), `supabase/functions/marketplace-media-verify/handler.ts` (`callServiceRpc`, `attemptImageKitOrphanCleanup`, `process_orphan_cleanup`, `backfill_verify`, ImageKit upload proxy, `verify_supabase`).
- **Tests:** `Pass 9 / P8-03 ...` in `phase7_marketplace_media_security.test.ts` (headers at ~1 ms + stalled body past 30 ms -> `UpstreamTimeoutError` on `.text()`/`.json()`, chunked oversized stream cancelling reader -> `UpstreamPayloadTooLargeError`, HTTP `302` redirect under `redirect: 'error'`).

### P8-04 — Non-Atomic Backfill & Swallowed Audit/Cleanup RPC Errors (`P2`, Fixed Locally)
- **Root Cause:** `backfill_verify` called `admin_register_verified_marketplace_asset` and `admin_link_verified_backfill_asset` as two separate RPCs, and `recordDisposition` / `recordOrphanCleanup` ignored `{ ok: false }` results returned by `callServiceRpc`.
- **Remediation:**
  1. Created transactional SQL RPC `public.admin_register_and_link_backfill_asset` (`service_role` only) performing asset verification registration, listing link insertion (`owner_id` & `global`-for-ImageKit enforced), and `'verified_and_registered'` audit row insertion atomically in a single transaction.
  2. Updated `recordDisposition` and `recordOrphanCleanup` in `handler.ts` to inspect `callServiceRpc.ok` + UUID return values strictly. Failed non-success audit writes increment `auditWriteFailures`, force `ok: false` and HTTP `422`, and record `auditRecorded: false` on affected response items.
- **Files/Functions Changed:** `0123` (`admin_register_and_link_backfill_asset`), `handler.ts` (`backfill_verify`, `recordDisposition`, `recordOrphanCleanup`).
- **Tests:** `phase7_marketplace_media_security.test.ts` (atomic backfill RPC usage, failed audit RPC forcing `422` `ok: false` with `auditWriteFailures: 1`).

### P8-05 — Backfill HTTP Status Contract (`P3`, Fixed Locally)
- **Root Cause:** Partial backfill failures returned HTTP `207` (`Response.ok === true` in HTTP 2xx), while documentation specified non-200 failure status.
- **Remediation:** Replaced HTTP `207` with HTTP **`422`** whenever `failureCount > 0 || auditWriteFailures > 0`. Clean runs (where `failureCount === 0 && auditWriteFailures === 0`, including skipped-only runs with zero errors) return HTTP **`200`** with `ok: true` and explicit `counts.intentionally_skipped`.
- **Files/Functions Changed:** `supabase/functions/marketplace-media-verify/handler.ts`.
- **Tests:** `phase7_marketplace_media_security.test.ts` (`422` on mixed failures & audit failures; `200` with `ok: true` on all-verified and skipped-only batches).

### P8-06 — Backfill Canonical-URL Refresh Unescaped `LIKE` & Unordered `LIMIT 1` (`P3`, Fixed in Candidate `0123`)
- **Root Cause:** `backfill_marketplace_media_assets()` matched images via `u.img like '%/media/' || a.object_key` (subject to `_`/`%` LIKE wildcards) with an unordered `LIMIT 1`.
- **Remediation:** Replaced wildcard `LIKE` matching in `backfill_marketplace_media_assets()` with exact `parse_marketplace_media_ref(u.img)` parsing joining on exact `a.storage_provider = r.storage_provider and a.object_key = r.object_key` with deterministic `ORDER BY a.verified_at DESC, a.id ASC`.
- **Files/Functions Changed:** `0123` (`backfill_marketplace_media_assets`).
- **Tests:** `phase7_marketplace_media_security.test.ts` SQL invariant assertion (verified absence of `u.img like '%/media/' || a.object_key`). Live query execution remains staging-gated (`SV-05`).

### P8-07 — Lossy ImageKit Orphan Cleanup & Missing Queue Processor (`P2`, Fixed Locally)
- **Root Cause:** `recordOrphanCleanup` ignored RPC failures, malformed/empty `fileId` skipped enqueueing, upload timeouts returned `504` without enqueueing, and no worker existed to clean or resolve queued rows.
- **Remediation:**
  1. `recordOrphanCleanup` returns a verified boolean; upload `504` timeouts and malformed/missing-`fileId` mismatches enqueue `pending_path_lookup:<expectedObjectKey>` rows into `marketplace_orphan_cleanup_queue`; failed queue persistence flags `cleanupAuditFailed: true` on the error response.
  2. Added `marketplace_orphan_cleanup_queue.last_error`, partial pending index, and `service_role`-only RPCs (`admin_list_pending_orphan_cleanups`, `admin_mark_orphan_cleanup_resolved`, `admin_record_orphan_cleanup_attempt`).
  3. Implemented `service_role`-only `action = 'process_orphan_cleanup'` in `handler.ts`, resolving `pending_path_lookup:...` records via ImageKit Files search API (`GET /v1/files?path=...&name=...`), executing bounded `DELETE /v1/files/{fileId}`, marking resolved rows, and recording errors/attempts on failures (returning HTTP `422` when any item fails).
- **Files/Functions Changed:** `0123` (`marketplace_orphan_cleanup_queue`, cleanup RPCs), `handler.ts` (`attemptImageKitOrphanCleanup`, `recordOrphanCleanup`, `process_orphan_cleanup`, upload timeout/mismatch paths).
- **Tests:** `phase7_marketplace_media_security.test.ts` (`403` for non-service-role, `504` timeout & malformed-`fileId` queueing, `cleanupAuditFailed: true` on queue write failure, `200` full cleanup resolution & `422` partial cleanup failure).

### P8-08 — Deep Nested Prototype-Pollution Keys Beyond Depth 8 (`P3`, Fixed Locally)
- **Root Cause:** `hasDangerousKeys` (`boundedRequest.ts`) returned `false` once `depth > 8`, letting `__proto__` / `constructor` / `prototype` keys deeper than 8 levels pass `parseBoundedJson`.
- **Remediation:** Rewrote `hasDangerousKeys` with an iterative stack that inspects every key at every depth up to `DEFAULT_MAX_JSON_DEPTH = 16` and **fails closed** (`return true`) if either a dangerous key appears at any depth or nesting reaches `maxDepth`.
- **Files/Functions Changed:** `supabase/functions/_shared/boundedRequest.ts` (`hasDangerousKeys`, also covering `mediaSecurity.ts:parseJsonBody`).
- **Tests:** `phase7_marketplace_media_security.test.ts` (18-level nested `"__proto__"` rejected `400`).

### P8-09 — Single-Dimension Rate-Limit Bucket & Unindexed Window Cleanup (`P3`, Fixed Locally)
- **Root Cause:** Distributed rate limiting used only `mkt-verify:<userId>`, and `marketplace_verify_rate_limits.window_start` lacked an index for pruning.
- **Remediation:** Added index `marketplace_verify_rate_limits_window_idx` and bounded 200-row window cleanup inside `consume_marketplace_rate_limit`. Updated `handler.ts` (`enforceDistributedRateLimit`) to enforce BOTH per-user (`mkt-verify:<userId>`) and bounded client-IP (`mkt-verify-ip:<ip>`, 2× user cap) Postgres rate-limit buckets.
- **Files/Functions Changed:** `0123` (`marketplace_verify_rate_limits_window_idx`, `consume_marketplace_rate_limit`), `handler.ts` (`extractClientIp`, `enforceDistributedRateLimit`).
- **Tests:** `phase7_marketplace_media_security.test.ts` (`429` IP bucket throttling across distinct users sharing `x-forwarded-for`, index presence in `0123`). Note: trusted edge proxies overwrite/supply `cf-connecting-ip` / `x-forwarded-for`; true distributed client behavior remains staging-gated (`SV-09`).

### P8-10 — Intent/Rate-Limit Cleanup & Pre-Download Intent Claim (`P3`, Fixed Locally)
- **Root Cause:** Expired unconsumed intents had no index/cleanup path, and concurrent requests with the same `intentId` could duplicate Storage downloads and WASM decodes before DB consumption serialized.
- **Remediation:** Added `claimed_at` and `marketplace_upload_intents_expired_unconsumed_idx`, `admin_claim_marketplace_upload_intent`, `admin_release_marketplace_upload_intent`, `admin_cleanup_expired_marketplace_state`, and opportunistic 200-row cleanup in `admin_create_marketplace_upload_intent`. `verify_supabase` claims the intent *before* Storage download/decode, rejecting concurrent callers (`409 upload_intent_invalid`) with zero download/decode work; invalid payloads permanently mark the intent consumed, whereas transient upstream errors release the claim.
- **Files/Functions Changed:** `0123`, `handler.ts` (`verify_supabase`).
- **Tests:** `phase7_marketplace_media_security.test.ts` (concurrent claim rejection with zero downloads).

### P8-11 — Multipart Memory Amplification, Filename Length Cap & Decode Concurrency (`P3`, Fixed Locally)
- **Root Cause:** `parseBoundedMultipart` + `handler.ts` copied 5 MiB buffers repeatedly (`3–4×`), accepted filenames up to the 4 KiB header cap, and lacked per-isolate decode concurrency limits.
- **Remediation:** `parseContentDisposition` enforces `DEFAULT_MAX_MULTIPART_FILENAME_LENGTH = 255`; `parseBoundedMultipart` uses a zero-copy `subarray` view over the bounded request buffer; `handler.ts` passes that `Uint8Array` directly into `Blob` (`P8-11`) and enforces `maxConcurrentDecodes` via `inspectWithConcurrencyGuard` (`503 decoder_busy` with `Retry-After: 2`).
- **Files/Functions Changed:** `supabase/functions/_shared/boundedRequest.ts`, `supabase/functions/marketplace-media-verify/handler.ts`.
- **Tests:** `phase7_marketplace_media_security.test.ts` (260-char filename rejected `400`).

### P8-12 — SQL ImageKit `external_file_id` & Storage MIME Parity (`P3`, Fixed in Candidate `0123`)
- **Root Cause:** `assert_marketplace_image_owned` did not independently verify non-empty `external_file_id` on `edge_proxy_magic_bytes` ImageKit assets, no table CHECK guarded it, and `admin_register_verified_marketplace_asset` did not compare live Storage `metadata.mimetype` to `p_verified_mime`.
- **Remediation:** Added `marketplace_media_assets_ik_file_id_chk` constraint on `marketplace_media_assets`, enforced non-empty `external_file_id` in `assert_marketplace_image_owned` for `edge_proxy_magic_bytes`, and enforced normalized `metadata.mimetype === p_verified_mime` in `admin_register_verified_marketplace_asset`.
- **Files/Functions Changed:** `0123`, `src/lib/marketplaceMediaAuth.ts`.
- **Tests:** `phase7_marketplace_media_security.test.ts` SQL constraint/contract assertions.

---

## 2. Historical Record Reconciliation (Pass 8 Doc Correction)
- Corrected `docs/POST_QA_REMEDIATION_PASS8.md` where Pass 8 reported `45/45` focused tests (having pointed at `src/services/phase3_hybrid_media.test.ts` instead of `supabase/tests/phase3_hybrid_media.test.ts`): OpenCode verified `55/55` across the Pass 8 focused set (`17 + 4 + 16 + 3 + 5 + 10`), and in Pass 9 with both `phase3_hybrid_media.test.ts` suites plus 3 new Pass 9 tests added, the focused suite is `58/58`.

---

## 3. Verification Results (Local Offline Only)
- **Focused security suites (7 files):** `npx tsx --test supabase/tests/phase7_marketplace_media_security.test.ts src/lib/postQaRemediation.test.ts src/lib/careers.pass5.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/services/phase3_hybrid_media.test.ts` → **58 passed, 0 failed, 0 skipped**.
- **Full repository suite (42 `*.test.ts` files under `src/` and `supabase/tests/`):** `npx tsx --test` → **344 passed, 0 failed, 0 skipped**.
- **Typecheck:** `npx tsc -b` → **PASS** (exit `0`).
- **Production build:** `npm run build` → **PASS** (`built in 13.84s`).
- **Diff whitespace check:** `git diff --check` → **PASS** (exit `0`; CRLF notices only).
- **Codebase knowledge graph:** `graphify update .` → **updated cleanly**.
- **Not verified locally (Remaining Staging Risks):** All 13 isolated staging gates (`SV-01`–`SV-13` in `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`) remain **OPEN** — specifically real Deno WASM loading of `@cf-wasm/photon@0.4.2`, live PostgreSQL 17 ownership/`rolbypassrls`/RLS policies on `storage.objects`, real `eTag`/`size` mutation attempts, live ImageKit API + `process_orphan_cleanup`, and backfill candidate execution.
