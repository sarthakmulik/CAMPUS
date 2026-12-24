# CAMPUS — Final Pre-Production Safety Audit

**Date:** 2026-12-24  
**Scope:** Strictly read-only final safety audit across Pass 10 security fixes, upstream Edge fetch consumers, migration `0123`, configuration/migration integrity, and local verification gates.  
**Audit Boundaries Observed:** Zero application/SQL code edits, zero SQL execution, zero deployments, zero remote Supabase/Storage/ImageKit/Backblaze B2 requests, zero commits, and zero exposure of secrets.

**Overall Local Audit Verdict:** **CONDITIONAL PASS (Local Controls Verified; Production Readiness BLOCKED Pending Isolated Staging Verification `SV-01`–`SV-13`)**  
Do **not** deploy to production based on local tests alone. `deno` is unavailable locally (`DENO_MISSING`), and real Deno WASM execution, PostgreSQL 17 RLS/ownership/`rolbypassrls`, live Storage immutability, real ImageKit APIs, Cloudflare/Supabase Edge IP header overwriting, and concurrent database races remain **UNVERIFIED / STAGING REQUIRED**.

---

## 1. Check Matrix Summary

| # | Check | Local Status | Runtime / Staging Status | Notes |
| :---: | :--- | :---: | :---: | :--- |
| **1** | Pass 10 JPEG polyglot exploit & canonical re-encoding | **PASS** | **UNVERIFIED / STAGING REQUIRED (`SV-08`)** | Strip-EOI + SVG/HTML/`'A'` + fake `FF D9` rejected (`invalid_image_content`); `COM` SVG stripped cleanly from `canonicalBytes` in Node 22 + `@cf-wasm/photon`. Deno Edge WASM untested locally. |
| **2** | ImageKit orphan cleanup, atomic claims, retry & stale protection | **PASS** | **UNVERIFIED / STAGING REQUIRED (`SV-09`)** | All upload error branches enqueue cleanup & flag `cleanupAuditFailed`; worker uses `FOR UPDATE SKIP LOCKED`, `claim_token`, fail-closed malformed/young-empty list handling. Live ImageKit/concurrency untested locally. |
| **3** | Upstream response consumers size & timeout bounds (`.blob()`, `.formData()`, `.clone()`, redirects) | **PASS (Media-Verify / Bounded Helpers)** · **PARTIAL (Repo-Wide Scope Note)** | **UNVERIFIED / STAGING REQUIRED (`SV-09`)** | `boundedRequest.ts`, `marketplace-media-verify`, `get-media-url`, and primary `mediaSecurity.ts` calls enforce bounds + `redirect: 'error'`. Latent raw `fetch` remains in `mediaSecurity.ts:302` and non-media functions (`callDb.ts`, `fcm.ts`, `paymentProviders.ts`, etc.). |
| **4** | Upload-intent claims stale-worker isolation | **PASS** | **UNVERIFIED / STAGING REQUIRED (`SV-08`, `SV-09`)** | 90s `claim_token` lease enforced on claim, release (`boolean`), and `admin_register_verified_marketplace_asset`. Real concurrent Postgres race untested locally. |
| **5** | Trusted IP extraction & spoofed header resistance | **PASS (`marketplace-media-verify`)** · **NOTE (`get-media-url` anon)** | **UNVERIFIED / STAGING REQUIRED (`SV-09`)** | `marketplace-media-verify` ignores `x-forwarded-for`, gates IP headers behind `MARKETPLACE_TRUSTED_IP_HEADER`, and uses Deno `remoteAddr.hostname`. Unverified `clientRateKey` anon fallback remains in `mediaSecurity.ts:392-395`. |
| **6** | Migration `0123` RLS, Storage, `SECURITY DEFINER`, and grants | **PASS (Static)** | **UNVERIFIED / STAGING REQUIRED (`SV-01`, `SV-02`, `SV-07`, `SV-12`)** | 38/38 functions use `security definer` + `set search_path = ''`; ATS `p_user` oracles closed; Storage immutability avoids self-recursion; strict `service_role` / `authenticated` grant isolation. Live SQL apply untested locally. |
| **7** | Production config, secrets & legacy migrations `0001`–`0115` / `0116`–`0122` integrity | **PASS** | N/A (Local Git verified) | Zero edits to tracked migrations `0001`–`0115`, `.env.production`, `supabase/config.toml`, `wrangler.toml`, or `android/app/build.gradle`. `scripts/staging-guard.mjs` intact. |
| **8** | Focused tests, full suite, `npx tsc -b`, `npm run build`, `git diff --check` | **PASS** | **Deno Edge / Staging Integration UNVERIFIED** | Focused: `61/61` (`7` files); Full: `347/347` (`42` files); `tsc -b`: exit `0`; `vite build`: exit `0` (`23.51s`); `git diff --check`: exit `0`. |

---

## 2. Detailed Verification & Evidence

### Check 1 — Exact Pass 10 JPEG Exploit & Canonical Re-Encoding (**PASS Locally**; **UNVERIFIED in Deno Staging**)

Executed the exact OpenCode Pass 9/10 strip-EOI exploit variants inline via Node 22 + `npx tsx` against [imageValidation.ts](file:///c:/CAMPUS/supabase/functions/_shared/imageValidation.ts) and [nodeImageDecoder.ts](file:///c:/CAMPUS/supabase/functions/_shared/nodeImageDecoder.ts):

- **Baseline 16×12 Photon JPEG (634 B):** `inspectMarketplaceImageBytes` → `{"ok":true,"error":null,"byteLength":634,"canonicalLen":634}`.
- **Strip original `FF D9` + `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>` + fake `FF D9` (705 B):** rejected → `{"ok":false,"error":"invalid_image_content","byteLength":705,"canonicalLen":null}`.
- **Strip original `FF D9` + `<html><script>alert(1)</script></html>` + fake `FF D9` (672 B):** rejected → `{"ok":false,"error":"invalid_image_content","byteLength":672,"canonicalLen":null}`.
- **Strip original `FF D9` + `'A'` + fake `FF D9` (635 B):** rejected → `{"ok":false,"error":"invalid_image_content","byteLength":635,"canonicalLen":null}`.
- **Intact `FF D9` + SVG + fake `FF D9` (707 B):** rejected → `{"ok":false,"error":"invalid_image_content","byteLength":707,"canonicalLen":null}`.
- **Canonical Re-Encoding (`COM` `FF FE` metadata smuggling):** Injecting `<svg><script>alert(1)</script></svg><html>` inside a legal pre-SOS `COM` segment passed inspection (`inspectOk: true`), and Photon re-encoding produced `canonicalBytes` (634 B) with zero surviving payload (`hadSvgBeforeCanonical: true`, `hasSvgAfterCanonical: false`).
- **Code Path Evidence:** `probeJpegContainer` ([imageValidation.ts](file:///c:/CAMPUS/supabase/functions/_shared/imageValidation.ts#L384-L824)) validates ITU-T T.81 Huffman MCU symbol boundaries (`SOF0`/`SOF1`/`SOF2`, `DRI`/`RST`, `FF 00` stuffing, exact EOF at first `EOI`, no post-SOS `APPn`/`COM`). [handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1054-L1065) uploads `check.image.canonicalBytes` directly to ImageKit, while [index.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/index.ts#L59-L63) produces `canonicalBytes` via `@cf-wasm/photon`.
- **Unresolved Runtime Risk:** Deno is absent locally (`DENO_MISSING`), and Supabase-bucket direct uploads (`verify_supabase`) store the validated uploaded object rather than re-uploading canonical bytes (relying on `probeJpegContainer` + Storage immutability). Real Deno WASM execution remains **UNVERIFIED / STAGING REQUIRED (`SV-08`)**.

---

### Check 2 — Orphan Cleanup, Atomic Claims, Retry & Stale-Claim Protection (**PASS Statically/Mocked**; **UNVERIFIED in ImageKit/Postgres Staging**)

Inspected [handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L455-L626) and [0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1604-L1748):

- **Upload Failure Coverage:** All failure paths after `fetchBoundedBytes` POST to `https://upload.imagekit.io/api/v1/files/upload` invoke `recordOrphanCleanup` or `attemptImageKitOrphanCleanup`:
  - `UpstreamTimeoutError` (`504`), `UpstreamPayloadTooLargeError` (`502`), network/socket errors (`502`), and non-2xx `!uploadRes.ok` (`502`) queue `pending_path_lookup:<expectedObjectKey>` and return `cleanupAuditFailed: true` whenever queue persistence fails ([handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1079-L1119)).
  - Response validation mismatches (`fileId`, `filePath`, `size`, `fileType !== 'image'`) and asset registry failures attempt immediate `DELETE /v1/files/{fileId}` and fall back to queue + `cleanupAuditFailed: true` on failure ([handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1134-L1185)).
- **Atomic Claims & Stale-Claim Protection:**
  - `admin_claim_pending_orphan_cleanups(p_limit, p_lease_seconds)` locks candidate rows with `FOR UPDATE SKIP LOCKED` (`resolved_at is null`, `attempts < 20`, null or expired `claimed_at`) and binds a fresh `claim_token uuid` ([0123](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1604-L1651)).
  - `admin_mark_orphan_cleanup_resolved(p_queue_id, p_claim_token)` and `admin_record_orphan_cleanup_attempt(p_queue_id, p_claim_token, p_error)` update only when `q.claim_token = p_claim_token` and `q.resolved_at is null`, returning `false` if preempted ([0123](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1657-L1716)).
- **Retry & Fail-Closed List Validation:** `process_orphan_cleanup` fails closed on non-array ImageKit list responses (`ik_list_malformed`) and requires both `attempts >= emptyConfirmMinAttempts` (`2`) and age `>= emptyConfirmMinAgeMs` (`120000 ms`) before resolving empty `[]` results (`ik_list_empty_recheck`).
- **Unresolved Runtime Risk:** Live ImageKit search eventual consistency, HTTP 404/5xx deletes, and concurrent Postgres worker execution remain **UNVERIFIED / STAGING REQUIRED (`SV-09`)**.

---

### Check 3 — Upstream Response Consumers Size & Timeout Limits (**PASS in `boundedRequest.ts` & Media Endpoints**; **PARTIAL Repo-Wide Note**)

Audited all `fetch(`, `.blob(`, `.formData(`, `.clone(`, `.arrayBuffer(`, `.text(`, `.json(`, and `.bytes(` calls under `supabase/functions/`:

- **Media Verification & Delivery Consumers (PASS):**
  - `fetchWithTimeout` and `fetchBoundedBytes` ([boundedRequest.ts](file:///c:/CAMPUS/supabase/functions/_shared/boundedRequest.ts#L494-L750)) enforce default `redirect: 'error'` and route `.body`, `.arrayBuffer()`, `.bytes()`, `.text()`, `.json()`, `.blob()`, and `.formData()` through `readBoundedBody` / `getBoundedStream`, disabling `.clone()`.
  - Live inline probe confirmed enforcement: `p9_03_blob_cap UpstreamPayloadTooLargeError`, `p9_03_formdata_cap UpstreamPayloadTooLargeError`, `p9_03_clone_disabled TypeError: Response.clone() is disabled on bounded upstream responses.`
  - `marketplace-media-verify/handler.ts`, `get-media-url/handler.ts` (`defaultPostLookup`, `defaultChatLookup`), and primary auth/membership calls in [mediaSecurity.ts](file:///c:/CAMPUS/supabase/functions/_shared/mediaSecurity.ts#L112-L265) (`getProjectJwks`, `verifySupabaseCaller`, `assertConversationMember`) use `fetchWithTimeout` / `fetchBoundedBytes`.
- **Unresolved Gaps Observed Outside Media Verification Scope:**
  1. `verifyAnonJwtWithProjectGateway` ([mediaSecurity.ts](file:///c:/CAMPUS/supabase/functions/_shared/mediaSecurity.ts#L302-L309)) uses raw `fetch(\`${supabaseUrl}/rest/v1/colleges?select=id&limit=1\`)` without `fetchWithTimeout` when local JWKS/JWT verification is unavailable (`res.ok` only; body not read or explicitly cancelled).
  2. [marketplace-media-verify/index.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/index.ts#L20-L24) fetches local module `import.meta.resolve('npm:@cf-wasm/photon@0.4.2/photon.wasm')` once via raw `fetch` during WASM init.
  3. Non-media Edge functions outside Pass 10 scope ([callDb.ts](file:///c:/CAMPUS/supabase/functions/_shared/callDb.ts), [fcm.ts](file:///c:/CAMPUS/supabase/functions/_shared/fcm.ts), [paymentProviders.ts](file:///c:/CAMPUS/supabase/functions/_shared/paymentProviders.ts), [payment-checkout/handler.ts](file:///c:/CAMPUS/supabase/functions/payment-checkout/handler.ts#L261-L275), [push-deliver/index.ts](file:///c:/CAMPUS/supabase/functions/push-deliver/index.ts#L204-L226), [pulse-generate/index.ts](file:///c:/CAMPUS/supabase/functions/pulse-generate/index.ts#L217-L238), [r2-sign/index.ts](file:///c:/CAMPUS/supabase/functions/r2-sign/index.ts#L118-L129), [livekit-webhook/handler.ts](file:///c:/CAMPUS/supabase/functions/livekit-webhook/handler.ts#L74), [payment-webhook/handler.ts](file:///c:/CAMPUS/supabase/functions/payment-webhook/handler.ts#L72)) still use direct `fetch` / raw `req.text()` / `req.json()` without `boundedRequest.ts` (`livekit-webhook` and `payment-webhook` check length only after `req.text()`). None of these are used by Marketplace upload/verification.

---

### Check 4 — Upload-Intent Claims Stale-Worker Isolation (**PASS Statically/Mocked**; **UNVERIFIED in Staging Postgres**)

- `admin_claim_marketplace_upload_intent` ([0123](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1483-L1515)) raises the default lease to `90s` (`greatest(30, least(..., 300))`) and atomically sets `claimed_at = now()`, `claim_token = gen_random_uuid()`.
- `admin_release_marketplace_upload_intent` ([0123](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1520-L1557)) requires `ui.claim_token = p_claim_token` and `ui.consumed_at is null`; stale worker release calls return `false` without disturbing a newer claimant.
- `admin_register_verified_marketplace_asset` ([0123](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql#L1281-L1301)) consumes `marketplace_upload_intents` only when `ui.claim_token = p_claim_token` (or null when unpassed), `consumed_at is null`, and `expires_at > now()`, under `for update` lock on `storage.objects`.
- [handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L1401-L1527) checks `releaseIntent` return booleans and returns `409` on superseded/stale intents.

---

### Check 5 — Trusted IP Extraction & Header Spoofing Resistance (**PASS for `marketplace-media-verify`**; **UNVERIFIED Gateway Overwrite**)

- [marketplace-media-verify/index.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/index.ts#L81-L87) reads Deno socket `info.remoteAddr.hostname` (`transport === 'tcp'`) and passes `{ remoteIp: verifiedRemoteIp }` into `handler`.
- `extractTrustedClientIp` ([handler.ts](file:///c:/CAMPUS/supabase/functions/marketplace-media-verify/handler.ts#L130-L159)) never reads `x-forwarded-for`, permits `cf-connecting-ip` / `x-real-ip` **only** when `MARKETPLACE_TRUSTED_IP_HEADER` is explicitly set to one of those two names, validates IPv4/IPv6 syntax, and otherwise returns `null` (falling back safely to per-user bucket `mkt-verify:<userId>` so spoofed headers cannot fragment IP buckets).
- **Scope Observation & Residual Staging Dependency:**
  - `clientRateKey` in [mediaSecurity.ts](file:///c:/CAMPUS/supabase/functions/_shared/mediaSecurity.ts#L388-L396) (used by `get-media-url`) still uses `cf-connecting-ip` / first `x-forwarded-for` hop for unauthenticated `anon` requests (authenticated requests key on `user:${caller.id}`).
  - Real Supabase Edge/Cloudflare header stripping when `MARKETPLACE_TRUSTED_IP_HEADER` is enabled remains **UNVERIFIED / STAGING REQUIRED (`SV-09`)**.

---

### Check 6 — Migration `0123` Security Audit (**PASS Statically**; **NOT Executed — UNVERIFIED in Live Postgres 17**)

Audited all 2,606 lines of [0123_qa002_storage_signing_and_ats_rls_fix.sql](file:///c:/CAMPUS/supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql):

- **`SECURITY DEFINER` & `search_path`:** Programmatic scan verified `38/38` `create or replace function` definitions specify both `security definer` and `set search_path = ''` with schema-qualified object references (`MISSING_SECDEF_OR_SP=0`).
- **ATS `42P17` & `p_user` Oracle Closure:** Legacy overloads (`can_access_application`, `can_access_interview`, `is_verified_placement_cell_member`, `can_placement_cell_view_application`, `can_manage_org_careers`, `can_review_org_applications`) retain signatures and enforce `p_user = auth.uid()`. `career_resumes_select_authorized` calls `can_view_career_resume_object(storage.objects.name)` breaking the circular RLS graph without relaxing authorization.
- **Storage Immutability & Bucket Privacy:** `"members upload campus media"`, `"members manage own campus media"`, and `"members delete own campus media"` use `is_verified_marketplace_storage_key(name)` and `has_active_marketplace_upload_intent(auth.uid(), name)` (querying only `marketplace_*` tables, avoiding `storage.objects` recursion). Private buckets stay private; `can_view_media_object(p_name)` joins verified `marketplace_media_assets` + `marketplace_media_asset_links` rather than untrusted `marketplace_listings.images`.
- **Table RLS & Function Grants:**
  - Server-only tables (`marketplace_media_config`, `marketplace_upload_intents`, `marketplace_verify_rate_limits`, `marketplace_orphan_cleanup_queue`, `marketplace_backfill_audit`) have RLS enabled and `revoke all ... from public, anon, authenticated`.
  - Registry tables (`marketplace_media_assets`, `marketplace_media_asset_links`) grant only scoped `select` to `authenticated` (no client `INSERT`/`UPDATE`/`DELETE`).
  - All `admin_*`, `consume_marketplace_rate_limit`, `backfill_marketplace_media_assets`, and `configure_marketplace_media_origin` RPCs revoke `public, anon, authenticated` and grant strictly to `service_role`.
  - Internal helpers `is_marketplace_object_conflicting`, `assert_marketplace_image_owned`, and `sync_listing_media_assets` revoke `public, anon, authenticated`.
- **Unresolved Live Postgres Risks (`SV-01`, `SV-02`, `SV-07`, `SV-12`):** Exact `pg_proc.proowner` / `rolbypassrls` on `storage.objects`, `can_view_media_object` runtime behavior, and clean execution after `0122` remain **UNVERIFIED / STAGING REQUIRED**.

---

### Check 7 — Production Config, Secrets & Migration Integrity (**PASS**)

- `git diff --name-only -- 'supabase/migrations/*.sql'`: `0` modified tracked migrations (`0001`–`0115` untouched; `0116`–`0123` exist only as new untracked migrations).
- `git status --short .env.production supabase/config.toml wrangler.toml android/app/build.gradle`: zero changes.
- `.env.example`, `.gitignore`, `package.json`: only intended template, ignore patterns (`.env.staging`, `.env.production`, `supabase/.env*`), and decoder devDependencies (`@cf-wasm/photon`, `modern-gif`).
- [staging-guard.mjs](file:///c:/CAMPUS/scripts/staging-guard.mjs): explicitly blocks `KNOWN_PRODUCTION_REF = 'ggjdhqokzdidmucvxrgz'`, live Razorpay keys (`rzp_live_`), and unconfirmed targets.

---

### Check 8 — Build & Test Execution Results (**PASS Locally**)

- **Focused Security Suites (7 files):**
  `npx tsx --test supabase/tests/phase7_marketplace_media_security.test.ts src/lib/postQaRemediation.test.ts src/lib/careers.pass5.test.ts supabase/tests/phase5_marketplace_media_handler.test.ts supabase/tests/phase2_media_functions.test.ts supabase/tests/phase3_hybrid_media.test.ts src/services/phase3_hybrid_media.test.ts`
  → **`61 passed, 0 failed, 0 skipped`** (`FOCUSED_EXIT=0`).
- **Full Repository Suite (`42` `*.test.ts` files under `src/` and `supabase/tests/`):**
  → **`347 passed, 0 failed, 0 skipped`** (`ALL_EXIT=0`).
- **`npx tsc -b`:** **PASS** (`TSC=0`).
- **`npm run build`:** **PASS** (`BUILD=0`, `2630 modules transformed`, `✓ built in 23.51s`).
- **`git diff --check`:** **PASS** (`DIFF_CHECK=0`; LF/CRLF working-copy notices only, zero whitespace errors).

---

## 3. Mandatory Pre-Production Staging Requirements

Production deployment remains **BLOCKED** until an isolated staging run (`CAMPUS_STAGING_PROJECT_REF` guarded by `scripts/staging-guard.mjs`, never `ggjdhqokzdidmucvxrgz`) completes and verifies all gates in [PASS8_STAGING_VERIFICATION_CHECKLIST.md](file:///c:/CAMPUS/docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md):

1. **PostgreSQL 17 Migration & Ownership (`SV-01`–`SV-07`, `SV-10`–`SV-12`):** Apply `0123`, inspect `pg_proc.proowner` / `rolbypassrls` / `storage.objects`, confirm zero `42P17` errors, run `_`/`%` backfill fixtures with `422`/`200` status verification, test live owner overwrite/upsert/`DELETE+INSERT` denial on verified keys, and verify `p_user` oracle rejection.
2. **Deno Edge WASM & Polyglot Execution (`SV-08`):** Confirm live Deno runtime loads `npm:@cf-wasm/photon@0.4.2/photon.wasm` and `npm:modern-gif@2.1.0`, rejects the full strip-EOI/post-SOS/nested-SOI/truncation JPEG corpus (`415`), and strips metadata cleanly for ImageKit uploads.
3. **ImageKit Sandbox & Orphan Cleanup Workers (`SV-09`):** Exercise upload timeouts, resets, 5xx errors, malformed/delayed list envelopes, real deletes (`204`/`404`), and two concurrent `process_orphan_cleanup` workers (`FOR UPDATE SKIP LOCKED` claim tokens).
4. **Gateway IP & Intent Lease Concurrency (`SV-08`, `SV-09`):** Send external spoofed `cf-connecting-ip` / `x-forwarded-for` requests to verify Edge proxy header behavior and confirm parallel `verify_supabase` requests cannot bypass or prematurely clear a 90s `claim_token` lease.
