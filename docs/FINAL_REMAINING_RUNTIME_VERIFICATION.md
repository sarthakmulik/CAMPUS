# CAMPUS — Final Remaining Runtime Verification Inventory

**Date:** 2026-12-24  
**Purpose:** Explicitly separate **what IS proven locally** from **what CANNOT be proven without real staging/production infrastructure and attached browser automation**.

---

## 1. Evidence Classification Summary

| Verification Tier | What Was Actually Executed | Honest Limitation (What It Does NOT Prove) |
| :--- | :--- | :--- |
| **Locally Executed & Passing (`Node 22 + tsx`)** | `62/62` focused security tests; `349/349` total unit/integration/SSR/SQL-contract tests across `42` files; inline `16`-vector JPEG/PNG/WebP/GIF container & Photon/GIF decoding probes; inline stream `.blob()`/`.formData()`/`.clone()`/`redirect` probes; mocked `payment-checkout`, `marketplace-media-verify`, `get-media-url`, `mediaSecurity` handlers; `npx tsc -b`; `vite build`; `git diff --check`. | Uses Node 22 (`@cf-wasm/photon`, `modern-gif`) and in-memory mocked `fetch`/RPCs — **not** Deno isolate WASM loading, live PostgreSQL 17 RLS/locking, or real ImageKit/Storage APIs. |
| **Static Source & SQL Inspection Only** | Line-by-line review of `0123_qa002_storage_signing_and_ats_rls_fix.sql` (`38/38` `SECURITY DEFINER` + `set search_path = ''`, grants, Storage policies, `p_user` bindings, constraints) and UI/Edge feature flags (`VITE_PAYMENTS_ENABLED`, `PAYMENTS_ENABLED`, `VITE_MARKETPLACE_MEDIA_ENABLED`). | Cannot verify live Postgres `pg_proc.proowner` / `rolbypassrls`, migration application cleanly after `0122`, or query plans under concurrent load. |
| **Mock-Tested Only** | Razorpay HMAC checkout & webhook flows (`phase6`, `phase7_security_audit`), ImageKit upload/orphan cleanup & `422` backoff/worker leases, 90s intent token claim race, `clientRateKey` anonymous header isolation. | Does not verify Supabase Edge gateway header stripping (`cf-connecting-ip`), real ImageKit search eventual-consistency delays, or live Razorpay/ImageKit HTTP quirks. |
| **Browser Verification (`UNVERIFIED / BLOCKED`)** | Prior Pass 3 QA (`POST_PASS3_INDEPENDENT_QA.md`) baseline verified Notification Center (`REG-001`, `REG-002`) & navigation on an older build before Pass 4–10 + pilot changes. | Current Pass 10 + pilot bundle has **ZERO live Chrome verification** locally because Chrome DevTools MCP failed (`DevToolsActivePort` missing / `ENOENT`). |
| **Live Production Runtime (`UNVERIFIED`)** | Prohibitively bypassed per strict safety rule (`LOCAL_ENV_POINTS_TO_PROD=True`). | Behavior of live prod endpoints after deploying updated frontend / Edge Functions / `0123` is **UNVERIFIED** until staged and checked. |

---

## 2. Runtime Checks Still Required (`SV-01` – `SV-13`)

Every item in [PASS8_STAGING_VERIFICATION_CHECKLIST.md](file:///c:/CAMPUS/docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md) remains **UNVERIFIED / STAGING REQUIRED**:

1. **PostgreSQL 17 Runtime (`SV-01`, `SV-02`, `SV-03`, `SV-04`, `SV-05`, `SV-10`, `SV-12`):**
   - Clean `0123` apply after `0122`, `pg_proc.proowner` & `rolbypassrls` audit, zero `42P17` across all ATS/resume queries, `p_user` cross-user oracle rejection, unconfigured `NULL` origin fail-closed checks, `_`/`%` literal key matching, and direct `anon`/`authenticated` table denial.
2. **Supabase Storage & RLS Runtime (`SV-07`, `SV-10`):**
   - Live `createSignedUrl` visibility matrix across active/draft/college/global/anon/deleted objects.
   - Owner overwrite (`UPDATE`), `x-upsert: true`, `DELETE`, and `DELETE + INSERT` rejection on verified keys (`is_verified_marketplace_storage_key`), including live `verify_supabase` `canonicalBytes` overwrite & fresh `eTag` pinning (`F10-01`).
3. **Deno Edge Runtime & WASM (`SV-08`, `SV-09`):**
   - Real Deno isolate loading of `npm:@cf-wasm/photon@0.4.2/photon.wasm` and `npm:modern-gif@2.1.0` (`decodeFrames` on multipart `subarray` slices and `sanitizeGifMetadataBytes`).
   - Full polyglot JPEG/GIF/PNG/WebP corpus rejection (`415`) and isolate load concurrency (`503 decoder_busy`).
4. **Real ImageKit Sandbox & Worker Concurrency (`SV-06`, `SV-09`):**
   - Live backfill HTTP `422`/`200` audit trail (`admin_register_and_link_backfill_asset`).
   - ImageKit upload timeouts, network drops, 5xx errors, malformed/delayed list envelopes, deletes (`204`/`404`), and two parallel `process_orphan_cleanup` workers (`FOR UPDATE SKIP LOCKED` claim tokens).
5. **Edge Gateway IP Header Boundary (`SV-09`):**
   - External client requests carrying spoofed `cf-connecting-ip` & `x-forwarded-for` against deployed `marketplace-media-verify` and `get-media-url` (`F10-02` `clientRateKey`) to verify platform overwriting vs shared fallback behavior.
6. **Live Browser & Multi-Account UI Verification (`SV-13`):**
   - Attach Chrome remote debugging across Desktop `1440×900`, Mobile `390×844`, and Tablet `768×1024`; confirm zero console/network errors, Notification stability, Marketplace offline-deal notice + photo-upload pause notice, zero payment/Razorpay CTAs, and two-account media isolation.
