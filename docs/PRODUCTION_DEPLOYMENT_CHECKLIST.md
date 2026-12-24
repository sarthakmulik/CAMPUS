# CAMPUS — Production Deployment Checklist (Gated & Sequenced)

**Important:** Execute **NO** production SQL, migration, Edge deployment, or frontend publish without explicit release-owner approval at each gate. Never re-run historical migrations `0001`–`0122`.

---

## Phase A — Pre-Deployment Staging Proof (`CAMPUS_STAGING_PROJECT_REF` Only)

1. Verify staging guard cleanly blocks `ggjdhqokzdidmucvxrgz` and confirms `CAMPUS_STAGING_PROJECT_REF`:
   ```powershell
   node scripts/staging-guard.mjs --mode verify --project-ref <STAGING_REF>
   ```
2. Apply `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` on staging **only** (never re-run `0116`–`0122`).
3. Deploy `marketplace-media-verify`, `get-media-url`, and `payment-checkout` (`PAYMENTS_ENABLED=false`) to staging.
4. Configure staging `marketplace_media_config` via `service_role` `configure_marketplace_media_origin(...)`.
5. Execute and record passing evidence for **all 13 gates (`SV-01`–`SV-13`)** in [PASS8_STAGING_VERIFICATION_CHECKLIST.md](file:///c:/CAMPUS/docs/PASS8_STAGING_VERIFICATION_CHECKLIST.md), including:
   - Real Deno `@cf-wasm/photon@0.4.2` & `modern-gif` checks + full JPEG/GIF/PNG/WebP corpus (`SV-08`)
   - Live `storage.objects` verified-key immutability (`SV-07`)
   - Live ImageKit sandbox cleanup & concurrent workers (`SV-09`)
   - Spoofed `cf-connecting-ip` / `x-forwarded-for` tests (`SV-09`)
   - ATS `42P17` + `p_user` oracle checks (`SV-12`)
   - Chrome DevTools multi-viewport (`1440×900`, `390×844`, `768×1024`) + two-account UI switching (`SV-13`)

---

## Phase B — Initial Restricted Pilot Release (No `0123` Required Yet)

*(Use this sequence if launching the restricted offline/free pilot BEFORE the controlled `0123` migration window.)*

1. Confirm `.env.production` / build environment has:
   - `VITE_PAYMENTS_ENABLED=false` (or omitted)
   - `VITE_MARKETPLACE_MEDIA_ENABLED=false` (or omitted)
2. Run local release checks cleanly:
   - `npx tsx --test` (all `42` test files → `349/349`)
   - `npx tsc -b` & `npm run build`
3. Deploy updated `payment-checkout` (`PAYMENTS_ENABLED=false`) and `get-media-url` (with `F10-02` `clientRateKey` / `verifyAnonJwtWithProjectGateway` hardening).
4. Deploy frontend bundle to Cloudflare Worker (`campus.sarthakmulik16.workers.dev`) and Android OTA bundle (if updating mobile web bundle).
5. Post-deploy live browser smoke verification (read-only):
   - Auth, Feed, Reels, Notifications unread counts, Communities, Events (free tickets), Marketplace (offline listing detail + exact offline notice, photo upload paused cleanly), Careers text views, Organizations (free tier, zero Upgrade/Pay/Fund buttons).
   - Confirm zero console errors and zero broken public UI layouts across Desktop, Mobile, Tablet.

---

## Phase C — Controlled Production Migration Window for `0123` (Explicit Approval Required)

*(Required before re-enabling Career Resumes & Marketplace verified photo uploads.)*

1. Verify production backup / point-in-time recovery snapshot exists in Supabase Dashboard for `ggjdhqokzdidmucvxrgz`.
2. Deploy `marketplace-media-verify` Edge Function to `ggjdhqokzdidmucvxrgz` first (with `IMAGEKIT_*` secrets already verified).
3. Apply `supabase/migrations/0123_qa002_storage_signing_and_ats_rls_fix.sql` **once** (never re-run `0116`–`0122`).
4. Run `configure_marketplace_media_origin('https://ggjdhqokzdidmucvxrgz.supabase.co', 'https://ik.imagekit.io/<TENANT>', 5242880, false)` as `service_role`.
5. Execute `POST /functions/v1/marketplace-media-verify` (`{ action: 'backfill_verify' }`) with `service_role`, confirm `failureCount === 0` (`HTTP 200`), and audit `public.marketplace_backfill_audit`.
6. Confirm `SV-01`, `SV-02`, `SV-04`, `SV-07`, `SV-11`, `SV-12` smoke checks pass on production read-only/disposable test account (`Career Resumes` `42P17` gone).
7. Re-build & deploy frontend with `VITE_MARKETPLACE_MEDIA_ENABLED=true` (keep `VITE_PAYMENTS_ENABLED=false` until payments go-live is separately approved).

---

## Phase D — Monitoring & Alerting After Launch

- **Error / Edge Function Logs:** Monitor Supabase Edge Function logs (`get-media-url`, `marketplace-media-verify`, `payment-checkout`) for `42P17`, `500`, `502`, `503 decoder_unavailable`, `cleanupAuditFailed: true`, or unexpected `503 payments_disabled` spikes.
- **Database Integrity Checks:** Watch `public.marketplace_orphan_cleanup_queue` (`resolved_at IS NULL`) and `public.marketplace_backfill_audit` failure dispositions.
- **Client Telemetry:** Check browser/Android console and Sentry/network logs for 4xx/5xx signing failures on `/storage/v1/object/sign/media/...` or `get-media-url`.
