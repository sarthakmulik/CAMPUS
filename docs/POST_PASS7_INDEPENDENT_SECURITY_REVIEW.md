# Post-QA Remediation Pass 7 - Independent Security Review

**Date:** 2026-12-24  
**Scope:** Independent verification of Antigravity's Pass 7 remediation across Edge authentication and media verification, the Marketplace ImageKit proxy and `verify_supabase` path, raw image validation, migration `0123`, the replaced `0121` ATS helpers, regressions, local tests/build, and the isolated staging gates.  
**Review boundary:** Static source/SQL inspection and local, non-database, mocked tests only. No SQL or migration was executed; no Supabase, Storage, ImageKit, Backblaze B2, staging, or production endpoint was contacted; no deployment, payment, destructive action, or repository cleanup was performed. No source, SQL, migrations, tests, configuration, or existing documentation were modified by this review. Only this review and `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md` were created. Localhost was not used to contact a live service. `graphify update .` was not run because this is a read-only review and that command writes generated graph artifacts.

## 1. Overall Verdict

**PASS WITH CONDITIONS**

No confirmed P0/P1 cross-user private-media authorization bypass was found in the Pass 7 code. The Pass 6 static controls remain in place, Pass 7 materially improves server-side verification for new Marketplace uploads, and the P6-04 (strict no-auto-upsert), P6-06 (configuration cap/permissions), and P6-07 (canonical URL refresh) defects are statically resolved. The P6-08 college-audience exposure is statically closed for new listings.

Unconditional production approval is **not** granted. The following findings are carried in `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md`:

- **P7-01 (P2, release-blocking condition):** Historical backfill still authorizes unverified legacy assets. ImageKit assets are inserted as `backfill_metadata` with extension-inferred MIME and `verified_bytes = 1`, and Supabase assets trust uploader-declared Storage metadata; `assert_marketplace_image_owned` then accepts the resulting rows. This contradicts the requirement that backfill cannot silently authorize unverified assets.
- **P7-03 (P2, release-blocking condition):** `inspectMarketplaceImageBytes` is magic-byte/header validation, not safe decoding. Header-only/truncated PNG/JPEG/GIF/WebP files, corrupt PNG chunks/CRCs, and images with trailing `<svg>`/`<script>` markup are accepted. Per-axis dimensions are bounded, but there is no complete file-structure validation, pixel-count budget, frame-complexity check, or re-encoding.
- **P7-04 (P2, release-blocking condition):** `marketplace-media-verify` calls unbounded `await req.formData()` (and `parseJsonBody` calls unbounded `req.json()`) before the 5 MiB, file, part, or field limits are enforced. No request-body byte cap, part/field count cap, duplicate/extra-file check, or upstream request timeout is present. The rate limiter is in-memory per isolate. This is an authenticated resource-exhaustion defect.
- **P7-02 (P3):** `verify_supabase` can register any pre-existing own `media/<uid>/<file>` object that is not in `post_media_gate`; it verifies ownership, raw bytes, extension, size, and gate status, but has no fresh-upload intent or exclusion of objects reused from club/event/orphan media.
- **P7-05 (P3):** ImageKit response checks treat `size`, `fileType`, and `fileId` as optional/type-conditional; missing or mistyped fields pass, and rollback runs only when `fileId` is a non-empty string, with no timeout or durable cleanup on failure.
- **P7-06 (P3, residual P6-05 class):** `0120_campus_careers_system.sql` still exposes `can_manage_org_careers(p_org_id, p_user)` and `can_review_org_applications(p_org_id, p_user)` to `authenticated` with caller-supplied `p_user`, preserving a cross-user organization-role boolean oracle. Only the four `0121` helpers are hardened by `0123`.
- **P7-07 (P3):** `global` Marketplace listings still use public ImageKit CDN URLs (`isPrivateFile=false`, `/campus/public/marketplace/...`), outside listing RLS/signed-URL gating. This is an explicit product/privacy decision that must be accepted or changed.
- **P7-08 (P3):** eTag/size tamper checks fail open when Storage metadata is missing/non-numeric; live Supabase Storage metadata behavior remains to be proven in staging.

**Conditions for release:** Resolve or explicitly risk-accept P7-01 through P7-08, execute and pass all isolated staging gates in Section 9 (`SV-01` through `SV-13`, plus the additional P7 probes), and retain staging evidence for real `SECURITY DEFINER` ownership/RLS, `storage.objects` visibility, live Storage metadata/eTag, live ImageKit response/rollback behavior, and the full ATS role/RLS matrix. Local passing tests are not a substitute for those gates.

Detailed finding records, reproductions, impact statements, and remediation recommendations are in `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md`.

## 2. Verification Evidence

### 2.1 Documents and implementation reviewed

The five required Pass 6/Pass 7 documents were read completely before inspection:

- `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md`
- `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md`
- `docs/POST_QA_REMEDIATION_PASS7.md`
- `docs/QA002_PASS7_SECURITY_HARDENING.md`
- `docs/PASS7_STAGING_VERIFICATION_CHECKLIST.md`

The current implementation and tests inspected include:

- `supabase/functions/marketplace-media-verify/handler.ts` (full file, 393 lines)
- `supabase/functions/_shared/imageValidation.ts` (full file, 274 lines)
- `supabase/functions/_shared/mediaSecurity.ts` (CORS, auth/JWT/JWKS, rate limiter, JSON helper)
- `supabase/functions/get-imagekit-auth/handler.ts`
- `supabase/functions/get-media-url/handler.ts`
- `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (current 1673-line file, including all helpers, policies, grants, registry, backfill, listing writes, and `can_view_media_object`)
- `supabase/migrations/0120_campus_careers_system.sql` (residual `p_user` helper definitions, grants, and call sites)
- `supabase/migrations/0121_*` / `0122_*` ATS call chains
- `src/lib/marketplace.ts` (`uploadListingImage` and listing write paths)
- `src/lib/marketplaceMediaAuth.ts`
- `src/services/mediaUploadService.ts`
- `supabase/tests/phase5_marketplace_media_handler.test.ts`, `phase7_marketplace_media_security.test.ts`, `phase2_media_functions.test.ts`, `phase3_hybrid_media.test.ts`, `src/lib/postQaRemediation.test.ts`, and `src/lib/careers.pass5.test.ts`

Prior Pass 6 evidence was treated as historical context only; Pass 7 behavior was independently inspected and probed.

### 2.2 Independent local checks

| Check | Independent command/result | Pass 7 claim | Comparison |
|---|---|---|---|
| Focused suites | `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase7_marketplace_media_security.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/lib/careers.pass5.test.ts` -> **52/52 passed, 0 failed, 0 skipped** | **52/52** focused | Matches. |
| Full suite | `npx tsx --test @($tests)` over all `*.test.ts` in `src` and `supabase/tests` (42 files) -> **338/338 passed, 0 failed, 0 skipped** | **338/338** full suite | Matches. |
| TypeScript | `npx tsc -b` -> **exit code 0** | PASS, exit code 0 | Matches. |
| Production build | `npm run build` -> **PASS**, Vite `v6.4.4`, built in **42.26s**; chunk-size/dynamic-import warnings only | PASS | Matches; warnings are non-failing. |
| Diff hygiene | `git diff --check` -> **exit code 0**; CRLF/LF conversion warnings only | PASS, exit code 0 | Matches; no whitespace error reported. |
| Image-validation probes | Read-only local `tsx` probes against `inspectMarketplaceImageBytes`: header-only PNG/GIF/WebP/JPEG accepted; corrupt PNG IHDR CRC accepted; PNG trailing `<svg onload="alert(1)">` accepted; GIF trailing HTML/script accepted; JPEG trailing script accepted; `0xffffffff` PNG width rejected | Claimed raw magic-byte inspection | Confirms limited header validation and reproduces P7-03. |

No SQL, database, migration, Edge deployment, browser, or remote API test was run. Test totals match the claims, but the tests are not live-service proofs.

### 2.3 Test realism

- `src/lib/postQaRemediation.test.ts` uses static regex/source-shape assertions for migration behavior and mocked client objects for RPC flows. It asserts presence/absence of SQL text, not PostgreSQL execution, ownership, grants at runtime, or RLS.
- `supabase/tests/phase5_marketplace_media_handler.test.ts`, `phase7_marketplace_media_security.test.ts`, `phase2_media_functions.test.ts`, and `phase3_hybrid_media.test.ts` use mocked `fetch`, in-memory `Request`/`FormData`, synthetic image headers, injected signers, or test clocks. They verify handler logic and branch behavior, not live PostgREST, Storage RLS, ImageKit API/CDN behavior, or real concurrent signing/upload races.
- Focused/full suites contain no oversized/deformed/many-part multipart or JSON payload test, no live object-overwrite/eTag test, no live ImageKit malformed-response/rollback failure test, and no live ATS role/RLS execution. These remain staging obligations.

## 3. Review A - Edge Authentication, CORS, and Service-Role Handling

### 3.1 Entry-point controls

`marketplace-media-verify/handler.ts:107-123`:

- Handles `OPTIONS` through `handlePreflight` (`mediaSecurity.ts:68-82`) and returns `405` for methods other than `POST`.
- Calls `verifyAuth` (`verifySupabaseCaller` by default) before rate limiting, configuration checks, or body parsing (`handler.ts:115-118`). Unauthenticated calls therefore cannot upload, inspect, or register an asset.
- Applies a per-caller in-memory sliding-window rate limit (`handler.ts:120-123`; `mediaSecurity.ts:385-405`), default 30 requests/minute per caller. This is explicitly a per-isolate limit, not a distributed/global limit (P7-04 context).

`verifySupabaseCaller` (`mediaSecurity.ts:210-244`) parses `Authorization: Bearer <jwt>`, calls `verifyJwtLocally` (`132-203`), and then:

- For locally verified tokens, requires `payload.role === 'authenticated'` and a UUID `sub`, returning the lowercase `sub` as `caller.id` (`216-227`). A token with role `anon`, missing/invalid `sub`, or `service_role` does not pass the authenticated path.
- Validates signatures cryptographically: HS256 via `SUPABASE_JWT_SECRET` using WebCrypto HMAC verify; ES256/RS256 via project JWKS (cached 10 minutes, forced refresh if a kid is not found) using WebCrypto verify (`132-202`). Payload tampering without the key fails signature verification.
- Checks numeric `exp` against current time (5-second skew) and numeric `nbf` not in future (`147-153`). It does not require `exp` to be present and does not validate `aud`/`iss`; this is a JWT-hardening observation, but a token still cannot be forged without the Supabase secret/JWKS key, and the role/subject constraints are enforced. No bypass was found.
- If local verification returns `unverified` (missing key/JWKS/unsupported alg), falls back to Supabase `/auth/v1/user` with the caller's Bearer token and requires a UUID user id (`229-242`). Invalid local signatures return `null` immediately; they are not rescued by the fallback.

No service-role key is returned in responses. Registration calls use `SUPABASE_SERVICE_ROLE_KEY` only in server-side request headers to the configured Supabase URL (`handler.ts:80-99`). Error responses are fixed JSON error codes (`invalid_multipart`, `file_too_large`, `imagekit_upload_failed`, `registry_registration_failed`, etc.), not upstream response bodies or headers.

### 3.2 Identity, ownership, and destination binding

- The authenticated identity comes only from verified `caller.id`; the proxy does not accept caller-supplied owner, seller, folder, destination, or object key from the multipart body.
- For the ImageKit proxy, the folder is constructed server-side as `/campus/public/marketplace/${caller.id}` (`handler.ts:179`) and the filename is server-generated as `marketplace-${randomUuid().toLowerCase()}.${check.image.ext}` (`180`). Client filename/original path are not used in the destination. Registration passes `ownerId: caller.id`, `provider: 'imagekit'`, generated `objectKey`, and server-built canonical URL (`228-239`).
- For `verify_supabase`, the URL path must match pinned Supabase origin + `/storage/v1/object/(public|authenticated)/media/<uuid>/<safe-file>`, and `urlOwnerId !== caller.id` returns `403 forbidden_owner` (`handler.ts:275-305`). `caller.id` is passed to registration as `ownerId` (`366-377`).
- `parse_marketplace_media_ref` in SQL again enforces pinned configured origin/endpoint, owner-prefix shape, canonical reconstruction, and allowed URL/provider combinations (`0123:534-633`); `admin_register_verified_marketplace_asset` re-checks parser/provider/object/owner consistency (`814-824`).

### 3.3 CORS

`buildCorsHeaders` (`mediaSecurity.ts:39-47`) sets `Access-Control-Allow-Origin` from `ALLOWED_ORIGINS` (falling back to `*` if unset), `Access-Control-Allow-Headers: authorization, x-client-info, apikey, content-type`, `Access-Control-Allow-Methods: POST, OPTIONS`, and `Vary: Origin, Authorization`. Preflight returns 200 with CORS headers. `X-Content-Type-Options: nosniff` and no-store/private cache headers are set on JSON responses (`49-66`). The wildcard fallback should be replaced by an explicit production origin allowlist in deployment configuration; it is not an authentication bypass because the endpoint still requires a verified Bearer JWT.

## 4. Review B - Marketplace ImageKit Proxy and `verify_supabase`

### 4.1 ImageKit proxy (`multipart/form-data`)

Flow in `handler.ts:138-260`:

1. Requires `IMAGEKIT_URL_ENDPOINT` normalized to HTTPS `ik.imagekit.io` and `IMAGEKIT_PRIVATE_KEY` (`139-144`); otherwise fails closed with `500 imagekit_not_configured`.
2. Parses `req.formData()` (`146-151`) and requires `audience === 'global'`; missing/other values default to `college` and return `400 imagekit_requires_global_audience` (`153-158`). This matches `assert_listing_payload`'s college-ImageKit rejection (`0123:1351-1360`) and the client's college path (`marketplace.ts:381-428`).
3. Uses the first `file` entry (`160-163`), applies a declared-size fast reject only if `size` is numeric (`164-166`), then reads the stream via `readCappedBytes(..., 5 MiB)` (`168-171`). `readCappedBytes` reads at most `maxBytes + 1`, cancels the reader when exceeded, and returns `tooLarge` (`imageValidation.ts:193-223`).
4. Calls `inspectMarketplaceImageBytes(readRes.bytes, null, 5 MiB)` (`173-177`); rejects bad magic/header with 415 and oversized with 413. See Section 5 for limitations (P7-03).
5. Copies the exact inspected bytes into a new `Blob` (`186-188`) and uploads them server-side to `https://upload.imagekit.io/api/v1/files/upload` using Basic auth with the private key and server-generated `fileName`, `folder`, `useUniqueFileName=false`, `isPrivateFile=false` (`185-205`). The destination is fixed; no client-controlled upstream URL exists, so no SSRF/URL-injection path via request data was found. The configured endpoint is used only to construct the canonical URL, not as a fetch destination (`179-183`).
6. Checks upload HTTP status (`207-209`) and parses ImageKit JSON (`211-226`). It requires `filePath` to exactly equal the generated object key; it validates `size` only when numeric and `fileType` only when string (`218-226`). Missing/mistyped metadata therefore passes (P7-05).
7. Registers through service-role RPC (`228-239`); on success returns `assetId`, canonical URL, MIME, byte size, width, height (`250-259`). On registration failure it attempts a DELETE only when `fileId` is a non-empty string (`240-247`) and then returns `502 registry_registration_failed`. Cleanup is best-effort and no pending-cleanup state exists (P7-05).

MIME spoofing/extension mismatch is rejected by magic-byte inspection (for example an `<svg...>` body declared `image/jpeg` returns 415 before upstream contact), verified by the handler tests and source. Filename traversal/injection is structurally eliminated from the destination because the server ignores the client filename for the ImageKit key. Multiple files/duplicate fields are not rejected; `form.get('file')` uses the first entry and extra parts/fields are ignored after full parsing (P7-04). Upstream error handling returns generic 502 codes; no private key or upstream body is reflected.

### 4.2 `verify_supabase` JSON flow

Flow in `handler.ts:265-391`:

- Authenticated POST only; parses JSON with `parseJsonBody` (`265`), requires `action === 'verify_supabase'` (`270-273`).
- `mediaUrl` must be a non-empty <=512-char string free of `?`, `#`, `@`, `%`, backslash, `..`, restricted path text, and whitespace (`30-42`, `275-278`). It must parse as a URL with origin exactly equal to the configured Supabase origin (`280-289`) and match the allowed media-object path regex (`291-294`). The filename must match the safe image filename pattern and not contain `..` (`18`, `297-299`). Owner must equal `caller.id` (`300-302`).
- Checks `post_media_gate` for the object key with the service role and rejects any match with `409 post_media_conflict` before downloading (`307-328`). A non-OK response or malformed array fails closed with `502 gate_check_failed`.
- Downloads the object bytes from Storage using the service-role key (`330-340`); 404/400 -> `404 object_not_found`, other failures -> `502`. Applies a numeric `Content-Length` fast reject if present (`348-352`), then `readCappedBytes` at 5 MiB (`354-357`), and inspects bytes with the expected extension (`359-364`).
- Registers the asset with `provider: 'supabase'`, `verificationMethod: 'edge_storage_inspect'`, `verifiedMime` and `verifiedBytes` derived from inspected bytes, and server-derived canonical URL (`304-305`, `366-377`). Registration failure returns `502 registry_registration_failed` (`378-380`).

Confirmed properties:

- Unauthenticated calls are rejected before parsing (401).
- Another user's object, malformed/foreign origin, restricted path, unsafe filename, post-gated object, non-image bytes, extension mismatch, and >5 MiB bytes are rejected by handler logic.
- The handler does not supply a caller-chosen owner: `p_owner_id` is always `caller.id`, and SQL re-parses the canonical URL and checks `v_ref.owner_id = p_owner_id`.
- Any pre-existing own valid image object in `media/<uid>/...` that is not in `post_media_gate` can be registered, even if it is an old upload or used as club/event media (`can_view_media_object` club/event branches at `0123:1591-1625` reference the same `media` bucket paths). This is P7-02 (P3): it is an integrity/lifecycle/perimeter gap, not a cross-user read.
- No fresh-upload intent, nonce, or object-purpose marker exists in the Edge handler or `admin_register_verified_marketplace_asset`.
- Upstream fetch calls in both modes have no `AbortSignal`/timeout (`handler.ts:80-100`, `198-205`, `242-245`, `308-340`), contributing to P7-04/P7-05 resource/cleanup concerns.
- The checks are only header-based (P7-03) and allow pre-existing own objects (P7-02).

### 4.3 Client route and fail-closed behavior

`src/lib/marketplace.ts:348-456` (`uploadListingImage`):

- Verifies the authenticated user via `auth.getUser()`, requires a UUID and match to the supplied `userId` (`356-363`); requires a session access token (`365-369`); validates the file locally (`377-378`).
- For hybrid-enabled + `audience === 'global'`, prepares/compresses the image and POSTs multipart `file` + `audience=global` to `marketplace-media-verify` (`386-402`).
- For `college` or legacy mode, uploads to Supabase Storage (`uploadImageMedia(..., { purpose: 'marketplace', audience: 'public', hybridEnabled: false })`) and calls `verify_supabase` with the pre-verified canonical URL (`403-427`).
- After the Edge response, requires HTTP OK, `ok === true`, a UUID `assetId`, and a string `canonicalUrl`; otherwise throws (`430-447`). It re-validates the canonical URL owner/audience locally before returning (`449-455`). No registration bypass or fallback to unverified URLs was found.

`get-imagekit-auth/handler.ts:86-99` rejects direct `purpose: 'marketplace'` requests with `400 marketplace_requires_verified_upload` before issuing any ImageKit upload token; local direct-hybrid Marketplace uploads are blocked in `mediaUploadService.ts` (per the focused source/test inspection), preventing the old direct-ImageKit Marketplace path.

## 5. Review C - `imageValidation.ts` Assessment

`supabase/functions/_shared/imageValidation.ts` is a bounded magic-byte/header validator, not a raster decoder. Independent probes confirmed the following behavior (all in memory, no files written):

| Probe | Result |
|---|---|
| 32-byte PNG with signature + `IHDR` length/type + 1x1 dimensions only | accepted (`ok: true`, `image/png`, width/height 1, byteLength 32) |
| Same PNG header + trailing `<svg onload="alert(1)">` | accepted as `image/png` |
| PNG with deliberately corrupted IHDR CRC | accepted |
| 10-byte `GIF89a` header with 1x1 logical screen and no blocks | accepted as `image/gif` |
| GIF header + trailing `<html><script>alert(1)</script>` | accepted as `image/gif` |
| 30-byte WebP `VP8X` header | accepted as `image/webp` |
| 21-byte JPEG with SOI + SOF0 dimensions and no SOS/EOI | accepted as `image/jpeg` |
| JPEG header + trailing `<script>alert(1)</script>` | accepted as `image/jpeg` |
| PNG width `0xffffffff` | rejected (`invalid_image_content`) |

Format-specific inspection:

- **PNG (`86-100`):** checks 8-byte signature, `IHDR` length 13 and type, and 32-bit big-endian width/height in `1..16384`. Does not validate IHDR CRC, subsequent chunk lengths/types/CRCs, `IDAT`, `IEND`, or trailing data.
- **GIF (`102-112`):** checks 6-byte `GIF87a`/`GIF89a` signature and 16-bit little-endian logical-screen width/height in `1..16384`. Does not parse color tables, blocks, image descriptors, frame count, LZW data, or trailer.
- **WebP (`114-145`):** checks `RIFF`/`WEBP`, minimum RIFF size 12, first chunk (`VP8X`/`VP8L`/`VP8 `), dimensions, and selected signature bytes for lossy VP8. Does not check that RIFF declared length matches the buffer, that required chunks are complete/present, or that trailing bytes are valid.
- **JPEG (`147-187`):** walks markers until a start-of-frame (SOF) marker and returns dimensions. Stops on SOS (`0xda`) without requiring entropy-coded data, EOI, or trailing-data validation; malformed marker segments can still pass if a SOF is reached before truncation.
- **Leading markup sniff (`69-84`):** skips optional BOM and whitespace up to byte 512, then checks only the first 64 bytes for `<svg`, `<?xml`, `<!doctype`, `<html`, `<script`. It does not catch markup appended after an image header, embedded payloads, or other polyglot encodings.
- **Dimension/overflow bounds:** `MAX_IMAGE_DIMENSION = 16384` and per-format width/height checks reject zero, oversized single-axis, and tested 32-bit overflow values; 16384x16384 headers remain permissible (268,435,456 pixels), with no total pixel budget or decompression-bomb/frame-complexity limit.
- **Reader:** `readCappedBytes` (`193-223`) correctly avoids unbounded buffering *after* the stream is available and cancels at `maxBytes + 1`; it does not protect the earlier `req.formData()` / `req.json()` buffering in P7-04.
- **Parser loops:** static inspection of these header parsers found no infinite loop; the parser-DoS concern is the pre-parse buffering (P7-04), not an unbounded loop in `inspectMarketplaceImageBytes`.

**Assessment:** The validator rejects obvious non-images, leading markup, zero/overflow dimensions, and extension/MIME mismatch. It does not provide safe image decoding, complete structural validation, or polyglot/trailing-payload rejection, and it cannot bound downstream decoder resource use. This is P7-03 (P2). Server-side admission should use a real decoder/transcoder with strict byte, dimension, pixel-count, and frame-count limits and re-encoding, or the limitation must be explicitly risk-accepted; the Edge runtime does not currently perform raster decoding.

## 6. Review D - Migration `0123` Analysis

### 6.1 Registry, configuration, and privilege boundaries

Current `0123` (1673 lines) creates/uses:

- `public.marketplace_media_config` (`408-432`): single-row config with constrained `allowed_supabase_origin` (Supabase or localhost if allowed), constrained ImageKit endpoint (`ik.imagekit.io`), `max_image_bytes` between 1024 and 5242880, and localhost flag. RLS enabled; all privileges revoked from `public, anon, authenticated` (`427-428`). Seeded with `NULL` origins (`430-432`), so registration/listing flows fail closed until configured.
- `public.marketplace_media_assets` (`434-464`): owner/provider/object-key/canonical URL/verified MIME/verified bytes/verification method/external file ID/eTag/verified timestamp, unique `(storage_provider, object_key)`, owner-prefix and provider-path shape checks. RLS enabled; all privileges revoked from clients, `SELECT` granted to `authenticated` (`475-483`); select policy allows own rows or `moderation.read` (`485-496`).
- `public.marketplace_media_asset_links` (`465-473`): asset/listing join table with cascade deletes. RLS enabled; client privileges revoked except `SELECT` to `authenticated` (`482-483`); select policy scopes to moderators/listing owners/eligible viewers of active clean listings (`498-532`).
- No direct client `INSERT`/`UPDATE`/`DELETE` grants exist on registry tables; writes occur through definer functions.
- `configure_marketplace_media_origin` enforces `max_image_bytes` 1024..5242880 (`1218-1219`), upserts config, and returns `backfill_marketplace_media_assets()` (`1244`). Execute is revoked from `public, anon, authenticated` and granted only to `service_role` (`1247-1248`).
- `backfill_marketplace_media_assets()` execute is revoked from clients and granted only to `service_role` (`1196-1197`).
- `assert_marketplace_image_owned` execute is revoked from all client roles (`761`); `sync_listing_media_assets` execute is revoked (`957`).
- `admin_register_verified_marketplace_asset` execute is revoked from `public, anon, authenticated` and granted only to `service_role` (`906-907`). The earlier `register_marketplace_media_asset` and `verify_and_upsert_marketplace_asset` functions are dropped (`765-766`).
- `parse_marketplace_media_ref` is revoked from `public, anon` and granted to `authenticated` (`632-633`); it only returns parsed references and fails closed on unconfigured origins.
- `can_view_media_object` is revoked from `public` and granted to `anon, authenticated` (`1670-1671`); its Marketplace branch requires `auth.uid() is not null`.
- `public.authorize_media_access(text, uuid)` is not defined, replaced, or altered in `0123`; the 0119 body remains Marketplace-free. No bucket `public = true` update is present.
- The `SECURITY DEFINER` functions set `search_path = ''` and schema-qualify references; ownership/effective privileges and `storage.objects` visibility still require runtime verification (SV-01/SV-02/SV-05/SV-12).

### 6.2 Registration and ownership checks

`admin_register_verified_marketplace_asset` (`768-907`, service-role only):

- Requires non-null owner, provider in `supabase|imagekit`, verified MIME in the four allowed types, verification method in `edge_proxy_magic_bytes|edge_storage_inspect|backfill_metadata`, and verified bytes in `1..min(config, 5 MiB)` (`790-812`).
- Parses the canonical URL (`814-817`) and requires the parsed provider, object key, and owner to match the supplied parameters (`819-824`), preventing forged provider/key/owner/canonical URL combinations.
- For Supabase, requires a matching `storage.objects` row in bucket `media` under the owner's folder (`826-839`), checks Storage size equality only if metadata size matches `^[0-9]+$` (`841-844`), and rejects objects in `post_media_gate` (`846-852`). It stores `verified_object_etag = nullif(eTag,'')` (`885`). Missing/non-numeric size or missing eTag therefore skips equality/tamper checks (P7-08), and raw bytes are not re-inspected in SQL. The Edge function for new uploads inspects bytes before calling this RPC, but the RPC itself relies on service-role trust and accepts `backfill_metadata` as a method.
- Rejects an existing asset with a different owner (`855-863`); upsert conflict is constrained to matching owner (`888-897`), so a caller/service cannot overwrite another owner's asset row.

`assert_marketplace_image_owned` (`638-759`, revoked from clients, invoked by listing RPCs):

- Parses the URL and rejects invalid/unpinned refs (`665-672`); requires parsed owner equals `p_owner_id` (`674-676`).
- Reads max bytes from config capped at 5 MiB (`678-682`).
- Requires an existing `marketplace_media_assets` row matching provider/object key with matching owner (`684-699`). This is the strict no-auto-upsert path; `sync_listing_media_assets` never inserts into `marketplace_media_assets` (`909-957`).
- Validates stored MIME in allowed set, positive verified bytes, and <= max bytes (`701-706`).
- For Supabase: requires live `storage.objects` row in `media` under owner folder (`708-722`); requires Storage metadata MIME in allowed set (`724-727`); requires numeric positive size <= max bytes and equal to `verified_bytes` (`729-734`); checks eTag mismatch only when both stored and live eTags are non-empty (`736-740`); rejects `post_media_gate` reuse (`742-748`).
- For ImageKit: only requires `verification_method in ('edge_proxy_magic_bytes', 'backfill_metadata')` (`749-751`); there is no live ImageKit existence, size, MIME, or content check. This permits unverified historical backfill rows (P7-01).
- `sync_listing_media_assets` (`909-957`) calls `assert_marketplace_image_owned` for each image, inserts links only for validated asset IDs, and deletes any links not in the new image set (`947-952`). `create_listing` and `update_listing` call `assert_listing_payload` and `sync_listing_media_assets` atomically in the same RPC (`1376-1467`, `1472-1549`), so forged/unregistered assets are rejected and removed links are cleaned up. `create_listing`/`update_listing` grants are limited to `authenticated` (`1469-1470`, `1551-1552`).

### 6.3 Backfill and configuration refresh

`backfill_marketplace_media_assets()` (`963-1194`, service-role only):

- Reads config max bytes capped at 5 MiB and counts visible `storage.objects` in bucket `media` (`978-991`).
- Refreshes existing assets' `canonical_url` from config and refreshes linked listing `images` arrays deterministically (`993-1047`), addressing P6-07 static behavior.
- Infers historical rows: for Supabase, looks up Storage MIME/size/eTag and requires an existing object under the listing owner's folder with allowed MIME and numeric size in range (except eTag may be absent); for ImageKit, infers MIME from filename extension and forces `verified_bytes = 1` (`1049-1114`). Inserts/updates rows with `verification_method = 'backfill_metadata'` (`1116-1142`) and inserts links for matching owners (`1144-1185`).
- Returns JSONB diagnostics `{ assets_refreshed, listings_refreshed, assets_upserted, links_inserted, visible_media_storage_objects }` (`1187-1193`).

The diagnostics are useful, but the trust issue is confirmed: backfill can promote unverified historical Supabase metadata and extension-only ImageKit URLs into attachable trusted rows (P7-01), and a zero `visible_media_storage_objects` when fixtures exist must fail SV-05. Config changes refresh stale canonical URLs statically (P6-07), but staging SV-06/SV-05 remain required.

### 6.4 `can_view_media_object` and listing visibility

`can_view_media_object(text)` (`1559-1668`, replaced with `search_path=''`):

- **Post media branch:** checks `post_media_gate` joined to published `posts`, moderation read, public/audience visibility, community club membership/ban rules (`1567-1590`) — preserves the 0119 behavior.
- **Club logo/cover branch:** matches club logo/cover URLs in the `media` storage route against `p_name`, with moderation/member/archived/hidden rules (`1591-1613`).
- **Event cover branch:** matches event cover URL in the `media` route against `p_name`, with moderation or event visibility (`1614-1625`).
- **Marketplace branch:** requires non-null `auth.uid()`, provider `supabase`, `object_key = p_name`, first key segment equals `owner_id`, allowed verified MIME, positive verified bytes <= 5 MiB, not in `post_media_gate`, and either moderation read, asset owner, or a link to a listing owned by the same owner that is `status='active'`, `moderation_status='clean'`, and either `audience='global'` or a `college` listing whose `college_id` matches the viewer's profile college (`1626-1666`).
- It never reads raw `marketplace_listings.images` and never queries `storage.objects` internally. Revoked/removed listing links (`links` deleted on update) and non-active/non-clean/other-college listings deny access statically. Listing deletion cascades links; asset deletion cascades links; visibility changes are evaluated live from current listing/link/audience state. College-only listings cannot be created with ImageKit in SQL (`1351-1360`) or Edge proxy; global listings may still use public ImageKit (P7-07).
- `authorize_media_access` remains untouched and has no Marketplace branch (P6 F-02 static isolation). `get-media-url` continues to use the existing 0119 authorization path for restricted ImageKit/B2 and does not recognize Marketplace data.

### 6.5 ATS `0121` helper replacements and residual helpers

`0123:37-204` replaces four legacy `0121` helpers with exact existing signatures:

- `can_access_application(p_application_id, p_user default auth.uid())` (`37-78`)
- `can_access_interview(p_interview_id, p_user default auth.uid())` (`80-129`)
- `is_verified_placement_cell_member(p_org_id, p_user default auth.uid())` (`131-159`)
- `can_placement_cell_view_application(p_org_id, p_application_id, p_user default auth.uid())` (`161-195`)

Each begins with `auth.uid() is not null`, `p_user is not null`, and `p_user = auth.uid()`, then performs its role/assignment/placement-cell checks using `auth.uid()` in the query (`47-77`, `90-128`, `141-158`, `172-194`). Passing another user's UUID now returns `false` instead of disclosing that user's access. Grants to `authenticated` remained (`197-204`).

Policies in `0123:315-398` recreate ATS SELECT policies using `auth.uid()` calls (`322-323`, `343-344`, `353-356`, `376-377`, `386-387`) and the new `can_view_career_resume_object` (`260-299`) checks `auth.uid()` for resume owner or authorized application/interview/placement-cell access; the `career_resumes_select_authorized` policy on `storage.objects` uses that helper (`390-398`). Static call-chain inspection of `0121`/`0122` shows existing internal callers pass `auth.uid()` or omit the defaulted parameter, so the binding should preserve legitimate staff/placement-cell/reviewer/interviewer flows. No alternate helper path accepting an arbitrary user for these four functions was found; live role/RLS behavior remains SV-12.

**Residual P6-05-class issue:** `0120_campus_careers_system.sql:47-104` still defines and grants to `authenticated`:

- `can_manage_org_careers(p_org_id uuid, p_user uuid default auth.uid())`
- `can_review_org_applications(p_org_id uuid, p_user uuid default auth.uid())`

Both are `SECURITY DEFINER`, `STABLE`, `search_path=''`, and query organization membership for the caller-supplied `p_user` without binding `p_user = auth.uid()`. They remain directly callable through PostgREST RPC with an arbitrary user UUID, preserving a cross-user organization-role boolean oracle (P7-06). `QA002_PASS7_SECURITY_HARDENING.md:69` acknowledges these were not modified; `0123` neither replaces nor revokes them. Existing call sites in `0120`, `0121`, and `0122` pass `auth.uid()`, so binding these two functions would preserve internal behavior. This is a P3 metadata/authorization oracle, not an application/resume row disclosure, but it is a confirmed incomplete remediation of the P6-05 class.

### 6.6 `admin_register_verified_marketplace_asset` executable permissions and overloads

- The function is revoked from `public, anon, authenticated` and granted only to `service_role` (`0123:906-907`). No other overload of this signature exists in migrations; older registration/upsert functions are dropped (`765-766`). Static PostgREST/DB permission checks remain SV-10.
- `parse_marketplace_media_ref`, `sync_listing_media_assets`, `assert_marketplace_image_owned`, `backfill_marketplace_media_assets`, and `configure_marketplace_media_origin` have deliberate grants/revokes as described above. Regression tests inspect these string contracts but do not execute PostgreSQL grants.

## 7. Pass 6 Finding Disposition

| Pass 6 ID | Severity | Pass 7 disposition |
|---|---|---|
| P6-01 | P2 | **Partially addressed; staging condition remains.** JSONB backfill diagnostics added (`0123:1187-1193`) and tested statically; `SECURITY DEFINER` owner, `rolbypassrls`, `storage.objects` visibility, non-recursive ATS/Storage policies still require SV-01..SV-05/SV-12. |
| P6-02 | P2 | **Substantially improved for new proxy uploads; residual P7-01/P7-05.** Direct `purpose:'marketplace'` rejected (`get-imagekit-auth/handler.ts:94-96`), direct hybrid Marketplace client route blocked, server proxy inspects/uploads/registers exact bytes. Legacy ImageKit backfill and optional upstream metadata/cleanup remain conditions. |
| P6-03 | P3 | **Partially resolved.** New Supabase/ImageKit paths inspect bytes, but validation is header/magic-byte only (P7-03), `verify_supabase` allows existing own objects (P7-02), backfill trusts metadata (P7-01), and eTag/size checks fail open on missing metadata (P7-08). |
| P6-04 | P3 | **Resolved statically.** Old registration/upsert RPCs dropped (`0123:765-766`); `sync_listing_media_assets` only selects existing assets and links (`929-944`); `assert_marketplace_image_owned` requires an existing row (`684-705`). Staging SV-10. |
| P6-05 | P3 | **Partially resolved.** Four `0121` helpers are bound to `p_user = auth.uid()` (`0123:37-204`); `can_manage_org_careers` and `can_review_org_applications` from `0120` remain unhardened (P7-06). |
| P6-06 | P3 | **Resolved statically.** `max_image_bytes` constrained/validated to `1024..5242880` (`0123:422, 1218-1219`); config and backfill functions are service-role-only (`1196-1197, 1247-1248`). Staging SV-04. |
| P6-07 | P3 | **Resolved statically.** Backfill refreshes asset `canonical_url` (`993-1011`) and linked listing images (`1013-1047`) and returns diagnostics; staging SV-06 remains, and backfill trust is P7-01. |
| P6-08 | P3 | **Resolved statically for `college`.** SQL rejects ImageKit for college listings (`1351-1360`); Edge rejects non-global proxy audience (`handler.ts:153-158`); client forces Supabase for college (`marketplace.ts:381-405`); backfill limits ImageKit to global (`1094, 1155`). Residual global public ImageKit URLs are P7-07. |
| P6-09 | P3 | **Improved, but staging still required.** Added executable binary/handler tests and session-clear concurrency test; tests still mock fetch/DB and do not prove live PostgreSQL/RLS/Storage/ImageKit. Local totals pass; SV-01..SV-13 remain. |

## 8. Regression Assessment

The focused and full local suites pass (Section 2), including tests covering post-QA remediation contracts, Marketplace media handlers, Phase 2 media functions, Phase 3 hybrid media, and Pass 5 careers/ATS role matrices. Static inspection additionally covered:

- **Post/reel/avatar/event/ad uploads:** `0123` does not alter the existing bucket policies or upload paths outside Marketplace and ATS recursion fixes; `authorize_media_access` was not modified; `can_view_media_object` retains post-gate, club, and event branches with the same audience/membership/moderation rules. No static regression was identified beyond the pre-existing flows; live coverage remains in staging regression and SV-11.
- **Marketplace upload/edit:** global hybrid uses the verified proxy; college/legacy upload uses private Supabase Storage + `verify_supabase`; create/update reject unregistered/foreign assets and ImageKit-for-college; links are created/removed with the images array. The P7-01/P7-02/P7-03/P7-04/P7-05/P7-07/P7-08 caveats apply.
- **Public vs college-only visibility:** `can_view_media_object` gates Supabase Marketplace objects through the registry and active/clean/audience/college link state; no raw `marketplace_listings.images` trust; global remains authenticated-only in DB policy, though ImageKit global files are public CDN URLs (P7-07).
- **ATS/resume access:** four `0121` helpers now bind `p_user` to `auth.uid()`; policies use `auth.uid()` and resume visibility uses `can_view_career_resume_object`. Legitimate role paths are retained statically; two `0120` helpers remain callable with arbitrary `p_user` (P7-06). Live role/RLS checks are SV-12.
- **`authorize_media_access`:** unchanged and remains Marketplace-free; `get-media-url` cannot authorize Marketplace restricted/private objects through that path; staging SV-11.
- **Signed-media cooldown/concurrency:** session-clear/concurrency test exists and focused phase3 tests pass; local logic does not prove live timing or browser cache behavior; SV-13 remains.
- **Onboarding/feed/chat/organization:** no Pass 7 migration/Edge changes were identified that rewrite these product flows beyond the ATS/Careers helper and storage policy changes; full local suite passes. Live multi-account checks remain staging requirements.

## 9. Isolated Staging Verification Register

These gates are **OPEN / NOT EXECUTED** by this review. They must run only against an explicitly isolated staging Supabase project, never production (`ggjdhqokzdidmucvxrgz`), with staging-isolation guard checks first. Do not treat local tests as live PostgreSQL/Storage/ImageKit proof.

| Gate | Subject | Required pass criteria | Status |
|---|---|---|---|
| **SV-01** | Role & owner inspection | After `0123`, inspect `pg_proc.proowner`, `pg_class.relowner`, `pg_roles.rolsuper`, `rolbypassrls`, and `proconfig` (`search_path=''`) for `storage.objects`, registry tables, `can_view_media_object`, `can_view_career_resume_object`, `assert_marketplace_image_owned`, `admin_register_verified_marketplace_asset`, `sync_listing_media_assets`, `backfill_marketplace_media_assets`, `configure_marketplace_media_origin`, and all ATS helpers. Intended privileged owner exists; no client role owns/bypasses RLS. | **OPEN** |
| **SV-02** | Idempotent migration apply | Apply `0123` after `0122` on disposable staging DB: single `marketplace_media_config` row `id=1` with NULL default origins, zero duplicate function overloads, zero errors. | **OPEN** |
| **SV-03** | Fail-closed before configuration | With origins NULL, authenticated `create_listing`, `admin_register_verified_marketplace_asset`, and `parse_marketplace_media_ref` fail closed. | **OPEN** |
| **SV-04** | Configuration cap & permissions | `anon`/`authenticated` cannot select `marketplace_media_config` or execute `configure_marketplace_media_origin`; `service_role` value `10485760` rejected; valid staging origins `<= 5242880` accepted. | **OPEN** |
| **SV-05** | Backfill visibility & eligibility | Seed owner/cross-owner/post-gated/global-or-college ImageKit/malformed/>5MiB fixtures, run `configure_marketplace_media_origin`; returned JSONB `visible_media_storage_objects` MUST be non-zero when fixtures exist (`0` indicates visibility failure), and ONLY valid eligible assets/links are inserted. Note: current code's eligibility logic is still subject to P7-01 for legacy assets. | **OPEN** |
| **SV-06** | Canonical URL refresh | Rotate staging `allowed_supabase_origin`/`allowed_imagekit_endpoint`, rerun config; existing asset and linked listing URLs refresh deterministically. | **OPEN** |
| **SV-07** | Storage & Marketplace read matrix | Owner draft/active allow; same-college active/clean/college allow; other-college deny; any authenticated viewer global active/clean allow; anon deny; deleted object/removed link/post-gated object deny; zero `42P17` errors. | **OPEN** |
| **SV-08** | Supabase verify & tampering | Valid JPEG `<=5 MiB` -> 200, `verification_method='edge_storage_inspect'`, stored `verified_object_etag`; direct SVG/HTML disguised as JPEG -> 415 before DB write; >5 MiB -> 413; overwrite verified object with eTag/size change -> subsequent create/update rejects until re-verified. Also assert live Storage metadata eTag/size are present and test missing/malformed metadata/P7-08 behavior. | **OPEN** |
| **SV-09** | ImageKit proxy enforcement & college privacy | `get-imagekit-auth` `purpose:'marketplace'` -> 400; multipart `audience:'college'` -> 400; spoofed SVG or >5 MiB -> 415/413 with no upstream upload; real PNG global -> 200, ImageKit object exists under `/campus/public/marketplace/<uid>/...`, asset row exists; `IMAGEKIT_PRIVATE_KEY` never in responses/client bundle. Extend with P7-05 malformed 200 metadata and failed rollback probes, and P7-04 oversized/many-part load probes. | **OPEN** |
| **SV-10** | No auto-upsert & client isolation | Direct PostgREST `rpc/admin_register_verified_marketplace_asset` as `authenticated` -> permission denied; direct `create_listing` with unregistered own Supabase/ImageKit URL -> rejected; college + ImageKit URL -> rejected. | **OPEN** |
| **SV-11** | Cross-user signing isolation | Live `authorize_media_access` matches 0119 with zero Marketplace references; `get-media-url` with another user's restricted ImageKit post/thumb and private B2 video -> 404, legitimate visible post media -> 200. | **OPEN** |
| **SV-12** | ATS RLS & legacy oracle verification | Full ATS/resume query matrix across applicant, recruiter, reviewer, interviewer, placement cell, unrelated student, and anon on applications, interviews, assessments, feedback, messages, and `career-resumes` bucket -> zero `42P17`; withdrawn resumes denied to org staff; direct `rpc/can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application` with User A JWT and User B `p_user` -> all false. **Extend to `can_manage_org_careers` and `can_review_org_applications` (P7-06): must return false/no cross-user oracle after remediation or be explicitly risk-accepted.** | **OPEN** |
| **SV-13** | Browser two-account switching | Trigger signed-media loads as User A, sign out/switch to User B mid-flight; verify zero stale User A signed URLs persist in memory or browser/native caches. | **OPEN** |

**Additional isolated staging probes required by Pass 7 findings (not an execution of them by this review):**

- **P7-01:** Seed legacy listing URLs with nonexistent/non-image/oversized ImageKit and spoofed-metadata Supabase objects; run backfill; verify no unverified asset becomes attachable/servable, or explicitly record accepted risk.
- **P7-02:** Confirm whether reuse of an old/non-gated own `media` object (including a club/event image) is intentionally accepted; if not, add fresh-upload intent or exclusion and test rejection.
- **P7-03:** Test truncated header-only and trailing-polyglot PNG/GIF/WebP/JPEG fixtures through the real Edge runtime and downstream viewer; verify rejection or documented mitigation.
- **P7-04:** Send oversized/chunked/many-part multipart and oversized JSON requests from an authenticated account; measure Edge memory/CPU/limits and verify bounded rejection/timeouts; test distributed rate limiting.
- **P7-05:** Mock/live ImageKit responses missing/mistyped `size`/`fileType`/`fileId` and failed rollback; verify fail-closed registration and orphan cleanup.
- **P7-07:** Make an explicit product decision that global ImageKit URLs are public; verify college listings remain private and `global` authenticated RLS is not relied on to protect ImageKit CDN bytes.
- **P7-08:** Inspect live Storage `metadata.eTag`/`size` and overwrite behavior; verify fail-closed checks when metadata is missing.

## 10. Reviewer Attestation

- I read the five required Pass 6/Pass 7 documents completely and independently inspected the current Pass 7 implementation, SQL, client routes, and relevant tests.
- I independently ran the six focused suites, the full local test suite, TypeScript build check, production build, `git diff --check`, and read-only in-memory image-validator probes; the reported 52/52 focused and 338/338 full totals match my observed results.
- I did not execute SQL or migrations, did not contact any remote Supabase/Storage/ImageKit/B2/staging/production endpoint (including via localhost), did not deploy, commit, run payments, clean up, or perform destructive operations.
- I did not modify application source, SQL, migrations, tests, configuration, or existing documentation. Only `docs/POST_PASS7_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md` were created.
- No P0/P1 cross-user private-media authorization bypass was confirmed; unconditional release is withheld pending resolution or explicit risk acceptance of P7-01 through P7-08 and successful completion of the isolated staging gates above.

**Final independent verdict: PASS WITH CONDITIONS.**
