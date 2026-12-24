# Isolated Staging Verification Checklist (`SV-01` – `SV-13`, Pass 10 Updated)

**Prerequisite:** Execute ONLY against an isolated staging Supabase project (`CAMPUS_STAGING_PROJECT_REF`), never against production (`ggjdhqokzdidmucvxrgz`). Confirm staging isolation with `scripts/staging-guard.mjs` / `supabase/tests/staging_guard.test.ts` before running any step.

**Status:** **ALL GATES (`SV-01`–`SV-13`) ARE UNVERIFIED / STAGING REQUIRED.** Local checks run in Node 22 (`tsx --test`) with `@cf-wasm/photon`, `modern-gif`, and mocked PostgREST/`storage.objects`/ImageKit responses; Deno is unavailable locally, so real Deno Edge WASM loading, PostgreSQL 17 ownership/`rolbypassrls`/RLS policies, live Storage metadata/`eTag`/immutability, real ImageKit sandbox cleanup, gateway IP header behavior, and distributed concurrency can ONLY be proven in isolated staging.

---

## A. Migration, `SECURITY DEFINER` Ownership & `rolbypassrls`

- [ ] **SV-01 Role & Owner Inspection:** After applying `0123`, inspect `pg_proc.proowner`, `pg_class.relowner`, `pg_roles.rolsuper`, `pg_roles.rolbypassrls`, and `proconfig` (`search_path=''`) for:
  - `storage.objects`, `public.marketplace_media_config`, `public.marketplace_media_assets`, `public.marketplace_media_asset_links`, `public.marketplace_upload_intents`, `public.marketplace_verify_rate_limits`, `public.marketplace_backfill_audit`, `public.marketplace_orphan_cleanup_queue`
  - `can_view_media_object`, `can_view_career_resume_object`, `is_marketplace_object_conflicting`, `is_verified_marketplace_storage_key`, `has_active_marketplace_upload_intent`, `assert_marketplace_image_owned`, `admin_get_marketplace_storage_object_meta`, `admin_register_verified_marketplace_asset`, `admin_register_and_link_backfill_asset`, `admin_create_marketplace_upload_intent`, `admin_claim_marketplace_upload_intent`, `admin_release_marketplace_upload_intent`, `admin_claim_pending_orphan_cleanups`, `admin_mark_orphan_cleanup_resolved`, `admin_record_orphan_cleanup_attempt`, `consume_marketplace_rate_limit`, `backfill_marketplace_media_assets`, `configure_marketplace_media_origin`, `can_manage_org_careers`, `can_review_org_applications`, and all `0121` ATS helpers.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-02 Idempotent Schema & Constraint Apply:** Apply `0123` cleanly after `0122` on staging; confirm `marketplace_media_assets` rejects `'backfill_metadata'`, enforces `marketplace_media_assets_new_supabase_intent_chk` and `marketplace_media_assets_ik_file_id_chk`, enforces Storage MIME parity during `admin_register_verified_marketplace_asset`, and zero duplicate overloads remain.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.

## B. Backfill, Origin Configuration & Verified Recovery

- [ ] **SV-03 Fail-Closed Before Configuration:** While `marketplace_media_config` origins remain `NULL`, verify authenticated `create_listing` / `parse_marketplace_media_ref` / `init_supabase_upload` fail closed.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-04 Config Privileges & Server Tables:** Attempt direct `SELECT`/`INSERT`/`UPDATE`/`DELETE` on `marketplace_media_config`, `marketplace_upload_intents`, `marketplace_verify_rate_limits`, `marketplace_backfill_audit`, and `marketplace_orphan_cleanup_queue` as `anon` and `authenticated` -> **permission denied**.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-05 Config Refresh & Wildcard-Free URL Matching:** Seed legacy listings containing both unverified candidates and ALREADY-verified listing images whose `object_key` contains literal `_` and `%` characters (`<uid>/item_50%off.jpg` vs sibling `<uid>/itemX50off.jpg`), then rotate `allowed_supabase_origin` via `configure_marketplace_media_origin(...)` / `backfill_marketplace_media_assets()`:
  - Confirm `assets_upserted = 0`, `links_inserted = 0`, `unverified_candidates` matches exact backlog, `'backfill_metadata'` is rejected by table `CHECK`, and canonical refresh updates only the exact `(storage_provider, object_key)` match (never cross-matching `_`/`%` siblings).
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-06 Verified Service-Role Backfill Run & HTTP `422`/`200` Semantics:** Seed staging fixtures covering valid PNG/JPEG (including `_`/`%` keys), `college` ImageKit listing, `clubs`/`events` conflict, missing 404 object, spoofed `.png` SVG, mismatched owner path, and corrupt bitstream; invoke `marketplace-media-verify` (`{ action: 'backfill_verify' }`) as `authenticated` (**403 rejected**) and as `service_role`:
  - Mixed batch returns **HTTP `422` (`ok: false`)** with accurate `counts` and durable `marketplace_backfill_audit` rows; only genuinely decoded valid assets are atomically registered (`edge_backfill_verified`), linked, and audited (`admin_register_and_link_backfill_asset`).
  - Clean-only or skipped-only zero-failure batch returns **HTTP `200` (`ok: true`, `failureCount = 0`)**.
  - Forced link-constraint failure rolls back registration atomically so zero registered-but-unlinked assets remain.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.

## C. Storage Immutability, Deno WASM Raster Decoding, Bounded Parsing, Cleanup & Intent Races

- [ ] **SV-07 Storage & Marketplace Read Matrix + Owner Mutation Denial:**
  - Verify `createSignedUrl` / object fetch across owner (`draft`/`active`), same-college member, other-college user, `global` viewer, `anon`, deleted object, and `post_media_gate`/`clubs`/`events` conflicts -> zero `42P17` errors.
  - **Verified-Key Immutability Attempt:** As the owner of a verified `marketplace_media_assets` key (`<uid>/marketplace/<uuid>.jpg`) and a live verified legacy key, attempt direct Storage `UPDATE`, `INSERT` with `x-upsert: true`, `DELETE`, and `DELETE` followed by re-`INSERT` -> all **DENIED** by live `storage.objects` RLS (`is_verified_marketplace_storage_key` / `has_active_marketplace_upload_intent`); confirm regular post/avatar `UPDATE`/`DELETE` continues working normally.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-08 Intent-Bound Supabase Upload, Real Deno WASM/GIF Decode & JPEG Polyglot Corpus:**
  - Verify Deno Edge runtime loads `npm:@cf-wasm/photon@0.4.2/photon.wasm` and `npm:modern-gif@2.1.0` cleanly without `decoder_unavailable` (`503`).
  - Verify `init_supabase_upload` issues `<uid>/marketplace/<uuid>.<ext>`; reject non-`/marketplace/` paths, missing/cross-user/consumed intents.
  - **JPEG Polyglot & Validity Corpus:** Upload and test against `marketplace-media-verify`:
    - Strip-original-EOI + `<svg>` + fake `FF D9`, HTML + fake `FF D9`, extra single byte + fake `FF D9`, post-SOS injected `APP0`/`COM`, concatenated double JPEGs, nested `SOI`, and truncated scans -> all **rejected `415`**, zero DB rows written.
    - Valid baseline, odd-dimension, progressive multi-scan (`SOF2`), `DRI`+`RST`, and `FF 00` byte-stuffed JPEGs, plus PNG/WebP/animated GIF (`<= 60` frames) -> **200**, registered with `verified_object_etag`, `verified_bytes`, `storage_intent_id`.
    - Exceeding bounds (`> 4096px`, `> 16.77 MP`, `> 60`-frame GIF, `> 5 MiB`) or header-only/corrupt-CRC fakes -> **rejected `413`/`415`**.
  - **Concurrent Intent Lease & Stale-Release Race:** Run parallel `verify_supabase` requests on the same `intentId` (second returns `409`), plus a slow/stalled request exceeding the 90s claim lease followed by reclaim and delayed release attempt from worker 1 -> stale release returns `false`, fails registration `409`, and cannot disrupt worker 2's lease.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-09 Bounded Parsing, Upstream Stream Limits, Trusted IP & Orphan Cleanup Worker:**
  - Multipart/JSON bounds: oversized multipart (`> 5 MiB + 32 KiB`), duplicate/unexpected fields, `> 255`-char filenames, `> 16 KiB` JSON, deeply nested (depth `>= 16`) `__proto__` JSON -> **400 / 413**.
  - Upstream fetch safety: verify deployed helpers handle slow headers, stalled-after-headers streams, missing/malformed `Content-Length`, redirects (`redirect: 'error'`), and unsupported/raw response methods (`.blob()`, `.formData()`, `.clone()`).
  - Trusted IP boundary: send external requests carrying spoofed `cf-connecting-ip` and `x-forwarded-for` headers across two test accounts; verify gateway overwrite/stripping behavior vs `remoteAddr`, confirm whether `MARKETPLACE_TRUSTED_IP_HEADER` should be enabled, and verify `429` throttling under concurrent requests (and that per-user limits hold independently).
  - ImageKit upload & orphan cleanup durability: test timeout, connection reset, oversized/malformed response, HTTP 5xx response, malformed list JSON, young empty `[]` (must remain pending), aged empty `[]` (resolves), real delete 204/404, and **two concurrent `process_orphan_cleanup` workers** (`FOR UPDATE SKIP LOCKED` claim tokens preventing duplicate deletion/clobbering). Confirm ImageKit receives sanitized `canonicalBytes` stripped of comments/metadata and `IMAGEKIT_PRIVATE_KEY` never leaks.
  - Load/concurrency: concurrent heavy decodes trigger `503 decoder_busy` (`Retry-After: 2`) without isolate OOM.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-10 No Auto-Upsert, Fail-Closed `eTag`/`size` & `global->college` Guard:**
  - Direct `create_listing` with unregistered URL -> **rejected**.
  - Updating `global` listing carrying ImageKit URL to `audience = 'college'` -> **rejected**.
  - Forced link/registration eTag mismatch or Storage `FOR UPDATE` contention -> fails closed (`409 storage_object_mutated`).
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.

## D. `get-media-url`, ATS `p_user` Oracles & Client Switching

- [ ] **SV-11 Cross-User Signing Isolation (`F-02`):** Confirm live `authorize_media_access` matches `0119` and `get-media-url` denies victim restricted ImageKit / private B2 URLs (**404**) even if placed in attacker listing arrays.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-12 ATS RLS & All `p_user` Oracles Closed:** Call `can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application`, `can_manage_org_careers`, and `can_review_org_applications` directly with User A's JWT and `p_user = <User B UUID>` -> **all return `false`**. Confirm zero `42P17` across all ATS + `career-resumes` queries.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
- [ ] **SV-13 Browser Two-Account Switching:** Sign out / switch accounts mid-flight and confirm zero cross-user signed media URLs persist.
  - **Current Status:** UNVERIFIED / STAGING REQUIRED.
