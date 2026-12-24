# CAMPUS — Final Independent Security Findings

**Date:** 2026-12-24  
**Auditor Role:** Independent Senior Security Auditor & QA Engineer (read-only audit; zero source/SQL/config edits)  
**Companion Review:** [FINAL_INDEPENDENT_SECURITY_REVIEW.md](file:///c:/CAMPUS/docs/FINAL_INDEPENDENT_SECURITY_REVIEW.md)  
**Overall Audit Verdict:** **PASS WITH CONDITIONS** (Zero confirmed unresolved P0/P1/P2 defects locally; **NOT production-ready** until isolated staging `SV-01`–`SV-13` and live Browser QA pass)

---

## 1. Independent Status of Previous Findings (`P8-01` – `P8-12`, `P9-01` – `P9-06`)

| ID | Orig. Sev. | Prior Issue | Independent Verification Result | Current Status |
| :--- | :---: | :--- | :--- | :--- |
| **P8-01 / P9-01** | **P2** | JPEG strip-EOI / trailing `<svg>`/HTML/1-byte + fake `FF D9` bypass | Independent Node 22 + `@cf-wasm/photon` probes confirmed strip-EOI SVG, HTML, `'A'`, intact-EOI SVG, post-`SOS` `APP0`, nested `SOI`, truncated, and concatenated JPEGs all fail closed (`invalid_image_content`), and pre-`SOS` `COM` SVG is stripped by Photon `canonicalBytes` re-encoding on ImageKit uploads. | **FIXED LOCALLY** · Deno WASM `SV-08` **UNVERIFIED** |
| **P8-02** | **P2** | Post-verification Storage overwrite & registration TOCTOU | Static SQL & handler verification confirmed `is_verified_marketplace_storage_key` / `has_active_marketplace_upload_intent` lock `storage.objects` (`INSERT`/`UPDATE`/`DELETE`) without self-recursion, pre-download `eTag` pinning + `FOR UPDATE` storage lock in `0123`. | **FIXED STATICALLY** · Live Storage RLS `SV-07`/`SV-10` **UNVERIFIED** |
| **P8-03 / P9-03** | **P2/P3** | Unbounded body timeout & `.blob()`/`.formData()`/`.clone()` / redirect bypasses | Independent Node probe confirmed stalled `.blob()` rejects (`UpstreamTimeoutError`), oversized `.blob()`/`.formData()` reject (`UpstreamPayloadTooLargeError`), `.clone()` throws `TypeError`, and `302` rejects by default (`Unexpected redirect (302).`). See **`F10-02`** for remaining paths outside media-verify. | **FIXED IN MEDIA-VERIFY/GET-MEDIA-URL** · Deno stream `SV-09` **UNVERIFIED** |
| **P8-04** | **P2** | Non-atomic backfill link & swallowed audit failures | `admin_register_and_link_backfill_asset` wraps registration, link, and `marketplace_backfill_audit` insert atomically; `recordDisposition` surfaces `auditWriteFailures`. | **FIXED STATICALLY/MOCKED** · Live Postgres `SV-06` **UNVERIFIED** |
| **P8-05** | **P3** | Backfill HTTP `207` status & skipped-only contract mismatch | Backfill handler returns `422` when `failureCount > 0 || auditWriteFailures > 0` and `200` (`ok: true`) otherwise. | **FIXED IN CODE & DOCS** · `SV-06` **UNVERIFIED** |
| **P8-06** | **P3** | Unescaped `LIKE` (`_`/`%`) & unordered `LIMIT 1` in backfill URL rewrite | `backfill_marketplace_media_assets` uses exact `(storage_provider, object_key)` join with deterministic `ORDER BY a.verified_at DESC, a.id ASC`. | **FIXED STATICALLY** · `_`/`%` fixture `SV-05` **UNVERIFIED** |
| **P8-07 / P9-02** | **P2** | Lossy ImageKit cleanup & fail-open/unclaimed orphan workers | Independent mocked probe confirmed `http502`, `oversize`, `network_err`, and `timeout_queue_fail` (`cleanupAuditFailed: true`), `FOR UPDATE SKIP LOCKED` + `claim_token` claim, `ik_list_malformed`, and `ik_list_empty_recheck` vs aged `[]` (`422` partial worker outcome). | **FIXED LOCALLY/MOCKED** · ImageKit sandbox & concurrency `SV-09` **UNVERIFIED** |
| **P8-08** | **P3** | Deep JSON `__proto__` bypass beyond depth 8 | Bounded recursive check without depth cap evasion + deep nesting rejection covered in `phase7_marketplace_media_security.test.ts` (`ok 335`). | **FIXED LOCALLY** |
| **P8-09 / P9-04** | **P3** | Blind trust in spoofable IP headers / single-dimension limiter | Independent handler probe verified spoofed `x-forwarded-for`/`cf-connecting-ip` are ignored when unconfigured (`mkt-verify:<uid>` only) while Deno `remoteAddr` enforces `mkt-verify-ip:<ip>`. See **`F10-02`** for `get-media-url` `clientRateKey`. | **FIXED IN MEDIA-VERIFY** · Gateway header overwrite `SV-09` **UNVERIFIED** |
| **P8-10 / P9-05** | **P3** | Upload-intent 30s lease race & unguarded release clearing | Independent concurrency mock confirmed 90s `claim_token` prevents stale worker from registering or releasing a superseded claim (`409 upload_intent_invalid`, `claimReleased: false`). | **FIXED LOCALLY/MOCKED** · Live Postgres race `SV-08`/`SV-09` **UNVERIFIED** |
| **P8-11** | **P3** | Multipart memory amplification & filename bounds | Bounded multipart copies, explicit 255-char filename check, zero-copy subarray `Blob` for ImageKit upload, and `maxConcurrentDecodes = 8` (`503 decoder_busy`). | **FIXED IN CODE** · Isolate load `SV-09` **UNVERIFIED** |
| **P8-12** | **P3** | SQL `external_file_id` & Storage MIME parity checks | `0123` enforces `marketplace_media_assets_ik_file_id_chk`, Storage `v_meta_mime = p_verified_mime`, and `assert_marketplace_image_owned` non-empty `external_file_id`. | **FIXED STATICALLY** · `SV-02` **UNVERIFIED** |
| **P9-06** | **P3** | Stale staging checklist (`207` vs `422`, missing probes) | [PASS8_STAGING_VERIFICATION_CHECKLIST.md](file:///c:/CAMPUS/docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md) updated cleanly for `SV-01`–`SV-13`, all marked `UNVERIFIED / STAGING REQUIRED`. | **FIXED (DOC PARITY)** · `SV-01`–`SV-13` **OPEN** |

---

## 2. New / Residual Findings (`F10-01` – `F10-03`)

No `P0`, `P1`, or `P2` vulnerabilities were discovered in the Pass 10 implementation. Three low-severity (`P3`) defense-in-depth and verification observations remain:

### `F10-01` (`P3`) — GIF Comment Extensions & Direct-to-Storage Metadata Are Not Re-Encoded

- **Severity:** `P3` (Defense-in-depth; not an active polyglot bypass)
- **Evidence:**
  - Inline probe `gif_comment_svg` (1×1 `GIF89a` with legal Comment Extension `0x21 0xFE` containing `<svg><script>alert(1)</script></svg>`) returned `{"ok": true, "err": null, "canonLen": null}` against [imageValidation.ts](file:///c:/CAMPUS/supabase/functions/_shared/imageValidation.ts) + [nodeImageDecoder.ts](file:///c:/CAMPUS/supabase/functions/_shared/nodeImageDecoder.ts).
  - [marketplace-media-verify/index.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/index.ts#L35-L53) returns `{ width, height, frameCount, totalPixels }` for `format === 'gif'` without populating `canonicalBytes`, causing [handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1054-L1061) to fall back to `uploadedFile.bytes` on the ImageKit upload proxy.
  - Additionally, the direct Storage verification path (`verify_supabase`, [handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1460-L1527)) validates existing objects without re-writing stripped `canonicalBytes` to Supabase Storage (meaning pre-`SOS` JPEG `COM`/`APPn` or PNG `tEXt` chunks remain in private Storage).
- **Risk Assessment:** Low (`P3`). Containers are structurally intact (trailing EOF smuggling is completely blocked), ImageKit serves verified image MIME paths, and Supabase Storage enforces `v_meta_mime = p_verified_mime` + private signed access. However, strict defense-in-depth parity across all image formats is incomplete.
- **Recommendation (post-staging or follow-up):** Document accepted metadata tolerance for `verify_supabase` and `image/gif`, or re-encode/strip GIF comment extensions before ImageKit upload.

### `F10-02` (`P3`) — Unmigrated Raw `fetch` Callers Outside Media-Verify & Anonymous `clientRateKey` Header Trust

- **Severity:** `P3` (Scope / defense-in-depth across non-verify endpoints)
- **Evidence:**
  - `clientRateKey` ([mediaSecurity.ts](file:///c:/CAMPUS/supabase/functions/_shared/mediaSecurity.ts#L388-L396)), consumed by [get-media-url/handler.ts](file:///c:/CAMPUS/supabase/functions/get-media-url/handler.ts#L309-L330), continues to use `cf-connecting-ip` and first `x-forwarded-for` hop when `caller.role === 'anon'`. Independent probe `CLIENT_RATE_KEY_SPOOF` returned `media-get:anon:198.51.100.1` vs `media-get:anon:198.51.100.2` from spoofed `x-forwarded-for` headers (authenticated callers remain strictly keyed on `user:${caller.id}`).
  - `verifyAnonJwtWithProjectGateway` ([mediaSecurity.ts](file:///c:/CAMPUS/supabase/functions/_shared/mediaSecurity.ts#L302-L309)) falls back to raw `fetch(\`${supabaseUrl}/rest/v1/colleges?select=id&limit=1\`)` without `fetchWithTimeout` (reads `res.ok` only; does not consume body).
  - Non-media Edge Functions outside Pass 10 scope ([callDb.ts](file:///c:/CAMPUS/supabase/functions/_shared/callDb.ts), [fcm.ts](file:///c:/CAMPUS/supabase/functions/_shared/fcm.ts), [paymentProviders.ts](file:///c:/CAMPUS/supabase/functions/_shared/paymentProviders.ts), [payment-checkout/handler.ts](file:///c:/CAMPUS/supabase/functions/payment-checkout/handler.ts#L261-L275), [push-deliver/index.ts](file:///c:/CAMPUS/supabase/functions/push-deliver/index.ts#L204-L226), [pulse-generate/index.ts](file:///c:/CAMPUS/supabase/functions/pulse-generate/index.ts#L217-L238), [r2-sign/index.ts](file:///c:/CAMPUS/supabase/functions/r2-sign/index.ts#L118-L129)) and webhook handlers (`livekit-webhook/handler.ts`, `payment-webhook/handler.ts` reading `req.text()` before checking `rawBody.length > 256 * 1024`) were not migrated to `boundedRequest.ts`.
  - [marketplace-media-verify/index.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/index.ts#L20) calls raw `fetch(wasmUrl)` once for local `import.meta.resolve('npm:@cf-wasm/photon@0.4.2/photon.wasm')`.
- **Risk Assessment:** Low (`P3`). Does not compromise Marketplace upload/verification bounds (`fetchBoundedBytes`/`fetchWithTimeout` cover every Marketplace verify upstream call) or authenticated `get-media-url` callers. If the Edge gateway strips/overwrites `cf-connecting-ip`, `clientRateKey` anon spoofing is mitigated at the edge (must be verified in `SV-09`).
- **Recommendation:** Route `verifyAnonJwtWithProjectGateway` and `clientRateKey` (or `get-media-url` Edge entry `remoteAddr`) through `fetchWithTimeout` / `extractTrustedClientIp`, and progressively adopt `boundedRequest.ts` in non-media Edge Functions.

### `F10-03` (`P3` Operational / Release Gate) — Live Deno, Postgres 17, Storage, ImageKit, Concurrency & Current Browser QA Are Unverified Locally

- **Severity:** **Release Gate Blocker** (until executed in isolated staging)
- **Evidence:**
  - `DENO_MISSING`: `deno` CLI unavailable locally; `npm:@cf-wasm/photon@0.4.2/photon.wasm` loading in Deno Edge runtime was NOT executed.
  - `.env` / `.env.local` points to production Supabase (`LOCAL_ENV_POINTS_TO_PROD=True`); live SQL (`0123`), Storage immutability, ImageKit sandbox APIs, and gateway IP header behavior were strictly prohibited locally.
  - Browser verification via Chrome DevTools MCP (`b8f4ae32-8184-49cb-9467-33e1ab8f6fc3`) failed to connect (`Could not find DevToolsActivePort for chrome at C:\Users\prano\AppData\Local\Google\Chrome\User Data\DevToolsActivePort (ENOENT)`), so **no current Pass 10 browser check or screenshot** was captured in this audit.
- **Required Action:** Execute full `SV-01`–`SV-13` on isolated staging (`CAMPUS_STAGING_PROJECT_REF` only) and complete live multi-viewport (`1440×900`, `390×844`, `768×1024`) + two-account browser QA (`SV-13`) once staging is deployed and Chrome remote debugging is attached.

---

## 3. Verification Commands & Observed Results

| Check | Command / Scope | Observed Result |
| :--- | :--- | :--- |
| **3A Image Probes** | Inline `npx tsx` (`16` adversarial vectors on `probePngContainer`, `probeGifContainer`, `probeWebpContainer`, `probeJpegContainer` + Photon canonical check) | All trailing/strip-EOI/post-SOS-APP0/nested-SOI/truncated/concatenated cases rejected (`invalid_image_content`); `jpg`/`png`/`webp` canonicalBytes stripped (`canonHasSvg: false`); GIF comment extension note logged as `F10-01`. |
| **3B Orphan Cleanup Probes** | Inline `npx tsx` against `createMarketplaceMediaVerifyHandler` | `http502`, `oversize`, `network_err` → `502 orphanQueued: true`; `timeout_queue_fail` → `504 orphanQueued: false, cleanupAuditFailed: true`; Worker returns `422 resolvedCount:1, failedCount:2` (`ik_list_empty_recheck`, `ik_list_malformed`, aged `[]` resolved). |
| **3C Bounded Response Probes** | Inline `npx tsx` against `fetchWithTimeout` | `p9_03_blob_cap` / `p9_03_formdata_cap`: `UpstreamPayloadTooLargeError`; stalled `.blob()`: `UpstreamTimeoutError`; `.clone()`: `TypeError`; `302`: `Unexpected redirect (302).` |
| **3D Trusted IP Probes** | Inline `npx tsx` (`extractTrustedClientIp` in handler + `clientRateKey` in `mediaSecurity.ts`) | Handler ignores spoofed headers when unconfigured (`mkt-verify:<uid>` only) & uses `remoteIp` (`mkt-verify-ip:198.51.100.44`). `clientRateKey` anon path flagged (`F10-02`). |
| **3E Stale Claim Race Probe** | Inline `npx tsx` against `verify_supabase` with mid-flight token preemption | Returns `409 { error: 'upload_intent_invalid', claimReleased: false }` (`reg:stale:false`, `rel:stale:false`). |
| **5 Focused Tests** | `npx tsx --test` (`7` security test files) | **61 passed, 0 failed, 0 skipped** (`FOCUSED_EXIT=0`, matches baseline 61) |
| **5 Full Test Suite** | `npx tsx --test` (`42` `*.test.ts` files across `src/` & `supabase/tests/`) | **347 passed, 0 failed, 0 skipped** (`ALL_EXIT=0`, matches baseline 347) |
| **5 Build, Typecheck, Diff** | `npm run build; npx tsc -b; git diff --check` | **`BUILD=0` (`15.31s`, `2630` modules), `TSC=0`, `DIFF_CHECK=0`** |
| **6 Browser QA** | Local Chrome DevTools MCP (`b8f4ae32-8184-49cb-9467-33e1ab8f6fc3`) | **UNVERIFIED / BLOCKED** (`DevToolsActivePort` missing; zero screenshots) |
