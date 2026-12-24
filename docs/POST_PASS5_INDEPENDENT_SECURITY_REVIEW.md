# Post-QA Remediation Pass 5 - Independent Security Review

**Date:** 2026-12-24  
**Reviewer scope:** Independent verification of Pass 5 remediation for Pass 4 findings **F-01 (P1)**, **F-02 (P1)**, and **F-03 (P2)** in `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` and the associated Marketplace media / upload / Edge Function code.  
**Companion findings register:** `docs/POST_PASS5_INDEPENDENT_SECURITY_FINDINGS.md`  
**Method:** Static inspection plus local executable tests only. No SQL or migration was executed; no staging/production database or storage was accessed; no users/records/storage objects were created, changed, or deleted; no deployment, commit, or push was performed.

---

## 1. Overall Verdict

## **PASS WITH CONDITIONS**

The two Pass 4 access-control blockers are **statically remediated as designed**:

- **F-01 (P1): remediated in code, conditional on isolated staging verification.** The rewritten `public.can_view_media_object(text)` no longer reads raw `marketplace_listings.images`; it authorizes Marketplace `media` objects only through the server-managed registry (`marketplace_media_assets` / `marketplace_media_asset_links`), with owning-storage-object, owner-prefix, `post_media_gate`, active/clean listing, audience, and owner/moderation checks.
- **F-02 (P1): remediated in code.** `0123` does **not** define or alter `public.authorize_media_access(text, uuid)`. The active function remains the `0119` baseline, which checks only `posts`, `ad_campaigns`, and `events` - never `marketplace_listings`. `get-media-url` therefore cannot authorize restricted ImageKit or private B2 media through a Marketplace listing.
- **F-03 (P2): partially resolved / verification incomplete.** The new focused Pass 5 tests pass `17/17`, but the full repository suite is `331/332` with one failure in `supabase/tests/phase3_hybrid_media.test.ts:399`. Investigation shows this is an outdated test expectation interacting with the intentional QA-002 failed-signing cooldown, not a new signing/authorization regression. Line 404 carries the same stale expectation and would also fail once line 399 is corrected.

**Conditions before production approval:**

1. **N-01 (P2, staging verification blocker):** prove in isolated staging that `SECURITY DEFINER` functions in `0123` can read `storage.objects` without RLS recursion or empty results under the actual migration/function owner (PostgreSQL role/owner/`BYPASSRLS` behavior). This is not provable statically.
2. **N-02 (P2, hardening):** pin Marketplace media URLs to the configured CAMPUS Supabase project host and configured ImageKit tenant/endpoint. The current SQL and TS parsers accept any ImageKit tenant and any `*.supabase.co` host, so a user can register an external/attacker-controlled public image URL that satisfies the shape and owner UUID checks.
3. **N-03 (P3, test debt):** reconcile `phase3_hybrid_media.test.ts` assertions at lines 399 and 404 with the intentional 60-second cooldown (or inject a controllable clock), without weakening the cooldown.
4. **N-04 (P3) / N-05 (P3):** address or formally accept server-side MIME/size validation gaps and the handler-test coverage limitation (mocked `lookupPost` rather than real Postgres/RLS/RPC).

No confirmed P0/P1 remote private-media access bypass was found in static review. Production execution is **not** approved until the staging checks in Section 11 are completed and N-01/N-02 are dispositioned.

---

## 2. Verification Evidence

| Check | Result |
|---|---|
| Focused executable tests: `npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts` | **17 tests, 17 pass, 0 fail** |
| Full repository test suite (41 files) | **332 tests, 331 pass, 1 fail** |
| Failing test | `not ok 318 - signedMedia signs BOTH public and college private B2 videos via get-media-url and handles expiry refresh cleanly` (`supabase/tests/phase3_hybrid_media.test.ts:399`, expected `7`, actual `6`) |
| Targeted Phase 3 media tests | **8/9 pass, 1 fail** (same cooldown-count assertion) |
| SQL/migrations executed | **None** |
| Remote DB / Supabase / storage / users / payments touched | **None** |
| Files modified by this review | Only the two Pass 5 deliverables in `docs/`; no source, SQL, test, config, or existing doc was changed |

Static review covered, in current working tree state:

- `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (all 1078 lines)
- Baseline `0119_hybrid_events_and_orgs.sql` `can_view_media_object` (529-597) and `authorize_media_access` (602-697)
- Baseline `0121_advanced_recruitment_ats.sql` helpers/policies/resume storage policy (687-1090)
- Baseline `0019_marketplace.sql` validation/RPCs/RLS/grants
- Baseline `0051_media_lockdown.sql` storage policy invoking `can_view_media_object`, and `0002_real_feed.sql` media upload policies
- `src/lib/marketplaceMediaAuth.ts`, `src/lib/marketplace.ts`, `src/lib/signedMedia.ts`, `src/lib/db.ts` (`uploadMedia`), `src/services/mediaUploadService.ts`
- `src/components/CreateListingWizard.tsx`, `src/components/ListingDetail.tsx`
- `supabase/functions/get-media-url/handler.ts`, `supabase/functions/get-imagekit-auth/handler.ts`
- `supabase/tests/phase5_marketplace_media_handler.test.ts`, `src/lib/postQaRemediation.test.ts`, `supabase/tests/phase3_hybrid_media.test.ts`

---

## 3. Review A - F-01 Marketplace Media Authorization (`can_view_media_object` / registry)

### 3.1 What changed

`0123` adds:

- `public.marketplace_media_assets` and `public.marketplace_media_asset_links` (`0123:232-265`), with RLS enabled (`267-268`), all direct DML revoked from `public`, `anon`, `authenticated` and only `SELECT` granted (`270-275`), plus owner/moderation and scoped-link SELECT policies (`277-324`).
- Owner-prefix constraints on `marketplace_media_assets` (`240-251`) and provider/key uniqueness (`239`).
- `parse_marketplace_media_ref(text)` (`326-384`), limiting accepted Marketplace URLs to `media` bucket object URLs or public ImageKit `posts`/`marketplace` URLs, rejecting query/fragment/whitespace/traversal/restricted/Backblaze URLs.
- `verify_and_upsert_marketplace_asset(uuid,text)` (`389-474`) and `register_marketplace_media_asset(text)` (`478-495`); the latter is the only exposed registration RPC and binds owner to `auth.uid()`. The internal verifier is revoked from clients (`476`).
- `sync_listing_media_assets(...)` (`497-540`), revoked from clients (`542`), called only from `create_listing`/`update_listing`, registering assets and removing stale listing links (`524-537`).
- Server-side `assert_listing_payload` / `create_listing` / `update_listing` validation and canonical rewriting (`633-956`).
- Backfill in two statements (`544-630`) for existing listings, requiring listing-owner equality, storage object existence + owner folder + no `post_media_gate` for Supabase, or public ImageKit shape.
- Rewritten `can_view_media_object(text)` (`963-1073`): existing `0119` post/club/event branches are preserved, and a new Marketplace branch (`1030-1071`) authorizes only registry assets with an existing `media` storage object, matching owner-prefix, no `post_media_gate`, and either `moderation.read`, ownership, or an active/clean linked listing in the viewer's audience.

### 3.2 Attacker scenario matrix

All conclusions below are from static SQL/TS inspection; runtime PostgreSQL/RLS behavior requires isolated staging (Section 11).

| # | Attacker scenario | Static result | Evidence |
|---|---|---|---|
| 1 | Alice saves Bob's private `media` object URL in her listing images to obtain read/signing visibility | **Blocked** | `0123:738-740` owner equality against `auth.uid()`; `verify_and_upsert` `416-418`; `can_view_media_object` joins registry and ignores raw `marketplace_listings.images` (`963-1073`). Backfill also rejects cross-owner (`560`). |
| 2 | Alice uses her own UUID in a URL but targets a file owned by Bob / shape-confused key | **Blocked** | `storage.objects` lookup requires `bucket_id='media'`, `name=v_ref.object_key`, `foldername[1]=p_owner_id` (`0123:420-429`); registry constraint requires key first segment equal owner (`240-245`); path parser rejects traversal/query/fragment (`346-350`). |
| 3 | Authenticated client directly inserts/updates/deletes registry/asset-link rows via PostgREST to mark Bob's asset or forge a link | **Blocked** | `revoke all on table ... from public, anon, authenticated` plus only `SELECT` grants (`0123:270-275`); no write policies on either table (`277-324`). |
| 4 | Alice bypasses client validation and calls `create_listing`/`update_listing` with a foreign URL, restricted ImageKit URL, Backblaze URL, `..`/`%2e`, query/fragment, non-image extension, or >8 images | **Blocked** (except external tenant issue N-02) | `assert_listing_payload` `725-760` calls `parse_marketplace_media_ref`; parser rejects bad schemes/hosts/paths/extensions (`326-384`); `create_listing`/`update_listing` call it (`813-818`, `917-922`) and rewrite canonical images via sync (`865-868`, `929-930`). |
| 5 | Non-owner views Alice's draft-listing image | **Blocked** | `can_view_media_object:1055` requires `l.status='active'` and `l.moderation_status='clean'` for non-owner/non-mod; owner `1048` allowed only own. |
| 6 | Non-owner views a removed/moderated listing image | **Blocked** | Same `active` + `clean` requirement (`1055-1056`); removed/moderation status fails. Owner/mod remain allowed (`1047-1048`). |
| 7 | Student at another college views a college-only listing image | **Blocked** | `1060-1067` compares `l.college_id` to caller's `profiles.college_id`; global listings `1058`; anonymous rejected by `1037`. |
| 8 | Attacker reuses a private post media object (`post_media_gate`) as a Marketplace image to bypass post audience | **Blocked** | Registration rejects if gate row exists (`431-437`); listing validation rejects (`752-758`); `can_view_media_object` force-excludes gate objects for Marketplace branch (`1041-1045`); post branch still applies original post visibility (`971-994`). |
| 9 | Stale/reordered/removed images, deleted listing, removed asset, draft or multi-listing membership | **Safe semantics** | `sync_listing_media_assets` deletes links not in the current asset id set (`532-537`); deleting listing cascades links (`259`); deleting asset cascades links (`258`); visibility requires at least one active/clean matching linked listing (`1049-1069`); owner-only asset with no public link is not visible to others; deleted storage object fails existence join (`1033-1035`). |
| 10 | Legacy tampered rows or forged URL registration / external media hosting | **Cross-user blocked; external-tenant hardening gap N-02** | Backfill owner-equality + gate/existence (`544-630`); raw listing images are never trusted by `can_view_media_object`. However `parse_marketplace_media_ref` accepts any `*.supabase.co` host (`354-358`) and any ImageKit tenant segment `([^/]+)` (`370-374`), and ImageKit branch performs no object-existence verification. This does not grant private media read/signing but permits external public image URLs/tracking and post-moderation content changes. |

### 3.3 Assessment

Static logic closes the concrete F-01 attack path: an authenticated user can no longer cause `can_view_media_object(name)` or Storage `createSignedUrl` to authorize arbitrary private `media` objects merely by writing an attacker-chosen URL into a listing. The registry DML lockdown, canonical asset validation, storage owner-prefix enforcement, `post_media_gate` exclusion, and visibility state checks all align.

Two residual risks are not F-01 private-media bypasses:

- **N-01:** `can_view_media_object` now joins `storage.objects` while itself being called by the `storage.objects` SELECT policy (`0051:174-176`). This relies on the `SECURITY DEFINER` owner bypassing storage RLS. If it does not, the marketplace branch may recurse (`42P17`) or always see zero rows. Same owner-context question applies to `verify_and_upsert_marketplace_asset`, `assert_listing_payload`, and the backfill queries (`0123:423, 567, 610, 744, 1033`). Staging verification is mandatory.
- **N-02:** Forged public ImageKit tenant URLs (and arbitrary local-project-existence-backed Supabase host URLs) are accepted as canonical Marketplace assets. This is an integrity/tracking/moderation gap, not a private object access grant.

---

## 4. Review B - F-02 `get-media-url` Authorization

### 4.1 Handler branches reviewed

`supabase/functions/get-media-url/handler.ts`:

- Authenticates caller via `verifyMediaViewer` (`271-275`), rate limits (`277-308`), validates body/TTL/transform (`325-365`).
- **Restricted ImageKit branch** (`366-433`): only when target origin equals configured `IMAGEKIT_URL_ENDPOINT` origin, path starts with configured endpoint path, and relative path matches `/campus/restricted/(posts|thumbs)/<uuid>/<file>` or chat pattern. Requires authenticated caller (`368-370`). For post/thumb, it either allows self-only draft preview (`isDraftOwner = !postId && ownerUid === caller.id`, `400-413`) or calls `lookupPost` and denies if no authorized post row (`403-411`). Chat calls `lookupChatMedia` (`387-398`).
- **Private B2 branch** (`435-504`): only configured B2 origin + configured private bucket prefix and strict object regex. Chat uses `lookupChatMedia`; **every** post video always calls `lookupPost` (`468-481`), including author requests and requests without `postId`.
- **Unknown host/origin** returns uniform 404 (`506-507`).
- `defaultPostLookup` (`71-155`) calls the `authorize_media_access(p_canonical_url, p_post_id)` RPC. The REST `/rest/v1/posts` fallback (`112-154`) runs only when the RPC is missing (`404` / `PGRST202` / "Could not find the function"), under caller JWT/RLS, and re-checks `media_urls`/`thumbnail_url`.

### 4.2 F-02 confirmation

- `supabase/migrations/0119_hybrid_events_and_orgs.sql:602-697` defines `authorize_media_access` with only `posts`, `ad_campaigns`, and `events` branches. There is **no** `marketplace_listings` branch.
- `0123` contains **no** `create or replace function public.authorize_media_access` (verified by source inspection and `src/lib/postQaRemediation.test.ts:383-384`). Therefore a deployed database following migrations `0119`-`0123` keeps the `0119` function.
- A Marketplace listing containing a victim private ImageKit `/campus/restricted/...` or B2 `/posts/(college|public)/...` URL cannot satisfy `authorize_media_access` unless the URL is independently present in a visible published post (or visible ad/event). Creating/editing a listing via `0123` also rejects restricted ImageKit and Backblaze URLs outright (`parse_marketplace_media_ref:349, 369-383`; `assert_listing_payload` calls it).
- Legitimate post/event/ad media still works: ImageKit restricted signs after post lookup (with self-draft preview), B2 signs after post lookup, and `0119` branches for posts/ads/events are unchanged. The handler test confirms clean 200 signing for legitimate Bob post ImageKit and B2 URLs (`phase5_marketplace_media_handler.test.ts:112-134`).

### 4.3 Realism / coverage of executable handler tests

`phase5_marketplace_media_handler.test.ts` exercises the real HTTP handler including auth callback, rate limiter, body parsing, origin matching, signing crypto, and status/body shapes. Its `lookupPost` is **mocked** using the TypeScript evaluator `evaluateAuthorizeMediaAccess` (`85-94`), which mirrors `0119` but does not execute the actual Postgres RPC/RLS, `defaultPostLookup`, or REST fallback. Therefore:

- It is valid evidence for handler branch behavior and regression of the removed Marketplace authorization path.
- It is **not** proof that a real PostgREST/Supabase deployment has the expected `authorize_media_access` function body, grants, or RLS. That requires isolated staging verification (Section 11).

No handler-level Marketplace bypass was found. `isDraftOwner` only allows an authenticated caller to sign a file in their **own** UUID folder (`ownerUid === caller.id`) and only when no `postId` is supplied; it does not allow reading another user's folder. B2 has no equivalent owner bypass.

---

## 5. Review C - Marketplace Upload / Listing Lifecycle

### 5.1 Upload destination and owner binding

- UI `CreateListingWizard.addFiles` (`108-130`) validates client-side MIME/size via `validateMarketplaceImageFile`, then calls `uploadListingImage(identity.id, file)`.
- `uploadListingImage` (`src/lib/marketplace.ts:299-315`) validates the file, calls `uploadMedia(userId, file, { audience: 'public' })`, re-parses the returned URL, asserts owner equality, then calls `register_marketplace_media_asset(p_url)`.
- Hybrid path: `uploadMedia` -> `uploadPostMedia` -> `uploadImageMedia` (`mediaUploadService.ts:420-475`) -> `get-imagekit-auth` server (`get-imagekit-auth/handler.ts:149-171`) binds token folder/file/private flag to `caller.id`, allowing only `/campus/public/posts/<caller.id>/...` (or restricted) for ImageKit, and `get-imagekit-auth` MIME allowlist rejects SVG/HEIC/unsupported types and enforces server env max bytes (default 15 MB).
- Legacy path: `uploadMedia` (`src/lib/db.ts:4614-4644`) uploads to `media` bucket path `<userId>/<timestamp>.<ext>`; storage insert policy from `0002_real_feed.sql:96-99` enforces first folder = `auth.uid()`, and update/delete policies restrict own folder (`101-111`).
- Client-supplied `userId` in the helper cannot by itself cross-read another user's file: ImageKit server uses JWT caller ID; legacy storage RLS enforces caller folder; registry enforces URL owner UUID = authenticated caller.

### 5.2 Registration, create/update, removal and deletion

- `register_marketplace_media_asset` (`478-495`) requires `auth.uid()`, delegates to `verify_and_upsert_marketplace_asset`. Direct DML and internal verifier/sync RPCs are revoked.
- `create_listing` (`780-874`): runs `assert_listing_payload` server validation before insert; validates all images owner/prefix/existence/gate; inserts listing; calls `sync_listing_media_assets`; updates `images` to canonical URLs. Any exception aborts the transaction, so a failed image check rolls back listing creation.
- `update_listing` (`876-956`): owner lookup, status guard (`sold`/`archived` require reopen), server validation, sync links/stale deletion, then updates listing. Removed/replaced images lose links (`532-537`); old asset remains owner-visible only.
- `set_listing_status`/`delete_listing` (baseline `0019`) don't directly touch registry; changing status to non-active/removed changes visibility immediately because `can_view_media_object` reads live `l.status`/`l.moderation_status`; deleting listing cascades links. Storage deletion by owner causes storage join existence check to fail; registry orphan is owner-only metadata and cannot expose another user's object.
- Draft creation: `p_status='draft'` allowed in `assert_listing_payload` (`772-774`); draft assets link and are owner/mod-only (`can_view_media_object:1048-1056`). Publishing later via status RPC makes linked assets visible according to audience/state.
- Failed/partial uploads:
  - Upload fails -> wizard keeps error photo and blocks save (`CreateListingWizard.tsx:112-145, 505-510`).
  - Upload succeeds, registration non-`PGRST202` error -> throws; orphan uploaded object remains in storage, owner-only for Supabase (or public if public ImageKit), no listing link; user can remove error photo.
  - `PGRST202` is ignored (`marketplace.ts:310-312`) to preserve compatibility when migration `0123` is not deployed yet; then legacy baseline accepts/validates loosely. Once `0123` is deployed, the RPC exists and registration errors propagate. Safe deployment ordering is `0123` first, then client; old clients remain accepted by server-side sync/registration.
- Legacy backfill (`0123:544-630`) is two statements so the link insert sees just-inserted asset rows; `on conflict do nothing` makes it idempotent for valid entries. It skips cross-owner, missing Supabase object, wrong folder, and `post_media_gate` conflicts. Invalid legacy rows in `marketplace_listings.images` remain in the raw column but are not authorized by `can_view_media_object`; editing them through new RPCs requires valid shapes.

### 5.3 Validation gaps (N-02, N-04)

- **N-02 (P2):** URL parsing does not pin the ImageKit tenant or Supabase project host. See findings register.
- **N-04 (P3):** the 5 MB / MIME / extension check is primarily client-side (`validateMarketplaceImageFile`); `assert_listing_payload`/`register_marketplace_media_asset` only enforce URL shape/extension and do not inspect object size or content. `get-imagekit-auth` allows up to its env `IMAGEKIT_MAX_UPLOAD_BYTES` (default 15 MB), and direct Storage uploads into the caller's `media` folder are limited by bucket/platform settings, not the 5 MB Marketplace limit. Content bytes are not magic-byte verified server-side. This is a direct-call abuse/storage-hardening gap, not an authorization bypass.

---

## 6. Review D - ATS / Resume Helpers and Policies

### 6.1 Recursion break

`0121` policies performed direct cross-table RLS subqueries on `opportunity_applications` / `opportunity_interviews` (for example `0121:848-870`, `912-924`, `965-996`, `1002-1015`, `1057-1090`), which participated in the reported `42P17` recursion. `0123`:

- Defines `SECURITY DEFINER`, fixed empty `search_path` helpers bound to `auth.uid()`: `is_application_applicant`, `has_applied_to_opportunity`, `has_interview_access_for_application` (`31-83`), and `can_view_career_resume_object` (`85-124`).
- Replaces the direct-subquery policies on `opportunity_applications`, `opportunity_interviews`, `opportunity_application_history`, `opportunity_assessments`, `opportunity_assessment_submissions`, `opportunity_application_messages`, and `career_resumes_select_authorized` on `storage.objects` (`140-223`).
- Revokes helper execution from `public, anon` and grants only to `authenticated` (`126-134`).

### 6.2 Scope and non-regression comparison against `0121`

- Applicant/staff visibility remains equivalent: applicant branch `applicant_id = auth.uid()`, staff via `can_access_application`, interview access via `has_interview_access_for_application`/`can_access_interview`, assessments via `is_org_member` or applicant applied, messages/submissions/history via helpers.
- `opp_applications_select_policy` placement-cell branch (`149-158`) requires consent, non-null drive, verified placement-cell membership, and `can_placement_cell_view_application`; this matches the prior `0121` semantics (`0121:861-869`) because `can_placement_cell_view_application` (`0121:805-836`) itself requires `is_verified_placement_cell_member`. The added direct membership call is redundant but not a regression or a widening.
- `career_resumes_select_authorized` (`0123:215-223`) keeps `bucket_id='career-resumes'`, calls `can_view_career_resume_object(name)`, which checks non-empty auth, own-folder owner access, non-withdrawn applications, `can_access_application`, interview access, and consented placement-cell visibility (`85-124`). Anonymous is denied by policy role `authenticated` and helper `auth.uid() is not null`; cross-org/cross-college access requires the scoped helper paths, not merely knowing the resume path.
- Existing resume insert policy (`0121:1041-1055`) and delete policy (`0120:678-694`) are untouched. Other buckets' policies were not weakened by `0123`.
- `can_view_media_object` retains all `0119` post/club/event branches (`971-1029`) verbatim in behavior, with the new Marketplace branch gated to authenticated users only (`1037`).

**Staging dependency:** the policy recursion removal depends on `SECURITY DEFINER` function owners bypassing RLS on `public` tables and, for the resume/media functions, reading `storage.objects` under the actual owner. This is the N-01 condition.

---

## 7. Review E - Tests and Full-Suite Failure Analysis

### 7.1 Focused Pass 5 tests

Command:

```text
npx tsx --test src/lib/postQaRemediation.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts
```

Result: **17 tests, 17 pass, 0 fail**. These include static SQL-shape assertions, executable policy simulations, URL/MIME validation tests, handler HTTP tests, and the ATS/resume authorization model test.

### 7.2 Full suite result and Phase 3 failure

Full suite: **332 tests, 331 pass, 1 fail**:

```text
not ok 318 - signedMedia signs BOTH public and college private B2 videos via get-media-url and handles expiry refresh cleanly
  supabase/tests/phase3_hybrid_media.test.ts:399
  expected 7, actual 6
```

Investigation (static inspection of `src/lib/signedMedia.ts`, `git diff -- src/lib/signedMedia.ts`, and the test):

1. Initial mixed resolve and TTL-cache hit produce 4 signing requests.
2. First `refreshSignedMedia(publicB2)` after `generation=2` produces request #5.
3. After `revokePublic=true`, second `refreshSignedMedia(publicB2)` fails closed (`null`) and stores `{ url: null, exp: 0, failedUntil: Date.now() + 60_000 }` (`signedMedia.ts:430`, also 444/452/465-469). That is request #6.
4. The test then immediately calls `resolveSignedMediaList([publicB2])` and asserts `signedRequests.length === 7` (`phase3_hybrid_media.test.ts:396-399`). With the QA-002 cooldown, `enqueueSignedMedia` sees the failed entry with `failedUntil > now` and returns without re-requesting (`signedMedia.ts:405-411`). So the count remains **6**; this is the intended "stop HTTP 400 retry storms" behavior added by QA-002. `blocked === true` and `urls[0] === ''` assertions still pass.
5. After `clearSignedMediaSession()`, the test calls `resolveSignedMediaList([restrictedIk])` and expects count **8** (`phase3_hybrid_media.test.ts:401-404`). With the current code, clearing the session drops the cached restricted ImageKit URL; the re-resolve makes request **#7**, not 8. Once line 399 is corrected, line 404 will also be a stale expectation unless request behavior is changed.

**Conclusion:** this is an **outdated test expectation interacting with correct cooldown behavior** (N-03, P3 test defect), not evidence of a signing authorization bypass or a Marketplace/ATS regression. The test should either expect counts 6 and 7 and explicitly assert that the second resolve stayed within cooldown, or inject a controllable clock / use a test hook so retry-after-cooldown is deterministic. It should not weaken the production cooldown.

---

## 8. Review F - Migration `0123` Integrity and Plausibility

Static review of the complete migration:

- **Transaction/idempotency:** wrapped in `begin; ... commit;` (`25`, `1078`); tables/indexes/policies use `if not exists`/drop+create; functions use `create or replace`; backfill uses `on conflict do nothing`; safe to re-run conceptually (grant/revoke and function definitions deterministic).
- **Dependencies:** assumes migrations through `0122` are present: `opportunity_applications` and added columns (`placement_consent_granted`, `placement_drive_id`) from `0121`, `opportunity_interviews`, `placement_drives`, `profiles`, `posts`, `post_media_gate`, `clubs`, `events`, `marketplace_listings`, `storage.objects`, and baseline helpers (`has_op`, `post_visible_to`, `am_i_club_banned`, `is_club_active_member`, `is_event_visible_to`, `can_access_application`, `can_access_interview`, `can_placement_cell_view_application`, `is_verified_placement_cell_member`). All were located in `0019`/`0051`/`0119`/`0120`/`0121`/`0122`.
- **Function signatures / revocation argument lists:** inspected `assert_listing_payload`, `create_listing`, `update_listing`, `parse_marketplace_media_ref`, `verify_and_upsert_marketplace_asset`, `register_marketplace_media_asset`, `sync_listing_media_assets`, helper functions, and `can_view_media_object`; revoke/grant signatures match declared parameter types (including defaults do not change the argument-type signature). All new `SECURITY DEFINER` functions use `set search_path = ''` and schema-qualified references.
- **Grants:** new registry tables have direct DML revoked and only authenticated SELECT; internal RPCs (`verify_and_upsert_marketplace_asset`, `sync_listing_media_assets`) revoked from all client roles; only `register_marketplace_media_asset`, listing RPCs, validation RPC, parser, view helper, and intended authenticated ATS helpers are executable.
- **Policy replacement:** `0123` drops/recreates policy names already introduced in `0120`/`0121`, so no duplicate permissive policy remains for those names. Existing unrelated policies/buckets are not altered; private buckets are not made public. `0123` preserves the `0051` storage policy and `0119` `can_view_media_object` public branches.
- **Backfill safety:** owner-equality filter, Supabase storage existence + owner folder + non-gate filter, ImageKit public-only parser and owner-equality filter; two separate statements to allow snapshot visibility of newly inserted assets; `distinct` + `on conflict do nothing`.
- **Clean-schema plausibility:** `0123` extends only existing post-`0122` objects; no `authorize_media_access` override; new tables reference existing tables with cascading FKs; function bodies compile syntactically under PostgreSQL/PLpgSQL conventions. Runtime proof of RLS-owner behavior and clean-schema application is still required in isolated staging (N-01 / Section 11).

No SQL syntax error, missing dependency, signature mismatch, unsafe grant, or transaction/backfill cross-user path was found in static inspection. The primary migration risk is N-01 (runtime `SECURITY DEFINER` owner/RLS context), which cannot be resolved without executing against an isolated staging database.

---

## 9. Review C/D/A Cross-Cutting: Storage Policy Inventory

- The `media` bucket remains private: `0051_media_lockdown.sql:183` sets `public = false`; no `0123` statement sets it true or updates bucket privacy. `media` SELECT access uses `"media owner reads own on media"` and `"media visible via campaign post"` (`0051:136-176`) calling `public.can_view_media_object(name)`.
- `career-resumes` bucket policy `0123:215-223` gates SELECT through `can_view_career_resume_object`; insert policy remains `0121:1041-1055`; delete policy remains `0120:678-694`. No `0123` weakening of `chat-media`, `resources`, `ad-media`, `avatars`, or `org-verification-docs` policies was observed.
- No new direct table or storage grants were added for anonymous/authenticated users beyond `SELECT` on registry tables and function execution listed above.
- Runtime confirmation that `media`/`career-resumes` remain `public=false` after migration and that no policy conflict exists is included in staging checks.

---

## 10. Findings Summary (detail in companion findings file)

| ID | Severity | Status | Title |
|---|---|---|---|
| **F-01** (Pass 4) | **P1** | **Resolved statically; staged verification condition** | Raw `marketplace_listings.images` trust in `can_view_media_object` replaced by server-managed registry; cross-owner/draft/gate attacks blocked |
| **F-02** (Pass 4) | **P1** | **Resolved statically** | `authorize_media_access` left at `0119` baseline (no Marketplace branch); handler denies Marketplace-only private signing |
| **F-03** (Pass 4) | **P2** | **Partially resolved / test debt** | Focused Pass 5 tests pass; full suite fails on stale Phase 3 cooldown count expectation (`N-03`) |
| **N-01** | **P2** | **Open - staging blocker** | `SECURITY DEFINER` functions query `storage.objects` inside storage RLS context; owner/RLS bypass must be verified |
| **N-02** | **P2** | **Open - hardening** | Loose URL host/tenant matching permits external ImageKit tenant / arbitrary `*.supabase.co` canonical public URLs |
| **N-03** | **P3** | **Open** | Phase 3 media test expectations (`399`, `404`) outdated relative to 60s failure cooldown |
| **N-04** | **P3** | **Open** | Server-side MIME/size/content validation is not enforced for Marketplace image registration |
| **N-05** | **P3** | **Open - coverage** | Handler test mocks `lookupPost`; `defaultPostLookup`/real RPC/RLS not executed |

---

## 11. Checks Requiring Isolated Staging (Not Executed Here)

All of the following are **unverified in this review** because executing SQL/migrations and touching Supabase/staging are prohibited. They must be run only in an isolated staging project after applying `0119`-`0123` cleanly, using temporary test records/objects approved for staging:

1. **Migration apply / transaction:** apply `0123` after `0122`; confirm `begin/commit` succeeds, migration is re-runnable, functions compile, registry tables/indexes/FKs/grants/RLS match source, and backfill counts are plausible with no cross-owner or post-gated entries.
2. **N-01 owner/RLS:** query `pg_proc.proowner`, `pg_roles.rolbypassrls`, and `pg_class.relowner` for `public` tables and `storage.objects`; verify security-definer functions (`can_view_media_object`, `verify_and_upsert_marketplace_asset`, `assert_listing_payload`, `can_view_career_resume_object`, ATS helpers) execute with the intended privileges and do **not** cause `42P17` recursion or empty `storage.objects` existence checks when invoked through Storage policies and RPCs.
3. **F-01 runtime:** with real user JWTs, attempt to attach another user's `media` path via direct RPC; confirm rejection. Verify Storage `createSignedUrl` / fetch succeeds only for owner, active clean same-college/global listing viewers, or `moderation.read`; fails for cross-college, draft, removed/moderation, post-gated, anon, deleted object, and removed link.
4. **F-02 runtime:** call `get-media-url` with another user's restricted ImageKit post/thumb and private B2 video URL while those URLs exist only in attacker Marketplace listings (or nowhere); confirm 404. Confirm legitimate post/event/ad media still signs. Verify deployed `authorize_media_access` body has no Marketplace branch and `can_view_media_object` has all baseline branches.
5. **ATS/resume runtime:** query `opportunity_applications`/`opportunity_interviews`/assessments/messages/storage resume policies as applicant, assigned reviewer/interviewer, placement-cell staff, other org staff, and anon; confirm no recursion, expected allow/deny, withdrawn denial for staff, consent scope, and resume bucket privacy.
6. **Storage policy inventory:** verify `storage.buckets.public=false` for `media`, `career-resumes`, `resources`, `chat-media`, `org-verification-docs` after migration; confirm other bucket policies unchanged.
7. **Backfill/legacy:** seed staging-only legacy listings with valid own Supabase media, public ImageKit, cross-owner path, post-gated path, traversal/restricted/Backblaze path; confirm only legitimate owner assets/links are created and unauthorized rows are skipped.
8. **Client/handler tests:** run focused and full suites in a clean checkout; update `phase3_hybrid_media.test.ts` expectations (or clock injection) only with owner approval; add staging or integration coverage for `defaultPostLookup` fallback and real PostgREST RPC behavior.
9. **N-02/N-04 decision:** decide whether to pin ImageKit tenant/project origin in SQL/client and whether to reject/hard-limit server-side MIME/size/forged public URLs; re-test upload lifecycle if changed.

---

## 12. Reviewer Attestation

- No source code, SQL migration, test, config, or existing documentation was modified by this Pass 5 review.
- No SQL or migration was executed.
- No production or staging database, storage bucket, user, record, payment, deployment, commit, or push was touched.
- Only `docs/POST_PASS5_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS5_INDEPENDENT_SECURITY_FINDINGS.md` were created.

**Final disposition:** **PASS WITH CONDITIONS** - F-01/F-02 remediation is statically sound; N-01 staging proof and N-02/N-04 disposition plus N-03 test reconciliation are required before unrestricted production sign-off.
