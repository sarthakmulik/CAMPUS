# Post-QA Remediation Pass 8 — Independent Security Review

**Date:** 2026-12-24  
**Scope:** Independent audit of Antigravity's Pass 8 remediation across the Marketplace media Edge verifier (`supabase/functions/marketplace-media-verify/`), shared bounded-request/validation/decoder helpers (`supabase/functions/_shared/`), migration `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`, client upload/validation changes (`src/lib/marketplace.ts`, `src/lib/marketplaceMediaAuth.ts`, `src/services/mediaUploadService.ts`), the historical ATS/storage migration dependencies, the required regression suites, and the isolated staging checklist.  
**Companion findings:** `docs/POST_PASS8_INDEPENDENT_SECURITY_FINDINGS.md` (P8-01 … P8-12).  
**Review boundary:** Read-only static inspection, local non-database Node 22 tests/probes, and local `tsc`/build/diff checks only. No SQL or migration was executed; no PostgreSQL, Supabase, Storage, ImageKit, Backblaze B2, staging, or production endpoint was contacted; no deployment, commit, payment, destructive action, or repository cleanup was performed. No application source, SQL, migration, test, configuration, or existing documentation was modified by this review. Only this review file and `docs/POST_PASS8_INDEPENDENT_SECURITY_FINDINGS.md` were created. `graphify update .` was intentionally not run because this is a read-only review and it writes generated artifacts.

## 1. Overall Verdict

**PASS WITH CONDITIONS**

No confirmed P0/P1 private-media authorization bypass was found. Pass 8 materially remediates the Pass 7 findings: legacy backfill no longer inserts trusted `backfill_metadata` rows; `verify_supabase` requires single-use upload intents bound to owner/object/purpose/TTL with database-enforced consumption; image validation now performs real raster decoding with container and GIF bounds; request parsing is bounded before `formData()`/`json()`; distributed rate limiting is atomic and fails closed; ImageKit response checks are strict and fail closed; and all `0120`/`0121` ATS `p_user` oracles and the `can_view_media_object` recursion pattern were replaced with auth-bound, fixed-`search_path` definitions.

That said, unconditional release approval is **not** granted. Independent inspection and local probes confirmed several defects that break claimed Pass 8 invariants — notably a JPEG trailing-polyglot bypass (P8-01), post-verification Storage object mutability without read-time `eTag`/`size` verification (P8-02), response-body reads not covered by `fetchWithTimeout` (P8-03), non-atomic backfill registration/linking with swallowed audit failures (P8-04), and lossy ImageKit orphan-cleanup persistence (P8-07). Additionally, every runtime Gate SV-01–SV-13 remains unverified locally (PostgreSQL ownership/RLS, Deno Edge WASM loading, real Storage metadata/`eTag`, ImageKit API/cleanup, distributed concurrency, real role authorization, and backfill correctness).

## 2. Method And Evidence

- Read first: `docs/POST_PASS7_INDEPENDENT_SECURITY_REVIEW.md`, `docs/POST_PASS7_INDEPENDENT_SECURITY_FINDINGS.md`, `docs/POST_QA_REMEDIATION_PASS8.md`, `docs/QA002_PASS8_SECURITY_HARDENING.md`, and `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md`.
- Inspected the full current migration `0123_qa002_storage_signing_and_ats_rls_fix.sql` (lines 1–2064): ATS helper replacements (`37-266`), career-resume helper/policies (`322-460`), Marketplace tables/constraints/RLS/grants (`470-670`), `parse_marketplace_media_ref` (`672-771`), `is_marketplace_object_conflicting` (`776-812`), `assert_marketplace_image_owned` (`834-952`), `admin_register_verified_marketplace_asset` (`962-1141`), `consume_marketplace_rate_limit` (`1146-1181`), intent RPCs (`1186-1251`), orphan cleanup RPC (`1253-…`), origin configuration (`…`), `backfill_marketplace_media_assets` (`1385-1419` and surrounding), listing payload/create/update, and `can_view_media_object` (`1953-2062`, with read path at `2020-2057`). No SQL was executed.
- Inspected the Marketplace media handler (`supabase/functions/marketplace-media-verify/handler.ts`, 1068 lines), Deno entrypoint (`index.ts`), and shared helpers `imageValidation.ts`, `boundedRequest.ts`, `nodeImageDecoder.ts`, plus `mediaSecurity.ts:parseJsonBody`. Verified historical Storage policies (`0002_real_feed.sql:95-111`, `0051_media_lockdown.sql:170-183`, `0119`/`0120`/`0121` policy definitions) that the new migration must coexist with.
- Ran read-only local probes using Node 22/tsx (reported in findings): JPEG+SVG/HTML trailing-payload acceptance despite appended `FF D9`; deeply nested `__proto__` acceptance; `fetchWithTimeout` timer clearance after headers with an unbounded body read. Probe file remains outside the repository at `C:\Users\prano\AppData\Local\Temp\opencode\pass8_probe.ts`.
- Ran all required focused test files and the full repository suite independently on the current working tree, plus `npx tsc -b`, `npm run build`, and `git diff --check`.

## 3. Independent Verification Results

| Check | Observed result | Comparison with claim |
|---|---|---|
| Focused suites combined (`src/lib/postQaRemediation.test.ts`, `src/lib/careers.pass5.test.ts`, `supabase/tests/phase7_marketplace_media_security.test.ts`, `phase5_marketplace_media_handler.test.ts`, `phase2_media_functions.test.ts`, `phase3_hybrid_media.test.ts`) | **55 tests, 55 pass, 0 fail, 0 skipped** (17+4+16+3+5+10) | Docs claim **focused 45/45** — count discrepancy; tests pass |
| Full suite (42 files under `src` and `supabase/tests`) | **341 tests, 341 pass, 0 fail** | Matches claimed **341/341** |
| `npx tsc -b` | Exit 0 | Pass |
| `npm run build` | Pass | Pass |
| `git diff --check` | Exit 0, CRLF warnings only | Pass |
| Deno runtime | Deno is not installed locally (`deno --version` unrecognized); could not execute | **Not verified** — must remain staging-only |

**Important caveat:** Local decoder tests/probes use Node 22 + `tsx` with `@cf-wasm/photon@0.4.2` (`dist/lib/photon_rs_bg.wasm`) and `modern-gif@2.1.0`, not the Deno Edge runtime. The Deno entrypoint (`marketplace-media-verify/index.ts:5-77`) resolves `npm:@cf-wasm/photon@0.4.2/photon.wasm`, fetches it via `fetch`, and calls `initPhoton`; `DecoderUnavailableError` fails closed. That code path and the actual `npm:` specifier resolution/loading have **not** been runtime-verified. No claim is made that real Deno WASM loading works.

## 4. Audit Area Assessment

### 4.1 Legacy backfill / audit

**Substantially improved but not fully sound.** `marketplace_media_assets` now rejects `'backfill_metadata'`; `backfill_marketplace_media_assets()` no longer inserts unverified rows and only refreshes canonical URLs of already-verified assets/links, reporting `unverified_candidates`. `marketplace_backfill_audit` is service-role-only, RLS enabled, and append-only (`0123:538-561`, audit RPCs), and `backfill_verify` requires `service_role` (`handler.ts` backfill handler auth gate). Candidate processing verifies ownership/listing-provider association, fetches raw bytes with redirects disabled and size caps, and never registers failed/invalid/missing items.

Remaining defects:
- **P8-04:** registration and link are separate RPCs (no transaction); failures after registration leave a registered/unlinked asset; `recordDisposition` and `recordOrphanCleanup` ignore the `{ok}` result from `callServiceRpc`, silently dropping audit writes while response counters increment.
- **P8-05:** partial-failure responses use HTTP `207` (2xx/`Response.ok === true`), and skipped-only batches return `200`, contrary to the documented non-200 failure contract.
- **P8-06:** canonical-URL refresh uses SQL `LIKE` with unescaped object keys and unordered `LIMIT 1`, risking mis-association of listing images.
- **P8-07:** upload-timeout and malformed-`fileId` paths bypass durable cleanup enqueueing; no queue processor exists.
- HTTP `207`/retry behavior, live audit rows, real service-role authorization, real Storage/ImageKit metadata during backfill, and candidate listing accuracy are unverified (SV-01, SV-04, SV-05, SV-06).

### 4.2 Single-use upload intents

**Sound at the DB boundary; operational gaps only.** Creation is service-role-only via `admin_create_marketplace_upload_intent` with a per-user rate check and 5-minute TTL; the object key is server-allocated `<uid>/marketplace/<uuid>.<ext>` and bound to owner/purpose. Consumption in `admin_register_verified_marketplace_asset` is an atomic conditional `UPDATE … WHERE id/owner/object_key AND consumed_at IS NULL AND expires_at > now() RETURNING`, so replay, concurrent double consumption, cross-user reuse, wrong object/bucket/purpose, and expired acceptance all lose at the database boundary. The handler maps intent errors to `409` and other consumption failures to `502`, and a failed verification never registers (consumption occurs within registration). `verify_supabase` also requires a path shaped as `<uid>/marketplace/<uuid>.<ext>`; conflict checks reject `post_media_gate`, club logos/covers, and event covers.

Remaining: **P8-10** (no cleanup of expired/unconsumed intent rows; concurrent presentation of the same valid intent can duplicate download/decode work before one consumption wins) and **P8-09** (per-user bucket only). Real concurrency/RLS atomicity is staging-gated (SV-04, SV-08, SV-09).

### 4.3 Actual image decoding

**Real decode is now required and fails closed, with one confirmed container-validation bypass.** `inspectMarketplaceImageBytes` is async; it enforces `<= 5 MiB` before decode, PNG signature/`IHDR`/chunk CRC32 validation/`IEND` EOF, WebP `RIFF` bounds, GIF block traversal/trailer, dimension cap `4096`, pixel cap `16,777,216`, GIF frame cap `60`, total GIF pixel cap `32M`, and requires a wired decoder (`DecoderUnavailableError` → `503`). Photon decodes still images and `modern-gif` `decodeFrames` decodes GIFs, with decoded frame/pixel checks before expensive full decode.

Confirmed defect: **P8-01** — `probeJpegContainer` (`imageValidation.ts:371-426`) stops scanning at `SOS` and only checks that the buffer's last two bytes are `FF D9`; valid JPEGs with appended `<svg>`/HTML/extra byte plus a trailing fake `FF D9` pass `inspectMarketplaceImageBytes` and decode successfully (confirmed by local probe). Thus the documented JPEG trailing-polyglot rejection is not actually enforced. `P8-08` (deeply nested `__proto__` keys beyond depth 8 in `parseBoundedJson`) is a latent shared-parser gap, not currently exploitable in this handler. Real Deno WASM/GIF runtime behavior is unverified.

### 4.4 Bounded request parsing

**Cap-before-parse is real, but timeout coverage and memory amplification are not as claimed.** `readBoundedRequestBody` / `readCappedStreamBytes` enforce JSON `16 KiB` and multipart `5 MiB + 32 KiB` limits before parsing, validate `Content-Length` when present, support chunked streams with caps, cancel readers on cap/timeout, and avoid `req.formData()`/`req.json()`. `parseBoundedMultipart` caps header/field sizes, rejects duplicate/unexpected fields, multiple files, malformed boundaries, and missing parts; `parseBoundedJson` rejects top-level dangerous keys.

Confirmed defects/limitations:
- **P8-03:** `fetchWithTimeout` (`boundedRequest.ts:463-503`) clears its timer when headers arrive, so `res.text()`/`res.json()` body reads in `callServiceRpc` and ImageKit upload handling run without a deadline (confirmed by probe). Upstream `AbortController` propagation does not cover response bodies.
- **P8-08:** `hasDangerousKeys` returns false at `depth > 8`, letting deeply nested dangerous keys through; latent for current top-level reads.
- **P8-11:** multipart parsing plus handler copying retains roughly 3–4× 5 MiB per concurrent request; per-part headers cap filename input at 4 KiB, and the handler ignores client filenames (server-generated names), so no arbitrary filename is used, but memory amplification remains.
- Stream cancellation/disconnect/OS-level timeout behavior under real Deno HTTP is unverified (SV-09).

### 4.5 Distributed rate limiting

**Atomic and fail-closed; scope and cleanup have limitations.** `consume_marketplace_rate_limit` (`0123:1146-1181`) performs an atomic upsert/increment with `v_count <= v_limit`, clamps limit (`1..10000`) and window (`1..3600`), is service-role-only/RLS-protected, and is invoked by the handler before verification; DB error leads to fail-closed `503`, and over-limit returns `429` with `Retry-After`. The bucket is `mkt-verify:<userId>` only, so multi-account rotation multiplies limits (**P8-09**); old-window delete scans are unindexed; concurrent distributed behavior and real RLS are staging-gated (SV-09).

### 4.6 ImageKit response verification and cleanup

**Response validation is strict; cleanup durability is defective.** The proxy upload path requires `fileId` (`^[A-Za-z0-9._-]{4,128}$`), exact `filePath === expectedObjectKey`, exact integer `size === uploadedBytes`, and `fileType.toLowerCase() === 'image'`, and SQL registration requires non-empty `external_file_id` for `edge_proxy_magic_bytes`. ImageKit is limited to public `/campus/public/marketplace/...` for `global` audiences only; `college` audiences are rejected (`400 imagekit_requires_global_audience`). Cleanup delete is scoped strictly to the server-obtained verified `fileId`.

Defects: **P8-07** — cleanup queue persistence ignores RPC failure; malformed/empty `fileId` skips queueing; upload request timeout (`handler.ts:761-776`) returns `504` without cleanup/enqueueing; queue rows are never processed/resolved. **P8-12** — SQL ImageKit branch does not independently require `external_file_id` and does not compare live MIME to `verified_mime` (handler/SQL registration mostly close this, defense-in-depth). Orphan queue is service-role-only and not client-forgeable. Live ImageKit API/cleanup behavior is unverified (SV-09).

### 4.7 ATS/media authorization changes and historical dependencies

**Code-level remediation is complete and consistent; live RLS is staging-gated.** `0123:37-266` replaces `can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application`, `can_manage_org_careers`, and `can_review_org_applications` (preserving default-arg signatures) with `SECURITY DEFINER` functions using `set search_path = ''`, requiring `auth.uid() is not null and p_user = auth.uid()`, binding inner joins to `auth.uid()`, and granting execute only to `authenticated`. `can_view_career_resume_object` (`322-361`) and resume Storage policies (`377-460`) are auth-bound, preserving applicant/reviewer/interviewer/placement-cell access while removing caller-supplied identity oracles. All defined functions in `0123` use fixed empty `search_path` and schema-qualified references.

Marketplace isolation remains separate from private post/reel/B2/restricted ImageKit media: `parse_marketplace_media_ref` pins origin/ImageKit endpoint, rejects `/campus/restricted/`, B2 hosts, query/fragment/userinfo/backslashes/`..`/percent sequences, and only canonicalizes accepted marketplace URLs. `assert_listing_payload` blocks unregistered URLs and rejects ImageKit for `college` listings on create and `global→college` updates. `can_view_media_object` (`1953-2062`) preserves post/clubs/events visibility and adds Marketplace asset branches for authenticated users (owner/links, active listing, global or same-college, conflict-free) without querying `storage.objects` internally, avoiding the prior recursion.

Confirmed defect spanning this area: **P8-02** — read-path authorization does not re-check live Storage `eTag`/`size`, and existing `members manage own campus media` update policy permits owners to mutate the object after verification/attachment; registration also reads live metadata after decode, creating a same-size TOCTOU. This must be resolved with immutable/version-pinned verified objects or read-time validation. Real role matrix, zero `42P17`, and live Storage metadata behavior are staging-gated (SV-01, SV-02, SV-07, SV-10, SV-11, SV-12).

### 4.8 Full migration `0123`

Inspected without execution: grants/revokes are restrictive (new tables revoked from public/anon/authenticated; RLS enabled; mutation/backfill/audit/cleanup/config RPCs service-role-only; config remains fail-closed until origins are set); constraints reject `'backfill_metadata'` and enforce intent linkage; `SECURITY DEFINER` functions use `search_path = ''`; old `admin_register_verified_marketplace_asset` overloads are dropped so no ambiguity remains; on-conflict registration only updates when existing owner matches; `assert_marketplace_image_owned` fails closed on missing/non-numeric size or missing/mismatched `eTag`/`verified_bytes`, and rejects conflicting listing references; intent consumption is atomic within registration; backfill refresh does not promote unverified rows. Residual migration-level issues are P8-02 (no read-time eTag check/owner mutation), P8-06 (LIKE wildcard/limit 1), P8-12 (ImageKit `external_file_id`/MIME not independently constrained), and the non-atomic multi-RPC backfill flow in P8-04. Actual apply/idempotency, ownership/`rolbypassrls`, duplicate-overload absence, and constraint behavior were not executed (SV-01/SV-02).

### 4.9 Client upload flow

`src/lib/marketplace.ts` / `marketplaceMediaAuth.ts` / `mediaUploadService.ts` wire origin/config pinning, strict MIME/extension/size validation, and `objectPath` uploads to `<uid>/marketplace/<uuid>.<ext>` with `upsert: false`; `uploadListingImage` forces private Supabase intent verification for `college` audiences and routes `global` through the proxy. Not independently browser-tested; real client behavior is unverified.

## 5. Pass 7 Findings Disposition (Historical Baseline → Pass 8 Current Tree)

| Pass 7 finding | Pass 8 status in current tree |
|---|---|
| P7-01 backfill trusted unverified assets | **Remediated** (no `backfill_metadata`, verified-only refresh + service-role backfill); residual P8-04/P8-05/P8-06/P8-07 |
| P7-02 pre-existing own object reuse | **Remediated** (single-use owner/object/TTL intents + conflict checks); residual P8-10 |
| P7-03 header-only image validation | **Substantially remediated** (real raster decode, PNG/WebP/GIF bounds, GIF frame/pixel caps); confirmed JPEG residue P8-01 |
| P7-04 unbounded `formData`/`json` + in-memory limiter | **Substantially remediated** (bounded readers/parsers, DB rate limit, fail-closed); residual P8-03/P8-08/P8-09/P8-11 |
| P7-05 optional ImageKit fields / silent cleanup loss | **Partially remediated** (strict fields fail closed); cleanup durability defects remain P8-07/P8-12 |
| P7-06 residual `0120` `p_user` oracles | **Remediated at code level**; live role/RLS verification SV-12 pending |
| P7-07 public ImageKit for global-only / audience switch | **Remediated/document parity kept**; staging proof SV-10 pending |
| P7-08 fail-open missing `eTag`/size | **Remediated at attach-time**; residual post-attach mutation/read-path gap P8-02 (SV-10 pending) |

## 6. Staging Verification Matrix (SV-01–SV-13)

All gates from `docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md` remain **open/unverified**; none were executed by this review, and no staging/production/Supabase/ImageKit/B2 contact occurred.

| Gate | Runtime dependency | Status | Relevant findings/notes |
|---|---|---|---|
| SV-01 | PostgreSQL `proowner`/`relowner`/`rolbypassrls`/`proconfig` for all new tables/functions and `storage.objects` definer context | **Open** | P8-02, P8-12; no local PostgreSQL |
| SV-02 | Clean apply of `0123` after `0122`; constraints (`backfill_metadata` rejected, intent check, no duplicate overloads) | **Open** | P8-04/P8-12 migration behavior |
| SV-03 | Unconfigured origins fail closed live | **Open** | Static only |
| SV-04 | `anon`/`authenticated` permission denied on config/intents/rate-limits/backfill-audit/orphan queue | **Open** | Static revokes inspected |
| SV-05 | Live `configure_marketplace_media_origin`/`backfill_marketplace_media_assets`: zero promotions, accurate unverified backlog | **Open** | P8-06 wildcard refresh; no SQL run |
| SV-06 | Service-role backfill Edge run: mixed 207/counts/audit rows, verified-only register/link; authenticated 403 | **Open** | P8-04/P8-05/P8-07; no live Edge/Storage |
| SV-07 | Live Storage read/sign matrix across owner/same-college/other-college/global/anon, deleted/conflicted objects; zero `42P17` | **Open** | P8-02 owner mutation; no Supabase |
| SV-08 | Intent-bound Supabase upload, real Deno WASM/GIF load, real raster rejection matrix (including trailing polyglots) | **Open** | P8-01; Deno unavailable locally |
| SV-09 | Live multipart bounds/429/ImageKit sandbox upload, secret non-exposure | **Open** | P8-03/P8-07/P8-09/P8-11; no ImageKit/Deno |
| SV-10 | No auto-upsert, fail-closed `eTag`/`size`, `global→college` guard, post-attach mutation/tamper | **Open** | P8-02 (critical to test) |
| SV-11 | Live `authorize_media_access`/`get-media-url` cross-user isolation (F-02) | **Open** | No live Edge/Supabase |
| SV-12 | Live `p_user` oracle calls return false; zero `42P17` ATS/career-resume queries | **Open** | Real JWT/RLS unverified |
| SV-13 | Two-account browser switching leaves zero cross-user signed URLs | **Open** | No browser/staging |

## 7. Conditions For Release

1. **Fix and re-test Pass 8 control defects:** P8-01 (JPEG EOI/trailing-polyglot), P8-03 (body-read deadline/abort coverage), P8-02 (post-verification Storage mutation and decode→registration TOCTOU), P8-04/P8-07 (backfill atomicity and durable audit/cleanup persistence), and P8-05 (HTTP status contract alignment). Treat P8-01, P8-02, P8-03, P8-04, and P8-07 as release-blocking P2 conditions.
2. **Correct the verification record:** update Pass 8 docs so the focused suite count reflects the observed 55/55 (not 45/45).
3. **Complete SV-01–SV-13 on isolated staging only** (`CAMPUS_STAGING_PROJECT_REF`, guarded by `scripts/staging-guard.mjs`/`staging_guard.test.ts`; never production `ggjdhqokzdidmucvxrgz`), capturing evidence for real PostgreSQL ownership/RLS, real Deno Edge WASM/GIF decoding, live Storage metadata/`eTag`/mutation behavior, ImageKit cleanup, distributed rate-limit concurrency, real role authorization, and backfill correctness.
4. Treat P8-06, P8-08–P8-12 as hardening/operational follow-ups with risk acceptance where appropriate; P8-06/P8-07/P8-09/P8-10/P8-11 should be resolved or explicitly accepted before broad production use.
5. No production approval is granted until the blocking P2 findings are resolved and the staging checklist is fully evidenced.
