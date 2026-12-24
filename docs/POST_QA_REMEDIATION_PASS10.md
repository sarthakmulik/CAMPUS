# CAMPUS — Post-QA Remediation Pass 10 Report

**Date:** 2026-12-24  
**Scope:** Targeted remediation of all 6 findings (`P9-01` through `P9-06`) from OpenCode's independent Pass 9 review (`docs/POST_PASS9_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS9_INDEPENDENT_SECURITY_FINDINGS.md`).  
**Companion matrix:** `docs/PASS10_SECURITY_VERIFICATION_MATRIX.md`

**Strict Environment & Scope Boundaries:**
- Local implementation only; candidate migration `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` was updated locally and **not** executed.
- Historical migrations `0001`–`0122` remain untouched.
- Zero SQL execution, zero staging/production database access, zero live ImageKit or Backblaze B2 requests, zero deployments, and zero commits occurred.
- Deno (`deno --version`) is unavailable locally, so real Deno WASM loading, PostgreSQL 17 ownership/RLS enforcement, real ImageKit APIs, and gateway IP header behavior remain **staging-only prerequisites** (`docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`). Production readiness is **not** claimed.

---

## 1. Findings Status (`P9-01` – `P9-06`)

### `P9-01` — JPEG Trailing-Polyglot Bypass (`P2` → **Fixed Locally; Deno Staging `SV-08` Pending**)
- **Original Reproduction:** Stripping the final JPEG `EOI` (`FF D9`), appending `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>` / HTML / `'A'`, and appending a fake `FF D9` returned `{ ok: true, image: { mime: 'image/jpeg', width: 16, height: 12, byteLength: 705 } }` from `inspectMarketplaceImageBytes` prior to the Pass 10 fix.
- **Root Cause:** `probeJpegContainer` accepted any non-`0xFF` bytes after `SOS` as raw entropy data until the trailing `FF D9` without decoding ITU-T T.81 Huffman MCU symbol boundaries.
- **Remediation:**
  1. Rewrote `probeJpegContainer` (`supabase/functions/_shared/imageValidation.ts`) into a full ITU-T T.81 Huffman entropy-stream validator supporting `SOF0` (baseline), `SOF1` (extended sequential), `SOF2` (progressive multi-scan including DC/AC first-visit and successive-approximation refinement scans), `DRI`/`RST0..7` restart intervals, `FF 00` byte stuffing, and component subsampling grids. Any trailing byte (even 1 byte `'A'`) or post-`SOS` injected `APPn`/`COM` metadata causes immediate rejection (`invalid_image_content`).
  2. Added `canonicalBytes` generation via Photon in `nodeRasterDecoder` (`supabase/functions/_shared/nodeImageDecoder.ts`) and `denoRasterDecoder` (`supabase/functions/marketplace-media-verify/index.ts`), and updated ImageKit multipart proxy (`handler.ts`) to upload freshly re-encoded raster bytes stripped of metadata/comments (`<svg>` in benign `COM`/`APPn` segments is removed before ImageKit upload).
- **Tests:** Inline reproduction probe failed on vulnerable code (`ok: true`) and rejected `ok: false` after fix; permanent regression test `Pass 10 / P9-01 ...` in `supabase/tests/phase7_marketplace_media_security.test.ts` tests strip-EOI SVG/HTML/single-byte/post-SOS APP0 polyglots, nested `SOI`, truncated scans, non-8-aligned `FF 00`-stuffed noisy JPEGs, `SOF2` progressive multi-scan, `DRI=1` + `RST0`, and canonical re-encoding on ImageKit uploads.

### `P9-02` — Lossy ImageKit Orphan Cleanup & Unclaimed Workers (`P2` → **Fixed Locally; ImageKit Sandbox `SV-09` Pending**)
- **Root Cause:** Non-timeout ImageKit upload failures (`UpstreamPayloadTooLargeError`, network resets, non-2xx HTTP responses) skipped cleanup queueing; `504` timeout missed `cleanupAuditFailed: true` on queue failure; `process_orphan_cleanup` resolved rows on malformed non-array or premature empty `[]` ImageKit list responses; and concurrent workers lacked atomic row leases.
- **Remediation:**
  1. **Handler Upload Proxy (`handler.ts`):** Every ImageKit upload failure after request dispatch (`UpstreamTimeoutError`, `UpstreamPayloadTooLargeError`, network/reset exceptions, and `!uploadRes.ok` responses) enqueues `pending_path_lookup:<expectedObjectKey>` and sets `cleanupAuditFailed: true` whenever queue insertion fails.
  2. **Atomic Worker Claim/Lease (`0123` + `handler.ts`):** Added `claimed_at` and `claim_token` to `marketplace_orphan_cleanup_queue`, replaced `admin_list_pending_orphan_cleanups` with `admin_claim_pending_orphan_cleanups(p_limit, p_lease_seconds)` using `FOR UPDATE SKIP LOCKED`, and required exact `p_claim_token` matching on `admin_mark_orphan_cleanup_resolved` and `admin_record_orphan_cleanup_attempt`.
  3. **Fail-Closed List Validation (`handler.ts`):** `process_orphan_cleanup` rejects malformed non-array ImageKit list envelopes (`ik_list_malformed`) and retains young/first-attempt empty `[]` results (`ik_list_empty_recheck`) until `attempts >= 2` AND age `>= emptyConfirmMinAgeMs` (`120_000 ms` default).
- **Tests:** `Pass 10 / P9-02 ...` in `phase7_marketplace_media_security.test.ts` (timeout, oversize, network error, HTTP 502 queueing; timeout queue-failure `cleanupAuditFailed`; malformed JSON list; young `[]` vs aged `[]` recheck; token-claimed worker resolution).

### `P9-03` — Native Response Method Limit Bypasses & Redirect Defaults (`P3` → **Fixed Locally; Deno Streaming `SV-09` Pending**)
- **Original Reproduction:** Calling `res.blob()` under `fetchWithTimeout(..., 500, 10)` returned `200` bytes; `res.formData()` returned a `50`-byte field.
- **Root Cause:** The Proxy in `fetchWithTimeout` forwarded `.blob()`, `.formData()`, and `.clone()` to the raw unwrapped `Response`, and `fetchBoundedBytes` did not enforce `redirect: 'error'` by default.
- **Remediation:** Updated `fetchWithTimeout` and `fetchBoundedBytes` in `supabase/functions/_shared/boundedRequest.ts` so `.blob()` and `.formData()` read through the bounded `readBoundedBody` timer/cap pipeline, `.clone()` fails closed with `TypeError`, and `redirect: 'error'` is enforced by default (`3xx` rejected before and during read). Migrated remaining direct `fetch` response consumers in `supabase/functions/_shared/mediaSecurity.ts` (JWKS, `/auth/v1/user`, `assertConversationMember`) and `supabase/functions/get-media-url/handler.ts` (`defaultPostLookup`, `defaultChatLookup`) to `fetchWithTimeout` with body-cancel cleanup.
- **Other Repo Edge Consumers Checked:** `callDb.ts`, `fcm.ts`, `paymentProviders.ts`, `payment-checkout/handler.ts`, `pulse-generate/index.ts`, `push-deliver/index.ts`, and `r2-sign/index.ts` are outside media verification (payments/FCM/Pulse/R2); left untouched to preserve strict scope isolation.
- **Tests:** `Pass 10 / P9-03 ...` testing `.blob()`, `.formData()`, `.clone()`, `.arrayBuffer()`, `.text()`, `.json()`, `.bytes()`, stalled streams on `.blob()`/`.formData()`, and default `302` redirect denial.

### `P9-04` — Trusted IP Header Boundary (`P3` → **Fixed Safely; Gateway Verification `SV-09` Required**)
- **Root Cause:** `extractClientIp` previously read unverified `cf-connecting-ip` / `x-forwarded-for` headers blindly.
- **Remediation:** Replaced with `extractTrustedClientIp(req, env, meta)` (`handler.ts`) and Deno socket `info.remoteAddr.hostname` extraction in `index.ts`. Caller-supplied `x-forwarded-for` headers are never trusted; IP headers (`cf-connecting-ip` or `x-real-ip` validated as IPv4/IPv6) are used **only** when `MARKETPLACE_TRUSTED_IP_HEADER` is explicitly configured for a verified overwriting proxy, or when verified socket `remoteIp` is supplied. When no trusted IP source is available, it returns `null` and relies cleanly on the independent `mkt-verify:<userId>` user rate limit.
- **Tests:** `Pass 10 / P9-04 ...` proving spoofed `cf-connecting-ip`/`x-forwarded-for` headers create zero IP buckets when unconfigured, while verified `remoteIp` enforces `mkt-verify-ip:<ip>`. Real Supabase Edge gateway header stripping remains gated on `SV-09`.

### `P9-05` — Upload-Intent Per-Claim Token Lease (`P3` → **Fixed Locally; Live DB Race `SV-08` Pending**)
- **Root Cause:** The 30s lease could be overtaken by sequential 10s upstream calls, and `admin_release_marketplace_upload_intent` unconditionally cleared `claimed_at` without a claim token.
- **Remediation:** Added `claim_token uuid` to `marketplace_upload_intents`, raised default lease to `90s`, updated `admin_claim_marketplace_upload_intent` to issue a unique `v_token` UUID, required exact `p_claim_token` matching on `admin_release_marketplace_upload_intent` and `admin_register_verified_marketplace_asset` (`'edge_storage_inspect'`), and updated `handler.ts` to inspect release results and forward `claimToken`.
- **Tests:** `Pass 10 / P9-05 ...` simulating slow Worker 1 losing its 90s lease to Worker 2 (`token_2`) and attempting delayed release/registration with stale `token_1` — proving Worker 2's claim stays intact.

### `P9-06` — Staging Checklist Synchronization (`P3` → **Fixed Locally; Staging Execution Open**)
- **Remediation:** Updated `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` preserving `SV-01`–`SV-13`, replacing stale `207` with HTTP `422` (`failureCount > 0 || auditWriteFailures > 0`) and HTTP `200` (`ok: true`), adding explicit `_`/`%` backfill fixtures, live Storage verified-key mutation/delete/re-insert checks, the P9-01 JPEG corpus & Deno WASM check, P9-03 response method/stall/redirect checks, P9-04 spoofed header checks, P9-02 failure/worker concurrency checks, and P9-05 lease race checks. All gates remain explicitly **UNVERIFIED / STAGING REQUIRED**.

---

## 2. Changed Files & Functions

- `supabase/functions/_shared/imageValidation.ts`: `RasterDecodeOutput`, `VerifiedImageFormat`, `buildJpegHuffTable`, `probeJpegContainer`, `inspectMarketplaceImageBytes`
- `supabase/functions/_shared/nodeImageDecoder.ts`: `nodeRasterDecoder` (`canonicalBytes`)
- `supabase/functions/_shared/boundedRequest.ts`: `fetchWithTimeout` (`.blob()`, `.formData()`, `.clone()`, default `redirect: 'error'`), `fetchBoundedBytes`
- `supabase/functions/_shared/mediaSecurity.ts`: `getProjectJwks`, `verifySupabaseCaller`, `assertConversationMember` (migrated to `fetchWithTimeout`)
- `supabase/functions/get-media-url/handler.ts`: `defaultPostLookup`, `defaultChatLookup` (migrated to `fetchWithTimeout`)
- `supabase/functions/marketplace-media-verify/index.ts`: `denoRasterDecoder` (`canonicalBytes`), `Deno.serve` (`remoteAddr.hostname`)
- `supabase/functions/marketplace-media-verify/handler.ts`: `extractTrustedClientIp`, `process_orphan_cleanup`, `verify_supabase`, `handleMarketplaceMediaVerify`
- `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`: `marketplace_upload_intents`, `marketplace_orphan_cleanup_queue`, `admin_register_verified_marketplace_asset`, `admin_claim_marketplace_upload_intent`, `admin_release_marketplace_upload_intent`, `admin_claim_pending_orphan_cleanups`, `admin_mark_orphan_cleanup_resolved`, `admin_record_orphan_cleanup_attempt`
- `supabase/tests/phase7_marketplace_media_security.test.ts`: updated Pass 8/9 mocks + 3 new Pass 10 behavioral test blocks covering `P9-01`–`P9-05`
- `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`, `docs/POST_QA_REMEDIATION_PASS10.md`, `docs/PASS10_SECURITY_VERIFICATION_MATRIX.md`

---

## 3. Local Verification Summary

- **Focused security suites (7 files):**
  `npx tsx --test supabase/tests/phase7_marketplace_media_security.test.ts src/lib/postQaRemediation.test.ts src/lib/careers.pass5.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/services/phase3_hybrid_media.test.ts`
  → **61 passed, 0 failed, 0 skipped**.
- **Full repository suite (`42` `*.test.ts` files under `src/` and `supabase/tests/`):**
  `npx tsx --test @tests` → **347 passed, 0 failed, 0 skipped**.
- **`npx tsc -b`:** **PASS** (exit `0`).
- **`npm run build`:** **PASS** (`built in 20.19s`).
- **`git diff --check`:** **PASS** (exit `0`; CRLF notices only).
- **Remaining Staging Requirements:** All `SV-01`–`SV-13` in `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` remain **UNVERIFIED / STAGING REQUIRED**.
