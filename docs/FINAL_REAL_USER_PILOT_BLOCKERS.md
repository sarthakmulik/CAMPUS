# CAMPUS — Final Real-User Pilot Blockers & Required Pre-Activation Gates

**Date:** 2026-12-24  
**Status Summary:** Offline/free student pilot is viable **only with Payments & Marketplace photo uploads disabled** (`VITE_PAYMENTS_ENABLED=false`, `VITE_MARKETPLACE_MEDIA_ENABLED=false`, `PAYMENTS_ENABLED=false`). Full Marketplace photo publishing and Career Resume downloads are **BLOCKED** until the items below are completed with your explicit approval.

---

## 1. Unresolved Blockers & Deferred Items

| Priority | Item | Affected Modules | Current State | Unblock Requirement |
| :---: | :--- | :--- | :--- | :--- |
| **P1 (Feature Blocker)** | **Candidate Migration `0123` Not Executed on Production** | Career Resumes (`career-resumes` 42P17 error), Verified Marketplace Photo Registry | Local candidate only (`supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql`) | Isolated staging pass (`SV-01`–`SV-13`), explicit owner approval, controlled production SQL execution window, `configure_marketplace_media_origin(...)`, and verified backfill. |
| **P1 (Runtime Blocker)** | **Deno Edge WASM & PostgreSQL 17 Runtime Unverified (`F10-03`)** | `marketplace-media-verify` (`photon.wasm`, `modern-gif`), live `storage.objects` immutability, `eTag` pinning | `deno` absent locally; Node 22 + mocks only | Execute `SV-01`–`SV-13` on `CAMPUS_STAGING_PROJECT_REF` before deploying `0123` or Edge Functions to production. |
| **P2 (QA Blocker)** | **Live Browser Verification Unavailable Locally (`F10-03`)** | All frontend routes (`1440×900`, `390×844`, `768×1024`) | Chrome DevTools MCP blocked (`DevToolsActivePort` missing / `ENOENT`) | Attach Chrome with `chrome://inspect/#remote-debugging` and run full read-only multi-viewport QA + `SV-13` two-account test. |
| **P2 (Policy Decision)** | **Payments, Settlements, Commissions & Refunds Disabled** | Event Paid Tickets, Org Plan Upgrades, Job Promotions, Sponsored Ad Budgets, Staff Finance actions | Intentionally disabled (`VITE_PAYMENTS_ENABLED=false`, `PAYMENTS_ENABLED=false`) | Keep disabled for initial pilot. Requires staging Razorpay sandbox verification + explicit go-live decision before flipping flags to `'true'`. |
| **P3 (Deferred Defense-in-Depth)** | **Non-Media Edge Functions Outside `boundedRequest.ts` (`F10-02`)** | `callDb.ts`, `fcm.ts`, `paymentProviders.ts`, `push-deliver`, `pulse-generate`, `r2-sign`, `livekit-webhook`, `payment-webhook`, `marketplace-media-verify/index.ts:20` WASM resolve | Raw `fetch` / `req.text()` retained on non-media paths (webhooks have post-read 256 KiB cap) | Deferred safely for pilot (`P3`). Migrate in a dedicated Edge hygiene pass after pilot launch. |
| **P3 (Pre-Existing Flake)** | **Randomized PRNG Fuzz Test (`src/lib/pulse/engine.test.ts:213`)** | Local unit test runner only | `Math.random()` over 200 draws has small non-zero variance (~12% chance of 0 valid random combos) | Seeded PRNG or higher iteration count recommended in future cleanup; not a production code defect. |

---

## 2. Features That MUST Remain Disabled at Pilot Launch

1. **Razorpay Checkout & Online Payment Collection:** Keep `VITE_PAYMENTS_ENABLED=false` (unset) and Edge secret `PAYMENTS_ENABLED=false` (unset).
2. **Seller / Organization Settlements, Platform Commissions & In-App Refunds:** Disabled via `isPaymentsEnabled()` and [StaffFinanceTab.tsx](file:///c:/CAMPUS/src/components/organizations/StaffFinanceTab.tsx).
3. **Marketplace New Image Uploads (`createListing` with photos):** Keep `VITE_MARKETPLACE_MEDIA_ENABLED=false` (unset) and `VITE_HYBRID_MEDIA_ENABLED=false` until `0123` + `marketplace-media-verify` are staging-verified and deployed to production.

---

## 3. Exact Database & Edge Artifacts Pending Deployment (Awaiting Explicit Approval)

- **Database Migration (DO NOT re-run `0116`–`0122`):**
  - Execute `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` (only after isolated staging `SV-01`–`SV-13` pass and explicit approval).
  - Configure `public.configure_marketplace_media_origin('https://ggjdhqokzdidmucvxrgz.supabase.co', ...)` via `service_role`.
  - Run `backfill_verify` service-role Edge pass for existing legacy Marketplace photos (if any exist in production).
- **Edge Functions Requiring Deployment (when approved):**
  - `marketplace-media-verify` (new — verifies images, strips metadata/polyglots, cleans orphans)
  - `get-media-url` (updated — `F10-02` bounded gateway JWT check & trusted `clientRateKey` / `remoteAddr`)
  - `payment-checkout` (updated — includes `PAYMENTS_ENABLED !== 'true'` `503 payments_disabled` kill switch)
- **Production Environment Variables Required:**
  - Web build / Cloudflare Worker: Keep `VITE_PAYMENTS_ENABLED` unset/`false`, `VITE_MARKETPLACE_MEDIA_ENABLED` unset/`false` (until `0123` + Edge deploy complete), `VITE_HYBRID_MEDIA_ENABLED` as currently configured.
  - Supabase Edge Secrets: Leave `PAYMENTS_ENABLED` unset/`false` for pilot. Once verified for Marketplace media: verify `MARKETPLACE_TRUSTED_IP_HEADER` only if gateway header stripping is confirmed in `SV-09`.
