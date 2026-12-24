# Post-QA Remediation Pass 7 - Independent Security Findings

**Date:** 2026-12-24  
**Related review:** `docs/POST_PASS7_INDEPENDENT_SECURITY_REVIEW.md`  
**Overall verdict:** **PASS WITH CONDITIONS**  
**Review boundary:** Static inspection and local, non-database tests only. No SQL or migration was executed; no Supabase/Storage/ImageKit/B2/staging/production endpoint was contacted; no deployment, payment, destructive action, or repository cleanup was performed. No application source, SQL, tests, configuration, or existing documentation was modified by this review. Only this findings file and the companion Pass 7 review file were created.

No confirmed P0/P1 cross-user private-media authorization bypass was found in the Pass 7 code. The Pass 6 static controls remain present, and Pass 7 adds substantial server-side verification for new Marketplace uploads. However, several confirmation defects and staging-only gates remain; unconditional release approval is **not** granted.

## 1. Findings Summary

| ID | Severity | Classification | Finding |
|---|---|---|---|
| **P7-01** | **P2** | Confirmed backfill trust defect | Historical backfill still authorizes assets that were never verified: ImageKit assets receive `backfill_metadata` with MIME inferred from the file extension and `verified_bytes = 1`; Supabase assets trust uploader-declared Storage metadata. `assert_marketplace_image_owned` then accepts `backfill_metadata` ImageKit assets with no live existence/content/size check. |
| **P7-02** | **P3** | Confirmed provenance/perimeter gap | `verify_supabase` accepts any pre-existing, own `media/<uid>/<file>` object that is not in `post_media_gate`; there is no fresh-upload intent/token or exclusion of objects used as club/event media or old uploads. It does verify owner, raw bytes, extension, size, and gate status, so this is not a cross-user bypass. |
| **P7-03** | **P2** | Confirmed content-validation limitation | `imageValidation.ts` performs magic-byte/header inspection, not safe decoding. Header-only or truncated PNG/JPEG/GIF/WebP files, corrupt PNG chunks/CRCs, and files with appended `<svg>`/`<script>` markup are accepted. Dimensions are bounded per axis, but there is no pixel-budget/decompression-bomb or GIF frame-complexity validation. |
| **P7-04** | **P2** | Confirmed resource-exhaustion defect | `marketplace-media-verify` awaits unconstrained `req.formData()` (and `req.json()`) before enforcing the 5 MiB/file/per-part checks. There is no request-body/part-count/field-count cap or pre-parse `Content-Length` enforcement. The rate limiter is in-memory per isolate. An authenticated caller can force expensive parsing of oversized, chunked, multi-file, or multi-field requests before the intended cap rejects them. |
| **P7-05** | **P3** | Confirmed upstream-validation/cleanup weakness | ImageKit response validation treats `size`, `fileType`, and `fileId` as optional or type-conditional. A 200 response with a matching `filePath` but missing/mistyped metadata passes registration; rollback only runs when `fileId` is a non-empty string. Upstream fetches have no explicit timeout, and failed rollback leaves public orphan files. |
| **P7-06** | **P3** | Confirmed residual hardening defect (P6-05 incomplete) | `0123` hardens only the four `0121` ATS helpers. `0120_campus_careers_system.sql` still defines `can_manage_org_careers(p_org_id, p_user)` and `can_review_org_applications(p_org_id, p_user)` as `SECURITY DEFINER` functions executable by `authenticated` with caller-supplied `p_user`, preserving a cross-user organization-role boolean oracle. |
| **P7-07** | **P3** | Residual design/privacy limitation | The college-audience ImageKit exposure is fixed, but `global` listings can still use public ImageKit CDN files (`isPrivateFile=false`, `/campus/public/marketplace/...`). Once the URL is known, CDN bytes are not gated by listing RLS/signed URLs. This is acceptable only if "global" explicitly means publicly fetchable image URLs. |
| **P7-08** | **P3** | Confirmed fail-open metadata check / staging-dependent integrity gap | Post-verification tamper detection skips the eTag comparison when either registry `verified_object_etag` or live `metadata.eTag` is missing/empty, and registration skips the Storage size equality check when metadata size is absent/non-numeric. If Supabase Storage metadata lacks these fields, an overwrite can go undetected. Live Storage metadata behavior requires SV-08. |

**Conditions:** No unconditional production approval. Resolve or explicitly risk-accept P7-01 through P7-08; satisfy the isolated staging gates in the companion review; and prove `SECURITY DEFINER` ownership/RLS behavior, live Storage/ImageKit behavior, and the real ATS role matrix before release. P7-01, P7-03, and P7-04 are release-blocking P2 conditions.

## 2. Finding Details

### P7-01 - Backfill still marks unverified legacy assets as trusted

- **ID / Severity:** P7-01 / **P2**
- **Classification:** Confirmed code/design defect against the Pass 7 requirement that backfill must not silently authorize unverified assets.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `backfill_marketplace_media_assets()`: `963-1194`.
    - Supabase historical inference from Storage metadata: `1057-1065`, `1072-1077`, checks at `1097-1107`, and second link-insert branch at `1158-1168`.
    - ImageKit historical inference: MIME inferred from extension at `1066-1069`, byte count forced to `1` at `1078`, eTag `null` at `1087`, inserted with `verification_method = 'backfill_metadata'` at `1123-1137`.
    - ImageKit attachment acceptance: `assert_marketplace_image_owned` at `749-751` permits `verification_method in ('edge_proxy_magic_bytes', 'backfill_metadata')` for ImageKit with no Storage or ImageKit existence/content/size lookup.
    - Supabase attachment checks rely on Storage metadata at `708-748`; no raw bytes are inspected.
    - Automatic invocation: `configure_marketplace_media_origin()` calls `backfill_marketplace_media_assets()` at `1244`.
- **Description:** Pass 7 adds server-side raw-byte verification for new uploads but keeps a legacy backfill path that trusts pre-existing data. For a shape-valid ImageKit URL, backfill infers MIME from `.jpg`/`.png`/etc. and assigns `verified_bytes = 1` without contacting ImageKit or reading bytes. The resulting row is then accepted by `assert_marketplace_image_owned` for attachment because `backfill_metadata` is allowed for ImageKit. Historical Supabase objects are similarly authorized from uploader-controlled `storage.objects.metadata` (`mimetype` and `size`) without raw-byte inspection. If the backfill runs in a definer context with no Storage visibility, it instead silently inserts zero rows (the staging `P6-01` condition), but when it can see rows it silently promotes unverified legacy data.
- **Reproduction (isolated staging):**
  1. On a disposable clone with a pre-existing legacy listing whose `images` contains a shape-valid own ImageKit URL such as `https://<configured-ik-endpoint>/campus/public/marketplace/<owner-uuid>/legacy.jpg`, ensure no verified `marketplace_media_assets` row exists. The referenced object may be nonexistent, oversized, or non-image; backfill does not check.
  2. Run `select public.configure_marketplace_media_origin('<staging-supabase-origin>', '<staging-ik-endpoint>');` (or call `backfill_marketplace_media_assets()`).
  3. Inspect `marketplace_media_assets`: the backfill creates a row with `verification_method = 'backfill_metadata'`, inferred `verified_mime = 'image/jpeg'`, and `verified_bytes = 1`.
  4. Inspect `marketplace_media_asset_links`; the link is inserted if the listing owner matches. Use `create_listing`/`update_listing` or `assert_marketplace_image_owned(owner, url)`; the ImageKit row is accepted at `0123:749-751` without existence, size, or content verification.
  5. Repeat with a legacy Supabase URL whose Storage metadata claims `image/jpeg` and a small size while the bytes are non-image; no byte inspection occurs and `backfill_metadata` is inserted.
- **Evidence:** Static inspection of `0123:1049-1185` and `638-759`; the Pass 7 static tests check only the presence of backfill diagnostics/refresh logic (`src/lib/postQaRemediation.test.ts:434-438`), not that historical assets are rejected or re-inspected. No SQL was executed by this review.
- **Impact:** Legacy/unverified assets from the earlier Marketplace flow become trusted registry entries. This preserves the original P6-02/P6-03 content-verification gap for existing listings, permits broken/nonexistent ImageKit URLs or uploader-spoofed Supabase content to be served as marketplace images, and undermines the stated "backfill cannot silently authorize unverified assets" invariant. It does not create a cross-user attachment path by itself.
- **Recommended remediation:** Make backfill verify each object through the same server-side inspection path before inserting a trusted row, or insert a clearly non-attachable "unverified/legacy" state that `assert_marketplace_image_owned` rejects. Do not accept `backfill_metadata` for attachment. For ImageKit, require a server-side object metadata/existence/content check (or require the owner to re-upload); for Supabase, download and inspect bytes with the capped validator/decoder. If legacy metadata-only backfill must be retained, gate it behind an explicit admin decision and ensure `can_view_media_object` and listing attachment exclude unverified rows.

### P7-02 - `verify_supabase` registers any existing own `media` object that is not post-gated

- **ID / Severity:** P7-02 / **P3**
- **Classification:** Confirmed provenance/perimeter limitation against the "arbitrary existing Storage objects" requirement; not a cross-user bypass.
- **Exact locations:**
  - `supabase/functions/marketplace-media-verify/handler.ts`
    - `verify_supabase` URL/origin/owner checks: `265-305`.
    - `post_media_gate` lookup: `307-328`.
    - Storage download and capped read: `330-357`.
    - Byte/extension inspection and registration: `359-377`.
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `admin_register_verified_marketplace_asset`: `768-907`; it accepts the Edge-supplied owner/provider/key/canonical URL, checks parser/owner match and Storage metadata, and has no proof that the object was uploaded for Marketplace.
    - Existing non-post media contexts in `can_view_media_object`: club logos/covers (`1591-1613`) and event covers (`1614-1625`) can refer to the same private `media` bucket paths.
- **Description:** `verify_supabase` correctly rejects a URL whose owner folder is not the authenticated caller, rejects `post_media_gate` reuse, downloads the stored object with the service role, caps the stream at 5 MiB, rejects non-image magic bytes/extension mismatch, and registers an `edge_storage_inspect` asset. It does **not** require that the object was freshly uploaded for Marketplace, nor reject objects referenced by club/event media, nor require an upload-intent token. Any pre-existing valid image in the caller's own `media/<uid>/` folder that is not present in `post_media_gate` can be registered and attached to a listing.
- **Reproduction (isolated staging):**
  1. As an authenticated user, upload or reuse an existing valid PNG at `media/<uid>/old-event-cover.png` (for example an existing event cover or an orphan upload). Ensure no `post_media_gate` row exists for that name.
  2. Call the `marketplace-media-verify` Edge Function with `{ "action": "verify_supabase", "mediaUrl": "<pinned-supabase-origin>/storage/v1/object/public/media/<uid>/old-event-cover.png" }` and the caller's JWT/apikey.
  3. The handler validates owner, fetches the bytes, inspects the header, and calls `admin_register_verified_marketplace_asset`; a `marketplace_media_assets` row becomes trusted.
  4. Call `create_listing`/`update_listing` with the canonical URL; `assert_marketplace_image_owned` sees the existing asset row and accepts it.
- **Evidence:** Static inspection of `handler.ts:275-391`; the only pre-existing-object rejection is `post_media_gate` at `307-328`. The Pass 7 tests cover cross-user URLs, a gate conflict, spoofed bytes, and a valid stored PNG (`supabase/tests/phase7_marketplace_media_security.test.ts:252-294`), but not reuse of an old non-gated object.
- **Impact:** A user can convert an old/orphan upload or an image used elsewhere (club/event media) into a Marketplace-verified asset without going through a fresh Marketplace upload flow. Owner, raw content, extension, byte-size, and cross-user constraints still hold; this is an integrity/lifecycle and provenance gap, not a new cross-user read.
- **Recommended remediation:** Issue a short-lived, single-use upload intent (bound to user, provider, path/destination, and purpose) that `verify_supabase` consumes, or require uploads to pass through a server-controlled upload proxy. At minimum reject objects referenced in other media contexts and maintain explicit object-purpose state. If reuse of own existing images is intentional, document it and add tests for orphan/club/event reuse rather than requiring freshness.

### P7-03 - Image validation is header/magic-byte sniffing, not safe image decoding

- **ID / Severity:** P7-03 / **P2**
- **Classification:** Confirmed content-validation limitation (partial P6-03 remediation).
- **Exact locations:**
  - `supabase/functions/_shared/imageValidation.ts`
    - Constants/max dimension `16384`: `1-10`.
    - Leading markup sniff (BOM/whitespace then first 64 bytes only): `69-84`.
    - PNG parser checks only signature, `IHDR` length/type, width/height: `86-100`; it does not check IHDR CRC, other chunk lengths/types, `IDAT`, or `IEND`.
    - GIF parser reads only the 6-byte signature and 16-bit logical-screen dimensions: `102-112`; it does not parse blocks, frames, delays, or trailer.
    - WebP parser checks initial RIFF/WEBP/chunk headers and selected VP8 fields: `114-145`; it does not validate the declared RIFF length or require complete image chunks.
    - JPEG parser walks markers until the first SOF and returns dimensions: `147-187`; it never requires SOS, entropy-coded scan data, or EOI and stops at `0xda` (`182-183`), ignoring trailing bytes.
    - Top-level inspection: `225-274`; it checks only non-empty, max bytes, leading markup, one header parser, and extension/MIME parity.
  - `supabase/functions/marketplace-media-verify/handler.ts:173-177` (ImageKit proxy) and `359-364` (Supabase verification) rely on this function as the content gate.
- **Description:** The Pass 7 byte validation rejects obvious spoofing (`<svg`, `<?xml`, PDF, zero dimensions, extension mismatch) and bounds per-axis dimensions, but it does not decode rasters, validate complete file structure, or reject trailing/polyglot payloads. A file consisting only of an image header passes as a valid image. Because trailing bytes after the header are never examined, arbitrary markup/scripts can be appended after a valid magic prefix and survive the "SVG/HTML/XML rejected" control. Decompression-bomb and frame-complexity checks are absent; the server does not allocate a raster (so no server-side image decode memory bomb), but downstream browsers/viewers may attempt to decode a 16384x16384 or otherwise high-complexity image, and GIF frame counts are not parsed.
- **Reproduction / observed evidence (read-only local probe against `inspectMarketplaceImageBytes`):**
  1. A 32-byte PNG containing only the 8-byte signature + `IHDR` length/type + 1x1 dimensions returned `{ ok: true, image: { mime: 'image/png', ext: 'png', width: 1, height: 1, byteLength: 32 } }`.
  2. The same header plus trailing bytes `<svg onload="alert(1)">` (55 bytes) returned `ok: true` with MIME `image/png`.
  3. A PNG with a deliberately corrupted IHDR CRC byte (undefined CRC) returned `ok: true`.
  4. A 10-byte `GIF89a` header with 1x1 logical screen and no image blocks returned `ok: true`; appending `<html><script>alert(1)</script>` (41 bytes) also returned `ok: true`.
  5. A 30-byte WebP `VP8X` header returned `ok: true`.
  6. A 21-byte JPEG containing SOI + SOF0 dimensions and no SOS/EOI returned `ok: true`; appending `<script>alert(1)</script>` also returned `ok: true`.
  7. A PNG width set to `0xffffffff` was rejected (`invalid_image_content`), confirming the dimension bound/overflow check works for that axis; `MAX_IMAGE_DIMENSION` still permits 16384-by-16384 (268,435,456 pixels) headers.
  8. Static review of parser loops found bounded iteration over the supplied empty-body/no-SOS structures; no infinite loop was found in these header parsers. The main parser-DoS exposure is the pre-parse buffering in P7-04, not an unbounded loop inside `inspectMarketplaceImageBytes`.
- **Evidence:** Source inspection and the local Node/tsx probe above; existing Pass 7 tests only assert header-based acceptance/rejection and do not cover truncated final files or trailing payloads after headers (`supabase/tests/phase7_marketplace_media_security.test.ts:1-120` and `194-294`).
- **Impact:** Server-side admission is weaker than claimed: malformed/truncated images and polyglot files with arbitrary trailing data are accepted under image MIME types and can be stored in private Storage or uploaded to public ImageKit. High-dimension/high-frame/complex payloads can impose client decoding/resource costs. This does not by itself bypass owner/listing authorization. A full raster decoder/transcoder is not present in the lightweight Edge runtime, so safe decoding would need a native/worker service or explicit risk acceptance.
- **Recommended remediation:** Use a real image decoder/transcoder with strict pixel-count, dimension, frame-count, and byte limits, and re-encode accepted images to a canonical format while dropping trailing data. If a real decoder cannot run in the Edge runtime, move validation/transcoding to a service that can. At minimum, implement full structural validation (PNG chunk lengths/CRC/IHDR-IDAT-IEND, complete JPEG SOS/EOI, RIFF length/complete WebP chunks, GIF block/frame parsing), strip or reject trailing bytes, enforce a maximum pixel count and GIF frame count, and add fuzz/truncation/polyglot fixtures. Do not describe magic-byte checks as safe decoding.

### P7-04 - Unbounded form/JSON parsing occurs before the 5 MiB cap

- **ID / Severity:** P7-04 / **P2**
- **Classification:** Confirmed code-level resource-exhaustion defect (authenticated DoS); exact platform memory/disk behavior is staging-dependent.
- **Exact locations:**
  - `supabase/functions/marketplace-media-verify/handler.ts`
    - Auth then per-isolate rate limiter: `115-123`.
    - Multipart detection and unconstrained `await req.formData()`: `138-151`.
    - Size/stream checks only after parse: `160-171`; `readCappedBytes` at `168`.
    - JSON branch calls `parseJsonBody(req)` at `265` with no body cap.
    - Upstream fetches have no timeout/`AbortSignal`: `198-202` (upload), `242-245` (delete), `80-100` (registration RPC), `308-340` (gate/object fetch).
  - `supabase/functions/_shared/mediaSecurity.ts`
    - `parseJsonBody` uses `await req.json()` without size cap: `371-379`.
    - `RateLimiter` stores buckets in a process-local `Map` (`maxBuckets=2000`): `385-405`; it is not a distributed/global limit.
- **Description:** The handler verifies the caller and applies an in-memory per-caller rate limit, then parses the entire request via `req.formData()` or `req.json()` before enforcing the 5 MiB byte cap, file-type checks, or any part/field limits. There is no pre-parse `Content-Length` rejection, no request-body byte limit, no multipart part/header cap, and no duplicate/extra-file rejection. `formData()` buffers/spools multipart data according to the Edge platform implementation; `req.json()` buffers the full JSON document. An authenticated caller can send a chunked/missing-Content-Length multipart request with a huge file or thousands of parts/fields, or a huge JSON body to `verify_supabase`, and force expensive parsing before the intended 413/415 response. Multiple isolates multiply the in-memory rate limit; even one caller can send up to the configured 30 requests per minute per isolate.
- **Reproduction (isolated/local/edge harness):**
  1. Authenticate as a valid user.
  2. POST `multipart/form-data` to `marketplace-media-verify` with a file part whose body is larger than 5 MiB (send chunked without `Content-Length`, or include many file/field parts). The handler enters `req.formData()` at line 148 before checking `uploadedEntry.size`, the content stream cap, or the 5 MiB limit.
  3. Alternatively POST a very large JSON document to the same endpoint with `action: "verify_supabase"`; `parseJsonBody` calls `req.json()` without a byte cap.
  4. Observe memory/CPU/disk consumption in repeated/concurrent requests across isolates; compare with the intended early `413 file_too_large` rejection after the small stream cap.
- **Evidence:** Source inspection above. The Pass 7 handler tests use small in-memory `FormData` bodies and mocked fetch (`supabase/tests/phase7_marketplace_media_security.test.ts:200-294`); no oversized/deformed/many-part request test or load test exists. No live Edge platform request was sent by this review.
- **Impact:** Any authenticated user can consume Edge invocation memory/CPU/disk and degrade or deny Marketplace verification for other users; an Edge isolate crash/timeout can also interrupt in-flight uploads. The intended stream cap protects downstream inspection after parsing, but not the runtime before parsing. This is an availability risk, not a cross-user data read.
- **Recommended remediation:** Enforce a body-size limit before/while reading the request (including `Content-Length` and streaming cap), use a bounded multipart parser or reject multipart without a known safe size, cap part count, field count, header sizes, and duplicate/extra files, and cap JSON body size (for example 16 KiB). Reject multiple/duplicate `file`/`audience` fields or use an explicit schema. Add per-user/global distributed rate limiting and request timeouts (`AbortSignal`) on all upstream calls; add staging load tests. If platform-level request-size limits are the intended control, document and verify their exact limits and error behavior in staging.

### P7-05 - ImageKit response fields are optional/type-conditional and cleanup is best-effort

- **ID / Severity:** P7-05 / **P3**
- **Classification:** Confirmed upstream-validation/cleanup weakness; actual ImageKit response behavior is staging-dependent.
- **Exact locations:**
  - `supabase/functions/marketplace-media-verify/handler.ts`
    - ImageKit upload response typing/validation: `211-239`.
    - Registration uses local `check.image.mime`/`byteLength` rather than confirmed upstream `size`/`fileType`: `228-239`.
    - Rollback DELETE only when `fileId` is a non-empty string: `240-247`; fetch has no timeout, and failure is swallowed with `.catch(() => undefined)`.
    - Upload fetch has no timeout/abort signal: `197-205`.
- **Description:** The handler requires a 200 response and exact `filePath`, but validates `size` only if it is a JSON number and `fileType` only if it is a JSON string. Missing, `null`, or wrong-typed values are ignored. `fileId` is converted to `null` unless it is a string. Registration can therefore proceed on a response that does not prove the stored ImageKit size or MIME type. The server did upload the exact inspected bytes itself in the same request, which reduces the attacker-controlled spoofing surface, but it still does not verify ImageKit's actual stored metadata and cannot roll back reliably if the response omits `fileId`. If the upload succeeds and DB registration fails, the DELETE is attempted best-effort; network/timeout failures leave public orphan CDN files.
- **Reproduction (mock/local handler test):**
  1. Configure the handler test fetch mock so the ImageKit upload returns HTTP 200 with `{ "filePath": "<expectedObjectKey>" }` (omit `size`, `fileType`, and `fileId`). The handler passes the response checks, attempts registration, and returns 200 if the mocked RPC succeeds.
  2. Return `{ "filePath": "<expectedObjectKey>", "size": "512", "fileType": 42, "fileId": "" }`; the type-conditional checks again skip validation and register with `external_file_id = null`.
  3. Make the RPC fail after an upload response without a non-empty `fileId`; no DELETE is issued. Make DELETE reject/time out; the response still returns 502 with no pending-cleanup record.
- **Evidence:** Static inspection of `handler.ts:197-248`; the existing rollback test uses a complete mocked response with `ik-file-001` (`supabase/tests/phase7_marketplace_media_security.test.ts:237-250`) and does not cover omitted/mistyped metadata or failed cleanup.
- **Impact:** Incomplete verification of server-uploaded object properties, possible registration of an asset whose actual upstream state differs from the local assertion, and public CDN orphan files after registration failure. No cross-user access or secret exposure is shown.
- **Recommended remediation:** Require a non-empty string `fileId`, numeric `size` exactly equal to the inspected byte length, and a normalized `fileType` equal to `'image'` (or the expected ImageKit image type); reject missing/extra/mistyped fields. Add request timeouts/signals. Record pending cleanup jobs or retry deletion robustly, and surface cleanup failure for reconciliation. Add tests for malformed 200 responses and rollback failures.

### P7-06 - `can_manage_org_careers` and `can_review_org_applications` still expose a `p_user` oracle

- **ID / Severity:** P7-06 / **P3**
- **Classification:** Confirmed residual P6-05-class hardening defect (pre-existing `0120` surface not closed by `0123`).
- **Exact locations:**
  - `supabase/migrations/0120_campus_careers_system.sql`
    - `public.can_manage_org_careers(p_org_id uuid, p_user uuid default auth.uid())`: `47-72`; uses caller-supplied `p_user` in `m.user_id = p_user`.
    - `public.can_review_org_applications(p_org_id uuid, p_user uuid default auth.uid())`: `74-99`; same pattern with reviewer role.
    - Grants to `authenticated`: `101-104`.
    - Call sites that pass `auth.uid()` (showing the legacy callable remains in use): `0120:673, 781, 796, 812, 886, 1078, 1311, 1743, 1770-1771, 1813, 1896, 1971, 2053`; `0121:293, 905, 953, 1034, 1124, 1186, 1756, 1857, 2132, 2242, 2494, 3019, 3253`; `0122:1075`.
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - Replaces/revokes only `can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, and `can_placement_cell_view_application` at `37-204`; contains no replacement or revocation for the two `0120` functions.
  - `docs/QA002_PASS7_SECURITY_HARDENING.md:69` explicitly admits these two functions were not modified.
- **Description:** Both functions are `SECURITY DEFINER`, `STABLE`, `search_path=''`, executable by any authenticated user, and accept an arbitrary `p_user` argument. They return whether the supplied user is an active owner/admin/recruiter (or reviewer, for the second function) in an active, non-suspended organization and passes `account_can_write`. The functions do not check `p_user = auth.uid()`. The `0123` policy hardening does not remove these direct PostgREST-callable helpers.
- **Reproduction (isolated staging/PostgREST):**
  1. As an unrelated authenticated user, call `POST /rest/v1/rpc/can_manage_org_careers` with `{ "p_org_id": "<known-org-uuid>", "p_user": "<target-user-uuid>" }` and the caller's JWT/apikey.
  2. Observe `true`/`false` based on the target user's active organization membership/role, even though the caller is not that user.
  3. Call `POST /rest/v1/rpc/can_review_org_applications` with the same body; it additionally fingerprints the target's `reviewer` role.
- **Evidence:** Static SQL and grant inspection; no other migration revokes or replaces these signatures. Local tests do not assert their binding (`src/lib/postQaRemediation.test.ts:394-406` checks only the four `0121` functions).
- **Impact:** Cross-user organization role/membership boolean oracle (privacy/authorization metadata leak) usable for targeting or social engineering. It does not directly return application/resume rows; severity matches the prior P6-05 oracle class (P3).
- **Recommended remediation:** Bind both functions to `p_user = auth.uid()` (and use `auth.uid()` internally), keeping exact signatures if required for existing policies, or remove the caller-supplied parameter after migration. Revoke/regrant deliberately, add static and SV-12 runtime assertions for both functions, and audit any remaining `p_user`-accepting helpers in the Careers/ATS surface.

### P7-07 - `global` Marketplace listings still use public ImageKit CDN URLs

- **ID / Severity:** P7-07 / **P3**
- **Classification:** Residual design/privacy limitation (P6-08 fixed only for `college`-audience listings).
- **Exact locations:**
  - `supabase/functions/marketplace-media-verify/handler.ts:153-158` (multipart requires `global`), `179-193` (server generates `/campus/public/marketplace/...`, `isPrivateFile=false`), `228-239` (registers).
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:1351-1360` (`college` audience rejects ImageKit), `1094`/`1155` (backfill only permits historical ImageKit for `global`), `617` (parser permits public ImageKit `/posts|marketplace/`).
  - `supabase/migrations/0019_marketplace.sql:89-119` (`marketplace_listings` SELECT policy is for authenticated users only; public browsing is deliberately not granted).
- **Description:** The Pass 7 fix enforces `college` Market listings use private Supabase `media` storage and rejects ImageKit for that audience. A `global` listing can still use an ImageKit public CDN path with `isPrivateFile=false`. ImageKit CDN content is fetched directly by URL and is not covered by `can_view_media_object` or listing RLS. A non-authenticated/other-college caller with the URL can fetch the image. This is acceptable if "global listing" is intentionally worldwide-public for image delivery; it conflicts with the authenticated-only listing RLS expectation if global listings are meant to be protected.
- **Reproduction (isolated staging):**
  1. Create a `global` listing through the Pass 7 proxy path; receive a canonical `https://<ik-endpoint>/campus/public/marketplace/<uid>/marketplace-<uuid>.png` URL.
  2. Request that URL directly without a JWT, or from another user/college; the public CDN serves the image without a listing lookup.
  3. Confirm the corresponding `college` listing rejects ImageKit and uses private Supabase Storage instead.
- **Evidence:** Static handler/SQL/client paths above; no remote CDN request was made. The Pass 7 doc explicitly states global public ImageKit is intended (`docs/QA002_PASS7_SECURITY_HARDENING.md:100`).
- **Impact:** Privacy expectation mismatch only for global ImageKit images; college-only exposure from P6-08 is statically closed. No DB row access is granted.
- **Recommended remediation:** Document that global listings (and their ImageKit image URLs) are public bearer URLs, or move global images to private/authenticated delivery with signed URLs if listing visibility is meant to gate bytes. Add an explicit product decision and staging check (`SV-09`).

### P7-08 - eTag/size tamper checks fail open when Storage metadata is missing or non-numeric

- **ID / Severity:** P7-08 / **P3**
- **Classification:** Confirmed fail-open implementation detail; exploitability depends on live Supabase Storage metadata behavior (staging verification required).
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `admin_register_verified_marketplace_asset`: reads `eTag`/`size` at `826-835`; size equality is conditional on `coalesce(v_meta_size, '') ~ '^[0-9]+$'` at `841-844`; stores `nullif(v_etag, '')` at `885`.
    - `assert_marketplace_image_owned`: eTag comparison at `736-740` requires both `v_asset.verified_object_etag is not null` **and** `coalesce(v_meta.etag, '') <> ''`. If either is empty/null, no mismatch is raised.
    - `backfill_marketplace_media_assets`: stores null eTag for ImageKit and whatever numeric/empty metadata exists for Supabase (`1080-1088`).
- **Description:** The intended post-verification integrity check is fail-open when metadata is absent. If Storage metadata lacks `eTag` at registration, `verified_object_etag` is stored null and later attachment skips the eTag comparison. If Storage size metadata is missing/non-numeric at registration, the size equality check is skipped and Edge-reported bytes are accepted; later listing attachment requires numeric size, but if metadata remains absent/non-numeric attachment fails rather than succeeding. If an object is overwritten after Edge verification and Storage does not expose a stable eTag (or eTag differs only if both sides present), the overwrite is undetected. Supabase Storage normally supplies eTag/size, so live behavior must be confirmed.
- **Reproduction (staging):**
  1. Register a verified Supabase object; inspect `storage.objects.metadata` and `marketplace_media_assets.verified_object_etag`. Confirm both are non-empty and numeric size is stored.
  2. In a disposable fixture where eTag/size metadata can be omitted or altered, attach the listing and/or overwrite the object with same-size non-image bytes while keeping metadata MIME `image/jpeg`; observe whether `assert_marketplace_image_owned` rejects or accepts.
  3. Repeat after `admin_register...` with missing size metadata; observe registration vs later attachment behavior.
- **Evidence:** Static inspection of lines above; existing tests only search for the presence of `verified_object_etag`/eTag strings and do not test null/missing metadata or real object overwrite. No SQL or Storage write was performed.
- **Impact:** If Storage metadata is unreliable/missing, tamper detection after verification can be bypassed for same-owner objects, potentially serving changed content under trusted image metadata. No cross-user path is shown.
- **Recommended remediation:** Require non-empty `verified_object_etag` and live numeric size at registration and attachment; fail closed when metadata is missing or non-numeric. If Storage does not guarantee these fields, perform byte inspection on every attach or use immutable versions/content hashes. Add staging tests for missing metadata and overwrite with changed eTag/size. Do not rely on `nullif` or conditional comparisons for integrity checks.

## 3. Pass 6 Finding Disposition

| Pass 6 ID | Pass 6 Severity | Pass 7 disposition |
|---|---|---|
| P6-01 | P2 | **Partially addressed / staging condition remains.** Backfill now returns JSONB diagnostics (`0123:1187-1193`) and tests assert it; `SECURITY DEFINER` ownership/`rolbypassrls`, `storage.objects` visibility, and non-recursive ATS/Storage behavior still require SV-01..SV-05/SV-12. |
| P6-02 | P2 | **Substantially improved for new proxy uploads; residual P7-01/P7-05.** Direct `purpose:'marketplace'` token is rejected (`get-imagekit-auth/handler.ts:94-96`), client blocks direct hybrid Marketplace uploads (`mediaUploadService.ts:451-453`), and the server proxy inspects bytes/uploads/registers via service role. Live ImageKit response behavior and legacy ImageKit backfill remain conditions. |
| P6-03 | P3 | **Partially resolved.** New Supabase and ImageKit paths inspect bytes, but validation is header/magic-byte only (P7-03), `verify_supabase` allows existing own objects (P7-02), backfill trusts metadata (P7-01), and eTag/size checks fail open on missing metadata (P7-08). |
| P6-04 | P3 | **Resolved statically.** `register_marketplace_media_asset` and `verify_and_upsert_marketplace_asset` are dropped (`0123:765-766`); `sync_listing_media_assets` only selects existing assets (`929-944`) and never inserts into `marketplace_media_assets`; `assert_marketplace_image_owned` requires an existing row (`684-705`). Staging SV-10. |
| P6-05 | P3 | **Partially resolved.** Four `0121` helpers are bound to `p_user = auth.uid()` (`0123:37-204`); `can_manage_org_careers` and `can_review_org_applications` from `0120` remain unhardened (P7-06). |
| P6-06 | P3 | **Resolved statically.** `max_image_bytes` is constrained and validated to `1024..5242880` (`0123:422, 1218-1219`); `configure_marketplace_media_origin` and `backfill_marketplace_media_assets` are explicitly service_role-only (`1196-1197, 1247-1248`). Staging SV-04. |
| P6-07 | P3 | **Resolved statically.** `backfill_marketplace_media_assets` refreshes asset `canonical_url` (`993-1011`) and linked listing images (`1013-1047`) and returns diagnostics; staging SV-06 remains, and backfill trust is P7-01. |
| P6-08 | P3 | **Resolved statically for `college`.** SQL `assert_listing_payload` rejects ImageKit for college (`1351-1360`); Edge rejects non-global (`handler.ts:153-158`); client forces Supabase for college (`marketplace.ts:381-405`); backfill limits ImageKit to global (`1094, 1155`). Residual global public ImageKit URLs are P7-07. |
| P6-09 | P3 | **Improved but staging still required.** Added executable binary/handler tests and a session-clear concurrency test; tests still use mocked fetch/DB and do not prove live Postgres/RLS/Storage/ImageKit. Local totals pass; SV-01..SV-13 remain. |

## 4. Verification Limitations

- No PostgreSQL, PostgREST, RLS, `SECURITY DEFINER` owner/privilege, Storage metadata/RLS, ImageKit API/CDN, or browser two-account test was run against a live environment.
- Local test counts match claims, but they use mocked `fetch`, in-memory `Request`/`FormData`, static SQL assertions, and synthetic image headers. See the companion review for exact commands/results.
- The header-only findings in P7-03 were reproduced with read-only, in-memory probes; no files or remote data were written.
- Final release approval requires resolution or explicit risk acceptance of P7-01 through P7-08 and execution of the isolated staging register in the companion review.
