# Post-QA Remediation Pass 8 — Independent Security Findings

**Date:** 2026-12-24  
**Related review:** `docs/POST_PASS8_INDEPENDENT_SECURITY_REVIEW.md`  
**Overall verdict:** **PASS WITH CONDITIONS**  
**Review boundary:** Static source/SQL inspection and local, non-database, mocked tests/probes only. No SQL or migration was executed; no PostgreSQL/Supabase/Storage/ImageKit/Backblaze B2/staging/production endpoint was contacted; no deployment, payment, destructive action, commit, or repository cleanup was performed. No application source, SQL, migration, test, configuration, or existing documentation was modified. Only this file and `docs/POST_PASS8_INDEPENDENT_SECURITY_REVIEW.md` were created. `graphify update .` was intentionally not run because this is a read-only review and that command writes generated artifacts.

## 1. Findings Summary

| ID | Severity | Classification | Finding |
|---|---|---|---|
| **P8-01** | **P2** | Confirmed locally (static + Node WASM probe) | JPEG container validator accepts trailing polyglot payloads (`<svg>`/HTML) when the file ends with an appended `FF D9`; the claimed JPEG trailing-polyglot rejection is bypassable. |
| **P8-02** | **P2** | Confirmed by static inspection; live Storage behavior staging-gated | Verified Marketplace Storage objects remain owner-mutable after verification/attachment, and read authorization does not re-check live `eTag`/`size`; enables post-verification content substitution and same-size download/decode→registration TOCTOU. |
| **P8-03** | **P2** | Confirmed statically and by local probe | `fetchWithTimeout` clears its timer/abort when response headers resolve; upstream response bodies read via `res.text()`/`res.json()` or other non-deadline paths are not time-bounded. |
| **P8-04** | **P2** | Confirmed by static inspection | Backfill verification is not atomic across registration/link, and audit persistence (`recordDisposition`, `recordOrphanCleanup`) silently ignores RPC failures; response counts can report outcomes that were never durably recorded. |
| **P8-05** | **P3** | Confirmed by static inspection | Backfill partial failure returns HTTP `207` (a 2xx success class) and skipped-only batches return `200` with `ok:false`, contradicting the documented "non-200 failure status" invariant. |
| **P8-06** | **P3** | Confirmed by static inspection | Backfill canonical-URL refresh uses SQL `LIKE` with unescaped `a.object_key` (`_`/`%` wildcards) and unordered `LIMIT 1`, which can rewrite listing images to the wrong owned asset. |
| **P8-07** | **P2** | Confirmed by static inspection | ImageKit orphan-cleanup trail is best-effort and lossy: queue-write failures are ignored, malformed `fileId` skips enqueueing, the upload-timeout path never attempts cleanup/enqueueing, and no worker ever resolves queued rows. |
| **P8-08** | **P3** | Confirmed locally (Node probe) | `parseBoundedJson` dangerous-key detection stops at depth 8 (`hasDangerousKeys` returns false beyond depth), allowing deeply nested `__proto__`/`constructor`/`prototype` keys. Latent in current handler (top-level reads only). |
| **P8-09** | **P3** | Operational / defense-in-depth | Distributed rate limiting is keyed solely by authenticated user ID (`mkt-verify:<uid>`), so multi-account/tenant rotation bypasses per-identity caps; old window cleanup scans without a dedicated index on `window_start`. |
| **P8-10** | **P3** | Operational / defense-in-depth | Expired/unconsumed upload-intent and rate-limit rows have no cleanup worker; concurrent replay of one intent can trigger duplicate download/decode work before the atomic consumption loses (bounded by rate limits). |
| **P8-11** | **P3** | Operational / defense-in-depth | Multipart parsing retains ~3–4 copies of a 5 MiB upload per in-flight request (body buffer, per-file copy, handler copy, Blob); concurrent requests amplify isolate memory; no explicit multipart filename length cap beyond the 4 KiB part-header limit (handler ignores client filename). |
| **P8-12** | **P3** | Defense-in-depth / latent SQL invariant | `assert_marketplace_image_owned` ImageKit branch does not itself re-check non-empty `external_file_id`, and registration does not compare live MIME with `verified_mime`. |

No confirmed P0/P1 private-media authorization bypass was found. P8-02 is the most serious confirmed defect (P2, release-blocking) because it defeats the post-verification integrity model at the authorization/read layer; P8-01 and P8-03 are direct, locally reproduced failures of claimed Pass 8 controls; P8-04 and P8-07 are additional confirmed P2 audit/cleanup defects. All live runtime dependencies (SV-01–SV-13) remain **unverified** and must stay blocking conditions for release.

---

## 2. Detailed Findings

### P8-01 — JPEG trailing-polyglot rejection bypass (`P2`, Confirmed locally)

- **Location:** `supabase/functions/_shared/imageValidation.ts:371-426` (`probeJpegContainer`), consumed by `inspectMarketplaceImageBytes` (`imageValidation.ts:472-596`).
- **Evidence:** `probeJpegContainer` walks JPEG markers only until `SOS` (`marker === 0xda` breaks the scan) and then checks that the **last two bytes of the buffer are `FF D9`**. It does not verify that `EOI` is the first marker/terminator immediately after the entropy-coded scan or constrain trailing bytes after the actual EOI marker.
- **Local reproduction:** A read-only probe in `C:\Users\prano\AppData\Local\Temp\opencode\pass8_probe.ts` encoded a real JPEG with `@cf-wasm/photon`, appended an `<svg><script>…</script></svg>` and HTML payload, and appended a trailing `FF D9`. `inspectMarketplaceImageBytes(payload, 'jpg', { decodeRaster: nodeRasterDecoder })` returned **`ok: true`** (observed outputs: `jpeg+svg+fakeEOI 634 707 {"ok":true,...}`, `jpeg+html+fakeEOI {"ok":true,...}`, `jpeg+AEOI {"ok":true,...}`).
- **Attack scenario:** An authenticated user uploads a JPEG that decodes cleanly (satisfying Photon) but contains attacker-controlled markup/HTML/active content after the JPEG entropy-coded data, plus a final fake `FF D9`. The verifier accepts and registers the asset, contradicting the documented guarantee that trailing `<svg>`/HTML polyglots are rejected (`QA002_PASS8_SECURITY_HARDENING.md` P7-03; `PASS8_STAGING_VERIFICATION_CHECKLIST.md` SV-08). Downstream impact depends on whether any consumer (browser/image proxy/CDN) mis-sniffs or serves the container with attacker-suitable content type or parses trailing chunks.
- **Impact:** Bypasses an explicit Pass 8 security invariant and reopens the polyglot/file-content gate on the JPEG path; also covers the analogous "extra byte + fake EOI" case.
- **Remediation:** After the SOS entropy scan, require an actual `EOI` (`FF D9`) that terminates the JPEG (no attacker-controlled trailing bytes before EOF), or strictly allow only zero/known padding up to a fully validated EOI at EOF; reject any extra marker/trailing data. Add a regression fixture matching the probe (JPEG + SVG/HTML + trailing `FF D9`).

### P8-02 — Post-verification Storage object mutation and registration TOCTOU (`P2`, Confirmed statically; live runtime staging-gated)

- **Location:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:932-937` (`assert_marketplace_image_owned`), `:962-1141` (`admin_register_verified_marketplace_asset`, live metadata read around `:1037-1060`), `:2020-2057` (`can_view_media_object`); `supabase/functions/marketplace-media-verify/handler.ts:980-1035` (download/decode before registration); historical policies `supabase/migrations/0002_real_feed.sql:102-106` (`members manage own campus media`) and `supabase/migrations/0051_media_lockdown.sql:170-183` (Storage select uses `can_view_media_object`).
- **Evidence:**
  1. The handler downloads and raster-decodes bytes, then calls `admin_register_verified_marketplace_asset`, which reads the **live** `storage.objects` metadata (`metadata.size`, `metadata.eTag`) as the trusted snapshot. Nothing binds the decoded bytes to the exact live `eTag` at decode time; a same-size overwrite between the handler's download/decode and the registration metadata read yields a registered hash/size/eTag that describes the post-overwrite object even though the pre-overwrite bytes were the ones decoded.
  2. `assert_marketplace_image_owned` compares the registry `verified_object_etag`/`verified_bytes` to the live Storage row only when listing create/update runs (`sync_listing_media_assets`). The read path `can_view_media_object` authorizes Storage selects based on registry metadata/links and **never re-checks the live Storage `eTag`/`size`**. The pre-existing owner update policy (`members manage own campus media`, `0002:102-106`) permits the object owner to update/overwrite objects under their own `media/<uid>/…` folder.
  3. Therefore, after a verified image is attached to a listing, the owner can overwrite the Storage object under the same key with different bytes (including a file that would have failed validation), and authorized viewers (owner, same-college members, public/global listing viewers per visibility) continue to fetch the mutated object through the authorized signed/read path.
- **Attack scenario:** (a) Post-attach substitution: attacker uploads a valid image, gets it verified and attached, then overwrites the Storage object with arbitrary content; viewers with legitimate listing access receive the tampered bytes. (b) Registration TOCTOU: attacker swaps the object's bytes with a same-size payload after the handler starts downloading but before metadata registration, causing the registry to certify metadata for bytes that were never decoded.
- **Impact:** Defeats server-side verification for existing listings and undermines the trustworthiness of `verified_object_etag`/`verified_bytes`; potentially serves unverified content under an authorized listing. Live exploitability depends on Storage RLS enforcement of the historical update policy and exact handler timing, which cannot be exercised locally (see SV-01, SV-07, SV-10).
- **Remediation:** Make verification-to-object binding immutable: (1) capture expected `eTag`/`size` **before** download and reject if metadata changes during decode; (2) prevent mutation of verified Marketplace objects (tighten/replace Storage update policy for keys referenced by registered assets, or move to versioned/immutable object keys not writable after verification); (3) re-check live `eTag`/`size` on read/authorization paths where possible, or serve via a path that pins the verified version; (4) add staging test that overwrites a verified object and confirms authorization/serving rejects or invalidates the asset.

### P8-03 — `fetchWithTimeout` does not bound response-body reads (`P2`, Confirmed statically and by local probe)

- **Location:** `supabase/functions/_shared/boundedRequest.ts:463-503` (`fetchWithTimeout`); callers that consume bodies without an independent deadline, e.g. `supabase/functions/marketplace-media-verify/handler.ts:139-166` (`callServiceRpc` `res.text()`/`res.json()`), `:761-782` (ImageKit upload response body), and other `fetchWithTimeout` call sites.
- **Evidence:** The timeout `AbortController` timer is cleared in `finally` as soon as `fetch(...)` resolves (response headers available). Body consumption (`res.text()`, `res.json()`, or stream reads without `readCappedStreamBytes`) then has no remaining deadline or abort propagation.
- **Local reproduction:** The probe observed `fetchWithTimeout` returning headers around 12 ms, then a body read still hanging after the timeout window (`body_read_after_fetch_timeout {"kind":"still_hanging_after_300ms"}`).
- **Attack scenario:** A slow or malicious upstream (Supabase PostgREST/Storage/ImageKit or a dependent service) returns headers promptly but stalls the body indefinitely; handler invocations remain pinned, consuming isolate concurrency/memory until the platform wall-clock kills them. This contradicts the claimed "`AbortController` deadlines cover upstream response bodies" assurance.
- **Impact:** Availability/resource-exhaustion exposure on any request path that reads bodies through these helpers; timeout tests exercise only header latency and miss body stalls.
- **Remediation:** Keep the deadline active across body reads (return a combined response/stream wrapper or pass the signal into body reading), or require all body reads to use `readCappedStreamBytes`/stream readers with the same deadline and abort/cancel the underlying stream; add tests where headers resolve quickly and the body stalls.

### P8-04 — Backfill registration/link non-atomicity and swallowed audit failures (`P2`, Confirmed statically)

- **Location:** `supabase/functions/marketplace-media-verify/handler.ts:367-404` (`recordDisposition`), `:587-610` (`registerVerifiedAsset`), `:612-633` (link RPC), `:205-224` (`recordOrphanCleanup`); SQL RPCs `admin_register_verified_marketplace_asset` and `admin_link_verified_backfill_asset` in `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`.
- **Evidence:**
  1. `recordDisposition` awaits `callServiceRpc(...).catch(...)` but `callServiceRpc` returns `{ ok: false }` on HTTP/RPC failures instead of throwing; the return value is never inspected. A failed audit insert is silently lost while the handler continues and increments response counters.
  2. `registerVerifiedAsset` persists the verified registry row, then a separate `admin_link_verified_backfill_asset` RPC links it. If linking fails, the asset remains registered but unlinked, yet the item is counted as a verification failure without a transactional rollback.
  3. `recordOrphanCleanup` has the same ignored-`ok` pattern, so cleanup-queue persistence failure is silent.
- **Attack scenario / failure mode:** A transient DB error or partial batch failure produces HTTP response counts that do not match the durable `marketplace_backfill_audit`/registry state, violating "audit records accurate" and "failed verification never creates trusted/partial rows". Retrying the batch can re-register/re-report already registered assets, and an operator sees `failureCount` increments with no audit trail.
- **Impact:** Loss of security audit integrity and partial trusted-state records during backfill/failure conditions; incident response and reconciliation become unreliable.
- **Remediation:** Check `.ok` on every `callServiceRpc` result and surface failures (mark item failed, do not count success); make registration + link atomic in a single SQL function/transaction or explicitly compensate/unregister on link failure; ensure audit writes are part of the same transaction or fail the item; add failure-injection tests.

### P8-05 — Backfill partial-failure and skipped-only HTTP status semantics (`P3`, Confirmed statically)

- **Location:** `supabase/functions/marketplace-media-verify/handler.ts:649-667`; compare documentation `docs/QA002_PASS8_SECURITY_HARDENING.md` (P7-01 row) and `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` SV-06.
- **Evidence:** Partial failure returns HTTP `207 Multi-Status`. HTTP status `207` is in the 2xx success class (`Response.ok === true`), so naive callers/monitors treat it as success. `intentionally_skipped` is excluded from `failureCount`, so a batch containing only skipped items yields `cleanSuccess = true` and HTTP `200` even though the body reports `ok: false`. Docs claim "non-200 failure status".
- **Attack scenario:** Monitoring or orchestration keyed on HTTP status/`Response.ok` reports a successful backfill while items were skipped or the body carries `ok:false`; automated retries may not trigger.
- **Impact:** Misleading operational signals for backfill completeness; not a direct confidentiality/integrity break.
- **Remediation:** Either return a non-2xx status for any `ok:false` (e.g., `500`/`409`/`422`, or document `207` explicitly and require callers to inspect `body.ok`), or update the docs/checklist to the actual contract and add tests for skipped-only batches; ensure `skipped` counts are visible and not presented as clean success where unacceptable.

### P8-06 — Backfill canonical-URL rewrite uses unescaped `LIKE` and unordered `LIMIT 1` (`P3`, Confirmed statically)

- **Location:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:1385-1419` (`backfill_marketplace_media_assets` canonical URL refresh).
- **Evidence:** The UPDATE matches existing listing images with `u.img like '%/media/' || a.object_key` (and the ImageKit variant `u.img like '%' || a.object_key`), without escaping SQL `LIKE` wildcards in `object_key` (`_` matches any character, `%` matches any sequence), and selects a target with `limit 1` without `ORDER BY`. Multiple assets can match one image pattern or one object key can match unintended listing URLs.
- **Attack scenario / failure mode:** Object keys containing `_` (common in `<uid>/marketplace/<uuid>.<ext>`?) or `%` can match multiple listing image URLs; the arbitrary `LIMIT 1` target can rewrite a listing's image to a different already-owned asset URL, corrupting listing data (integrity), especially during backfill/retry.
- **Impact:** Listing data-integrity corruption during backfill; no direct privilege escalation because the target must be an already-registered owned asset URL, but cross-listing image substitution is possible.
- **Remediation:** Escape `LIKE` metacharacters (`replace(replace(object_key,'\\','\\\\'),'%','\\%')` with `_` escaping) or use exact path/suffix comparison with canonical URL equality; add deterministic ordering and assert single match; add backfill regression fixtures with `_`/`%`-containing keys.

### P8-07 — ImageKit orphan cleanup trail is lossy and has no resolver (`P2`, Confirmed statically)

- **Location:** `supabase/functions/marketplace-media-verify/handler.ts:205-261` (`recordOrphanCleanup`, `attemptImageKitOrphanCleanup`), `:761-776` (upload timeout path); SQL tables/RPC `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:524-561`, `:1253-…`.
- **Evidence:**
  1. `recordOrphanCleanup` ignores `callServiceRpc`'s `{ ok }` return (see P8-04), so failed queue inserts are silently dropped even if the `DELETE` also failed.
  2. `attemptImageKitOrphanCleanup` skips the cleanup attempt/queue entirely when the returned `fileId` fails the strict regex (or is empty/malformed); an uploaded-but-unverifiable orphan can then be untracked.
  3. On upload request timeout (`:761-776`), the handler responds `504` without attempting cleanup or enqueueing an orphan record, even though ImageKit may have created the asset.
  4. The queue table has `resolved_at` but no Edge/DB worker in the repository processes queued rows; queued orphans are never cleaned or resolved.
- **Attack scenario:** Attacker/operator triggers uploads that create ImageKit assets then fail verification, timeout, or return malformed metadata; orphans accumulate in ImageKit (storage/cost and stale public assets) with no durable cleanup trail for a subset of cases.
- **Impact:** Untracked/stale ImageKit objects (resource abuse/cost, potential residual public content under `/campus/public/marketplace/...`), and failed cleanup persistence is not detectable; contradicts the "durable cleanup trail" claim.
- **Remediation:** Inspect/verify the RPC result and fail-safe (e.g., retain local durable retry record); enqueue by expected `filePath`/request correlation when `fileId` is unavailable; handle upload timeouts by best-effort query/cleanup by expected path or durable intent record; add a scheduled cleanup worker/process for queued rows and mark `resolved_at`; add failure-injection tests.

### P8-08 — Deeply nested dangerous JSON keys bypass `parseBoundedJson` (`P3`, Confirmed locally; latent)

- **Location:** `supabase/functions/_shared/boundedRequest.ts:152-163` (`hasDangerousKeys`), called from JSON parsing.
- **Evidence:** `hasDangerousKeys` returns `false` when `depth > 8`, so `__proto__`/`constructor`/`prototype` keys nested deeper than 8 levels are not rejected. Probe result: `deep_proto_result {"ok":true,"data":{…"__proto__":{"x":1}}}`.
- **Attack scenario:** A caller submits deeply nested JSON containing dangerous keys. Current `marketplace-media-verify` handler reads only top-level fields (`action`, `intentId`, `mediaUrl`, `contentType`, etc.), so no current prototype-pollution sink was identified; the shared parser is used by other bounded endpoints.
- **Impact:** Latent parser hardening bypass; low current exploitability because the handler does not merge nested attacker objects. Could become exploitable if a caller spreads/merges parsed JSON or uses path-based nested reads.
- **Remediation:** Traverse all depths (with an explicit max depth rejection before recursion) or reject any dangerous key at any depth; reject JSON deeper than the allowed schema depth.

### P8-09 — User-ID-only distributed rate-limit bucket and cleanup index (`P3`, Operational)

- **Location:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:1146-1181` (`consume_marketplace_rate_limit`); `supabase/functions/marketplace-media-verify/handler.ts:263-286, 678-690`.
- **Evidence:** The atomic upsert/check is sound (increment + `v_count <= v_limit`, windows clamped `1..3600`), service-role-only, and fail-closed (`503`) on RPC error. However the bucket key is only `mkt-verify:${userId}`; no IP/device dimension. Multi-account holders each receive independent buckets; no cross-account abuse cap. Each call deletes windows older than 1 hour; `window_start` has no dedicated index noted in the table definition, so cleanup scans grow over time.
- **Attack scenario:** An attacker with multiple accounts rotates user IDs to multiply verification/upload attempts and ImageKit proxy uploads beyond the intended per-user rate; also an attacker can target their own bucket only, so global DoS via bucket targeting was not identified.
- **Impact:** Per-user abuse containment only; distributed cost/abuse can be multiplied by account count; minor DB performance drift over time.
- **Remediation:** Add optional secondary key (IP/hash or global per-endpoint cap) or layered in-memory/IP limiter; index `window_start` or delete opportunistically with bounded batches; document the trust model.

### P8-10 — Expired upload-intent/rate-limit cleanup and concurrent replay work (`P3`, Operational)

- **Location:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:496-509, 1186-1251, 1074-1085` (intents/rate limits); `handler.ts:871-958`.
- **Evidence:** Intent creation binds owner, object key `<uid>/marketplace/<uuid>.<ext>`, purpose, and 5-minute TTL; consumption is an atomic conditional `UPDATE … WHERE id/owner/object_key AND consumed_at IS NULL AND expires_at > now() RETURNING`, so replay, concurrent double consumption, cross-user reuse, wrong object/bucket/purpose, and expired acceptance are rejected at the DB boundary. However expired/unconsumed intent rows (and old rate-limit windows) are never purged by any worker; and two concurrent requests presenting the same valid intent can both pass the pre-download lookup and download/decode before one loses the atomic consumption, causing duplicated work (bounded by rate limits).
- **Attack scenario:** Account creates many intents and abandons them (table growth); or races one intent across concurrent verify calls to multiply expensive WASM decodes/Storage downloads until consumption serializes.
- **Impact:** Storage/DB growth and resource amplification, no trust bypass found.
- **Remediation:** Add scheduled TTL cleanup for expired intents/rate-limit rows (or opportunistic bounded purge); optionally reserve/claim the intent (`consumed_at`-style pending state, or mark consumed before expensive download/decode and revert on failure) to reduce duplicate work; add concurrency test at DB level.

### P8-11 — Multipart memory amplification and filename bounds (`P3`, Operational / defense-in-depth)

- **Location:** `supabase/functions/_shared/boundedRequest.ts:281-458` (multipart parser, copy at `:415-422`); `supabase/functions/marketplace-media-verify/handler.ts:708-752` (handler copy + `Blob`).
- **Evidence:** Body limit is enforced (`5 MiB + 32 KiB`), duplicate/unexpected fields and malformed boundaries are rejected, no `req.formData()` is used, and body reads are capped with deadline/cancel. But parsing holds the full body buffer plus a per-file byte copy, then the handler makes a verified bytes copy/Blob, yielding roughly 3–4× the 5 MiB payload per concurrent request. Multipart part headers are capped (4 KiB), so a filename cannot exceed that, and the handler ignores client filenames and generates server filenames; no dedicated filename-length field check beyond the header cap.
- **Attack scenario:** Many concurrent authenticated uploads maximize isolate memory usage; authenticated user with rotating accounts/rate limit headroom can apply memory pressure or induce OOM/`503`.
- **Impact:** Availability/resource cost, not a verification bypass.
- **Remediation:** Reduce copies (parse/slice views or stream hash/decode), enforce a tighter filename length explicitly, cap concurrent heavy decodes per isolate, and add load tests.

### P8-12 — ImageKit registration invariants not enforced in SQL (`P3`, Defense-in-depth / latent)

- **Location:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:942-944` (`assert_marketplace_image_owned` ImageKit branch), `:962-1141` registration; compare handler strict ImageKit checks.
- **Evidence:** Handler-side ImageKit verification is strict and fails closed (`fileId` regex `^[A-Za-z0-9._-]{4,128}$`, exact `filePath === expectedObjectKey`, exact integer `size === uploadedBytes`, `fileType.toLowerCase() === 'image'`, plus proxy registration requires non-empty `external_file_id`). However `assert_marketplace_image_owned`'s ImageKit branch only checks verification method and does not itself require non-empty `external_file_id` (no table constraint enforcing it for `edge_proxy_magic_bytes`; legacy/backfill paths may have null), and registration/SQL does not compare live MIME to `verified_mime` (unlike size/eTag checks).
- **Attack scenario:** If another trusted/service-role path or future code registers an ImageKit asset without `external_file_id`, or live MIME differs from the verified MIME, the SQL attach/read gate would not catch it on its own.
- **Impact:** Defense-in-depth gap; current handler path blocks these, so no current exploit found.
- **Remediation:** Add table `CHECK` requiring `external_file_id IS NOT NULL AND external_file_id <> ''` when `verification_method = 'edge_proxy_magic_bytes'` (or in `assert_marketplace_image_owned`), and compare live Storage/ImageKit MIME with `verified_mime` where available.

---

## 3. Verification Results (independent local runs)

- **Required focused suites (combined):** `src/lib/postQaRemediation.test.ts` (17), `src/lib/careers.pass5.test.ts` (4), `supabase/tests/phase7_marketplace_media_security.test.ts` (16), `supabase/tests/phase5_marketplace_media_handler.test.ts` (3), `supabase/tests/phase2_media_functions.test.ts` (5), `supabase/tests/phase3_hybrid_media.test.ts` (10) → **55/55 passed, 0 failed, 0 skipped** (sum 55, not the documented 45/45). The documentation's "focused 45/45" count is inaccurate; the tests themselves pass.
- **Full repository suite:** **341/341 passed, 0 failed** — matches the documented claim.
- **Typecheck:** `npx tsc -b` exit 0. **Build:** `npm run build` passed. **Whitespace:** `git diff --check` exit 0 (CRLF warnings only).
- **Runtime caveat:** Deno is not installed locally (`deno --version` unrecognized). Deno Edge WASM loading of `npm:@cf-wasm/photon@0.4.2/photon.wasm` and `npm:modern-gif@2.1.0` was **not** verified; local probes/tests used Node 22 + `tsx` with `@cf-wasm/photon` and `modern-gif` only. Do not treat local Node decoder results as Deno runtime verification; this remains SV-08/SV-01 staging-gated.
- **No SQL/migration executed**, and no remote service/staging was contacted.

## 4. Staging Gates Remaining Open

All `SV-01`–`SV-13` from `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` remain unverified locally:

| Gate | Dependency | Local status |
|---|---|---|
| SV-01 | Real PostgreSQL ownership (`proowner`/`rolbypassrls`/`search_path`), `storage.objects` definer context | Not executable locally |
| SV-02 | Clean idempotent `0123` apply after `0122`, constraints, no duplicate overloads | Not executed |
| SV-03 | Fail-closed unconfigured origin in live functions/SQL | Not executed |
| SV-04 | Live `anon`/`authenticated` permission-denied on config/intent/rate-limit/audit/cleanup tables | Not executed |
| SV-05 | Real `configure_marketplace_media_origin` / `backfill_marketplace_media_assets` behavior and unverified backlog accounting | Not executed |
| SV-06 | Real service-role Edge backfill run, live audit rows, verified-only registration/linking, HTTP status contract | Not executed (and P8-04/P8-05 affect expected results) |
| SV-07 | Real Storage signed URL/object fetch matrix and RLS recursion freedom | Not executed |
| SV-08 | Real Deno WASM/Photon/GIF decoder loading, intent-bound upload, raster rejection matrix | Not executable locally (Deno absent); Node proxy used |
| SV-09 | Live multipart/rate-limit/ImageKit sandbox flow and secret non-exposure | Not executed |
| SV-10 | Live `eTag`/`size` mutation rejection and `global→college` guard (also P8-02 mutation scenario) | Not executed |
| SV-11 | Live `authorize_media_access` cross-user signing isolation | Not executed |
| SV-12 | Live ATS `p_user` oracle closure and zero `42P17` under real JWT roles | Not executed |
| SV-13 | Two-account browser switching | Not executed |

## 5. Conditions for Release

1. Resolve **P8-01** (JPEG EOI/trailing-polyglot validation) and **P8-03** (body-read deadlines) at code level before relying on those guarantees.
2. Resolve or explicitly accept **P8-02** with a concrete Storage immutability/read-time verification design and staging proof (SV-07, SV-10).
3. Fix **P8-04** and **P8-07** audit/cleanup durability and backfill atomicity; align **P8-05** status contract with docs or callers.
4. Complete **SV-01–SV-13** on isolated staging (`CAMPUS_STAGING_PROJECT_REF` only; never production) with evidence recorded, including real Deno Edge WASM loading and the P8-02/P8-06 mutation/fixture cases.
5. Correct the focused test-count claim (55 not 45) in Pass 8 documentation.
