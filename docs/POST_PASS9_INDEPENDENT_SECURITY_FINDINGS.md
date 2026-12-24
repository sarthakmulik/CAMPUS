# Post-QA Remediation Pass 9 — Independent Security Findings

**Date:** 2026-12-24  
**Related review:** `docs/POST_PASS9_INDEPENDENT_SECURITY_REVIEW.md`  
**Overall verdict:** **FAIL**  
**Review boundary:** Read-only static source/SQL inspection and local, non-database, Node 22 (`tsx`) probes only. No SQL or migration was executed; no PostgreSQL/Supabase/Storage/ImageKit/Backblaze B2/staging/production endpoint was contacted; no deployment, backfill, cleanup, payment, destructive action, commit, or repository cleanup was performed. No application source, SQL, migration, test, configuration, or existing documentation was modified. Only this file and `docs/POST_PASS9_INDEPENDENT_SECURITY_REVIEW.md` were created. `graphify update .` was intentionally not run because it writes generated artifacts.

## 1. Findings Summary

| ID | Severity | Classification | Finding | Related P8 finding |
|---|---|---|---|---|
| **P9-01** | **P2** | **Confirmed locally** (static + Node 22/Photon behavioral probe) | JPEG trailing-polyglot rejection is still bypassable: remove the original `EOI`, append `<svg>`/HTML/extra bytes, then append a fake `FF D9`. The full entropy scanner treats the payload as entropy data, accepts the fake `EOI` at EOF, and Photon still decodes the image. `inspectMarketplaceImageBytes` returns `ok: true`. | **P8-01 — NOT fixed** (only the intact-EOI + append variant is rejected) |
| **P9-02** | **P2** | **Confirmed statically** (no live ImageKit/PostgreSQL execution) | Orphan cleanup remains lossy and fail-open: non-timeout/oversized/network upload errors and non-OK upload responses return `502` without cleanup or queueing; timeout queue-persistence failure omits `cleanupAuditFailed`; the worker marks queue rows resolved when the ImageKit list response is malformed/non-array (or empty before eventual visibility) without proof of deletion, and workers do not claim/lease rows against concurrent execution. | **P8-07 — NOT genuinely fixed** |
| **P9-03** | **P3** | **Confirmed locally** (static + Node 22 behavioral probe); latent in current handler | `fetchWithTimeout`'s response Proxy wraps `.body`/`.bytes()`/`.arrayBuffer()`/`.text()`/`.json()` but leaves native `.blob()`, `.formData()`, `.clone()`, and other `Response` methods bound to the raw response, bypassing the response byte cap and body deadline. Current handler call sites use only wrapped methods/`fetchBoundedBytes`, so no current handler exploit was confirmed. `fetchBoundedBytes` also does not default `redirect: 'error'`. | **P8-03 — PARTIAL** (original handler paths fixed; shared helper invariant incomplete) |
| **P9-04** | **P3** | **Unverified / staging-gated** (static inspection; cannot verify Edge header trust locally) | The new IP rate-limit dimension trusts client-supplied `cf-connecting-ip` and the first `x-forwarded-for` value without verifying that the Edge/proxy strips or overwrites them. If a real client can supply either header through staging/production, multi-account callers can rotate spoofed IP values to evade the secondary bucket (the per-user bucket still applies). | **P8-09 — PARTIAL / UNVERIFIED** |
| **P9-05** | **P3** | **Confirmed statically** (concurrency/timing behavior not live-executed) | Intent claim/release lifecycle is incomplete: the claim goes stale after 30 seconds while verification can perform multiple sequential 10-second upstream calls plus decode; `admin_release_marketplace_upload_intent` clears `claimed_at` without ownership/token comparison, so a stale failure can release a newer claimant; `releaseIntent` ignores failed RPC results. Registration's atomic intent consumption still prevents a trust/replay bypass. | **P8-10 — PARTIAL** |
| **P9-06** | **P3** | **Confirmed statically** (documentation/verification gap) | `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` is stale and does not cover key Pass 9 changes: SV-06 still expects HTTP `207` while the handler now returns `422`; the matrix cites `_`/`%` fixtures and Storage mutation checks that are absent from the checklist; the checklist lacks explicit tests for the P8-01 bypass corpus, P8-03 block-form methods/body stalls, P8-07 upload-error/worker fail-open/concurrency cases, P8-09 spoofed-header behavior, P8-10 claim/release races, and P8-11 memory/load limits. | Verification gap across P8-01–P8-12 |

No new P0/P1 private-media authorization bypass or new application authorization regression was confirmed. P9-01 is a confirmed failed remediation of the existing P2 P8-01 finding; P9-02 is an incomplete remediation of the existing P2 P8-07 finding; P9-03 is a latent gap in the new bounded-fetch implementation. All live runtime behavior (Deno/WASM, PostgreSQL 17 RLS/ownership, real Storage, real ImageKit, distributed concurrency) remains **UNVERIFIED / STAGING REQUIRED**.

---

## 2. Detailed Findings

### P9-01 — JPEG trailing-polyglot bypass remains when the original EOI is replaced (`P2`, Confirmed locally)

- **ID:** P9-01
- **Severity:** P2
- **Evidence:**
  - `supabase/functions/_shared/imageValidation.ts:371-460` (`probeJpegContainer`). After `SOS`, the scan loop at `:430-453` treats every byte other than `0xFF` as entropy-coded scan data, ignores `FF 00`/restart markers at `:443-445`, rewinds on the next non-stuffed marker at `:446-450`, and accepts `EOI` at `:398-401` only if `pos === bytes.length` at `:456-458`.
  - An attacker who strips the valid JPEG's original `FF D9` and appends `<svg…>`/HTML/extra bytes followed by one fake `FF D9` produces a stream where the appended bytes are consumed as scan/entropy bytes, the fake `EOI` is at exact EOF, and Photon decodes the image without error.
  - `supabase/tests/phase7_marketplace_media_security.test.ts:809-834` builds its "fake EOI" payloads with `appendAndFakeEoi` at `:814-821`, which **retains the real JPEG and its existing EOI** before appending the suffix and fake EOI. It does not test removing the original EOI first. It also contains no progressive/multi-scan, byte-stuffed, restart-marker, nested-SOI, or malformed/truncated scan fixtures despite the matrix claiming those parser behaviors (`docs/PASS9_SECURITY_VERIFICATION_MATRIX.md:5`).
  - `docs/POST_QA_REMEDIATION_PASS9.md:17-21` claims the first `EOI` must coincide with exact EOF and that trailing polyglots/concatenated JPEGs are blocked. The local probe disproves the claim for the strip-original-EOI variant.
- **Reproduction:** Run from `C:\CAMPUS` with inline `tsx` (`$code | npx tsx --input-type=module`; no repository file created). A 16×12 Photon JPEG (`new PhotonImage(...).get_bytes_jpeg(85)`) is 636 bytes ending `ff d9`. For each payload, use `jpg.subarray(0, jpg.length - 2)` + suffix + `new Uint8Array([0xff, 0xd9])`, then call `nodeRasterDecoder(payload, 'jpeg')` and `inspectMarketplaceImageBytes(payload, 'jpg', { decodeRaster: nodeRasterDecoder })`:

  ```text
  jpeg_len 636 tail 50 7f ff d9
  baseline {"ok":true,"image":{"mime":"image/jpeg","ext":"jpg","width":16,"height":12,"byteLength":636,"frameCount":1}}
  svg_no_orig_eoi len 707 decode {"ok":true,"w":16,"h":12} inspect {"ok":true,"image":{"mime":"image/jpeg","ext":"jpg","width":16,"height":12,"byteLength":707,"frameCount":1}}
  html_no_orig_eoi len 676 decode {"ok":true,"w":16,"h":12} inspect {"ok":true,"image":{"mime":"image/jpeg","ext":"jpg","width":16,"height":12,"byteLength":676,"frameCount":1}}
  onebyte_no_orig_eoi len 637 decode {"ok":true,"w":16,"h":12} inspect {"ok":true,"image":{"mime":"image/jpeg","ext":"jpg","width":16,"height":12,"byteLength":637,"frameCount":1}}
  ```

  The accepted payload contains `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>` after the JPEG scan data and before the final `FF D9`.
- **Impact:** A release-blocking P2 content-validation invariant remains bypassable. A caller can upload a file that passes container validation and raster decoding while carrying attacker-controlled HTML/SVG/JS trailing content before `EOI`; it can be registered as a verified Marketplace image. Downstream active-content impact depends on consumers/proxies sniffing or parsing the file, which cannot be verified locally, but the stated polyglot guarantee is definitively false. This is a failed Pass 9 remediation of P8-01.
- **Required remediation:** Do not rely only on marker/EOF position checks that treat arbitrary trailing bytes as entropy data. Prefer canonical server-side re-encoding of decoded pixels to a fresh image (removing all attacker bytes) before upload/registration, or use a strict JPEG entropy/bitstream parser that validates scan data through the final MCU and rejects extra entropy bytes after the last MCU. Add regression fixtures for: strip-original-EOI + SVG/HTML/JS/text/binary + fake EOI; trailing after intact EOI; concatenated JPEGs; progressive/multi-scan JPEGs; restart markers; byte-stuffed scan data; nested SOI; truncated/malformed scans; and verify rejection produces no registry/listing rows.
- **Staging requirement:** **STAGING REQUIRED** — extend `SV-08` with the exact strip-EOI polyglot and the full JPEG corpus above, executed through real Deno Edge `npm:@cf-wasm/photon@0.4.2` + `photon.wasm` and `modern-gif`, proving rejection and zero DB mutation. Node 22/Photon results are behavioral local evidence only, not Deno runtime proof.

### P9-02 — ImageKit orphan cleanup remains lossy and the worker can fail open (`P2`, Confirmed statically)

- **ID:** P9-02
- **Severity:** P2
- **Evidence:**
  - Upload-proxy error handling at `supabase/functions/marketplace-media-verify/handler.ts:1067-1099`: the `catch` around `fetchBoundedBytes` only queues a pending-path lookup for `UpstreamTimeoutError` (`:1082-1092`). `UpstreamPayloadTooLargeError` (an oversized ImageKit response after an upload may already have succeeded) and non-timeout network errors fall through to `return jsonResponse(502, { error: 'imagekit_upload_failed' })` at `:1094` with no cleanup attempt and no queue row. `!uploadRes.ok` at `:1097-1099` likewise returns `502` without cleanup or queueing, even for ambiguous 5xx responses. Any ImageKit object created before the response failed is untracked.
  - On the upload-timeout queue-write failure path (`:1084-1092`), the response contains `orphanQueued: false` but does **not** include `cleanupAuditFailed: true`, despite `docs/POST_QA_REMEDIATION_PASS9.md:61` stating failed queue persistence flags `cleanupAuditFailed: true` (compare the mismatch and registration-failure paths at handler `:1136-1139` and `:1164-1167`).
  - Worker pending-path lookup at `handler.ts:487-530` parses the ImageKit list response and only assigns `targetIds` when the parsed value is an array. If ImageKit returns a 200 response with a malformed/non-array shape, `targetIds` remains empty; the delete loop at `:532-563` does nothing; `itemFailed` stays false; and `:565-575` marks the queue row resolved. An empty `[]` (for example due to ImageKit list eventual consistency or an API error envelope) has the same outcome: the row is resolved without proof the expected file does not exist.
  - `0123_qa002_storage_signing_and_ats_rls_fix.sql:1567-1597` (`admin_list_pending_orphan_cleanups`) selects pending rows with no claim/lease/status flip; `handler.ts:456-577` processes all returned rows without claiming. Two concurrent workers can process/delete the same rows and both record attempts/update outcome; `admin_record_orphan_cleanup_attempt` (`0123:1621-1635`) only guards `resolved_at is null`, so concurrency is not eliminated. The existing combined test (`phase7_marketplace_media_security.test.ts:1146-1170`) exercises mocked direct/pending IDs and success/partial failure only; it does not cover upload network/oversize errors, malformed list responses, eventual visibility, or concurrent workers.
- **Reproduction:** Static path trace from the cited source lines; ImageKit/PostgreSQL were not contacted. Local mocked tests do not include these error paths. No SQL or live cleanup was executed.
- **Impact:** Public ImageKit objects under `/campus/public/marketplace/<uid>/...` can be created and then become untracked when the upload response fails in non-timeout ways. Queue rows can be falsely resolved when cleanup is unverified or failed open, and concurrent workers can duplicate attempts/deletes. This leaves the P8-07 "durable cleanup trail" guarantee incomplete and retains storage/cost and stale-public-content exposure.
- **Required remediation:** Enqueue the expected-path lookup for every upload outcome where ImageKit may have created a file (all fetch/network failures after request dispatch, oversized response bodies, ambiguous non-2xx/5xx responses), and surface queue-write failure as `cleanupAuditFailed: true` consistently. In `process_orphan_cleanup`, fail closed on malformed/non-array responses, distinguish confirmed-absent from list error/unknown/eventually-consistent results before resolving, require deletion or an explicit verified-empty result, and add a row-claim/lease or `FOR UPDATE SKIP LOCKED` RPC with claim token so concurrent workers cannot process the same row simultaneously. Add failure-injection tests for every path.
- **Staging requirement:** **STAGING REQUIRED** — extend `SV-09` against a real ImageKit sandbox with timeout, connection drop after upload, oversized/malformed response, malformed list response, list eventual-consistency/empty result, delete 404, and two concurrent cleanup worker executions. Verify no untracked assets, accurate attempts/resolved state, and secrets never exposed.

### P9-03 — `fetchWithTimeout` still leaves `blob()`/`formData()` (and other raw methods) unbounded (`P3`, Confirmed locally; latent in handler)

- **ID:** P9-03
- **Severity:** P3
- **Evidence:**
  - `supabase/functions/_shared/boundedRequest.ts:672-695` returns a Proxy that intercepts only `body`, `arrayBuffer`, `bytes`, `text`, and `json`. Every other method/property is reflected from `rawRes` and bound to the raw target (`Reflect.get(target, prop, target)` at `:692-693`). Consequently `res.blob()` (and `res.formData()`, `res.clone()`, etc.) reads the original response through native `Response` machinery, without `readBoundedBody`/`getBoundedStream`'s byte cap or deadline wrapper.
  - `fetchBoundedBytes` at `:703-713` calls `fetchWithTimeout` and `res.bytes()`, so it is bounded, and the current `marketplace-media-verify` handler call sites use `fetchBoundedBytes` or `fetchWithTimeout(...).body?.cancel()` (see handler `:1067-1079`, `:1353-1365`, `:173-190`, `:493-502`, `:345-356`, `:535-546`). No current handler use of `.blob()`/`.formData()`/`.clone()` was found; the bypass is latent in the shared helper.
  - `fetchBoundedBytes` also does not default `redirect: 'error'`; the handler currently passes `redirect: 'error'` at each call site, but future callers using the helper without it would inherit fetch's default redirect handling. The explicit 302 check at `boundedRequest.ts:539-541` only runs when `init.redirect === 'error'`.
  - The Pass 9 test at `phase7_marketplace_media_security.test.ts:863-880` covers oversized chunked `.bytes()`/`fetchBoundedBytes` and stalled `.text()`/`.json()` only; it does not test `.blob()`, `.formData()`, `.clone()`, or default redirect behavior.
- **Reproduction:** Inline `tsx` probe from `C:\CAMPUS` against `fetchWithTimeout(bytesFetch, ..., 500 /*timeoutMs*/, 10 /*maxResponseBytes*/)` where the mocked fetch returns a 200-byte stream: `await res.blob()` returned a 200-byte Blob instead of rejecting. A `multipart/form-data` response with a 50-byte field under the same 10-byte cap returned a 50-byte form field from `await res.formData()`. Observed output:

  ```text
  blob_bypass {"cap":10,"blobSize":200}
  formData_bypass 50
  ```

  For comparison, `.bytes()` rejected with `UpstreamPayloadTooLargeError`; an oversized `Content-Length: 9999` rejected with `UpstreamPayloadTooLargeError`; and a non-cooperative stream (pull and cancel never resolve) rejected with `UpstreamTimeoutError` in ~63 ms on Node's standard `ReadableStream`.
- **Impact:** The shared helper's promised "full response-body deadline and cap" is incomplete. Any future caller consuming `.blob()`/`.formData()`/`.clone()` can bypass byte limits and hang past the stated deadline. Current handler paths are not directly exploitable via these methods, so severity is defense-in-depth/latent.
- **Required remediation:** Make every `Response` consumption method bounded (implement `blob`/`formData` through the bounded body reader, reject/omit unsupported native methods, and wrap/avoid exposing raw `clone`), or stop returning a raw `Response` and expose an explicit bounded API. Default `redirect: 'error'` in `fetchBoundedBytes` (or enforce it unconditionally in `fetchWithTimeout` for redirect responses) and add tests for `blob`, `formData`, `clone`, all text/json/bytes paths, malformed/missing `Content-Length`, and redirects.
- **Staging requirement:** **STAGING REQUIRED** — extend `SV-09` with real Deno Edge HTTP response tests (slow headers, stall after headers, chunked/missing/malformed `Content-Length`, redirects, abort/cancel propagation) and ensure no unbounded helper method remains callable from deployed code.

### P9-04 — IP rate-limit dimension trusts unverified client headers (`P3`, Static; runtime staging-gated)

- **ID:** P9-04
- **Severity:** P3
- **Evidence:**
  - `supabase/functions/marketplace-media-verify/handler.ts:124-129` (`extractClientIp`) takes `cf-connecting-ip` first, otherwise the first comma-separated `x-forwarded-for` value, and sanitizes it. `:402-419` uses that value as the `mkt-verify-ip:<ip>` Postgres bucket alongside the per-user bucket at `:382-400`; the IP bucket cap is `2 × maxPerMinute`.
  - No code verifies that the Supabase Edge/proxy boundary overwrites or strips client-supplied `cf-connecting-ip`/`x-forwarded-for` headers. `docs/POST_QA_REMEDIATION_PASS9.md:77` explicitly notes that trusted edge proxies supply/overwrite headers and that real distributed client behavior is staging-gated. The local test (`phase7_marketplace_media_security.test.ts:890` and later mocked handlers) simulates shared-IP throttling with mocked RPC results; it does not prove platform header handling.
  - The per-user bucket remains enforced, so a single account is still capped. A caller able to spoof headers and rotate accounts can evade the secondary IP dimension.
- **Reproduction:** Static header-to-bucket trace in the cited lines; not reproducible against a real Edge gateway locally (no Deno/Supabase endpoint contacted). A staging attempt must send a real request with attacker-chosen `cf-connecting-ip` / `x-forwarded-for` values across accounts and observe whether the platform overwrites/rejects them or whether distinct buckets are created.
- **Impact:** If headers are client-controllable at the deployed gateway, the new multi-account IP defense-in-depth is bypassable. If the platform overwrites them, the finding is closed by staging evidence. Severity is conditional P3 operational defense-in-depth; no direct confidentiality/integrity bypass found.
- **Required remediation:** Obtain client IP from a trusted platform-provided source or explicitly validate/strip untrusted client headers at the gateway; if the deployed platform does not guarantee overwrite, do not rely on these headers as an abuse control and document the per-user-only limitation. Add a staging test with spoofed headers from an external client and verify the resulting bucket.
- **Staging requirement:** **STAGING REQUIRED** — extend `SV-09` with real external-client spoofed-header tests, shared-IP multi-account throttling, and distributed concurrent requests against PostgreSQL.

### P9-05 — Intent claim/release race and stale-claim self-heal (`P3`, Confirmed statically; concurrency staging-gated)

- **ID:** P9-05
- **Severity:** P3
- **Evidence:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:1464-1495` claims an intent only when `consumed_at is null`, `expires_at > now()`, and `claimed_at is null or claimed_at < now() - interval '30 seconds'` (`:1481-1489`).
  - Verification performs sequential upstream/DB operations before registration: conflict RPC (`handler.ts:1289-1303`), claim RPC (`:1305-1317`), meta RPC (`:1330-1347`), Storage fetch (`:1353-1377`), decode (`:1389-1404`), and registration RPC (`:1406-1419`). Each upstream call can consume up to `upstreamTimeoutMs = 10_000` (`handler.ts:140-143`), so a slow request can exceed the 30-second claim window; a second caller can then reclaim the same unconsumed intent while the first still downloads/decodes.
  - `admin_release_marketplace_upload_intent` at `0123:1497-1524` clears `claimed_at = null` for any unconsumed intent (`:1515-1520`) without comparing a claim owner/token. A stale first request's failure release can therefore clear a newer claimant's claim, allowing additional concurrent work.
  - `releaseIntent` at `handler.ts:1319-1326` invokes the RPC with `.catch(() => undefined)` but does not inspect the returned `{ ok: false }`, so release failures are silent and the claim remains until the 30-second staleness window.
  - Final registration consumes the intent atomically with conditional `UPDATE ... WHERE consumed_at is null AND expires_at > now() ...` and `RETURNING` at `0123:1271-1282`, and registration/pinned eTag checks remain enforced. Therefore this is a resource-amplification/claim-state defect, not a confirmed replay/trust bypass.
- **Reproduction:** Static timing/trace reproduction from the cited lines; existing local test (`phase7_marketplace_media_security.test.ts`, combined Pass 9 case) simulates a claimed intent with mocked RPC behavior and does not exercise real 30-second expiry, slow downstream >30 seconds, stale release clearing a newer claim, or release RPC failure. No SQL/concurrency execution was performed locally.
- **Impact:** Concurrent callers can duplicate Storage downloads and expensive WASM/GIF decodes, and stale failures can interfere with newer claims. This weakens the P8-10 mitigation but does not by itself allow double registration/replay.
- **Required remediation:** Use a per-claim token/lease owned by the verifying request, require `claimed_at`/token match in release, make lease duration exceed worst-case verification time (or renew/heartbeat), and check/handle release RPC `{ ok:false }` (fail closed/log/alert). Add tests for slow upstream beyond lease, expiry/reclaim, stale release clearing, and concurrent verification.
- **Staging requirement:** **STAGING REQUIRED** — extend `SV-08`/`SV-09` with real concurrent `verify_supabase` requests, slow/partial upstream responses, claim-expiry/reclaim races, release failure injection, and PostgreSQL atomic-consume evidence.

### P9-06 — Staging checklist is stale and misses Pass 9 verification cases (`P3`, Confirmed statically)

- **ID:** P9-06
- **Severity:** P3
- **Evidence:**
  - `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md:23-25` (`SV-06`) still requires a mixed backfill batch to return **HTTP `207`**, while the Pass 9 handler now returns **HTTP `422`** for failures/audit failures (`supabase/functions/marketplace-media-verify/handler.ts:948-969`). Running the checklist literally would fail or be ambiguous against the implemented contract.
  - `docs/PASS9_SECURITY_VERIFICATION_MATRIX.md:10` claims `SV-05`/`SV-06` seed `_`/`%` object keys for P8-06, but the checklist's `SV-05`/`SV-06` (`docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md:20-25`) contains no `_`/`%` fixture requirement.
  - The matrix P8-02 row (`docs/PASS9_SECURITY_VERIFICATION_MATRIX.md:6`) claims `SV-01`/`SV-07`/`SV-10` prove live `storage.objects` `UPDATE`/`x-upsert`/`DELETE+INSERT` fails against a verified key, but the checklist's `SV-07`/`SV-10` (`docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md:29,41-45`) only lists read matrices, unregistered URL rejection, `global->college`, and eTag/size behavior; no explicit owner-overwrite/delete-reinsert Storage mutation attempt is present.
  - Missing explicit cases also include: P9-01 strip-original-EOI polyglot plus progressive/restart/byte-stuffing/nested-SOI/truncation JPEGs; P8-03 `.blob()`/`.formData()`/stalled-after-headers/redirect default behavior; P8-07 non-timeout upload failures, oversized/malformed ImageKit responses, worker malformed list/empty/eventual-consistency handling and concurrent workers; P8-09 external-client spoofed `cf-connecting-ip`/`x-forwarded-for`; P8-10 claim-expiry/release races; P8-11 real isolate load/concurrency/`decoder_busy` behavior; P8-04 forced link/audit failure rollback.
  - `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` still contains only unchecked `SV-01`–`SV-13`; all 13 remain **UNVERIFIED** locally, and Deno is unavailable locally.
- **Reproduction:** Static comparison of the checklist lines above with `handler.ts:948-969` and the other cited source/test lines. No staging run was executed.
- **Impact:** Staging verification using the current checklist can reject correct `422` behavior, miss the confirmed P9-01 bypass and P9-02/P9-05 residual failures, and fail to prove P8-02 Storage immutability. Release approval would rest on incomplete/contradictory evidence.
- **Required remediation:** Update the staging checklist before staging execution to replace `207` with `422` (and document skipped-only/all-clean `200`), add explicit `_`/`%` backfill fixtures, live verified-key `UPDATE`/upsert/`DELETE+INSERT` attempts, the P9-01 JPEG corpus, P9-02 orphan failure/concurrency cases, P9-03 bounded-method/stall/redirect cases, P9-04 header-spoofing checks, P9-05 claim lifecycle races, and P8-11 load/memory checks; record evidence per gate.
- **Staging requirement:** **STAGING REQUIRED** — all `SV-01`–`SV-13` remain open/pre-release blockers, with the additional cases above added and executed only against isolated staging (`CAMPUS_STAGING_PROJECT_REF`, never production).

---

## 3. Independent Verification Results

- **Focused security suites (7 files):**
  `npx tsx --test supabase/tests/phase7_marketplace_media_security.test.ts src/lib/postQaRemediation.test.ts src/lib/careers.pass5.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/services/phase3_hybrid_media.test.ts`
  → **58 passed, 0 failed, 0 skipped, 0 todo** (matches the Pass 9 report's 58/58 claim; independently reproduced).
- **Full repository suite:** all 42 `*.test.ts` files discovered under `src/` and `supabase/tests/` were run with `npx tsx --test @testFiles` → **344 passed, 0 failed, 0 skipped, 0 todo** (matches Pass 9 report's 344/344 claim; independently reproduced).
- **Typecheck:** `npx tsc -b` → exit `0`.
- **Build:** `npm run build` → exit `0` (Vite production build succeeded; only pre-existing chunk-size warnings observed).
- **Whitespace:** `git diff --check` → exit `0` (CRLF notices only).
- **Deno/runtime:** `deno --version` is unavailable in this environment; no Deno Edge runtime, PostgreSQL 17 migration application, real Supabase Storage, or real ImageKit API behavior was executed. All such runtime evidence remains **UNVERIFIED / STAGING REQUIRED**.
- **Test-quality caveats:** The focused/local suites use real `@cf-wasm/photon`/`modern-gif` fixtures in Node 22 and mocked RPC/fetch behavior otherwise. SQL-only findings are asserted in part by regex string checks (`phase7_marketplace_media_security.test.ts:779-807` and `:1195-1204`), not live SQL execution. The combined Pass 9 test at `:890` bundles many findings and does not exercise the P9-01 strip-EOI variant, real header trust, real concurrency, or real ImageKit failure modes. Passing local suites therefore do not override the confirmed P9-01/P9-03 probes or staging gates.
- **Additional local probes (no repository files created; inline stdin `tsx`):**
  - P9-01: strip-EOI JPEG + SVG/HTML/one-byte + fake EOI → `inspectMarketplaceImageBytes` `ok: true` for all variants; Photon decoder returns 16×12.
  - P9-03: `.blob()` returned 200 bytes under cap 10; `.formData()` returned 50 bytes under cap 10; `.bytes()`/`Content-Length` oversized rejected; non-cooperative stream timed out via Node `UpstreamTimeoutError` (~63 ms).
- **P8-01–P8-12 status summary:** see the table in `docs/POST_PASS9_INDEPENDENT_SECURITY_REVIEW.md` (P8-01 not fixed; P8-02 fixed static/staging-gated; P8-03 partial; P8-04 fixed static/staging-gated; P8-05 fixed code/staging-gated with stale checklist; P8-06 fixed SQL static/staging-gated; P8-07 not genuinely fixed; P8-08 fixed local; P8-09 partial/unverified; P8-10 partial; P8-11 fixed code/staging-gated; P8-12 fixed SQL static/staging-gated).

---

## 4. Explicit Release Blockers

1. **P9-01 (P2, confirmed):** JPEG trailing-polyglot rejection is still bypassable via the strip-original-EOI + payload + fake-EOI probe. Fix the validator/transcode path and re-run independent review before any release claim.
2. **P9-02 (P2, confirmed statically):** P8-07 orphan cleanup remains lossy/fail-open and lacks concurrency-safe row claiming; fix and failure-inject before release.
3. **P9-03 (P3, confirmed locally; latent):** Close the shared `fetchWithTimeout` block-form/native-method bypass and default/redirect invariant before relying on the helper outside current callsites.
4. **All staging gates (`SV-01`–`SV-13`, including the P9-06 additions):** Remain **UNVERIFIED / STAGING REQUIRED**; none may be marked passed without isolated staging evidence. Production release remains blocked until the above code issues and staging gates are resolved and independently re-verified.
