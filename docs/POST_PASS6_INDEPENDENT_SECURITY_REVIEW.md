# Post-QA Remediation Pass 6 - Independent Security Review

**Date:** 2026-12-24  
**Scope:** Independent review of Pass 6 remediation for Pass 5 conditions `N-01` through `N-05`, covering migration `0123`, Marketplace media parsing/registration, `get-imagekit-auth`, `get-media-url`, `defaultPostLookup`, `signedMedia`, and the local test suites.  
**Review boundary:** Static inspection and local, non-database tests only. No SQL or migration was executed; no production or staging Supabase/Storage/ImageKit/B2 endpoint was contacted; no real data, credentials, payments, deployments, or destructive operations were used. No application source, SQL, tests, configuration, or existing documentation was modified by this review.

## 1. Overall Verdict

**PASS WITH CONDITIONS**

No confirmed P0/P1 cross-user private-media authorization bypass was found in the Pass 6 code. The Pass 5 F-01/F-02 static controls remain present: Marketplace media visibility is driven by the server-managed registry, `authorize_media_access` was not altered to recognize Marketplace listings, and `get-media-url` cannot authorize restricted ImageKit or private B2 objects from Marketplace data.

Pass 6 also closes the previously open static/test issues:

- **N-01 static hazard:** `public.can_view_media_object(text)` no longer queries `storage.objects`; its Marketplace branch uses `marketplace_media_assets` / `marketplace_media_asset_links`.
- **N-02:** Supabase project origin and ImageKit endpoint/tenant are pinned against explicit deployment configuration in both SQL and TypeScript, with fail-closed behavior when unconfigured or mismatched.
- **N-03:** the stale Phase 3 cooldown test expectations were corrected; the focused and full suites now pass.
- **N-05:** `defaultPostLookup` now has executable mocked-`fetch` tests for RPC success/false and `PGRST202` fallback, although they remain non-database tests.

Unconditional production approval is **not** granted. The conditions below remain:

1. **P6-01 (P2 staging blocker):** Runtime PostgreSQL ownership/RLS behavior for `SECURITY DEFINER` functions, especially `storage.objects` access and ATS/resume policy recursion, still must be proven in isolated staging. Passing local tests cannot prove this.
2. **P6-02 / P6-03 (N-04 residual):** Server-side 5 MB/MIME enforcement is incomplete. Storage metadata `mimetype` is uploader-declared, raw image bytes are not inspected, and the ImageKit upload JWT does not bind `contentType`/`fileSize`; ImageKit registration also performs no object-existence or server-side object verification.
3. **Deployment configuration:** `0123` seeds `marketplace_media_config` with `NULL` origins. Each environment must execute `configure_marketplace_media_origin(...)` using its own pinned origin/endpoint (and matching `VITE_SUPABASE_URL`, `VITE_IMAGEKIT_URL_ENDPOINT`, Edge `IMAGEKIT_URL_ENDPOINT`) and verify backfill counts before the fail-closed client is released.
4. **Remaining hardening findings P6-04 through P6-09** should be fixed or explicitly risk-accepted with an owner: ATS helpers that accept caller-supplied `p_user`, auto-upsert on listing create/update, configurable 10 MB cap vs 5 MB policy, stale backfill canonical URLs, public ImageKit Marketplace URLs for college-audience listings, and the absence of automated live DB/RLS/concurrency coverage.

Detailed findings and remediation recommendations are in `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md`.

## 2. Verification Evidence

### 2.1 Documents reviewed

All required prior material was read before inspection, including:

- `docs/POST_QA_REMEDIATION_PASS5.md`
- `docs/QA002_MARKETPLACE_MEDIA_SECURITY_FIX.md`
- `docs/POST_PASS5_INDEPENDENT_SECURITY_REVIEW.md`
- `docs/POST_PASS5_INDEPENDENT_SECURITY_FINDINGS.md`
- `docs/POST_QA_REMEDIATION_PASS6.md`
- `docs/QA002_PASS6_SECURITY_HARDENING.md`

The implementation reviewed includes the full `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (1241 lines), `src/lib/marketplaceMediaAuth.ts`, `src/lib/marketplace.ts`, `supabase/functions/get-imagekit-auth/handler.ts`, `supabase/functions/get-media-url/handler.ts`, `supabase/functions/_shared/mediaCrypto.ts`, `src/services/mediaUploadService.ts`, `src/lib/signedMedia.ts`, `.env.example`, and the relevant test files.

### 2.2 Independent local checks

| Check | Independent command/result | Pass 6 claim | Comparison |
|---|---|---|---|
| Focused suites | `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts` -> **45/45 passed, 0 failed, 0 skipped** (`925.678ms`) | 45/45 passed (`1119.67ms`) | Totals match; timing differs only by run. |
| Full suite | Node `spawnSync('npx.cmd', ['tsx', '--test', ...41 test files])` -> **41 files, 335/335 passed, 0 failed, 0 skipped** (`6777.6916ms`) | 335/335 passed (`5978.26ms`) | Totals match; timing differs only by run. |
| TypeScript | `npx tsc -b --pretty false` -> exit code `0` | PASS, exit code `0` | Matches. |
| Production build | `npm run build` -> exit code `0`; Vite built 2630 modules in `47.87s`; existing dynamic-import and >500 kB chunk warnings | PASS (`18.91s`) | Passes; timing/environment difference only. |
| Diff hygiene | `git diff --check` -> exit code `0`; LF/CRLF warnings only | PASS, exit code `0` | Matches; no content whitespace errors reported. |
| TypeScript parser probes | Read-only `npx tsx -e` probes against `parseMarketplaceMediaUrl`/normalizers for case, default ports, trailing dot, userinfo, `%`, traversal, query, restricted ImageKit, and localhost | Parser hardening claimed | Confirmed the fail-closed/ canonicalization behavior described in Section 4. |

`graphify update .` was not rerun because this was a read-only review and it would write generated graph artifacts. No SQL, database tests, Edge deployment, or remote API calls were run.

### 2.3 Test realism

The passing tests are useful regression and source-shape checks, but they are **not** live PostgreSQL/RLS/ImageKit proofs:

- `src/lib/postQaRemediation.test.ts` uses static regex/file-shape assertions for migration behavior and mocked `MarketplaceClientLike` objects for RPC behavior (`385-433`, `519-662`).
- `supabase/tests/phase5_marketplace_media_handler.test.ts` injects a mocked `lookupPost` in the HTTP handler test (`79-134`) and replaces `globalThis.fetch` for the `defaultPostLookup` test (`191-240`).
- `supabase/tests/phase3_hybrid_media.test.ts` injects a mocked external signer and test clock (`343-425`); it does not prove live Storage/ImageKit authorization.
- The tests do not contain a real concurrent in-flight signing/session-clear race test. The `signedMedia` pending/epoch logic was inspected statically (Section 8), but staging/integration coverage is still warranted.

## 3. Review A - `can_view_media_object`, Registry, and Listing Visibility

### 3.1 Static implementation findings

`public.can_view_media_object(text)` is replaced at `0123:1129-1241`:

- It keeps the post-gate, club logo/cover, and event cover branches (`1136-1195`).
- The new Marketplace branch (`1196-1234`) reads `public.marketplace_media_assets a` and requires:
  - non-empty `p_name`; `auth.uid() is not null`;
  - `a.storage_provider = 'supabase'`;
  - `a.object_key = p_name`;
  - the first path segment equals `a.owner_id::text`;
  - no matching `post_media_gate` row;
  - either `moderation.read`, asset ownership, or a joined `marketplace_media_asset_links` row whose listing has `l.owner_id = a.owner_id`, `status = 'active'`, `moderation_status = 'clean'`, and either global audience or matching profile college.
- It never reads raw `marketplace_listings.images`.
- It does **not** reference or query `storage.objects` internally. The N-01 self-join that was present in the prior Marketplace definition is gone.
- The function uses `set search_path = ''` and schema-qualified references (`1131-1135`).

The 0119 baseline branches and `public.authorize_media_access(text, uuid)` are not redefined in `0123`. The static source-shape test explicitly asserts that `authorize_media_access` is absent (`postQaRemediation.test.ts:391-402`).

### 3.2 Registry tables, grants, and RLS

`0123:235-353` creates/configures `marketplace_media_config`, `marketplace_media_assets`, and `marketplace_media_asset_links`:

- `marketplace_media_config`: RLS enabled; all table privileges revoked from `public, anon, authenticated` (`254-255`); no client SELECT policy or grant.
- `marketplace_media_assets`: RLS enabled; all privileges revoked from client roles; `SELECT` granted only to `authenticated` (`296-304`). Policy `"marketplace_media_assets_select_own_or_mod"` permits only the owner (`owner_id = auth.uid()`) or a caller with `moderation.read` (`306-317`).
- `marketplace_media_asset_links`: RLS enabled; all privileges revoked from client roles; `SELECT` granted only to `authenticated` (`296-304`, `319-353`). Policy `"marketplace_media_asset_links_select_scoped"` limits visible rows to moderators, the listing owner, or an eligible viewer of an active/clean listing in the caller's audience scope.
- Registry tables have no direct client `INSERT`, `UPDATE`, or `DELETE` grants. Writes occur only through server-side `SECURITY DEFINER` helpers.
- External helpers `assert_marketplace_image_owned`, `verify_and_upsert_marketplace_asset`, `sync_listing_media_assets`, `backfill_marketplace_media_assets`, and `parse_marketplace_media_ref` have their client execution privileges revoked as described in Section 9. Only `register_marketplace_media_asset(text)` and the listing write RPCs are exposed to `authenticated`.

### 3.3 Ownership/visibility checks in the write path

- `assert_marketplace_image_owned(p_owner_id, p_url)` (`456-540`) parses the URL, rejects null owner, rejects owner mismatch (`490-492`), enforces the configured max size and, for Supabase assets, verifies a matching `storage.objects` row in the `media` bucket with the caller's folder prefix, allowed metadata MIME, allowed metadata size, and no `post_media_gate` match (`500-533`).
- `verify_and_upsert_marketplace_asset` (`544-597`) re-runs that assertion, rejects an existing registry row with a different owner, and inserts or updates only on owner match (`569-594`).
- `register_marketplace_media_asset` derives the owner from `auth.uid()` and delegates to the internal helper (`601-615`); only `authenticated` has execute (`617-618`).
- `create_listing` and `update_listing` validate every image through `assert_listing_payload` (`924-926`, `979-984`, `1083-1088`) and synchronize links through the internal sync helper (`1031-1034`, `1095-1116`).

### 3.4 Assessment

**Static result:** The direct N-01 self-query is removed, raw listing image trust is removed, registry client DML is revoked, and ownership/scope checks look consistent. No alternate recursion path through `can_view_media_object` itself was identified in the static call graph; its called helpers do not reference `storage.objects`.

**Remaining limitations:**

- **P6-01:** Runtime ownership/`BYPASSRLS` behavior is still unverified. `assert_marketplace_image_owned` and `backfill_marketplace_media_assets` still query `storage.objects` (`505-509`, `703-710`, `750-757`), and ATS helpers rely on definer privileges. If a function owner lacks effective bypass/ownership, marketplace object lookup can return zero rows or ATS policies can recurse (`42P17`). Must be proven in isolated staging.
- **P6-08:** `can_view_media_object` gates only rows in `storage.objects`; ImageKit Marketplace assets are public CDN files and are not covered by this database policy.
- **P6-04:** `create_listing`/`update_listing` do not require a prior `register_marketplace_media_asset` row; `sync_listing_media_assets` can auto-upsert an asset after the same server-side ownership/metadata checks. This is not a foreign-asset bypass, but it means the separate registration step is not a strict precondition (detailed in the findings file).

## 4. Review B - Origin/Tenant Pinning and Parser Behavior

### 4.1 Configuration and authorization

- `marketplace_media_config` is created at `0123:235-252`, seeded with `id = 1` and `NULL` origin/endpoint values (`257-259`), and all privileges are revoked from clients (`255`).
- `configure_marketplace_media_origin` is defined at `0123:782-824`. It upserts the single row with the supplied lower-cased Supabase origin, optional ImageKit endpoint, max bytes, and localhost flag, then calls `backfill_marketplace_media_assets()`.
- Execute is revoked from `public, anon, authenticated` (`826`); no explicit `service_role` grant is present. In the migration setup, only the function owner/SQL editor (or a role explicitly granted later) can configure it. This is restrictive, not a client exposure; deployment runbooks must account for it (P6-06).
- The SQL config constraints restrict Supabase origins to `https://<label>.supabase.co` (or localhost only when `allow_localhost_origin = true`) and ImageKit to `https://ik.imagekit.io/...` (`237-248`).
- `.env.example:9-11` documents `VITE_IMAGEKIT_URL_ENDPOINT`; it is public deployment configuration, not a secret. `getDefaultMarketplaceMediaOriginConfig` normalizes `VITE_SUPABASE_URL` and `VITE_IMAGEKIT_URL_ENDPOINT` (`marketplaceMediaAuth.ts:99-110`).

### 4.2 TypeScript parser checks

`normalizeSupabaseOrigin`, `normalizeImageKitEndpoint`, and `parseMarketplaceMediaUrl` (`marketplaceMediaAuth.ts:55-222`) were checked statically and with read-only Node probes:

| Case | Observed TS result | Static assessment |
|---|---|---|
| Exact pinned Supabase origin / ImageKit tenant | Canonical URL rebuilt from pinned origin/endpoint | Pass |
| Different `*.supabase.co` project or different ImageKit tenant | `null` / rejected | Pass, fails closed |
| Userinfo `https://user@host/...` | Rejected before URL parse | Pass |
| Percent-encoded chars (`%2e`, `%2f`, etc.) | Rejected (`%` is unsafe token) | Pass |
| Backslash / `..` traversal / whitespace | Rejected | Pass |
| Query/fragment | Rejected before and after `new URL` | Pass |
| Mixed-case Supabase/ImageKit host | `URL` normalizes hostname; pinned canonical origin used | Pass, canonicalized |
| Explicit default port `:443` | `URL.origin` strips default port; canonical URL has no port | Pass, canonicalized |
| Non-default port | Rejected for HTTPS | Pass |
| Trailing dot host | Rejected by host regex/equality | Pass |
| Restricted ImageKit `/campus/restricted/...` | Rejected by unsafe path check and prefix regex | Pass |
| Backblaze B2 host | Explicitly rejected | Pass |
| ImageKit public `/posts/` or `/marketplace/` path with matching tenant/owner | Accepted after shape/owner validation | Intended; see public-CDN note P6-08 |
| Missing / NULL config | Returns `null`; no fallback to arbitrary host | Pass, fails closed |
| Localhost | Accepts only when the pinned origin is itself local or `allowLocalhost` is true | Pass for production when config is not local; verify env in staging |

The parser currently allows Supabase path routes `/object/public/media/...` and `/object/authenticated/media/...` and canonicalizes both to `/object/public/media/...` (`29-32`, `184-196`). The `media` bucket is private per `0051`, and the canonical URL is used for client-side path extraction/signing, consistent with the existing design.

### 4.3 SQL parser checks and cross-parser differences

`parse_marketplace_media_ref` (`0123:355-454`) has null-or-matching config checks (`389-415`, `428-434`) and reconstructs the canonical URL from the configured origin/endpoint (`419-421`, `445-447`).

- Foreign origin, foreign ImageKit tenant, userinfo, `%`, backslash, `..`, query/fragment, whitespace, B2, and restricted paths are rejected by the prechecks and anchored regexes (`382-387`, `399-403`, `436-440`).
- SQL ImageKit prefix comparison is case-sensitive on the raw URL (`431-434`), so a direct RPC with uppercase host casing can be rejected even where the TS parser would canonicalize it. The client sends canonical URLs, and the SQL parser failing closed is not a bypass.
- SQL Supabase regex does not accept an explicit `:443` suffix where TS `URL` would normalize it; again, direct RPC fails closed and normal client flows send canonical origin-only URLs.
- If config values are `NULL`, both providers return no row. The migration seeds `NULL` values, so Marketplace registration is intentionally unavailable until `configure_marketplace_media_origin(...)` is run.

**Review B conclusion:** N-02 origin/tenant injection is statically closed, with tested fail-closed behavior. No parser bypass was found. Deployment must run the config function and keep SQL/TS/Edge environment values aligned.

## 5. Review C - 5 MB/MIME/Content Validation and ImageKit Auth

### 5.1 Supabase Storage path

`assert_marketplace_image_owned` (`0123:500-524`) requires:

- a matching `storage.objects` row in bucket `media`;
- metadata `mimetype` after lowercasing/splitting `;` in the JPEG/PNG/WebP/GIF set;
- metadata `size` matching `^[0-9]+$`, positive, and `<= v_max_bytes`.

`v_max_bytes` is read from `marketplace_media_config.max_image_bytes` (`494-498`), defaulting to 5 MiB only if absent. The client upload path passes the file's own `file.type` as Storage `contentType` (`mediaUploadService.ts:278-281`). The client validator checks `file.type`, extension, and `file.size` (`marketplaceMediaAuth.ts:118-135`), but that is client-side.

Important trust distinction:

- **Size:** `storage.objects.metadata->>'size'` is Storage-managed metadata (not a direct client PostgREST-writable column). It is likely trustworthy for the uploaded byte count, but this should be confirmed against the deployed Storage version in staging.
- **MIME:** `metadata->>'mimetype'` reflects the upload `Content-Type` supplied by the uploader, not a server-side sniff or image decode. A direct Storage API upload can label arbitrary bytes as `image/jpeg` and pass the metadata check if within the size limit.
- **Raw content:** no server-side magic-byte/image-decoder check exists in `0123`, the Edge functions, or the client flow. The absence is confirmed statically.

This leaves the N-04 content-validation gap described in findings **P6-03**.

### 5.2 ImageKit path

`get-imagekit-auth/handler.ts`:

- restricts `purpose` to the allowlist (`32`, `92-97`);
- rejects `marketplace` with `audience = 'college'` (`103-108`), forcing the marketplace upload to `/campus/public/marketplace/<caller.id>` with `isPrivateFile = false` (`149-159`);
- validates the caller-declared `contentType` and `fileSize` (`110-134`), capping marketplace to `min(IMAGEKIT_MAX_UPLOAD_BYTES, 5 MiB)`;
- signs an ImageKit Upload API v2 HS256 JWT binding `fileName`, `folder`, `isPrivateFile`, `useUniqueFileName`, `iat`, and `exp` (`167-176`; payload at `_shared/mediaCrypto.ts:85-112`).

However, the signed claims **do not include `contentType` or `fileSize`**. A client can call the function with an allowed `image/jpeg` and tiny declared `fileSize`, receive a valid upload token, and then submit different bytes or a much larger file to ImageKit while keeping the bound folder/fileName/privacy/unique-name claims unchanged. ImageKit account-level limits may bound the ultimate impact, but they are external to this code.

More importantly, the ImageKit branch of `parse_marketplace_media_ref` (`0123:426-450`) checks only URL shape/tenant/owner/filename and `assert_marketplace_image_owned` has **no ImageKit branch at all** (`500-533` only handles `storage_provider = 'supabase'`). `register_marketplace_media_asset` and `create_listing`/`update_listing` can therefore register any shape-valid ImageKit URL in the caller's own folder without confirming that an object exists, its actual size, its content type, or that it was uploaded through `get-imagekit-auth` at all. This is confirmed static behavior and is reported as **P6-02 (P2)**.

The client `validateMarketplaceImageFile` and server `get-imagekit-auth` checks remain useful usability controls, but they are not server-side proof of the stored ImageKit object. Full remediation requires a server-side ImageKit metadata/API check or an upload pipeline that records and verifies `fileId`/size/MIME/folder from ImageKit and checks raw content (or re-encodes/transcodes) before registration, plus limiting ImageKit account upload policy. At minimum, the residual limitation must be formally accepted and tested in staging.

## 6. Review D - `marketplace.ts`, Registration Fail-Closed Flow, and Test Realism

### 6.1 Client flow and fail-closed checks

`src/lib/marketplace.ts` was reviewed with `marketplaceMediaAuth.ts`:

- `uploadListingImage` (`326-374`) requires a real `getUser()` result, compares the authenticated user ID to the supplied `userId` (`334-341`), validates the file locally, calls `uploadImageMedia(..., { purpose: 'marketplace', audience: 'public' })` (`343-348`), re-parses the returned URL and checks owner (`354-358`), then calls `register_marketplace_media_asset` (`360-362`).
- Missing RPC (`PGRST202` or "Could not find the function") throws `"Marketplace image verification is unavailable."` (`363-366`). Other RPC errors throw; a non-string or non-UUID response throws (`369-371`). There is no `PGRST202` bypass and no return of the uploaded URL on registration failure.
- `createListing` (`376-410`) and `updateListing` (`412-442`) call `prepareListingImages` (`309-324`), which requires a valid authenticated user ID and rejects missing session, foreign origin/tenant, foreign owner, and unpinned URLs before calling `create_listing` / `update_listing`.
- The legacy unverified URL fallback seen in Pass 5 is gone. A missing `register_marketplace_media_asset` RPC makes upload fail closed rather than silently trusting a legacy URL.

### 6.2 Server-side compatibility and automatic registration

The client's registration step is not the only validation gate:

- `create_listing` / `update_listing` call `assert_listing_payload` and then `sync_listing_media_assets` (`0123:979-1034`, `1083-1116`).
- `sync_listing_media_assets` calls `verify_and_upsert_marketplace_asset` for each image (`641-649`), which re-validates ownership/metadata and upserts the registry row (`558-596`).
- Consequently, a direct RPC call to `create_listing` or `update_listing` can attach an own, previously unregistered asset and auto-create its registry row. Foreign assets are rejected; unverified Supabase objects and post-gated objects are rejected; ImageKit assets are only shape-checked (P6-02).

This does not create a confirmed cross-user vulnerability, but it contradicts a strict reading of "create/update cannot attach unregistered assets." It is recorded as **P6-04 (P3)** so the intended invariant is explicit: either enforce a pre-existing registry row or document auto-upsert as intentional defense-in-depth.

### 6.3 Orphan upload behavior on failure

If upload succeeds and registration fails, the client throws and does not continue to `create_listing`; no listing link is created. The uploaded object remains orphaned in the caller's storage folder (or public ImageKit folder) until cleanup. For Supabase, the orphan remains owner-controlled; for ImageKit it is public CDN content. This is a storage-cost/cleanup issue, not an unauthorized listing attachment.

### 6.4 Test realism

The Pass 6 tests added real handler-level execution with mocked dependencies, which is an improvement over pure source regex. However:

- `src/lib/postQaRemediation.test.ts:519-662` injects a mock client; it does not exercise PostgREST, RLS, or PostgreSQL function behavior.
- `supabase/tests/phase5_marketplace_media_handler.test.ts:79-134` injects `lookupPost`; it proves handler branch behavior, not real authorization lookup.
- `supabase/tests/phase5_marketplace_media_handler.test.ts:191-240` replaces `globalThis.fetch` for `defaultPostLookup`; it proves URL/header/payload logic and the `PGRST202` branch, not live PostgREST/RPC/RLS behavior.

The observed failure-handling behavior is correct at the client-code level, but the tests do not remove the staging requirement. Recorded as **P6-09 (P3)**.

## 7. Review E - `authorize_media_access`, `get-media-url`, `defaultPostLookup`, and Provider Signing

### 7.1 `authorize_media_access` and Marketplace isolation

`0123` does not define or replace `public.authorize_media_access(text, uuid)`. The 0119 definition (`0119_hybrid_events_and_orgs.sql:602-697`) authorizes only:

- published posts visible to the caller in `posts`, including author/block/mute/community checks;
- active/owner/admin etc. ad campaigns;
- visible event covers.

It contains no Marketplace branch and no query to `marketplace_listings`, `marketplace_media_assets`, or `marketplace_media_asset_links`.

### 7.2 `get-media-url` restricted branches

`supabase/functions/get-media-url/handler.ts`:

- Verifies the caller (`271-275`) and rate-limits (`277-308`).
- Rejects invalid/traversing URLs (`329-332`), validates UUIDs (`334-348`), and parses only configured origins (`314-324`, `360-364`).
- For configured ImageKit only, requires an authenticated caller and restricts paths to `/campus/restricted/posts/...`, `/campus/restricted/thumbs/...`, or chat (`366-380`). For post/thumb, `isDraftOwner` allows the owner's own path without a database lookup (`400-402`); otherwise it calls `lookupPost` and denies if no authorized post row (`403-411`). Chat requires `lookupChatMedia` (`387-398`).
- For the configured private B2 bucket, requires the configured bucket prefix and exact object path pattern (`435-449`), then calls `lookupChatMedia` for chat or `lookupPost` for every non-chat video, including when no `postId` is supplied (`451-480`).
- Unknown hosts, wrong tenants, arbitrary private keys, or unconfigured providers return uniform 404 (`506-507`). It is not an open signer.
- `defaultPostLookup` (`71-155`) forwards the caller's own JWT/apikey to `rpc/authorize_media_access`; RPC `true` returns a synthetic authorized row, RPC `false` returns null, and a non-missing error returns null. Only 404/`PGRST202`/missing-function responses fall back to a caller-JWT REST `posts` query filtered by `is_published=eq.true` and re-checking `media_urls`/`thumbnail_url` (`105-154`). The fallback is only for the posts table, not Marketplace listings.

### 7.3 Assessment

No confirmed code path was found by which a Marketplace listing or wrong provider/tenant can cause signing of another user's restricted ImageKit media or private B2 object. Positive: legitimate post/event/ad auth paths remain in `0119`; the new handler tests exercise allowed and denied scenarios. Residual staging verification: real PostgREST/RLS/Storage credentials, actual `authorize_media_access` function presence, and cross-user/provider signed URL scenarios must be run in isolated staging.

One subtle behavior to verify in staging: the fallback treats any HTTP 404 from the RPC endpoint as "RPC missing." The fallback itself remains behind caller JWT, `is_published`, and the URL match check, so static review does not classify it as an authorization bypass; verify that `posts` RLS and REST behavior match assumptions on the deployed PostgREST version.

## 8. Review F - Cooldown, Session Clear, Test Clock, and Cache Concurrency

`src/lib/signedMedia.ts`:

- **Cooldown:** failed external/Supabase signing writes `failedUntil = activeClock() + 60_000` (`33`, `435-437`, `450`, `457-460`, `470-471`). `enqueueSignedMedia` returns without signing while in cooldown (`411-417`); normal resolve/prefetch respects it.
- **Explicit retry:** `refreshSignedMedia` deletes the cache entry before re-enqueueing (`489-496`), intentionally allowing a manual refresh to bypass the cooldown once. This is appropriate for an explicit user/system retry.
- **Test clock:** `activeClock` defaults to `() => Date.now()` (`193-194`); `setSignedMediaClockForTest` is the only override (`397-400`). A repository search found only the definition in `signedMedia.ts` and imports/calls in `supabase/tests/phase3_hybrid_media.test.ts` (`34`, `346`, `421`), with a `finally` reset to `undefined`. No production source calls the test setter.
- **Session clear:** `clearSignedMediaSession` (`625-641`) increments `sessionEpoch`, clears cached bearer token and in-flight token promise, clears any batch timer/queue, resolves stale queue items null, clears the store, clears the native cache bridge, and notifies listeners. `clearUserCaches` calls it (`src/lib/db.ts:729-734`), and profile/auth transitions call `clearUserCaches` (for example `src/lib/auth.tsx:173`, `271`, `326`).
- **Concurrency/staleness:** pending requests capture `myEpoch` and check it before writing results or failure state (`429-478`). A session clear during an in-flight request prevents the stale result from populating the store. Batch flush has no separate epoch captured after queueing, but `clearSignedMediaSession` drains the queue; an already-started `flushExternalBatchChunk` may still resolve its captured promises, and the caller's epoch checks in `enqueueSignedMedia` prevent stale store writes. I did not find a dedicated automated test for clear-during-in-flight-batch; this remains a verification recommendation.

The updated Phase 3 test (`phase3_hybrid_media.test.ts:343-425`) now asserts the 60-second cooldown (request count stays at 6 during cooldown, then retries to 7 after `now += 61_000`, then session clear yields 8). The previous N-03 stale-expectation issue is resolved; focused and full suites pass. No production-behavior test-clock leakage was found.

## 9. Migration `0123` Static Integrity Review

No SQL was executed; these are static conclusions.

| Area | Observations |
|---|---|
| Transaction | Entire migration is wrapped in `begin;` (`27`) and `commit;` (`1241`). PL/pgSQL `configure`/`backfill` calls run transactionally; an unhandled exception rolls back the statement/call. |
| Re-run/idempotency | Tables/indexes use `if not exists`; seed uses `on conflict do nothing`; functions use `create or replace`; policies are dropped/recreated; grants are re-applied. `configure` upserts idempotently; backfill uses `on conflict do nothing`. Caveat: `create table if not exists` will not retrofit altered columns/constraints into a pre-existing incompatible table; this is expected for a one-time migration after `0122`. |
| Signatures/overloads | Replaced functions use the same signatures as the `0019`/`0051`/`0119`/`0121` definitions reviewed (`assert_listing_payload`, `create_listing`, `update_listing`, `can_view_media_object`). New helpers are distinct names. No accidental overload that would leave an old callable body was found. `authorize_media_access` is untouched. |
| Ownership/grants | New registry tables are RLS-enabled with client DML revoked; only scoped authenticated SELECT. Internal helpers are revoked from clients; client registration/listing RPCs granted only to authenticated; parser granted to authenticated; `can_view_media_object` remains granted to anon/authenticated as baseline. `configure` is owner-only unless separately granted (P6-06 operational note). Legacy 0121 helpers with arbitrary `p_user` remain executable (P6-05). |
| RLS policy replacement/dependencies | Policy names dropped/recreated; `"career_resumes_select_authorized"` switches to the new auth.uid()-bound helper; 0121 ATS policies are replaced with definer helpers; the 0051 `"media visible via campaign post"` policy remains and calls the replaced `can_view_media_object`. `create or replace` preserves callable OID/signature for policies. Runtime recursion/ownership still needs staging proof. |
| Backfill/failure behavior | Two statements: insert assets, then insert links, allowing the second statement to see the newly inserted assets. It requires listing-owner equality, parser validity, and Supabase storage existence/folder/MIME/size/non-gate checks; ImageKit relies on parser shape only. If `storage.objects` is not visible to the definer owner, it can silently insert zero assets/links without throwing. Existing registry `canonical_url` is not updated by `on conflict do nothing` on config changes (P6-07). |
| Marketplace compatibility | Old clients calling listing RPCs with valid own assets are still accepted because create/update call the sync/upsert path; invalid/foreign/post-gated assets are rejected at SQL. New clients fail closed if registration RPC is absent, so deployment order must be: apply `0123` and configure origin/backfill before serving the new client. Read compatibility depends on successful staging verification of the sec-definer owner context. |
| ATS/resume auth | `0123:33-136` adds auth.uid()-bound helper wrappers and `0123:142-225` replaces policies/storage policy; privileges revoked from public/anon then granted to authenticated as appropriate. Old 0121 policies/helper grants remain relevant in places (P6-05); runtime owner/RLS behavior is P6-01. |
| Storage metadata/ImageKit assumptions | Supabase path assumes `storage.objects.metadata` is populated by Storage and that upload Content-Type/size semantics are adequate; raw content is not inspected (P6-03). ImageKit assumes `get-imagekit-auth` report fields plus config pinning suffice; actual object existence/size/type is not checked server-side (P6-02). |
| Failure behavior | Most validation failures `raise exception` (fail closed). Invalid config/missing row fails registration closed. However, silent empty backfill and the staging-only definer/RLS question must be checked with expected fixture counts. |

## 10. Findings Summary

Full evidence, attack/reproduction steps, impact, classification, and remediation are in `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md`.

| ID | Severity | Classification | Finding |
|---|---|---|---|
| P6-01 | P2 | Staging-only uncertainty / blocker | `SECURITY DEFINER` ownership, `rolbypassrls`, Storage RLS recursion, and `storage.objects` reads remain unproven at runtime; backfill can silently return zero without an error. |
| P6-02 | P2 | Confirmed code/design defect (residual N-04) | ImageKit Marketplace 5 MB/MIME/size/existence is not enforced server-side; upload JWT does not bind actual content type or size and SQL registration only checks URL shape. |
| P6-03 | P3 | Confirmed code limitation (residual N-04) | Supabase Storage MIME check trusts uploader-declared `metadata.mimetype`; no server-side magic-byte/image validation; size metadata semantics need staging confirmation. |
| P6-04 | P3 | Confirmed behavior / invariant choice | `create_listing`/`update_listing` auto-upsert own assets instead of requiring pre-registration; server validation is repeated, so no foreign-asset bypass, but the registration precondition is not strict. |
| P6-05 | P3 | Confirmed hardening defect | Legacy 0121 ATS `SECURITY DEFINER` helpers exposing caller-supplied `p_user` remain executable by authenticated and provide an authorization-membership oracle. |
| P6-06 | P3 | Confirmed configuration defect / operational note | `max_image_bytes` permits up to 10 MiB while the documented/client/Edge Marketplace cap is 5 MiB; `configure_marketplace_media_origin` is not granted to `service_role` (owner/SQL editor only). |
| P6-07 | P3 | Confirmed robustness defect | Backfill `on conflict do nothing` does not refresh existing registry `canonical_url` or listing images after config change; silent zero-row behavior as above. |
| P6-08 | P3 | Confirmed design/privacy limitation | ImageKit Marketplace objects are public CDN (`isPrivateFile:false`, `/campus/public/marketplace`), including for college-audience listings; listing visibility does not gate CDN bytes after URL disclosure. |
| P6-09 | P3 | Test coverage limitation (N-05 residual) | Local tests are mocked/source-shape checks; no real PostgreSQL/RLS/PostgREST/Storage/ImageKit integration tests, and no dedicated in-flight session-clear/concurrency test. |

**N-01 through N-05 disposition:**

| Condition | Pass 6 result | Disposition |
|---|---|---|
| N-01 | Static `storage.objects` self-join removed from `can_view_media_object`; registry checks present | Static fix confirmed; **staging condition P6-01 remains open** |
| N-02 | Origin/tenant pinning in SQL and TS; config is NULL/fail-closed until explicitly configured | **Resolved statically**; run `configure_marketplace_media_origin` and align env in staging |
| N-03 | Cooldown test expectations corrected; focused/full suite pass | **Resolved** |
| N-04 | Metadata size/MIME checks added for Supabase, ImageKit purpose checks added | **Partially resolved**; P6-02 and P6-03 remain; decide fix vs explicit risk acceptance |
| N-05 | Executable mocked-`fetch` tests for `defaultPostLookup` and fail-closed client RPC added | **Partially resolved**; P6-09 and isolated staging integration remain |

## 11. Isolated Staging-Only Verification Register

Do **not** run these against production/staging with real users or production credentials. Use an isolated staging project or disposable clone. Capture SQL role/ownership output, fixture IDs, expected vs actual counts, and HTTP statuses; never record JWTs, service keys, private keys, or real user data in evidence.

| ID | Staging check | Expected / evidence |
|---|---|---|
| **SV-01** | Inspect `pg_proc.proowner`, `pg_class.relowner`, `pg_roles.rolcanlogin`, `rolsuper`, `rolbypassrls`, and `pg_class.relrowsecurity` for `storage.objects`, `public` Marketplace/ATS/Career tables, and all new/replaced `SECURITY DEFINER` functions. Confirm `search_path` settings and qualified calls. | Function owner roles have intended table privileges and effective RLS bypass/ownership; no unexpected non-owner/non-bypass role. Record role names. |
| **SV-02** | On disposable staging after `0122`, apply `0123`; re-run `0123` (or apply to a second clone) to test idempotency and transaction behavior. | No duplicate function overloads, policy errors, grant drift, or transaction leftovers; seed/config row is single `id=1`; re-run succeeds. |
| **SV-03** | Run real Storage `SELECT`/`createSignedUrl` and `can_view_media_object` calls as owner, same-college viewer, global viewer, other-college user, anonymous, moderator, and suspended user for post media, private club, draft/removed/sold listings, and deleted/missing objects. | No `42P17` recursion, no unexpected allow; owner/mod/eligible viewer allows per policy, unauthorized returns deny/404. Check `storage.objects` reads inside functions return expected rows. |
| **SV-04** | Inspect and test `marketplace_media_config`: as `anon`/`authenticated`, attempt SELECT/INSERT/UPDATE and execute `configure_marketplace_media_origin`; as deployment owner/SQL editor, configure an isolated staging origin/endpoint; verify `NULL`/mismatch fails closed; verify max cap behavior and allowed localhost flags. | Client roles are denied config read/write and configure execute; owner can configure; NULL/mismatch rejects registration; config cap matches product decision (5 MiB or explicit exception). |
| **SV-05** | Inspect actual `storage.objects.metadata` after legitimate uploads and after direct Storage API uploads with mismatched `Content-Type`/extension and oversized bytes in an isolated folder. Confirm whether Storage updates `mimetype`/`size` as assumed, and test registration. | Documented behavior for MIME/size is confirmed; raw non-image bytes are not accidentally accepted as valid image; record whether Content-Type and size fields are trustworthy for the threat model. |
| **SV-06** | Real `get-imagekit-auth` calls for all purposes/audiences, including `marketplace` with `college` (must reject), disallowed MIME, missing/oversized fields; inspect returned JWT claims; attempt actual ImageKit upload with token (in isolated account) using mismatched content/size, wrong folder/fileName/privacy. | Token claims bind folder/file/privacy/useUniqueFileName; wrong claims are rejected by ImageKit. Empirically record whether misdeclared contentType/size upload succeeds and what account limits apply; verify CDN headers and actual object existence. |
| **SV-07** | Real PostgREST/JWT Marketplace lifecycle: upload -> register -> create draft -> activate -> update image list -> mark sold/removed -> delete, with two users and both Supabase/ImageKit paths. Test missing RPC `PGRST202`, invalid/non-UUID result, direct create/update with foreign asset, post-gated asset, unregistered own asset, cross-user asset reuse, and >8/oversized/disallowed URLs. | Valid owner flow succeeds and registry links match listings; foreign/post-gated/invalid assets fail; missing/failed registration does not continue; document auto-upsert behavior and orphan objects. |
| **SV-08** | Execute `backfill_marketplace_media_assets()` with staging-only legacy fixture rows: valid own Supabase media, valid own ImageKit URL, cross-owner URL, post-gated URL, traversal/restricted/B2/query URLs, bad metadata, >5 MB, and duplicates. Run twice. Inspect inserted assets/links and returned count. | Only valid own assets/links inserted; no cross-user/post-gated linkage; idempotent second run inserts no duplicates; **verify expected nonzero count**; if zero due RLS visibility, treat as P6-01 failure. |
| **SV-09** | Change staging config origin/endpoint (or simulated second deployment) and rerun `configure`/backfill; inspect existing registry `canonical_url` and listing `images`. | Confirm whether old canonical URLs remain stale, client fails closed, and whether a corrective data migration is needed (P6-07). |
| **SV-10** | Real `get-media-url` requests with caller-owned JWT for: another user's restricted ImageKit post/thumb, private B2 video, chat media, arbitrary private key/wrong tenant/unconfigured provider, Marketplace listing URLs, and legitimate visible post/event/ad media. Verify `authorize_media_access` definition body is 0119-only and real `defaultPostLookup` RPC behavior, including fallback only when missing. | Unauthorized restricted/provider/listing requests return 404/deny; legitimate visible media signs; no service-role credentials used; `PGRST202`/404 fallback still requires caller RLS and `is_published`; inspect post/auth allow/deny matrix. |
| **SV-11** | Real ATS/resume RLS matrix after `0123`: applicant, org member roles (owner/admin/recruiter/reviewer/interviewer), placement-cell member, unrelated authenticated user, anon; query applications, interviews, assessments, feedback, messages, placement drives, and `career-resumes` Storage object SELECT/signing. Also call the legacy `can_access_application(uuid, uuid)` etc. helpers through PostgREST with another user ID. | No `42P17`; only authorized roles see rows/resumes; old p_user helpers are confirmed exposed or revoked per decision (P6-05); no cross-tenant/application data leak. |
| **SV-12** | Browser/isolated staging auth-session test with two accounts: cause a signed-media request to be in flight, clear session/switch accounts, and verify old signed URLs are not served from store/cache or rendered for the new account. Check cooldown expiry with a controllable timing setup and log no secret URL/token. | Stale epoch cannot repopulate store; next account does not receive prior user's signed media; cooldown blocks retries until expiry/manual refresh; production clock remains real clock. |

## 12. Reviewer Attestation

- Reviewed the specified code and prior reports independently.
- Executed only local, read-only/ non-database verification commands and tests; no SQL, migration, remote Supabase/Storage/ImageKit/B2 operation, deployment, payment, cleanup, or destructive action was run.
- No secrets were exposed or written into this review.
- No source, migration, test, configuration, or existing document was modified; only `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md` were created.
- Final disposition: **PASS WITH CONDITIONS** - Pass 6 static remediation is directionally correct and the local suites pass, but production sign-off remains conditioned on the isolated staging register and resolution/risk acceptance of P6-01 through P6-09.
