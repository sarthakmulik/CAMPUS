# Post-QA Remediation Pass 5 - Independent Security Findings

**Date:** 2026-12-24  
**Candidate reviewed:** `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`, Marketplace upload/listing flows, `get-media-url` / `get-imagekit-auth` handlers, ATS/resume policies, and local tests  
**Companion report:** `docs/POST_PASS5_INDEPENDENT_SECURITY_REVIEW.md`  
**Overall verdict:** **PASS WITH CONDITIONS** (F-01/F-02 statically remediated; N-01 staging verification blocker, N-02/N-04 hardening conditions, N-03 test reconciliation required)  
**Scope constraints honored:** static inspection and local tests only; no SQL/migrations executed; no staging/production DB/storage/users changed; no source/test/config/existing docs modified; only the two Pass 5 deliverables written.

**Severity scale:** P0 critical; P1 high-risk access-control or migration failure; P2 functional/security defect or verification blocker; P3 minor concern / test or hardening gap.

---

## 1. Findings Register

| ID | Severity | Status | File / object | Short title |
|---|---|---|---|---|
| **F-01** (Pass 4, re-review) | **P1** | **Resolved statically; staging condition N-01** | `0123:232-324,326-630,633-956,963-1073`; `0051:174-176` | Raw `marketplace_listings.images` trust removed; server-managed registry closes cross-user private media grant |
| **F-02** (Pass 4, re-review) | **P1** | **Resolved statically** | `0119:602-697`; `0123` (no override); `get-media-url/handler.ts:366-504` | `authorize_media_access` has no Marketplace branch; restricted ImageKit/B2 cannot be signed via listings |
| **F-03** (Pass 4, re-review) | **P2** | **Partially resolved / test debt** | `supabase/tests/phase3_hybrid_media.test.ts:392-404`; `src/lib/signedMedia.ts:33,37,405-411,430` | Focused Pass 5 tests pass, but full suite fails on stale cooldown count expectation (see N-03) |
| **N-01** | **P2** | **Open - staging verification blocker** | `0123:389-474,423,567,610,744,963-1073,1033-1035` | `SECURITY DEFINER` functions query `storage.objects` inside `storage.objects` RLS policy context; owner/`BYPASSRLS` behavior unverified |
| **N-02** | **P2** | **Open - hardening** | `0123:326-384,354-358,369-383`; `src/lib/marketplaceMediaAuth.ts:26-30,103-134` | Loose host/tenant parsing accepts arbitrary ImageKit tenant and any `*.supabase.co` canonical public URLs |
| **N-03** | **P3** | **Open** | `supabase/tests/phase3_hybrid_media.test.ts:399,404`; `src/lib/signedMedia.ts:405-411` | Full-suite failure: outdated test expectations vs intentional failed-signing cooldown; not a product auth regression |
| **N-04** | **P3** | **Open** | `src/lib/marketplaceMediaAuth.ts:47-65`; `src/lib/marketplace.ts:299-315`; `0123:739-759`; `get-imagekit-auth/handler.ts:118-127` | 5 MB/MIME/extension checks are client/environment-level; server registration does not verify bytes/size directly |
| **N-05** | **P3** | **Open - coverage limitation** | `supabase/tests/phase5_marketplace_media_handler.test.ts:85-94`; `get-media-url/handler.ts:71-155` | Handler test mocks `lookupPost`; real `defaultPostLookup`, PostgREST RPC/RLS, and REST fallback are not executed |

---

## 2. Re-Review of Pass 4 Findings

### F-01 (P1) - RESOLVED STATICALLY (with N-01 staging condition)

- **Original issue:** `can_view_media_object(text)` trusted attacker-chosen strings in `marketplace_listings.images`, so any authenticated user could add a victim's private `media` object path to a listing and obtain Storage authorization.
- **Remediation verified:**
  - `can_view_media_object` (`0123:963-1073`) never reads `marketplace_listings.images`; Marketplace branch (`1030-1071`) joins `marketplace_media_assets` and `storage.objects` with `storage_provider='supabase'`, exact object key = `p_name`, owner-prefix equality, existing `media` storage object, no `post_media_gate`, and authorization from `moderation.read`, asset owner, or an active/clean linked listing matching audience/college.
  - Registry tables (`0123:232-275`) revoke all client insert/update/delete; only `SELECT` is granted; RLS policies (`277-324`) constrain reads.
  - `parse_marketplace_media_ref` (`326-384`) rejects query/fragment/whitespace/traversal/encoded traversal, restricted ImageKit, Backblaze, and non-image extensions; extracts owner UUID from path.
  - `verify_and_upsert_marketplace_asset` (`389-474`) and `assert_listing_payload` (`729-760`) enforce URL owner = `auth.uid()`, storage existence/folder for Supabase, and `post_media_gate` exclusion. `sync_listing_media_assets` (`497-540`) atomically links canonical assets and deletes stale links.
  - Backfill (`544-630`) only links existing listings whose parsed asset owner equals listing owner; Supabase rows additionally require existing object, owner folder, and no post gate.
- **Attack scenarios checked:** cross-user URL in listing images; owner/path confusion; direct registry DML; direct RPC bypassing client validation; draft access; removed/moderation access; cross-college access; post-gate reuse; stale/multi-listing/delete behavior; forged legacy/backfill entries. All cross-user private-media paths are statically blocked; scenario 10 yields N-02 (external public media URL hardening), not a private read grant.
- **Why "-statically":** runtime Storage policy evaluation executes `can_view_media_object` and its new `storage.objects` self-join under Postgres `SECURITY DEFINER` owner context. This cannot be proven without executing SQL; see N-01.
- **Recommended before production:** complete the isolated staging F-01 checks in Review Section 11; confirm no cross-user Storage signing/read and no RLS recursion/empty result.

### F-02 (P1) - RESOLVED STATICALLY

- **Original issue:** Candidate migration's `authorize_media_access` allowed Marketplace listings to authorize restricted ImageKit/B2 signing through `get-media-url`.
- **Remediation verified:**
  - Current `0123` contains no definition of `public.authorize_media_access`; baseline `0119:602-697` remains active. It checks only `posts`, `ad_campaigns`, and `events`, with no Marketplace table reference.
  - `get-media-url/handler.ts` restricted ImageKit (`366-433`) and B2 (`435-504`) branches require configured origin/path matches and authorization from `lookupPost` (or `lookupChatMedia` for chat). Draft-owner bypass (`400-413`) only signs the authenticated caller's own UUID folder and never calls Marketplace logic. B2 post/thumb always calls `lookupPost` (`468-481`). Unknown origins return uniform 404 (`506-507`).
  - A Marketplace listing containing a victim restricted ImageKit or B2 URL cannot satisfy `authorize_media_access`; furthermore `0123` parser rejects restricted ImageKit and Backblaze URLs for Marketplace payloads (`326-384`).
- **Legitimate flows:** existing post/ad/event branches and normal signing remain intact; handler test confirms clean 200 signing for legitimate Bob post ImageKit/B2 (`phase5_marketplace_media_handler.test.ts:112-134`).
- **Staging-only check:** verify deployed database actually has `0119` `authorize_media_access` body (no Marketplace branch) and test handler with real staging JWT/PostgREST; see N-05 coverage limitation.

### F-03 (P2) - PARTIALLY RESOLVED / TEST DEBT

- **Remediation verified:** focused Pass 5 suite passes `17/17`:
  `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts`.
- **Remaining issue:** full suite `331/332` with `phase3_hybrid_media.test.ts:399` expecting `7` signing requests, actual `6`, due intended 60-second cooldown after a revoked signing request; line `404` similarly expects `8` when actual would be `7`. See **N-03**.
- **Assessment:** no product authorization regression is evidenced by the failure, but the repository's full automated suite is not green, so Pass 5 cannot be called fully clean until the stale test expectation is reconciled.

---

## 3. New Findings (Detailed)

### N-01 (P2) - `SECURITY DEFINER` functions query `storage.objects` inside storage RLS policy context; owner/`BYPASSRLS` behavior unverified
**Status:** Open - staging verification blocker  
**Affected code / lines:**
- `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:963-1073` (`public.can_view_media_object(text)`), specifically join `storage.objects` at `1033-1035`.
- Same pattern in `verify_and_upsert_marketplace_asset` (`420-429`), backfill (two CTEs at `565-571` and `608-614`), `assert_listing_payload` (`741-750`).
- Policy invocation: `supabase/migrations/0051_media_lockdown.sql:173-177` creates `"media visible via campaign post"` on `storage.objects` using `public.can_view_media_object(name)`.
- Related ATS/resume helper context: `0123:85-124` (`can_view_career_resume_object`), `140-223`, which rely on SECURITY DEFINER owner semantics across `public` tables and `storage.objects` policy invocation.

**Reproduction scenario (staging only):**
1. In isolated staging after `0119`-`0123`, inspect function owner (`pg_proc.proowner`) and role attributes (`pg_roles.rolbypassrls`, table ownership of `storage.objects`).
2. As an authenticated owner/viewer, call Storage `createSignedUrl` for a registered `media` asset, so PostgreSQL evaluates `"media visible via campaign post"` -> `public.can_view_media_object(name)` -> join `storage.objects`.
3. Also call `register_marketplace_media_asset` / `create_listing` / resume storage SELECT under the deployed role. Observe whether queries succeed, return rows, recurse (`42P17`), or see zero rows because `SECURITY DEFINER` owner lacks effective bypass/privileges on `storage.objects`.

**Evidence:** all static references were checked; no other migration in the repository queries `storage.objects` inside `SECURITY DEFINER` functions. `can_view_media_object` is SECURITY DEFINER (`0123:965-969`) and joins `storage.objects so` at `1033-1035`, while the function is invoked by a `storage.objects` SELECT policy from `0051:174-176`. If the function owner does not bypass RLS on `storage.objects`, evaluation can re-enter storage RLS (potential `42P17` recursion) or be filtered/denied. If the owner does bypass RLS (typical privileged migration owner), behavior should work, but this depends on actual Supabase role membership/ownership and cannot be established statically.

**Impact:** potentially complete failure of Marketplace image read/sign authorization, backfill registration, listing validation, or a repeat of the `42P17` recursion error class that `0123` is intended to eliminate. This is an availability/functional correctness risk and blocks unconditional approval; it is not by itself a bypass of F-01/F-02 static logic.

**Recommended correction:** verify in isolated staging. If owner does not bypass storage RLS, remove the `storage.objects` join from RLS-invoked functions (registry rows are only created after verified upload existence/write checks; object deletion naturally means storage fetch fails), or route existence checks through a dedicated privilege boundary that is proven to bypass storage RLS. Document the required function/table owner privileges explicitly in the migration and staging checks. Do not test by weakening RLS on `storage.objects` or making buckets public.

---

### N-02 (P2) - Loose URL host/tenant validation permits external ImageKit tenant and arbitrary `*.supabase.co` canonical URLs
**Status:** Open - hardening  
**Affected code / lines:**
- SQL parser: `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql:326-384` (`parse_marketplace_media_ref`):
  - Supabase regexp at `354-358`: `^(?:https://[^/]+\.supabase\.co|http://localhost...)/storage/v1/object/(?:public|authenticated)/media/<uuid>/<file>...$` accepts **any** `*.supabase.co` project host and local HTTP.
  - ImageKit regexp at `370-374`: `^https://ik\.imagekit\.io/([^/]+)/campus/public/(posts|marketplace)/<uuid>/<file>...$` accepts **any tenant segment** `([^/]+)`.
  - ImageKit branch canonical URL preserves that host/tenant (`380`); `verify_and_upsert_marketplace_asset` has no existence/tenant verification for ImageKit (storage check only under `if v_ref.storage_provider = 'supabase'`, `420-438`).
- Client parser: `src/lib/marketplaceMediaAuth.ts:26-30,103-134` (`parseMarketplaceMediaUrl`): any `*.supabase.co` host at `103`; any ImageKit tenant at `118-133`.
- Registry `canonical_url` check at `0123:237` only checks non-empty/length <= 512, not configured host/tenant.

**Reproduction scenario (static / staging):**
1. As authenticated user Alice (UUID `A`), call `register_marketplace_media_asset` with:
   `https://ik.imagekit.io/attacker/campus/public/posts/A/tracker.jpg`
   (or attacker tenant path with any filename). Parser extracts `owner_id=A`; no ImageKit existence check; upsert succeeds. Alice then saves a listing with this image; viewers receive an `<img>` URL directly from attacker's ImageKit tenant because client `isRestrictedImageKitUrl` only signs `/campus/restricted/`, so public ImageKit URLs pass through.
2. Or Alice uploads a local object at `<A>/local.jpg` then registers:
   `https://attacker-project.supabase.co/storage/v1/object/public/media/A/local.jpg`.
   Parser extracts object key `A/local.jpg`; local storage existence passes; canonical URL keeps attacker host. (Client signing path uses local `media` path, but canonical URL contract is still untrusted; other consumers/rendering paths could navigate/display the external URL.)

**Evidence:** regexes/code cited above; `verify_and_upsert_marketplace_asset` only checks `storage.objects` in Supabase branch (`420-429`); handler/tests only exercise `IK_ENDPOINT`/B2 configured origins and do not constrain SQL parser tenant. Backfill also accepts existing ImageKit rows with any tenant (`550-592`).

**Impact:** defeats the intended "Listing images must be uploaded through CAMPUS" invariant for public ImageKit/external project URLs. An attacker can host/change listing image content outside CAMPUS moderation controls, track every listing viewer through unique remote image requests, and bypass expected ImageKit tenant storage lifecycle. It does **not** grant private `media`, restricted ImageKit, or private B2 object access/signing because `can_view_media_object` Marketplace branch only uses `storage_provider='supabase'` plus local `storage.objects` existence, and `get-media-url` restrictively checks configured origin/prefix and `authorize_media_access`. So this is P2 integrity/moderation/privacy-tracking, not a recurrence of F-01/F-02 private read.

**Recommended correction:** pin accepted origins to the deployment's configured CAMPUS Supabase project URL and ImageKit endpoint/tenant. In SQL, use a migration-configured constant/settings table/helper maintained from deployment config (or restrict Marketplace assets to Supabase bucket objects verified by `storage.objects`), and in TS compare parsed origin/tenant against configured `supabaseUrl`/ImageKit endpoint. For ImageKit, additionally verify existence/provenance (e.g., upload auth response/token or HEAD/API check) before registration, and reject localhost hosts outside dev. Re-run parser/backfill tests after pinning.

---

### N-03 (P3) - Phase 3 media test expectations are stale relative to QA-002 failed-signing cooldown (full suite `331/332`)
**Status:** Open (test defect, not product security regression)  
**Affected code / lines:**
- `supabase/tests/phase3_hybrid_media.test.ts:392-404`, failing assertion at line `399`, second stale assertion at line `404`.
- Cooldown implementation: `src/lib/signedMedia.ts:33` (`FAIL_COOLDOWN_MS = 60 * 1000`), `37` (`failedUntil`), `405-411` (`enqueueSignedMedia` skip during cooldown), `430`/`444`/`452`/`465-469` (failure cooldown behavior).

**Reproduction scenario:**
1. Run `npx tsx --test supabase/tests/phase3_hybrid_media.test.ts` or full suite.
2. Test initial mixed resolve and cached re-resolve make 4 requests; `refreshSignedMedia` generation 2 makes request 5; revoked refresh fails making request 6, storing failed cooldown.
3. Immediate `resolveSignedMediaList([publicB2])` at `396-399` asserts request count `7`, but cooldown guard intentionally suppresses request -> actual `6`; upstream `blocked=true`/blank URL assertions still pass.
4. After `clearSignedMediaSession()`, re-resolving restricted ImageKit at `401-404` makes request 7 (not asserted 8, because request 7 was never made).

**Evidence:** full suite result `332 tests, 331 pass, 1 fail`; failure text `not ok 318 ... expected 7, actual 6`; `git diff -- src/lib/signedMedia.ts` shows QA-002 intentionally added `FAIL_COOLDOWN_MS`, `failedUntil`, and guards in `enqueueSignedMedia`, `prefetchSignedMedia`, `useSignedMedia`. Cooldown is the correct product behavior to stop HTTP 400 signing retry storms; no authorization/private URL exposure occurs.

**Impact:** CI/local suite is red; could mask real regressions and blocks claiming clean test completion. No runtime private-media access or signing bypass is introduced by the cooldown.

**Recommended correction:** update `phase3_hybrid_media.test.ts` expectations to assert `signedRequests.length === 6` immediately after failed refresh (and explicitly assert cooldown suppression), then `7` after `clearSignedMediaSession` re-sign. Alternatively add an injectable clock/test override for `FAIL_COOLDOWN_MS` so testing retry-after-cooldown is deterministic. Do not remove/shorten production cooldown just to satisfy old expectations. Re-run full suite after correction; only test files/approved test harness changes, not production authorization logic.

---

### N-04 (P3) - Marketplace MIME/size/content constraints are not fully enforced server-side at registration
**Status:** Open - hardening  
**Affected code / lines:**
- Client validation: `src/lib/marketplaceMediaAuth.ts:47-65` (`validateMarketplaceImageFile`: MIME set, extension consistency, size <= 5 MB); `src/lib/marketplace.ts:299-315` calls it before upload.
- Server-side URL/shape validation: `0123:729-760` (`assert_listing_payload` parse loop) and `389-474` (`verify_and_upsert_marketplace_asset`) enforce image extension via parser regex, owner, existence/gate; **no size or actual byte/MIME check**.
- Upload server paths: `supabase/functions/get-imagekit-auth/handler.ts:106-127` allows ImageKit default max 15 MB (`DEFAULT_MAX_BYTES = 15*1024*1024`, configurable `IMAGEKIT_MAX_UPLOAD_BYTES`), not 5 MB; legacy Supabase `media` bucket upload policy (`0002_real_feed.sql:96-99`) enforces only own folder, not Marketplace size/MIME.
- `src/services/mediaUploadService.ts:371-400` compresses/validates before upload for normal client path, but direct caller/REST/Function bypasses that path.

**Reproduction scenario (staging or dev only):**
1. Obtain a valid caller JWT and invoke `get-imagekit-auth` directly (or upload directly to Supabase `media` own folder) with a `.jpg`-named file larger than 5 MB or with non-image bytes but an allowed extension; ImageKit auth permits up to 15 MB if MIME header passes.
2. Call `register_marketplace_media_asset`/`create_listing` with the resulting canonical URL (owner UUID matches). Parser accepts extension `.jpg`; Supabase branch checks existence only; ImageKit branch checks shape only. Listing succeeds despite exceeding the client 5 MB/MIME policy.
3. For ImageKit direct call with forged MIME `image/jpeg`, server does not decode/magic-byte verify image content.

**Evidence:** code references above; `0123` validation loop lines `729-760` only calls `parse_marketplace_media_ref` and storage existence/gate; registry table constraints (`232-251`) only constrain URL/object key shape/length. `get-imagekit-auth` max default 15 MB (`handler.ts:33,118-127`), no 5 MB marketplace limit.

**Impact:** direct authenticated caller can store/attach oversized/non-image-content files in Marketplace listings, causing storage/bandwidth abuse and potentially serving unexpected content types; still constrained to own folder/owner prefix and public/private bucket rules, and listing rendering is image-tag oriented. Not an authorization bypass for other users' private media.

**Recommended correction:** enforce Marketplace content limits server-side close to registration/upload: for Supabase optionally verify `storage.objects.metadata` size/mimetype (available via Storage metadata) or bucket policy; for ImageKit use a dedicated marketplace purpose/folder with 5 MB server limit and trusted metadata/provenance check, or perform server-side size/MIME validation/existence check via an Edge Function before issuing a registry-capable token/URL. Add tests for direct oversized/disallowed calls. Until then, document the 5 MB limit as client-side/src upload only.

---

### N-05 (P3) - `get-media-url` executable test mocks `lookupPost` and does not cover real DB/RLS/default fallback
**Status:** Open - test coverage limitation  
**Affected code / lines:**
- `supabase/tests/phase5_marketplace_media_handler.test.ts:85-94` wires `lookupPost` to TypeScript `evaluateAuthorizeMediaAccess`, not `defaultPostLookup` (`supabase/functions/get-media-url/handler.ts:71-155`) or the real `authorize_media_access` RPC.
- Handler fallback `/rest/v1/posts` (`handler.ts:105-155`) is not exercised by handler test; test only covers explicit postId request for Bob and stolen URLs where TS evaluator returns false.
- F-02 test states `0123` relies on `0119` function body; actual PostgREST function definition/grants/RLS are not inspected at runtime.

**Reproduction scenario:** in a deployment where `authorize_media_access` was accidentally altered or the REST fallback behaves differently under posts RLS, the Pass 5 unit test would still pass because `lookupPost` is a TS stub. Conversely, `defaultPostLookup` code path could break while tests remain green.

**Evidence:** test code wires custom `lookupPost` at lines 85-94; `createGetMediaUrlHandler` accepts injected deps (`handler.ts:214-221`), and production uses `defaultPostLookup` (`261`). All 17 focused tests pass, but they do not execute Postgres/Supabase.

**Impact:** no identified auth bypass, but runtime confidence is overstated if unit tests are treated as proof of deployed RPC/RLS or fallback behavior; this is why Review B remains conditional on staging.

**Recommended correction:** add an isolated staging/integration test or test double for `defaultPostLookup` (mock `fetch` for RPC success/404/PGRST202 + REST fallback, assert headers/body/payload filtering), and verify deployed `authorize_media_access` and storage policies in staging. Do not rely solely on TS policy mirror.

---

## 4. Checks Explicitly Requiring Isolated Staging (Not Run Here)

Because no SQL/migration execution or remote DB/storage changes were permitted, the following remain **unverified** and must be executed only in an isolated staging environment with sanitized test data:

1. Apply `0119`-`0123` cleanly; confirm migration `0123` transaction succeeds, all function signatures/grants/policies/tables/indexes/FKs exist, backfill counts are valid, and schema is re-runnable/idempotent.
2. **N-01:** inspect function owner/`BYPASSRLS`/storage table ownership and execute `can_view_media_object`, `verify_and_upsert_marketplace_asset`, `assert_listing_payload`, `can_view_career_resume_object`, and Storage `createSignedUrl`/SELECT under realistic user roles; confirm no `42P17`, no empty storage checks, and expected allow/deny.
3. **F-01 end-to-end:** real Storage signing/fetch tests for owner, same-college active clean listing viewer, global viewer, other-college denial, draft denial, removed/moderation denial, post-gate denial, anonymous denial, deleted object/link denial, cross-user registration denial, and legacy backfill skips.
4. **F-02 end-to-end:** real Edge `get-media-url` calls with victim restricted ImageKit/B2 URLs absent from posts; confirm 404, and confirm legitimate post/event/ad URLs still 200. Verify deployed RPC body has no Marketplace branch and `defaultPostLookup` path works.
5. **ATS/resume policies:** test applicant, assigned reviewer, interviewer panelist, placement-cell verified member (consented vs unconsented), other org member, withdrawn application, and anon against `opportunity_applications`, `opportunity_interviews`, dependent ATS tables, and `career-resumes` storage; confirm no recursion and scoped allow/deny.
6. Verify `storage.buckets.public=false` for private buckets (`media`, `career-resumes`, etc.) and no weakening of unrelated storage policies/grants.
7. Re-run focused and full tests after N-03 test fix; add a deterministic test for cooldown expiry (clock injection) and `defaultPostLookup` fallback (N-05). For N-02/N-04, implement or explicitly risk-accept origin/tenant pinning and server-side MIME/size/content checks, then regression test parser/backfill/upload paths.

---

## 5. Attestation and Disposition

- No SQL or migration was executed.
- No production/staging database, storage, credentials, users, records, payments, deployments, commits, or pushes were touched.
- No source, SQL, tests, config, or existing docs were modified.
- Only the two required Pass 5 deliverables were created: `docs/POST_PASS5_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS5_INDEPENDENT_SECURITY_FINDINGS.md`.

**Final disposition:** **PASS WITH CONDITIONS** - Pass 4 F-01/F-02 are statically remediated by `0123`; production approval is conditioned on isolated staging verification (especially N-01), resolution or explicit risk acceptance of N-02/N-04, and test reconciliation for N-03 (plus N-05 coverage improvement).
