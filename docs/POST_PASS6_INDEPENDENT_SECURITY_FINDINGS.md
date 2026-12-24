# Post-QA Remediation Pass 6 - Independent Security Findings

**Date:** 2026-12-24  
**Related review:** `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md`  
**Overall verdict:** **PASS WITH CONDITIONS**  
**Scope:** Independent static review and local non-database tests of Pass 6 remediation for Pass 5 conditions `N-01` through `N-05`. No SQL/migration or remote Supabase/Storage/ImageKit/B2 operation was executed, and no source, SQL, tests, configuration, or existing document was modified. Only this findings file and the companion review file were created by this review.

No confirmed P0/P1 cross-user private-media authorization bypass was found in the Pass 6 static code. Unconditional release approval is not granted. The findings below are split between confirmed code/design defects and issues that can only be proven or ruled out in isolated staging.

## 1. Findings Summary

| ID | Severity | Classification | Finding |
|---|---|---|---|
| **P6-01** | **P2** | Staging-only uncertainty / release blocker | `SECURITY DEFINER` ownership, `rolbypassrls`, `storage.objects` visibility, and Storage/ATS RLS recursion are not proven by static inspection or local tests; backfill can silently return zero rows if the definer cannot see `storage.objects`. |
| **P6-02** | **P2** | Confirmed code/design defect (residual `N-04`) | ImageKit Marketplace uploads do not have enforceable server-side 5 MB/MIME/content/existence verification. The upload token is issued from caller-declared `contentType`/`fileSize` and does not bind them; SQL registration only checks URL shape/tenant/owner, and `assert_marketplace_image_owned` has no ImageKit branch. |
| **P6-03** | **P3** | Confirmed code limitation (residual `N-04`) | Supabase Marketplace validation trusts uploader-declared `storage.objects.metadata->>'mimetype'` and does not inspect raw bytes. Uploader-controlled content type and Storage metadata semantics still require staging confirmation. |
| **P6-04** | **P3** | Confirmed behavior / invariant choice | `create_listing` and `update_listing` auto-upsert an own asset through `sync_listing_media_assets` instead of requiring prior `register_marketplace_media_asset`; revalidation prevents a foreign-asset bypass, but the registration precondition is not strict. |
| **P6-05** | **P3** | Confirmed hardening defect (pre-existing `0121` surface) | Legacy `0121` ATS `SECURITY DEFINER` helpers accepting caller-supplied `p_user` remain executable by `authenticated`, creating a boolean authorization/membership oracle. `0123` adds hardened policies/helpers but does not revoke or constrain the old overloads. |
| **P6-06** | **P3** | Confirmed configuration/governance defect and operational note | `max_image_bytes` allows up to 10 MiB despite a 5 MiB Marketplace cap in client/Edge paths; `configure_marketplace_media_origin` is revoked from all client roles but has no explicit `service_role` grant, so configuration is owner/SQL-editor only unless separately granted. |
| **P6-07** | **P3** | Confirmed robustness defect | Backfill uses `on conflict do nothing`, so changing the pinned origin/endpoint does not refresh existing registry `canonical_url` values; stale URLs remain and clients fail closed. |
| **P6-08** | **P3** | Confirmed design/privacy limitation | ImageKit Marketplace objects are uploaded as public CDN files (`isPrivateFile=false` under `/campus/public/marketplace/...`), including images attached to college-audience listings; DB listing visibility does not gate direct CDN access after URL disclosure. |
| **P6-09** | **P3** | Test coverage limitation (residual `N-05`) | Local tests are mostly source-shape/static or mocked-dependency tests; there is no live PostgreSQL/RLS/PostgREST/Storage/ImageKit integration coverage and no dedicated in-flight session-clear/concurrency test. |

**Conditions:** Isolated staging verification per Section 11 of `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` and Section 4 below is mandatory. P6-01 and P6-02 are release conditions. P6-03 through P6-09 must be fixed or explicitly risk-accepted with an owner before production sign-off.

## 2. Finding Details

### P6-01 - Runtime `SECURITY DEFINER`/RLS and Storage visibility are unproven

- **ID / Severity:** P6-01 / **P2**
- **Classification:** Staging-only uncertainty / release blocker. This is **not** a confirmed static SQL authorization bypass.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `public.assert_marketplace_image_owned(uuid, text)` lines `456-540`; `storage.objects` read at `500-513`, metadata checks at `515-524`.
    - `public.verify_and_upsert_marketplace_asset(uuid, text)` lines `544-597`.
    - `public.backfill_marketplace_media_assets()` lines `670-778`; `storage.objects` reads at `701-711` and `748-758`.
    - ATS helpers at `33-136` and replacement Storage/table policies at `142-228`.
  - `supabase/migrations/0121_advanced_recruitment_ats.sql` ATS helper/policy relationships at `687-1069`.
  - `supabase/migrations/0051_media_lockdown.sql` Storage bucket/policy baseline and `supabase/migrations/0119_hybrid_events_and_orgs.sql` `authorize_media_access`.
- **Description:** Runtime enforcement depends on the actual owners of the `SECURITY DEFINER` functions being able to read/write the intended tables and on Storage/ATS RLS policies not recursively invoking each other in the deployed ownership configuration. Static SQL cannot prove the deployed function owner has table ownership or effective `BYPASSRLS`, or that `FORCE ROW LEVEL SECURITY`/inherited roles do not change behavior. If `assert_marketplace_image_owned` cannot see an object in `storage.objects`, registration fails closed with "Listing images must be uploaded before attaching them." If `backfill_marketplace_media_assets` cannot see `storage.objects`, it returns success with zero inserted assets/links because the object check is an `exists` predicate, not an exception.
- **Reproduction / attack scenario (staging verification):**
  1. In an isolated clone after `0122`, apply `0123` without remote production credentials.
  2. Inspect `pg_proc.proowner`, `pg_class.relowner`, `pg_roles.rolsuper`/`rolbypassrls`, `pg_class.relrowsecurity`/`relforcerowsecurity`, and function `proconfig` (`search_path=''`).
  3. Create an own valid `media` object and call `register_marketplace_media_asset` plus `create_listing`.
  4. Call `backfill_marketplace_media_assets()` with a known eligible legacy fixture and assert the return count is non-zero and links exist.
  5. Query ATS/resume tables and `storage.objects` as authorized, unrelated, and anonymous users and watch for `42P17` recursion or empty results.
  
  A function owner without the expected Storage/RLS privileges would fail registration or silently produce zero backfill rows; a policy/helper ownership misconfiguration could produce recursion. This is a staging-only hypothesis until those queries are run.
- **Security impact:** Availability/integrity of Marketplace registration/listing and ATS/resume access; possible denial of service from RLS errors; silent backfill failure can make legacy listings lose their trusted image links. If the deployed owner unexpectedly has excessive privileges, the impact could be broader, but that has not been proven and is not asserted as a confirmed bypass. No direct P0/P1 cross-user read was demonstrated statically.
- **Evidence:** Full static inspection of `0123`, baseline `0051`/`0119`/`0121`/`0019`, and independent test runs. The tests are source-shape/mocked tests (P6-09) and cannot query PostgreSQL ownership, RLS, or Storage visibility. Review documentation already flags this as a staging gate.
- **Recommended remediation / verification:** Execute isolated staging checks SV-01, SV-02, SV-03, SV-08, and SV-11. Ensure all helper owners are intentional, least-privilege roles with the required table privileges; do not grant broad `BYPASSRLS` to client roles. Add a storage-access visibility assertion or diagnostic count to backfill/configuration so an unexpected empty result is detectable instead of silently succeeding. Keep the existing fail-closed registration behavior.

### P6-02 - ImageKit Marketplace 5 MB/MIME/existence validation is not server-side enforced

- **ID / Severity:** P6-02 / **P2**
- **Classification:** Confirmed code/design defect (residual Pass 5 condition `N-04`). Actual exploit success also depends on external ImageKit behavior, which must be measured in staging.
- **Exact locations:**
  - `supabase/functions/get-imagekit-auth/handler.ts`
    - `purpose`/`audience` checks and marketplace college rejection: `92-108`.
    - Caller-declared `contentType` and `fileSize` validation: `110-134`.
    - Public folder and file-name construction: `149-159`.
    - Upload JWT signing call: `164-176`.
  - `supabase/functions/_shared/mediaCrypto.ts`
    - `signImageKitUploadJwt`: `85-112`; JWT payload at `100-107` contains only `fileName`, `folder`, `isPrivateFile`, `useUniqueFileName`, `iat`, and `exp`.
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `parse_marketplace_media_ref(text)` ImageKit branch: `426-450` (URL shape/tenant/owner only; accepts `/campus/public/(posts|marketplace)/<uuid>/<filename>.<ext>`).
    - `assert_marketplace_image_owned(uuid, text)`: `456-540`; all metadata/size/gate checks at `500-533` are inside `if v_ref.storage_provider = 'supabase'`, so there is no ImageKit object check.
    - `verify_and_upsert_marketplace_asset`: `544-597`; `register_marketplace_media_asset`: `601-615`.
- **Description:** The ImageKit upload handler only validates caller-declared `body.contentType` and `body.fileSize` before minting an upload token. Those values are not claims in the signed JWT, and there is no callback/record tying a successfully registered Marketplace asset to an ImageKit-verified object. The SQL-side `ImageKit` path validates only origin/tenant, path prefix, owner UUID in the path, and safe filename extension. It never asks ImageKit whether the object exists, its actual `size`, its actual MIME, its `fileId`, or whether it was uploaded via `get-imagekit-auth`. `assert_marketplace_image_owned` skips all size/content checks for ImageKit because its metadata block only runs for `supabase`.
- **Reproduction / attack scenario:**
  1. As an authenticated user with the environment's configured ImageKit endpoint, call `register_marketplace_media_asset` directly through PostgREST with a shape-valid URL in the user's own folder, for example `https://<configured-imagekit-endpoint>/campus/public/marketplace/<caller-uuid>/any.jpg` (use the real configured tenant in staging; no real credentials are needed in this report).
  2. `parse_marketplace_media_ref` returns an ImageKit reference with `owner_id = caller-uuid`. `assert_marketplace_image_owned` checks only non-null owner and owner equality, then returns the reference because `storage_provider` is `imagekit`; `verify_and_upsert_marketplace_asset` inserts/returns an asset UUID.
  3. Call `create_listing` or `update_listing` with that URL; `assert_listing_payload` and `sync_listing_media_assets` accept it and link it to the listing. No ImageKit API lookup verifies that the object exists or is an image of at most 5 MiB.
  4. Separately, call `get-imagekit-auth` for `purpose: "marketplace"`, `audience: "public"`, an allowed MIME, and a small declared `fileSize` (for example `1`), then attempt an ImageKit upload using the returned token with the same bound `folder`, `fileName`, `isPrivateFile`, and `useUniqueFileName` but different actual bytes or a larger body. The handler's signed claims do not include content type or size; whether ImageKit rejects the mismatched multipart body is an external enforcement question that must be checked in SV-06.
  
  Even if ImageKit enforces its own upload limits, step 1-3 still registers a never-verified/missing/non-image URL and does not check actual size or content. If ImageKit does not reject the mismatch in step 4, an oversized or non-image object can also be uploaded under the valid claims.
- **Security impact:** Bypass of the intended server-side Marketplace image-only and 5 MB admission controls. An authenticated user can cause arbitrary shape-valid public ImageKit URLs in their own folder to be linked to listings, including nonexistent objects, oversized objects, or non-image content if upload limits are not independently enforced by ImageKit. This can enable broken listings, public CDN abuse/resource use, and policy/trust degradation. No cross-user private image read was found; ImageKit Marketplace files are public (P6-08).
- **Evidence:** Static code inspection above. The Pass 6 handler test (`phase5_marketplace_media_handler.test.ts:138-188`) tests declared fields/folder output and rejection of disallowed declared MIME/oversize values, not actual uploaded object metadata/existence. The SQL tests are static/mocked and do not call ImageKit. No remote ImageKit request was made.
- **Recommended remediation:** Add server-side verification of the ImageKit object before registration/listing (server-side ImageKit management API lookup using `fileId`/`filePath` to confirm existence, folder, MIME, byte size, and upload timestamp, or a server-side upload proxy/webhook). Prefer server-mediated upload so the server itself determines size and actual content type; do not trust caller-declared `contentType`/`fileSize`. Enforce the 5 MiB cap and image MIME in the same server-side store, perform magic-byte/image decode/re-encoding or an image proxy check, restrict ImageKit upload/account policies, and fail closed when verification cannot be performed. If ImageKit cannot provide trustworthy metadata, explicitly risk-accept and document the limitation, or disable ImageKit for Marketplace.

### P6-03 - Supabase MIME/size validation relies on Storage metadata, with no raw-content inspection

- **ID / Severity:** P6-03 / **P3**
- **Classification:** Confirmed code limitation (residual `N-04`). Metadata trust semantics are partly staging-only.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `assert_marketplace_image_owned`: `500-524`; reads `so.metadata ->> 'mimetype'` and `so.metadata ->> 'size'` at `500-509`, validates normalized MIME at `515-518` and size at `520-524`.
    - `backfill_marketplace_media_assets`: duplicates the same metadata checks at `701-710` and `748-757`.
  - `src/services/mediaUploadService.ts:278-282`: upload sets `contentType: normalizeMediaMime(file.type)` from the browser `File` object.
  - `src/lib/marketplaceMediaAuth.ts:118-135`: `validateMarketplaceImageFile` checks browser-supplied `file.type`/`file.size` and extension only.
- **Description:** The server treats Storage `metadata.mimetype` as the image MIME and `metadata.size` as the byte count. The upload path supplies the browser's `file.type` as the upload `Content-Type`; the application never reads or inspects the stored object bytes. If Storage records that declared content type (the usual object-metadata behavior) rather than sniffing/decoding content, arbitrary non-image bytes labeled `image/jpeg` can satisfy the permission check within the size cap. The actual deployed Storage version's metadata behavior and whether direct Storage API uploads can spoof MIME/size are staging-only questions.
- **Reproduction / attack scenario:**
  1. As an authenticated user, upload bytes in your own `media/<uid>/` path through the Storage API (or a browser-modified request) with an allowed extension, `Content-Type: image/jpeg`, and a size at or below the configured maximum. The body need not be a valid image.
  2. Call `register_marketplace_media_asset` with the resulting canonical Supabase URL. If `storage.objects.metadata->>'mimetype'` reflects the declared `image/jpeg` and `size` reflects the actual body, `assert_marketplace_image_owned` passes (`0123:500-524`), and registration/listing succeeds.
  3. In staging, also test a direct Storage upload with mismatched MIME/extension and an oversized body to confirm whether Storage rejects or rewrites metadata. Do not use production data.
- **Security impact:** Weakens the Marketplace image-only/5 MB integrity control and may allow arbitrary content to be hosted and linked under the trusted Storage origin within the configured size. It does not by itself establish cross-user access. The magnitude depends on Storage metadata trust and browser content handling; no raw-content evidence exists in the code.
- **Evidence:** Static code inspection confirms no magic-byte or image-decoder check in `0123`, the client, or Edge handlers; the client check is advisory and runs on browser-provided `File.type`/`File.size`. Existing local tests assert only metadata expressions in SQL text, not real bytes or Storage behavior.
- **Recommended remediation:** Perform server-side content validation (magic-byte signature, image decode/re-encode, or server-side media processing) before registration or signing, and verify object size server-side. Consider making the Storage bucket/RPC act as the enforcement point; do not treat upload `Content-Type` as authoritative. Confirm in SV-05 that Storage metadata is not client-spoofable; if it is, replace or supplement this check.

### P6-04 - Listing create/update auto-upserts unregistered own assets

- **ID / Severity:** P6-04 / **P3**
- **Classification:** Confirmed behavior / invariant choice. No cross-user bypass was found.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `sync_listing_media_assets(uuid, uuid, text[])`: `620-663`; loop calling `verify_and_upsert_marketplace_asset` and inserting links at `641-649`.
    - `verify_and_upsert_marketplace_asset(uuid, text)`: `544-597` (insert at `576-594`).
    - `create_listing`: `946-1038`; call to `sync_listing_media_assets` in review-documented validation path (`979-1034`).
    - `update_listing`: `1042-1120`; call to sync in review-documented validation path (`1083-1116`).
- **Description:** The requirement/invariant stated for Pass 6 was that create/update cannot attach unregistered assets. The implementation does call the stricter ownership/metadata assertion through `verify_and_upsert_marketplace_asset`, but that helper creates a registry row if one does not exist. Therefore a direct RPC caller with an own, otherwise valid Supabase object (or any shape-valid ImageKit URL, subject to P6-02) can attach and register it in the same `create_listing`/`update_listing` call without first calling `register_marketplace_media_asset`. The client path still explicitly registers first and fails closed if the registration RPC is unavailable.
- **Reproduction / attack scenario:**
  1. Authenticate and create an own object in the `media` bucket (or use a shape-valid own ImageKit path as in P6-02) without calling the registration RPC.
  2. Call `create_listing` via PostgREST directly with `p_images` containing that URL.
  3. `assert_listing_payload` invokes the validation path and `sync_listing_media_assets` calls `verify_and_upsert_marketplace_asset`; a new `marketplace_media_assets` row and link are created, and the listing is created/updated.
  
  This is intended defense-in-depth if auto-upsert was chosen, but it is not a strict precondition. It does not attach another user's asset because the parser and ownership checks reject a different owner; post-gated Supabase objects are also rejected.
- **Security impact:** Low; it broadens when registry rows are created but still requires caller ownership and passes the same server-side assertion. It can enable direct-RPC registration without the client's explicit registration flow and conflicts with the stated invariant. For ImageKit, the missing validation is covered by P6-02.
- **Evidence:** Static inspection of `0123:544-597`, `620-663`, and the create/update calls; client `src/lib/marketplace.ts:360-362` and `376-442`.
- **Recommended remediation:** Decide and document the intended invariant. If registration must be a strict precondition, change `sync_listing_media_assets` to require an existing `marketplace_media_assets` row owned by the caller (select only; reject if absent) rather than upserting. If auto-upsert is intentional for compatibility, explicitly document it and add a direct-RPC test covering unregistered own vs foreign/post-gated assets.

### P6-05 - Legacy `0121` ATS helpers remain a caller-controlled authorization oracle

- **ID / Severity:** P6-05 / **P3**
- **Classification:** Confirmed hardening defect (pre-existing `0121` surface not closed by `0123`).
- **Exact locations:**
  - `supabase/migrations/0121_advanced_recruitment_ats.sql`
    - `public.can_access_application(p_application_id uuid, p_user uuid default auth.uid())`: `687-726`.
    - `public.can_access_interview(p_interview_id uuid, p_user uuid default auth.uid())`: `728-775`.
    - `public.is_verified_placement_cell_member(p_org_id uuid, p_user uuid default auth.uid())`: `777-803`.
    - `public.can_placement_cell_view_application(p_org_id uuid, p_application_id uuid, p_user uuid default auth.uid())`: `805-836`.
    - Client execute grants at `838-845` (`revoke ... from public, anon`, `grant execute ... to authenticated`).
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` adds new `auth.uid()`-bound helpers at `33-136` and replacement policies at `142-228`, but does not revoke/alter the four old `p_user`-accepting signatures.
- **Description:** All four pre-existing `SECURITY DEFINER` functions accept an arbitrary caller-provided `p_user` argument (defaulting to `auth.uid()` only when omitted) and are executable by any authenticated user. They are not direct row-returning RPCs, but return booleans that depend on the target user's account status, organization membership/role, assignments, interview panel membership, placement-cell verification, and relationship to an application/org. The `0123` hardened policies use new wrappers, but the old functions remain callable API surface.
- **Reproduction / attack scenario:**
  1. As any authenticated user, call `POST /rest/v1/rpc/can_access_application` with your own JWT and body `{ "p_application_id": "<known-id>", "p_user": "<target-user-uuid>" }`.
  2. The boolean tells you whether the target user can access that application under the legacy rules. Use `is_verified_placement_cell_member` with a target org and user to learn whether that user has an active verified placement-cell role, and `can_access_interview`/`can_placement_cell_view_application` for related targeted probes.
  3. This requires guessing/knowing an organization/application/interview UUID and another user's UUID; the oracle does not return rows and no direct policy bypass through these functions was found.
- **Security impact:** Low-to-moderate privacy/authorization-oracle risk: leaks membership/role relationships and access relationships for arbitrary users, which can aid social engineering or targeting. It does not directly expose application/resume rows. The prior Pass 5 report identified the same family of ATS helper concerns.
- **Evidence:** Static SQL inspection above. The `0123` policy replacement does not include a `revoke` for these four signatures. Local tests (`postQaRemediation.test.ts:853+`) are static/executable model checks, not live PostgREST permission tests.
- **Recommended remediation:** After confirming no policy or internal SQL still calls the caller-supplied `p_user` overloads, revoke EXECUTE from `public`, `anon`, and `authenticated` on the four `(..., p_user uuid)` signatures. If internal callers need them, move them to an internal schema or remove the caller-supplied parameter so the user is always `auth.uid()`. Update replacement policies to use the new `0123` helpers and add an SV-11 check that direct RPC calls are denied.

### P6-06 - Marketplace config cap is inconsistent and configuration execute is owner-only

- **ID / Severity:** P6-06 / **P3**
- **Classification:** Confirmed configuration/governance defect plus operational deployment note; not a client-side privilege escalation.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `marketplace_media_config` definition: `235-252`; `max_image_bytes` check `between 1024 and 10485760` at `249`.
    - Seeded null config: `257-259`.
    - `configure_marketplace_media_origin`: `782-824`; input parameter `p_max_image_bytes` default 5242880 at `785`, upsert at `801-821`, backfill call `823`.
    - Execute revoke: `826` (revoked from `public, anon, authenticated`; no explicit `service_role` grant in this migration).
    - Size error text says "5 MB or smaller" at `523` while comparing against configurable `v_max_bytes` at `520-524`.
  - `supabase/functions/get-imagekit-auth/handler.ts:122-131` uses `min(IMAGEKIT_MAX_UPLOAD_BYTES, MARKETPLACE_MAX_BYTES)` (5 MiB Marketplace cap).
  - `src/lib/marketplaceMediaAuth.ts` `MARKETPLACE_MAX_IMAGE_BYTES` / `validateMarketplaceImageFile` at `118-135` enforces 5 MiB on the browser-side flow.
- **Description:** The database allows a deployer/DB owner to configure `max_image_bytes` up to 10 MiB, while the client validation and ImageKit handler cap Marketplace at 5 MiB. If an environment sets 10 MiB, direct Supabase registration/listing accepts objects over 5 MiB (subject to Storage actually storing such an object), even though the client and Edge path advertise 5 MiB; the error message is also inaccurate. Separately, `configure_marketplace_media_origin` has execute revoked from all client roles and no explicit grant to `service_role`; under the standard Supabase role model only the function owner/SQL editor (or a role separately granted) can configure origin and run backfill. This is operational friction and should be handled deliberately in deployment automation, not by granting it to `anon`/`authenticated`.
- **Reproduction / attack scenario:**
  1. In isolated staging as the SQL owner, call `configure_marketplace_media_origin(..., p_max_image_bytes => 10485760, ...)`.
  2. Upload an 8 MiB file through direct Storage API (if the bucket/plan permits it) into the user's folder with an allowed image MIME. `assert_marketplace_image_owned` compares metadata size to `v_max_bytes` (10 MiB), so it passes. The normal client/ImageKit path would reject at 5 MiB (subject to P6-03 content trust).
  3. Attempt to call `configure_marketplace_media_origin` as `service_role`/deployment automation; if no separate grant exists, expect permission denied. This is an operational test, not an attack by an ordinary user because the function is not client-executable.
- **Security impact:** Policy drift/resource abuse if a privileged deployer misconfigures the cap; deployment failure or ad-hoc manual configuration if automation uses `service_role` expecting access. No direct unauthenticated/client privilege escalation was found.
- **Evidence:** Static table constraint/config function/grants in `0123`; client and Edge 5 MiB caps; staging SV-04 is needed to confirm actual role membership/execute behavior and direct Storage size acceptance.
- **Recommended remediation:** Align the database constraint/configuration with the 5 MiB product cap (for example clamp to 5242880 or make any higher cap an explicitly documented emergency override with matching client/Edge behavior), make the error message use the configured cap, and decide which deployment role executes `configure_marketplace_media_origin`. If using `service_role` for deployment, grant only that role execute explicitly in a controlled migration/runbook and protect its secret; otherwise document the owner/SQL-editor procedure.

### P6-07 - Backfill does not refresh canonical URLs after an origin/endpoint change

- **ID / Severity:** P6-07 / **P3**
- **Classification:** Confirmed robustness/configuration-migration defect.
- **Exact locations:**
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `backfill_marketplace_media_assets()`: `670-778`; asset insert at `720-732` with `on conflict (storage_provider, object_key) do nothing` at `732`; link insert at `767-774`.
    - `configure_marketplace_media_origin`: updates config at `816-821` and calls backfill at `823`.
    - `verify_and_upsert_marketplace_asset`: conflict update of `canonical_url` at `587-589` (contrast with backfill).
- **Description:** `backfill_marketplace_media_assets` inserts only new asset rows. If a previously registered `(storage_provider, object_key)` already exists, `on conflict do nothing` preserves the old `canonical_url`. Changing `allowed_supabase_origin` or `allowed_imagekit_endpoint` (or rerunning `configure_marketplace_media_origin` after a staging tenant change) therefore does not refresh canonical URLs in existing registry rows, and existing `marketplace_listings.images` values are not rewritten. Clients using the new pinned origin reject stale URL values and fail closed. Existing links still reference the asset IDs, so there is no automatic repair without re-registration or a data update.
- **Reproduction / attack scenario:**
  1. In isolated staging, configure origin/endpoint A and register/create a listing with a valid asset. Confirm the registry stores canonical URL A.
  2. Reconfigure to a different isolated origin/endpoint B (or simulate a deployment copy change) and run `configure_marketplace_media_origin`/backfill.
  3. The asset row remains at canonical URL A (`on conflict do nothing`), while client parsing is pinned to B and rejects it; listing image links remain stale.
  
  This is an operational failure mode, not an attacker-triggered authentication bypass. The config values are deployment-level origins and are normally set once per environment; the risk is highest for environment migration/tenant rotation and staging-to-production mistakes.
- **Security impact:** Availability/integrity risk: existing listings can stop displaying images or fail client validation; fail-closed behavior prevents silent acceptance of the wrong tenant. No cross-user access.
- **Evidence:** Static SQL comparison of backfill `on conflict do nothing` (`720-732`) with the upsert helper's conflict update (`587-589`); no local test exercises a config change across backfill.
- **Recommended remediation:** Treat deployed origin/endpoint as immutable for an environment and enforce it operationally, or make backfill update safe canonical URL fields when the pinned config changes (with owner checks and a deterministic rewrite of listing `images`), or add an explicit migration/repair path. Add SV-09 to verify behavior and document that client fail-closed is expected until data is repaired.

### P6-08 - ImageKit Marketplace images are public CDN objects, not gated by listing visibility

- **ID / Severity:** P6-08 / **P3**
- **Classification:** Confirmed design/privacy limitation.
- **Exact locations:**
  - `supabase/functions/get-imagekit-auth/handler.ts`
    - Marketplace rejects `audience === 'college'` at `106-108`.
    - `effectiveAudience`/`isPrivateFile` computed at `149-150`; `purpose === 'marketplace'` folder is `/campus/public/marketplace/<caller.id>` at `156-158`; filename at `159`.
  - `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`
    - `parse_marketplace_media_ref` only accepts ImageKit public paths `/campus/public/(posts|marketplace)/...` at `436-447`.
    - `can_view_media_object` Marketplace branch at `1196-1234` applies only to `storage_provider = 'supabase'` objects (`1201`), not ImageKit CDN objects.
- **Description:** Every ImageKit Marketplace upload is intentionally placed in a public ImageKit folder with `isPrivateFile=false`; only Supabase Storage Marketplace objects are governed by the database Storage RLS/`can_view_media_object` branch. A Marketplace listing can still be configured for a college-only audience (the image upload audience is forced public, but listing audience is separate). Once the public ImageKit URL is known or shared, anyone can fetch the CDN bytes without a database authorization check or signed URL. The filename contains a random UUID, so URLs are not trivially enumerable, but access is bearer-URL rather than auth-gated.
- **Reproduction / attack scenario:**
  1. A signed-in owner uploads a Marketplace image (public ImageKit path) and creates a listing with college audience.
  2. Obtain the image URL from the owner's session/listing response or from a leak/screenshot/log.
  3. An unrelated user/visitor in another college (or anonymous) requests that public ImageKit URL directly. The CDN serves the public object because it is in `/campus/public/` and was uploaded with `isPrivateFile=false`; listing visibility does not intercept direct CDN delivery.
- **Security impact:** Privacy limitation for images attached to college-audience Marketplace listings and any expectation that "college audience" protects image bytes. It is not a database row-authorization bypass, and public image URLs may be an accepted product tradeoff, but it must be explicit and reflected in user expectations and policy.
- **Evidence:** Static handler folder/privacy logic, SQL parser accepting only public ImageKit paths, and `can_view_media_object` Supabase-only Marketplace branch. Staging SV-06 should confirm actual CDN response headers/access without a signed URL.
- **Recommended remediation:** Either upload Marketplace images to a private/restricted ImageKit folder and require an authorization-aware signing path (extending `get-media-url`/policy only after a new security review), or make Marketplace images explicitly public in product/policy and keep Supabase private Storage for listings that require access-gated images. Do not rely on listing RLS to protect public CDN URLs. Review any cross-provider cache/cleanup implications.

### P6-09 - Local tests are mocked/static and do not cover live RLS or in-flight session races

- **ID / Severity:** P6-09 / **P3**
- **Classification:** Test coverage limitation (residual `N-05`); no standalone production vulnerability, but it limits assurance for P6-01/P6-02/P6-03.
- **Exact locations:**
  - `src/lib/postQaRemediation.test.ts`
    - SQL shape regex checks at `338-433`; mocked client RPC/registration checks at `519-662`.
  - `supabase/tests/phase5_marketplace_media_handler.test.ts`
    - Handler test injects mocked `lookupPost` at `79-134` (injection at `86`).
    - `defaultPostLookup` test replaces `globalThis.fetch` at `191-240` (mock setup at `192`, `200`, `212`, `223`; restore at `238`).
  - `supabase/tests/phase3_hybrid_media.test.ts`
    - Cooldown test and test clock at `343-425` (`setSignedMediaClockForTest` at `346`; reset at `421`); mocked external signer/clock exercise, not live signing.
  - `src/lib/signedMedia.ts:429-478` in-flight epoch checks and `625-641` `clearSignedMediaSession`; no dedicated automated test for clear-during-in-flight batch/chunk completion was found by repository search.
- **Description:** The focused suites and full suite pass, and the tests are valuable regression checks, but they do not prove the deployed database/RLS/SECURITY DEFINER/Storage/ImageKit authorization behavior. SQL tests assert source text patterns; handler tests inject `lookupPost` or replace global `fetch`; client tests mock RPC results. The `signedMedia` tests use an injected signer/clock and do not exercise a real concurrent in-flight request being invalidated by session clear. A live missing execute grant, function ownership failure, RLS recursion, PostgREST behavior difference, or ImageKit metadata enforcement difference would not be detected by these tests.
- **Reproduction / validation gap:**
  1. Run the focused/full suites: they report pass totals (see Section 3).
  2. Inspect test bodies: `postQaRemediation.test.ts:338-433` only matches SQL text; `phase5_marketplace_media_handler.test.ts:86-134` replaces `lookupPost`; `191-240` mocks `fetch`; `phase3_hybrid_media.test.ts:343-425` mocks signing/clock.
  3. In isolated staging, apply the deployment with a deliberately wrong function owner/grant or a real Storage/RLS policy and observe the local suites still pass because they never connect to PostgreSQL/Storage/ImageKit. This demonstrates the coverage gap without changing source/tests here.
- **Security impact:** False confidence: security-critical authorization and migration assumptions can pass CI while failing or behaving differently in production. Separately, a stale in-flight request after session clear is handled correctly in the inspected static `signedMedia` code (`sessionEpoch` checks and `clearSignedMediaSession`), but the concurrency invariant lacks automated regression coverage.
- **Evidence:** Independent test runs: focused 45/45 and full 335/335 passed; tests inspected are static/mocked as above. No live PostgreSQL/RLS/Storage/ImageKit integration test or in-flight session-clear test was found.
- **Recommended remediation:** Keep the fast unit/static tests, and add isolated staging/CI integration tests for migration `0123` (function ownership/grants, RLS allow/deny matrices, Storage visibility, cross-user/provider signing, listing lifecycle, legacy backfill, config permissions). Add an automated concurrency test that starts an in-flight signed-media request, clears the session/epoch, resolves the request, and asserts the stale result cannot populate the new session; test cooldown with a real/injected clock without production leakage. Run these only in an isolated disposable environment, never against production/staging user data.

## 3. Independent Local Evidence and Condition Disposition

### 3.1 Independent local verification recorded

| Check | Result |
|---|---|
| Focused suites: `src/lib/postQaRemediation.test.ts`, `supabase/tests/phase5_marketplace_media_handler.test.ts`, `supabase/tests/phase2_media_functions.test.ts`, `supabase/tests/phase3_hybrid_media.test.ts` | **45/45 passed, 0 failed, 0 skipped** (`925.678ms`) |
| Full suite (`41` test files) | **335/335 passed, 0 failed, 0 skipped** (`6777.6916ms`) |
| `npx tsc -b --pretty false` | exit code `0` |
| `npm run build` | exit code `0`; Vite built `2630` modules in `47.87s`; existing dynamic-import and `>500 kB` chunk warnings only |
| `git diff --check` | exit code `0`; line-ending (LF/CRLF) warnings only |
| Parser probes | Read-only TS probes confirmed fail-closed foreign origin/tenant, userinfo `@`, `%`, traversal, query, restricted ImageKit, B2, and missing config cases; valid pinned/default-port/mixed-case URLs canonicalized |

The Pass 6 claimed totals (focused `45/45`, full `335/335`, TypeScript/build/diff checks passed) match these independent results. Timing differences are environmental/run-to-run only. No SQL, migration, remote Supabase/Storage/ImageKit/B2 call, deployment, payment, cleanup, or destructive action was performed. `graphify update .` was not rerun because it writes generated graph artifacts and this was a read-only review.

### 3.2 Pass 5 condition disposition

| Condition | Pass 6 disposition |
|---|---|
| `N-01` | Static `storage.objects` self-join removed from `can_view_media_object`; registry checks are present and statically consistent. **Still conditioned on P6-01 staging proof.** |
| `N-02` | Origin/tenant pinned in SQL and TypeScript; unconfigured/mismatched origins fail closed. **Resolved statically**; deploy `configure_marketplace_media_origin` and align SQL/Edge/frontend env (P6-06, SV-04). |
| `N-03` | Cooldown test expectations fixed; focused and full suites pass. **Resolved.** |
| `N-04` | Supabase metadata checks and ImageKit purpose/declaration checks added, but P6-02/P6-03 remain. **Partially resolved; fix or explicitly risk-accept before production.** |
| `N-05` | Executable mocked-`fetch` `defaultPostLookup` tests and client registration fail-closed tests added; P6-09 and staging integration remain. **Partially resolved.** |

## 4. Staging-Only Verification Register

These checks must run in an **isolated staging project or disposable clone**, never against production or production data. Do not use real credentials, user secrets, or production media; redact JWTs, service keys, and private URLs from evidence. The detailed expected results are in `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` Section 11 (SV-01 through SV-12). Minimum coverage:

| Check ID | Minimum staging-only coverage |
|---|---|
| **SV-01** | `SECURITY DEFINER` function owners, table ownership, `rolsuper`/`rolbypassrls`, `relrowsecurity`/`relforcerowsecurity`, `search_path` settings, and grants for `storage.objects`, Marketplace, ATS, and career-resume tables; verify least privilege/expected owner visibility. |
| **SV-02** | Apply `0123` after `0122` in an isolated clone; verify transaction/re-run/idempotency, no duplicate overloads, policies dropped/recreated correctly, seed row/config state, and no grant drift. |
| **SV-03** | Real Storage RLS and `can_view_media_object` matrix: owner, same-college/global/other-college viewer, anonymous, moderator, suspended user; post media, club/event, draft/removed/sold listings, deleted objects; watch for `42P17` recursion and check allow/deny against policy. |
| **SV-04** | `marketplace_media_config` and `configure_marketplace_media_origin` permissions: `anon`/`authenticated` cannot read/write/execute; owner/deployment role can; unconfigured/NULL and mismatched origin fail closed; only permitted localhost flags; verify 5 MiB vs 10 MiB cap behavior. |
| **SV-05** | Storage metadata trust: inspect real `storage.objects.metadata` after normal and direct uploads with mismatched `Content-Type`/extension and oversized bytes in isolated folders; verify whether MIME/size are trustworthy and whether non-image bytes pass; test 5 MiB boundary. |
| **SV-06** | Real ImageKit auth/upload enforcement in an isolated account: token claims for folder/fileName/privacy/useUniqueFileName; marketplace purpose/audience rejection; disallowed MIME/oversize declarations; mismatched actual content/size with valid token; whether object existence/size/MIME is checked; public CDN access without signed URL and headers. |
| **SV-07** | Real PostgREST/JWT Marketplace lifecycle for Supabase and ImageKit: upload/register/create/update/activate/sold/removed/delete; missing RPC `PGRST202`, non-UUID/invalid RPC response, direct create/update with foreign, post-gated, unregistered own, cross-user reused, >8, oversized, disallowed URLs; confirm registration failure does not continue and record orphan cleanup behavior. |
| **SV-08** | Legacy backfill with staging-only fixtures: valid own Supabase/ImageKit, cross-owner, post-gated, restricted/B2/query/traversal, bad metadata, >5 MB, duplicates; assert only valid assets/links inserted, **expected nonzero count**, second run idempotent; zero rows due invisibility is a P6-01 failure. |
| **SV-09** | Change isolated staging origin/endpoint or simulate tenant migration, rerun configure/backfill, inspect existing registry `canonical_url` and listing `images`; confirm P6-07 fail-closed behavior and need for repair path. |
| **SV-10** | Real `get-media-url` cross-user/provider checks: restricted ImageKit post/thumb, private B2 video, chat media, arbitrary private key/wrong tenant/unconfigured provider, Marketplace listing URLs, legitimate visible post/event/ad; verify `authorize_media_access` has 0119 Marketplace-free body and real `defaultPostLookup` RPC/fallback behavior without service-role credentials. |
| **SV-11** | Real ATS/resume RLS matrix for applicant, org owner/admin/recruiter/reviewer/interviewer, placement-cell member, unrelated user, anon; applications, interviews, assessments, messages, resumes; direct calls to old `can_access_application(uuid, uuid)`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application` to confirm P6-05 exposure/revocation; no `42P17`. |
| **SV-12** | Browser/two-account session test: start signed-media request in flight, clear/switch session, verify old URLs/results do not populate new session/store/cache; verify cooldown expiry/manual refresh and that production uses only the real clock (no test clock setter path). |

## 5. Reviewer Attestation

- Findings are based on actual reviewed files and local, read-only tests; no production or remote environment was contacted.
- No application source, SQL migration, tests, configuration, or existing documentation was modified by this review. Only `docs/POST_PASS6_INDEPENDENT_SECURITY_REVIEW.md` and `docs/POST_PASS6_INDEPENDENT_SECURITY_FINDINGS.md` were created.
- No secrets or real user data are included in this document.
- Final verdict: **PASS WITH CONDITIONS**.
